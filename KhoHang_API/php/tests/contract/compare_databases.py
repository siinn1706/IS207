"""
Compares two SQLite files table by table after a contract run (row counts,
schema checks, FIFO allocation validation on stock_out_records, and normalised
row contents including uploaded_files). JSON columns are parsed, and
UUIDs/timestamps/hashes are masked.
  python compare_databases.py py/data/data.db php/data.db
"""
import json
import re
import sqlite3
import sys

UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
TS = re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?")
HEX32 = re.compile(r"(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])")
LAYER_RE = re.compile(r"^.+?#\d+$")
SKIP_COLS = {"password_hash", "passkey_hash", "code_hash"}
SKIP_TABLES = {"migrations", "sqlite_sequence"}
REQUIRED_TABLES = {"uploaded_files", "users", "items", "stock_in_records", "stock_out_records"}
IGNORED_ROW_MARKERS = ['"new@example.com"']
SKIP_TABLE_COLS = {("email_otps", "id")}


def norm_num(v):
    if isinstance(v, bool):
        return v
    if isinstance(v, float):
        if v.is_integer():
            return int(v)
        return round(v, 6)
    return v


def norm(v):
    if isinstance(v, str):
        try:
            j = json.loads(v)
            if isinstance(j, (list, dict)) or v == "null":
                return json.dumps(norm(j), sort_keys=True, ensure_ascii=False)
        except ValueError:
            pass
        return HEX32.sub("<hex>", TS.sub("<ts>", UUID.sub("<uuid>", v)))
    if isinstance(v, list):
        return [norm(x) for x in v]
    if isinstance(v, dict):
        return {k: norm(x) for k, x in v.items()}
    return norm_num(v)


def validate_and_normalize_stock_out_items(raw_items, record_id, label, errors):
    """Validate 'fifo' allocation structure on every stock_out_records line and return normalised JSON."""
    if isinstance(raw_items, str):
        try:
            parsed = json.loads(raw_items)
        except ValueError as exc:
            errors.append(f"{label} stock_out_records[{record_id}]: invalid items JSON ({exc})")
            return raw_items
    else:
        parsed = raw_items

    if not isinstance(parsed, list):
        errors.append(f"{label} stock_out_records[{record_id}]: items must be a JSON list")
        return norm(parsed)

    normalized = []
    for idx, line in enumerate(parsed):
        if not isinstance(line, dict):
            errors.append(f"{label} stock_out_records[{record_id}][{idx}]: line must be an object")
            normalized.append(norm(line))
            continue
        qty = int(line.get("quantity") or 0)
        fifo = line.get("fifo")
        if qty > 0:
            if not isinstance(fifo, list) or len(fifo) == 0:
                errors.append(f"{label} stock_out_records[{record_id}][{idx}]: missing non-empty 'fifo' list")
            else:
                alloc_total = 0
                norm_fifo = []
                for p_idx, part in enumerate(fifo):
                    if not isinstance(part, dict):
                        errors.append(f"{label} stock_out_records[{record_id}][{idx}].fifo[{p_idx}]: expected object")
                        continue
                    layer = part.get("layer")
                    p_qty = part.get("qty")
                    p_price = part.get("price")
                    if layer is not None and (not isinstance(layer, str) or not LAYER_RE.match(layer)):
                        errors.append(
                            f"{label} stock_out_records[{record_id}][{idx}].fifo[{p_idx}]: invalid layer {layer!r}"
                        )
                    if not isinstance(p_qty, int) or isinstance(p_qty, bool) or p_qty <= 0:
                        errors.append(
                            f"{label} stock_out_records[{record_id}][{idx}].fifo[{p_idx}]: qty must be positive int, got {p_qty!r}"
                        )
                    else:
                        alloc_total += p_qty
                    if not isinstance(p_price, (int, float)) or isinstance(p_price, bool) or p_price < 0:
                        errors.append(
                            f"{label} stock_out_records[{record_id}][{idx}].fifo[{p_idx}]: invalid price {p_price!r}"
                        )
                    norm_fifo.append({
                        "layer": norm(layer),
                        "qty": p_qty,
                        "price": norm_num(p_price),
                    })
                if alloc_total != qty:
                    errors.append(
                        f"{label} stock_out_records[{record_id}][{idx}]: fifo qty sum {alloc_total} != line quantity {qty}"
                    )
                line_copy = {k: norm(v) for k, v in line.items() if k != "fifo"}
                line_copy["fifo"] = norm_fifo
                normalized.append(line_copy)
                continue
        normalized.append(norm(line))

    return json.dumps(normalized, sort_keys=True, ensure_ascii=False)


def dump(path, label, errors):
    con = sqlite3.connect(path)
    out = {}
    tables = [t for (t,) in con.execute("select name from sqlite_master where type='table'")]
    for req in sorted(REQUIRED_TABLES):
        if req not in tables:
            errors.append(f"{label}: missing required table '{req}'")

    user_cols = {c[1] for c in con.execute("PRAGMA table_info(users)")}
    if "token_version" not in user_cols:
        errors.append(f"{label}: users.token_version column missing")

    for t in tables:
        if t in SKIP_TABLES:
            continue
        cur = con.execute(f"select * from {t}")
        cols = [c[0] for c in cur.description]
        id_idx = cols.index("id") if "id" in cols else None
        rows = []
        for r in cur:
            rec_id = r[id_idx] if id_idx is not None else "?"
            row_vals = []
            for c, v in zip(cols, r):
                if c in SKIP_COLS or (t, c) in SKIP_TABLE_COLS:
                    continue
                if t == "stock_out_records" and c == "items":
                    nv = validate_and_normalize_stock_out_items(v, rec_id, label, errors)
                else:
                    nv = norm(v)
                row_vals.append(json.dumps(nv, ensure_ascii=False))
            rows.append(tuple(row_vals))
        out[t] = sorted(r for r in rows if not any(m in r for m in IGNORED_ROW_MARKERS))
    con.close()
    return out


def main():
    errors = []
    a = dump(sys.argv[1], "py", errors)
    b = dump(sys.argv[2], "php", errors)
    bad = 0
    for t in sorted(set(a) | set(b)):
        ra, rb = a.get(t), b.get(t)
        if ra == rb:
            print(f"ok   {t}: {len(ra)} rows")
            continue
        bad += 1
        print(f"DIFF {t}: {len(ra or [])} vs {len(rb or [])} rows")
        for x in sorted(set(ra or []) ^ set(rb or []))[:6]:
            print("    ", "py " if x in (ra or []) else "php", x)
    if errors:
        print(f"VALIDATION ERRORS ({len(errors)}):")
        for e in errors:
            print("    ", e)
    sys.exit(1 if (bad or errors) else 0)


if __name__ == "__main__":
    main()
