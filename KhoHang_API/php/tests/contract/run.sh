#!/usr/bin/env bash
# Boots FastAPI (baseline) and the PHP port on two copies of one synthetic fixture,
# runs compare_backends.py and compare_databases.py, then verifies a real PHP->FastAPI
# rollback against a snapshot of the PHP database. Never touches KhoHang_API/data.
#   PY=/path/to/python ./run.sh [workdir]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PHPDIR="$(cd "$HERE/../.." && pwd)"
API="$(cd "$PHPDIR/.." && pwd)"
PY="${PY:-python3}"
WORK="${1:-$(mktemp -d)}"
export JWT_SECRET="contract-test-jwt-secret-key-32bytes-min"
unset SMTP_USER SMTP_PASS GEMINI_API_KEY || true

if [ "${#JWT_SECRET}" -lt 32 ]; then
  echo "ERROR: JWT_SECRET must be at least 32 characters" >&2
  exit 1
fi

echo "--- python cli & sqlite invariants ---"
"$PY" "$HERE/test_python_invariants.py"

rm -rf "$WORK/py" "$WORK/php" "$WORK/rollback"
mkdir -p "$WORK/py/data" "$WORK/php" "$WORK/php/cache" "$WORK/rollback/data"
"$PY" "$HERE/seed_fixture.py" "$WORK/py/data/data.db" >/dev/null
cp "$WORK/py/data/data.db" "$WORK/php/data.db"
cp -r "$API/app" "$API/templates" "$WORK/py/"   # FastAPI resolves data/ next to its package

pids=()
cleanup() { for p in "${pids[@]}"; do
  # Git Bash: kill only stops the MSYS wrapper, so stop the whole Windows process tree.
  if [ -r "/proc/$p/winpid" ]; then taskkill //PID "$(cat "/proc/$p/winpid")" //T //F >/dev/null 2>&1 || true; fi
  kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

wait_http() {
  local url="$1"
  for _ in $(seq 60); do
    if curl -sf "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  echo "ERROR: timed out waiting for HTTP endpoint $url" >&2
  return 1
}

wait_tcp() {
  local host="$1" port="$2"
  for _ in $(seq 60); do
    if "$PY" -c "import socket,sys; s=socket.create_connection((sys.argv[1], int(sys.argv[2])), 0.5); s.close()" "$host" "$port" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  echo "ERROR: timed out waiting for TCP port $host:$port" >&2
  return 1
}

(cd "$WORK/py" && KHOHANG_DATA_DIR="$WORK/py/data" exec "$PY" -m uvicorn app.main:app --port 9100 --log-level warning) >"$WORK/py.log" 2>&1 & pids+=($!)

export DB_DATABASE="$WORK/php/data.db" KHOHANG_DATA_DIR="$WORK/php" KHOHANG_TEMPLATES_DIR="$API/templates"
export RT_WS_HOST=127.0.0.1 RT_WS_PORT=9201 RT_INTERNAL_PORT=9202 APP_DEBUG=false
export CACHE_STORE=file CACHE_PATH="$WORK/php/cache"
(cd "$PHPDIR" && php artisan migrate --force >/dev/null)
(cd "$PHPDIR" && exec php artisan rt:serve) >"$WORK/rt.log" 2>&1 & pids+=($!)
(cd "$PHPDIR/public" && PHP_CLI_SERVER_WORKERS=4 exec php -S 127.0.0.1:9200 \
    ../vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php) >"$WORK/php.log" 2>&1 & pids+=($!)

wait_http http://127.0.0.1:9100/
wait_http http://127.0.0.1:9200/
wait_tcp 127.0.0.1 9201

"$PY" "$HERE/compare_backends.py" --py http://127.0.0.1:9100 --php http://127.0.0.1:9200 \
  --py-ws ws://127.0.0.1:9100/ws/rt --php-ws ws://127.0.0.1:9201/ws/rt --dump "$WORK/results.json"

echo "--- database state after the run ---"
"$PY" "$HERE/compare_databases.py" "$WORK/py/data/data.db" "$WORK/php/data.db"

echo "--- cross-compatibility (token & hash interoperability) ---"
TOKEN=$(curl -sf -XPOST http://127.0.0.1:9100/auth/login -H 'content-type: application/json' \
  -d '{"username_or_email":"admin","password":"admin123"}' | "$PY" -c 'import json,sys;print(json.load(sys.stdin)["access_token"])')
code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:9200/auth/me -H "Authorization: Bearer $TOKEN")
echo "FastAPI-issued JWT accepted by PHP: HTTP $code"; [ "$code" = 200 ]
HASH=$(cd "$PHPDIR" && php -r 'require "vendor/autoload.php"; echo App\Support\Passwords::hash("rollback-pass");')
"$PY" -c "import sys; from passlib.context import CryptContext; ok=CryptContext(schemes=['bcrypt']).verify('rollback-pass', sys.argv[1]); print('PHP bcrypt hash verified by passlib:', ok); sys.exit(0 if ok else 1)" "$HASH"

echo "--- real PHP -> FastAPI rollback verification ---"
"$PY" -c "import sqlite3,sys; src=sqlite3.connect(sys.argv[1]); dst=sqlite3.connect(sys.argv[2]); src.backup(dst); dst.close(); src.close()" \
  "$WORK/php/data.db" "$WORK/rollback/data/data.db"
if [ -d "$WORK/php/uploads" ]; then
  cp -r "$WORK/php/uploads" "$WORK/rollback/data/uploads"
fi
cp -r "$API/app" "$API/templates" "$WORK/rollback/"

(cd "$WORK/rollback" && KHOHANG_DATA_DIR="$WORK/rollback/data" exec "$PY" -m uvicorn app.main:app --port 9105 --log-level warning) >"$WORK/rollback.log" 2>&1 & pids+=($!)
wait_http http://127.0.0.1:9105/

"$PY" - "$WORK/rollback/data/data.db" <<'PYEOF'
import json
import sqlite3
import sys
import requests

db_path = sys.argv[1]
base = "http://127.0.0.1:9105"

# 1. Login on PHP-mutated DB
r = requests.post(f"{base}/auth/login", json={"username_or_email": "admin", "password": "admin123"}, timeout=30)
r.raise_for_status()
token = r.json()["access_token"]
h = {"Authorization": f"Bearer {token}"}

# 2. Read items written by PHP including expiry_date (YYYY-MM-DD) & purchase_price
r = requests.get(f"{base}/items", headers=h, timeout=30)
r.raise_for_status()
items = {it["sku"]: it for it in r.json()}
assert "BB01" in items, f"BB01 missing after rollback: {list(items)}"
assert items["BB01"]["expiry_date"] == "2027-12-31", f"unexpected expiry_date: {items['BB01'].get('expiry_date')}"
assert float(items["BB01"]["purchase_price"]) == 3500.0, f"unexpected purchase_price: {items['BB01'].get('purchase_price')}"

# 3. Create new stock-in + sales stock-out via FastAPI on PHP DB and verify FIFO allocation
in_res = requests.post(
    f"{base}/stock/in",
    headers=h,
    json={
        "warehouse_code": "K1",
        "supplier": "NCC A",
        "date": "2026-04-10",
        "items": [{"item_id": str(items["BB01"]["id"]), "item_code": "BB01", "item_name": "Bút bi", "quantity": 5, "unit": "cây", "price": 4500}],
    },
    timeout=30,
)
assert in_res.status_code == 201, f"rollback stock-in failed: {in_res.status_code} {in_res.text}"

out_res = requests.post(
    f"{base}/stock/out",
    headers=h,
    json={
        "warehouse_code": "K1",
        "recipient": "Khách rollback",
        "purpose": "Bán hàng",
        "date": "2026-04-11",
        "items": [{"item_id": str(items["BB01"]["id"]), "item_code": "BB01", "item_name": "Bút bi", "quantity": 3, "unit": "cây", "sell_price": 5000}],
    },
    timeout=30,
)
assert out_res.status_code == 201, f"rollback stock-out failed: {out_res.status_code} {out_res.text}"
out_id = out_res.json()["id"]

con = sqlite3.connect(db_path)
raw_items = con.execute("SELECT items FROM stock_out_records WHERE id = ?", (out_id,)).fetchone()[0]
parsed_items = json.loads(raw_items)
assert isinstance(parsed_items[0].get("fifo"), list) and len(parsed_items[0]["fifo"]) >= 1, f"missing fifo on rollback: {parsed_items}"

# 4. Profit analysis report works on PHP-migrated + rollback data
prof = requests.get(f"{base}/reports/profit-analysis", headers=h, timeout=30)
prof.raise_for_status()
summary = prof.json()["summary"]
assert summary["total_revenue"] > 0 and summary["total_cogs"] > 0, f"unexpected profit summary: {summary}"

# 5. token_version revocation works on rollback
assert requests.get(f"{base}/auth/me", headers=h, timeout=30).status_code == 200
assert requests.post(f"{base}/auth/logout", headers=h, timeout=30).status_code == 200
assert requests.get(f"{base}/auth/me", headers=h, timeout=30).status_code == 401
tv = con.execute("SELECT token_version FROM users WHERE username = 'admin'").fetchone()[0]
assert tv >= 2, f"expected token_version >= 2 after rollback logout, got {tv}"
con.close()
print("Rollback verification passed: items/expiry_date, FIFO, profit-analysis, and token_version OK")
PYEOF
