"""
Builds a synthetic SQLite fixture with the legacy+additive schema
(database/schema/legacy.sql) and four users covering all three RBAC roles
plus an unverified account. No production data involved.
  python seed_fixture.py <path/to/data.db>
Requires passlib+bcrypt (same hashing library the FastAPI backend used).
"""
import os
import sqlite3
import sys
from datetime import datetime, timezone

from passlib.context import CryptContext

ctx = CryptContext(schemes=["bcrypt"], deprecated="auto")
here = os.path.dirname(os.path.abspath(__file__))
schema = open(os.path.join(here, "..", "..", "database", "schema", "legacy.sql"), encoding="utf-8").read()

db = sys.argv[1]
os.makedirs(os.path.dirname(os.path.abspath(db)), exist_ok=True)
if os.path.exists(db):
    os.remove(db)
con = sqlite3.connect(db)
con.executescript(schema)

# Ensure additive security tables/columns exist even against older schema snapshots.
user_cols = {row[1] for row in con.execute("PRAGMA table_info(users)")}
if "token_version" not in user_cols:
    con.execute("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1")
item_cols = {row[1] for row in con.execute("PRAGMA table_info(items)")}
if "purchase_price" not in item_cols:
    con.execute("ALTER TABLE items ADD COLUMN purchase_price FLOAT")
if "image_url" not in item_cols:
    con.execute("ALTER TABLE items ADD COLUMN image_url TEXT")
con.execute(
    """
    CREATE TABLE IF NOT EXISTS uploaded_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        folder VARCHAR(32) NOT NULL,
        filename VARCHAR(255) NOT NULL,
        owner_user_id VARCHAR(36) NOT NULL,
        created_at DATETIME NOT NULL
    )
    """
)
con.execute(
    "CREATE UNIQUE INDEX IF NOT EXISTS ix_uploaded_files_folder_filename "
    "ON uploaded_files (folder, filename)"
)

now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")
users = [
    ("u-admin", "admin", "admin@example.com", "Quản trị", ctx.hash("admin123"), ctx.hash("246810"), "admin", 1, 1),
    ("u-manager", "manager", "manager@example.com", "Quản lý", ctx.hash("manager123"), ctx.hash("135790"), "manager", 1, 1),
    ("u-staff", "staff", "staff@example.com", None, ctx.hash("staff123"), None, "staff", 1, 1),
    ("u-pending", "pending", "pending@example.com", None, ctx.hash("secret123"), None, "staff", 0, 1),
]
for u in users:
    con.execute(
        "INSERT INTO users (id, username, email, display_name, password_hash, passkey_hash, role, is_verified, token_version, created_at, updated_at)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (*u, now, now),
    )
con.commit()

# Verify required additive schema artifacts are present before finishing.
tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
assert "uploaded_files" in tables, "uploaded_files table missing in seeded fixture"
assert "token_version" in {row[1] for row in con.execute("PRAGMA table_info(users)")}, "users.token_version missing"
print("seeded", db)
