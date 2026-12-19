# app/config.py
from pathlib import Path
from typing import Optional
from dotenv import load_dotenv
import os

# BASE_DIR = thư mục KhoHang_API
BASE_DIR = Path(__file__).resolve().parent.parent

# Load file .env ở gốc project KhoHang_API/.env
load_dotenv(BASE_DIR / ".env")

WEAK_JWT_SECRETS = {
    "your-super-secret-jwt-key-change-this-in-production",
    "change-this-secret-key-in-production",
    "your-secret-key-change-in-production",
    "change-me",
    "secret",
    "changeme",
}

DEFAULT_CORS_ORIGINS = [
    "http://localhost:5173",
    "http://localhost:5174",
    "http://localhost:4173",
    "http://127.0.0.1:5173",
    "http://127.0.0.1:5174",
    "http://127.0.0.1:4173",
    "http://tauri.localhost",
    "tauri://localhost",
]


def _parse_cors_origins(raw: Optional[str]) -> list[str]:
    if not raw:
        return list(DEFAULT_CORS_ORIGINS)
    origins = [item.strip() for item in raw.split(",") if item.strip()]
    return origins or list(DEFAULT_CORS_ORIGINS)


# JWT Settings (fail-closed)
_raw_jwt_secret = (os.getenv("JWT_SECRET") or "").strip()
if (
    not _raw_jwt_secret
    or len(_raw_jwt_secret) < 32
    or _raw_jwt_secret.lower() in WEAK_JWT_SECRETS
):
    raise RuntimeError(
        "JWT_SECRET must be set to a strong secret of at least 32 characters (not an example or default value)."
    )

JWT_SECRET = _raw_jwt_secret
JWT_ALGORITHM = "HS256"
try:
    JWT_EXP_DAYS = max(1, int(os.getenv("JWT_EXP_DAYS", "7")))
except ValueError:
    JWT_EXP_DAYS = 7

# CORS Settings
CORS_ALLOWED_ORIGINS = _parse_cors_origins(os.getenv("CORS_ALLOWED_ORIGINS"))

# SMTP Settings
SMTP_HOST = os.getenv("SMTP_HOST", "smtp.gmail.com")
SMTP_PORT = int(os.getenv("SMTP_PORT", "587"))
SMTP_USER = os.getenv("SMTP_USER", "")
SMTP_PASS = os.getenv("SMTP_PASS", "")
FROM_EMAIL = os.getenv("FROM_EMAIL", SMTP_USER)

# Database (explicit override only; defaults to DATA_DIR/data.db in database.py)
DATABASE_URL = (os.getenv("DATABASE_URL") or "").strip() or None

# Gemini AI (optional)
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")

# Firebase (deprecated - kept for backward compatibility)
FIREBASE_API_KEY = os.getenv("FIREBASE_API_KEY", "")
FIREBASE_AUTH_DOMAIN = os.getenv("FIREBASE_AUTH_DOMAIN", "")

if not SMTP_USER or not SMTP_PASS:
    print("[WARN] SMTP credentials not configured. Email OTP will not work!")

if not GEMINI_API_KEY:
    print("[INFO] GEMINI_API_KEY not set. /ai/chat endpoint will return 501.")
