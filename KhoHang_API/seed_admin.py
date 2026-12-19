"""Create an admin account for a local test database using prompted credentials."""

from getpass import getpass
import re
import sys
from pathlib import Path

# Add app directory to path
sys.path.insert(0, str(Path(__file__).parent))

import uuid
from datetime import datetime, timezone
import bcrypt
from sqlalchemy.exc import IntegrityError

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
PASSKEY_RE = re.compile(r"^\d{6}$")
BCRYPT_MAX_BYTES = 72


def validate_seed_credentials(email: str, password: str, passkey: str) -> str | None:
    """Validate email, password, and 6-digit numeric passkey for admin seeding."""
    if not email or len(email) > 254 or not EMAIL_RE.match(email):
        return "Invalid email format"
    if not (12 <= len(password) <= 100) or len(password.encode("utf-8")) > BCRYPT_MAX_BYTES:
        return "Password must be 12-100 characters and at most 72 UTF-8 bytes"
    if not PASSKEY_RE.fullmatch(passkey):
        return "Passkey must be an exact 6-digit numeric PIN (0-9)"
    return None


def hash_password_simple(password: str) -> str:
    """Simple bcrypt hash enforcing bcrypt's 72-byte UTF-8 limit."""
    encoded = password.encode("utf-8")
    if len(encoded) > BCRYPT_MAX_BYTES:
        raise ValueError("Secret exceeds bcrypt 72-byte UTF-8 limit")
    return bcrypt.hashpw(encoded, bcrypt.gensalt()).decode("utf-8")


def seed_admin() -> int:
    if not sys.stdin.isatty():
        print("✗ Admin seeding requires an interactive terminal", file=sys.stderr)
        return 1

    email = input("Admin email: ").strip().lower()
    password = getpass("Admin password (12-72 UTF-8 bytes): ")
    passkey = getpass("Admin passkey (6 digits): ").strip()

    error = validate_seed_credentials(email, password, passkey)
    if error is not None:
        print(f"✗ {error}", file=sys.stderr)
        return 1

    from app.database import SessionLocal, UserModel

    db = SessionLocal()
    try:
        existing_admin = db.query(UserModel).filter(UserModel.username == "admin").first()
        if existing_admin:
            print("✓ Admin user already exists")
            print("  Username: admin")
            print(f"  Email: {existing_admin.email}")
            print(f"  Role: {existing_admin.role}")
            return 0

        existing_email = db.query(UserModel).filter(UserModel.email == email).first()
        if existing_email:
            print(f"✗ Email '{email}' is already in use by another account", file=sys.stderr)
            return 1

        now = datetime.now(timezone.utc)
        admin_user = UserModel(
            id=str(uuid.uuid4()),
            username="admin",
            email=email,
            display_name="Administrator",
            password_hash=hash_password_simple(password),
            passkey_hash=hash_password_simple(passkey),
            role="admin",
            is_verified=True,
            token_version=1,
            created_at=now,
            updated_at=now,
        )

        db.add(admin_user)
        db.commit()

        print("✓ Admin user created successfully!")
        print("  Username: admin")
        print(f"  Email: {email}")
        print("  Role: admin")
        print(f"  ID: {admin_user.id}")
        return 0

    except IntegrityError as e:
        db.rollback()
        print(f"✗ Integrity error creating admin user: {e}", file=sys.stderr)
        return 1
    except Exception as e:
        db.rollback()
        print(f"✗ Error creating admin user: {e}", file=sys.stderr)
        return 1
    finally:
        db.close()


if __name__ == "__main__":
    print("=" * 50)
    print("Seeding admin user...")
    print("=" * 50)
    code = seed_admin()
    print("=" * 50)
    sys.exit(code)
