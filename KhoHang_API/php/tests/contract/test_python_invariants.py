"""Unit checks for Python CLI seeding and SQLite transaction/Unicode invariants."""
import os
import sys
import tempfile
from pathlib import Path


def main() -> None:
    tmp_ctx = tempfile.TemporaryDirectory(prefix="is207-py-inv-")
    scratch_dir = Path(tmp_ctx.name).resolve()
    scratch_db = scratch_dir / "data.db"

    # Isolate data directory and DATABASE_URL before importing seed_admin or app.database
    # so app.database.init_db() never touches KhoHang_API/data/data.db.
    os.environ["KHOHANG_DATA_DIR"] = str(scratch_dir)
    os.environ["DATABASE_URL"] = f"sqlite:///{scratch_db.as_posix()}"

    api_dir = Path(__file__).resolve().parents[3]
    if str(api_dir) not in sys.path:
        sys.path.insert(0, str(api_dir))

    import seed_admin
    from sqlalchemy import event, text
    import app.database as db_mod

    try:
        assert Path(db_mod.DB_FILE).resolve().parent == scratch_dir, (
            f"Expected isolated scratch DB dir {scratch_dir}, got {db_mod.DB_FILE}"
        )

        # 1. Admin seed passkey validation: exact 6-digit numeric PIN only
        ok_err = seed_admin.validate_seed_credentials(
            "admin@example.com", "StrongPass123!", "246810"
        )
        assert ok_err is None, f"Valid 6-digit passkey rejected: {ok_err}"

        for bad_pin in ("1234", "1234567", "12345a", "abcdefgh", "", "12 456"):
            err = seed_admin.validate_seed_credentials(
                "admin@example.com", "StrongPass123!", bad_pin
            )
            assert err is not None, f"Invalid passkey {bad_pin!r} should have been rejected"

        # 2. SQLite UNICODE_LOWER UDF and scoped BEGIN IMMEDIATE behavior
        statements: list[str] = []

        def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
            statements.append(str(statement).strip().upper())

        event.listen(db_mod.engine, "before_cursor_execute", _capture_sql)
        db = db_mod.SessionLocal()
        try:
            statements.clear()
            assert db.execute(text("SELECT 1")).scalar() == 1
            lowered = db.execute(text("SELECT UNICODE_LOWER('ĐẶNG ÁNH')")).scalar()
            assert lowered == "đặng ánh", f"Unexpected UNICODE_LOWER output: {lowered!r}"
            assert not any("BEGIN IMMEDIATE" in s for s in statements), (
                f"Read-only queries must not emit BEGIN IMMEDIATE: {statements}"
            )

            statements.clear()
            with db_mod.immediate_transaction(db):
                assert db.execute(text("SELECT 1")).scalar() == 1
                # Nested immediate_transaction must be re-entrant without emitting a second BEGIN IMMEDIATE
                with db_mod.immediate_transaction(db):
                    assert db.execute(text("SELECT 2")).scalar() == 2

            immediate_hits = [s for s in statements if "BEGIN IMMEDIATE" in s]
            assert len(immediate_hits) == 1, (
                f"Expected exactly 1 BEGIN IMMEDIATE inside immediate_transaction, got {statements}"
            )
        finally:
            db.close()
            event.remove(db_mod.engine, "before_cursor_execute", _capture_sql)
    finally:
        db_mod.engine.dispose()
        tmp_ctx.cleanup()

    print("python invariants passed: seed_admin passkey, UNICODE_LOWER, and immediate_transaction OK")


if __name__ == "__main__":
    main()
