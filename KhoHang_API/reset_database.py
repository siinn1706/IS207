"""Safely wipe all rows in the local SQLite database after taking a backup."""

import argparse
from datetime import datetime, timezone
import os
from pathlib import Path
import sqlite3
import sys
from sqlalchemy import text

# Add project root so 'app' can be imported
sys.path.append(os.path.dirname(os.path.abspath(__file__)))

from app.database import Base, SessionLocal, DATA_DIR, DB_FILE, DATABASE_URL

UPLOAD_SUBDIRS = ("avatars", "logos", "chatbot", "items", "chat_files", "rt_files")


def _backup_sqlite_db(db_path: Path) -> Path:
    """Create a consistent timestamped SQLite backup (including WAL contents)."""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    backup_path = db_path.parent / f"{db_path.name}.bak.{stamp}"
    src = sqlite3.connect(str(db_path))
    dst = sqlite3.connect(str(backup_path))
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    return backup_path


def _wipe_uploads(data_dir: Path) -> int:
    """Remove uploaded files inside known upload folders while preserving directory structure."""
    uploads_root = (data_dir / "uploads").resolve()
    removed = 0
    for folder in UPLOAD_SUBDIRS:
        folder_path = uploads_root / folder
        if not folder_path.exists() or not folder_path.is_dir():
            continue
        folder_resolved = folder_path.resolve()
        for entry in folder_resolved.iterdir():
            if entry.is_symlink() or not entry.is_file():
                continue
            if entry.resolve().parent == folder_resolved:
                entry.unlink()
                removed += 1
    return removed


def reset_all_data(wipe_uploads: bool = False) -> int:
    """Wipe all table data while keeping schema intact after creating a DB backup."""
    db_path = DB_FILE.resolve()
    print(f"Target database path: {db_path}")
    print(f"DATABASE_URL: {DATABASE_URL}")

    if DATABASE_URL.startswith("sqlite") and db_path.exists():
        try:
            backup_path = _backup_sqlite_db(db_path)
            print(f"Backup created at: {backup_path}")
        except Exception as e:
            print(f"[ERROR] Failed to create database backup before wipe: {e}", file=sys.stderr)
            return 1

    print("--- STARTING DATABASE RESET ---")
    db = SessionLocal()
    try:
        if DATABASE_URL.startswith("sqlite"):
            db.execute(text("PRAGMA foreign_keys = OFF;"))

        for table in reversed(Base.metadata.sorted_tables):
            print(f" -> Clearing table: {table.name}")
            db.execute(table.delete())

        if DATABASE_URL.startswith("sqlite"):
            try:
                db.execute(text("DELETE FROM sqlite_sequence;"))
                print(" -> Reset auto-increment counters (sqlite_sequence).")
            except Exception:
                pass

        db.commit()

        if DATABASE_URL.startswith("sqlite"):
            db.execute(text("PRAGMA foreign_keys = ON;"))

        if wipe_uploads:
            removed = _wipe_uploads(DATA_DIR)
            print(f" -> Removed {removed} uploaded file(s) under {DATA_DIR / 'uploads'}.")

        print("\n--- SUCCESS: All database records cleared (schema preserved). ---")
        return 0
    except Exception as e:
        db.rollback()
        print(f"\n[ERROR] Database reset failed: {e}", file=sys.stderr)
        return 1
    finally:
        db.close()


def main() -> int:
    target_path = DB_FILE.resolve()
    parser = argparse.ArgumentParser(
        description="Reset all rows in the local KhoHang database (creates a backup first)."
    )
    parser.add_argument(
        "--confirm-wipe",
        metavar="PATH",
        required=True,
        help=f"Must match the exact target DB path ({target_path}) to proceed.",
    )
    parser.add_argument(
        "--wipe-uploads",
        action="store_true",
        help="Also delete files inside DATA_DIR/uploads/*.",
    )
    args = parser.parse_args()

    print(f"Configured database path: {target_path}")
    provided = Path(args.confirm_wipe).expanduser().resolve()
    if provided != target_path:
        print(
            f"[ERROR] --confirm-wipe path mismatch.\n"
            f"  Expected: {target_path}\n"
            f"  Received: {provided}",
            file=sys.stderr,
        )
        return 1

    return reset_all_data(wipe_uploads=args.wipe_uploads)


if __name__ == "__main__":
    sys.exit(main())