"""security.py - Security utilities for authentication"""

import hashlib
import hmac
import re
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Optional
import jwt
from passlib.context import CryptContext

from .config import JWT_SECRET, JWT_ALGORITHM, JWT_EXP_DAYS

# Password hashing context
pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")

BCRYPT_MAX_BYTES = 72


class RateLimiter:
    """Thread-safe in-memory sliding-window TTL rate limiter."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: dict[str, list[float]] = {}

    def check_and_hit(self, key: str, max_attempts: int, window_seconds: int) -> tuple[bool, int]:
        now = time.monotonic()
        with self._lock:
            bucket = [ts for ts in self._buckets.get(key, []) if now - ts < window_seconds]
            if len(bucket) >= max_attempts:
                retry_after = max(1, int(window_seconds - (now - bucket[0])) + 1)
                self._buckets[key] = bucket
                return False, retry_after
            bucket.append(now)
            self._buckets[key] = bucket
            return True, 0

    def is_limited(self, key: str, max_attempts: int, window_seconds: int) -> tuple[bool, int]:
        now = time.monotonic()
        with self._lock:
            bucket = [ts for ts in self._buckets.get(key, []) if now - ts < window_seconds]
            if not bucket:
                self._buckets.pop(key, None)
                return False, 0
            self._buckets[key] = bucket
            if len(bucket) >= max_attempts:
                retry_after = max(1, int(window_seconds - (now - bucket[0])) + 1)
                return True, retry_after
            return False, 0

    def hit(self, key: str, window_seconds: int) -> None:
        now = time.monotonic()
        with self._lock:
            bucket = [ts for ts in self._buckets.get(key, []) if now - ts < window_seconds]
            bucket.append(now)
            self._buckets[key] = bucket

    def reset(self, key: str) -> None:
        with self._lock:
            self._buckets.pop(key, None)


rate_limiter = RateLimiter()


def within_bcrypt_limit(secret: str) -> bool:
    """Return True if UTF-8 encoded secret fits within bcrypt's 72-byte limit."""
    return len(secret.encode("utf-8")) <= BCRYPT_MAX_BYTES


def hash_password(password: str) -> str:
    """Hash password using bcrypt"""
    if not within_bcrypt_limit(password):
        raise ValueError("Password must not exceed 72 bytes")
    return pwd_context.hash(password)


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Verify password against hash"""
    if not hashed_password or not within_bcrypt_limit(plain_password):
        return False
    try:
        return pwd_context.verify(plain_password, hashed_password)
    except Exception:
        return False


def generate_otp_code() -> str:
    """Generate 6-digit OTP code"""
    return "".join(str(secrets.randbelow(10)) for _ in range(6))


def _otp_hmac_key() -> bytes:
    return hmac.new(JWT_SECRET.encode("utf-8"), b"otp-v1", hashlib.sha256).digest()


def hash_otp(email: str, purpose: str, code: str) -> str:
    """Hash OTP code with a domain-separated HMAC-SHA256 key derived from JWT_SECRET."""
    msg = f"{email}|{purpose}|{code}".encode("utf-8")
    return hmac.new(_otp_hmac_key(), msg, hashlib.sha256).hexdigest()


def verify_otp(email: str, purpose: str, code: str, hashed_code: str) -> bool:
    """Verify OTP code against stored HMAC digest in constant time."""
    if not hashed_code:
        return False
    expected = hash_otp(email, purpose, code)
    return hmac.compare_digest(expected, str(hashed_code))


def create_access_token(data: dict, expires_delta: Optional[timedelta] = None) -> str:
    """Create JWT access token with mandatory iat, exp, and token_version (tv)."""
    to_encode = data.copy()
    now = datetime.now(timezone.utc)
    expire = now + expires_delta if expires_delta else now + timedelta(days=JWT_EXP_DAYS)
    to_encode["iat"] = int(now.timestamp())
    to_encode["exp"] = int(expire.timestamp())
    to_encode["tv"] = int(to_encode.get("tv", 1))
    return jwt.encode(to_encode, JWT_SECRET, algorithm=JWT_ALGORITHM)


def verify_token(token: str) -> Optional[dict]:
    """Verify and decode JWT token requiring numeric exp and sub claims."""
    try:
        payload = jwt.decode(
            token,
            JWT_SECRET,
            algorithms=[JWT_ALGORITHM],
            options={"require": ["exp", "sub"]},
        )
        exp = payload.get("exp")
        if not isinstance(exp, (int, float)):
            return None
        return payload
    except jwt.PyJWTError:
        return None


def validate_username(username: str) -> bool:
    """Validate username format: ^[a-z0-9._-]{3,24}$"""
    pattern = r"^[a-z0-9._-]{3,24}$"
    return bool(re.match(pattern, username))


def normalize_username(username: str) -> str:
    """Normalize username to lowercase and trim"""
    return username.strip().lower()
