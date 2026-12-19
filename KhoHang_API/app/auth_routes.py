"""auth_routes.py - Authentication endpoints"""

import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import func, or_, text
from sqlalchemy.orm import Session
from pydantic import BaseModel, EmailStr, Field

from .database import get_db, UserModel, EmailOtpModel, ensure_utc, immediate_transaction
from .security import (
    hash_password,
    verify_password,
    within_bcrypt_limit,
    generate_otp_code,
    hash_otp,
    verify_otp,
    create_access_token,
    validate_username,
    normalize_username,
    rate_limiter,
)
from .email_service import send_otp_email, send_welcome_email
from .auth_middleware import get_current_user, normalize_role, security as bearer_security
from .rt_chat_ws import manager

router = APIRouter(prefix="/auth", tags=["Authentication"])

OTP_TTL_MINUTES = 10
RESEND_SECONDS = 60


# ============================================
# SCHEMAS
# ============================================

class RegisterRequestOTP(BaseModel):
    username: str = Field(..., min_length=3, max_length=24)
    email: EmailStr
    display_name: str = Field(..., min_length=1, max_length=100)
    password: str = Field(..., min_length=6, max_length=100)
    avatar_url: Optional[str] = None


class RegisterConfirm(BaseModel):
    email: EmailStr
    otp: str = Field(..., min_length=6, max_length=6)


class LoginRequest(BaseModel):
    username_or_email: str
    password: str


class PasswordResetRequestOTP(BaseModel):
    username_or_email: str


class PasswordResetConfirm(BaseModel):
    username_or_email: Optional[str] = None
    email: Optional[EmailStr] = None
    otp: str = Field(..., min_length=6, max_length=6)
    new_password: str = Field(..., min_length=6, max_length=100)


class PasskeyChangeRequestOTP(BaseModel):
    password: str = Field(..., min_length=1, description="Current password to verify identity")


class PasskeyChangeConfirm(BaseModel):
    otp: str = Field(..., min_length=6, max_length=6)
    new_passkey: str = Field(..., min_length=4, max_length=50)


class ChangePasswordRequest(BaseModel):
    email: EmailStr
    old_password: str
    new_password: str = Field(..., min_length=6, max_length=100)


# ============================================
# HELPER FUNCTIONS
# ============================================

def _client_ip(request: Request) -> str:
    return request.client.host if request.client and request.client.host else "unknown"


def _throttle(key: str, max_attempts: int, window_seconds: int) -> None:
    allowed, retry_after = rate_limiter.check_and_hit(key, max_attempts, window_seconds)
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail=f"Too many attempts. Please wait {retry_after} seconds",
            headers={"Retry-After": str(retry_after)},
        )


def _ensure_bcrypt_limit(secret: str, label: str = "Password") -> None:
    if not within_bcrypt_limit(secret):
        raise HTTPException(status_code=400, detail=f"{label} must not exceed 72 bytes")


def _get_user_token_version(db: Session, user_id: str) -> int:
    row = db.execute(
        text("SELECT token_version FROM users WHERE id = :uid"),
        {"uid": user_id},
    ).fetchone()
    return int(row[0]) if (row and row[0] is not None) else 1


def _bump_user_token_version(db: Session, user_id: str) -> None:
    db.execute(
        text("UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = :uid"),
        {"uid": user_id},
    )


def _issue_token(db: Session, user: UserModel) -> str:
    tv = _get_user_token_version(db, user.id)
    return create_access_token({"sub": user.id, "username": user.username, "tv": tv})


def _find_by_login(db: Session, username_or_email: str) -> Optional[UserModel]:
    trimmed = username_or_email.strip()
    norm_user = normalize_username(trimmed)
    lower_email = trimmed.lower()
    return (
        db.query(UserModel)
        .filter(
            or_(
                UserModel.username == norm_user,
                func.lower(UserModel.email) == lower_email,
            )
        )
        .first()
    )


def _resend_wait_seconds(existing_otp: Optional[EmailOtpModel]) -> Optional[int]:
    if not existing_otp or not existing_otp.created_at:
        return None
    created = ensure_utc(existing_otp.created_at)
    elapsed = (datetime.now(timezone.utc) - created).total_seconds()
    if elapsed < RESEND_SECONDS:
        return max(1, int(RESEND_SECONDS - elapsed))
    return None


def cleanup_expired_otps(db: Session, email: str, purpose: str) -> None:
    """Delete expired OTPs"""
    now = datetime.now(timezone.utc)
    db.query(EmailOtpModel).filter(
        EmailOtpModel.email == email,
        EmailOtpModel.purpose == purpose,
        EmailOtpModel.expires_at < now,
    ).delete(synchronize_session=False)


def get_valid_otp(db: Session, email: str, purpose: str, *, commit: bool = True) -> Optional[EmailOtpModel]:
    """Get valid (non-expired, non-consumed) OTP"""
    cleanup_expired_otps(db, email, purpose)
    if commit:
        db.commit()
    else:
        db.flush()
    now = datetime.now(timezone.utc)
    return (
        db.query(EmailOtpModel)
        .filter(
            EmailOtpModel.email == email,
            EmailOtpModel.purpose == purpose,
            EmailOtpModel.expires_at > now,
            EmailOtpModel.consumed_at.is_(None),
        )
        .order_by(EmailOtpModel.created_at.desc(), EmailOtpModel.id.desc())
        .first()
    )


def store_otp(db: Session, email: str, purpose: str) -> tuple[str, int]:
    """Invalidate prior unconsumed OTPs and insert a new HMAC-hashed OTP row."""
    now = datetime.now(timezone.utc)
    otp_code = generate_otp_code()
    code_hash = hash_otp(email, purpose, otp_code)
    expires_at = now + timedelta(minutes=OTP_TTL_MINUTES)

    db.query(EmailOtpModel).filter(
        EmailOtpModel.email == email,
        EmailOtpModel.purpose == purpose,
        EmailOtpModel.consumed_at.is_(None),
    ).update({"consumed_at": now}, synchronize_session=False)

    otp_record = EmailOtpModel(
        email=email,
        purpose=purpose,
        code_hash=code_hash,
        expires_at=expires_at,
        attempts_left=5,
        created_at=now,
    )
    db.add(otp_record)
    db.flush()
    return otp_code, int(otp_record.id)


def consume_otp(db: Session, email: str, purpose: str, code: str) -> None:
    """Atomically verify and consume an OTP or raise 400."""
    now = datetime.now(timezone.utc)
    cleanup_expired_otps(db, email, purpose)

    otp_record = (
        db.query(EmailOtpModel)
        .filter(
            EmailOtpModel.email == email,
            EmailOtpModel.purpose == purpose,
            EmailOtpModel.expires_at > now,
            EmailOtpModel.consumed_at.is_(None),
        )
        .order_by(EmailOtpModel.created_at.desc(), EmailOtpModel.id.desc())
        .first()
    )
    if not otp_record:
        db.commit()
        raise HTTPException(status_code=400, detail="OTP expired or not found")

    if (otp_record.attempts_left or 0) <= 0:
        db.commit()
        raise HTTPException(status_code=400, detail="Too many failed attempts")

    if not verify_otp(email, purpose, code, otp_record.code_hash):
        res = db.execute(
            text(
                "UPDATE email_otps SET attempts_left = attempts_left - 1 "
                "WHERE id = :id AND consumed_at IS NULL AND attempts_left > 0"
            ),
            {"id": otp_record.id},
        )
        db.commit()
        if res.rowcount != 1:
            raise HTTPException(status_code=400, detail="Too many failed attempts")
        left_row = db.execute(
            text("SELECT attempts_left FROM email_otps WHERE id = :id"),
            {"id": otp_record.id},
        ).fetchone()
        left = int(left_row[0]) if left_row and left_row[0] is not None else 0
        raise HTTPException(status_code=400, detail=f"Invalid OTP. {left} attempts remaining")

    res = db.execute(
        text(
            "UPDATE email_otps SET consumed_at = :now "
            "WHERE id = :id AND consumed_at IS NULL AND attempts_left > 0 AND expires_at > :now"
        ),
        {"id": otp_record.id, "now": now.strftime("%Y-%m-%d %H:%M:%S.%f")},
    )
    if res.rowcount != 1:
        db.rollback()
        raise HTTPException(status_code=400, detail="OTP expired or not found")


# ============================================
# REGISTER ENDPOINTS
# ============================================

@router.post("/register/request-otp")
def register_request_otp(
    data: RegisterRequestOTP,
    request: Request,
    db: Session = Depends(get_db),
):
    """Request OTP for registration"""
    _throttle(f"otp:{_client_ip(request)}", 10, 600)

    username = normalize_username(data.username)
    if not validate_username(username):
        raise HTTPException(
            status_code=400,
            detail="Username must be 3-24 characters, lowercase letters, numbers, dots, underscores, hyphens only",
        )

    _ensure_bcrypt_limit(data.password, "Password")

    avatar_url = data.avatar_url
    if avatar_url is not None and avatar_url != "":
        if not re.match(r"^https?://", avatar_url, re.IGNORECASE):
            raise HTTPException(status_code=400, detail="Invalid avatar_url: only http(s) URLs are allowed")
    else:
        avatar_url = None

    email = str(data.email).strip().lower()
    # Compute bcrypt outside the write transaction so slow hashing does not hold the SQLite write lock.
    password_hash = hash_password(data.password)
    created_new_user_id: Optional[str] = None

    with immediate_transaction(db):
        existing_by_email = (
            db.query(UserModel)
            .filter(func.lower(UserModel.email) == email)
            .first()
        )
        if existing_by_email and existing_by_email.is_verified:
            raise HTTPException(status_code=400, detail="Email already exists")

        pending = existing_by_email if (existing_by_email and not existing_by_email.is_verified) else None
        by_name = db.query(UserModel).filter(UserModel.username == username).first()
        if by_name and (not pending or by_name.id != pending.id):
            raise HTTPException(status_code=400, detail="Username already exists")

        existing_otp = get_valid_otp(db, email, "register", commit=False)
        wait = _resend_wait_seconds(existing_otp)
        if wait is not None:
            raise HTTPException(
                status_code=429,
                detail=f"Please wait {wait} seconds before requesting a new OTP",
            )

        now = datetime.now(timezone.utc)
        if pending:
            updated = (
                db.query(UserModel)
                .filter(UserModel.id == pending.id, UserModel.is_verified == False)
                .update(
                    {
                        UserModel.username: username,
                        UserModel.email: email,
                        UserModel.display_name: data.display_name,
                        UserModel.avatar_url: avatar_url,
                        UserModel.password_hash: password_hash,
                        UserModel.updated_at: now,
                    },
                    synchronize_session=False,
                )
            )
            if updated != 1:
                raise HTTPException(status_code=400, detail="Email already exists")
        else:
            created_new_user_id = str(uuid.uuid4())
            new_user = UserModel(
                id=created_new_user_id,
                username=username,
                email=email,
                display_name=data.display_name,
                avatar_url=avatar_url,
                password_hash=password_hash,
                role="staff",
                is_verified=False,
                token_version=1,
                created_at=now,
                updated_at=now,
            )
            db.add(new_user)

        otp_code, otp_id = store_otp(db, email, "register")

    if not send_otp_email(email, otp_code, "register"):
        with immediate_transaction(db):
            db.query(EmailOtpModel).filter(EmailOtpModel.id == otp_id).delete(synchronize_session=False)
            if created_new_user_id:
                db.query(UserModel).filter(
                    UserModel.id == created_new_user_id,
                    UserModel.is_verified == False,
                ).delete(synchronize_session=False)
        raise HTTPException(status_code=500, detail="Failed to send OTP email")

    return {"message": "OTP sent to email", "email": email}


@router.post("/register/confirm")
def register_confirm(
    data: RegisterConfirm,
    request: Request,
    db: Session = Depends(get_db),
):
    """Confirm OTP and activate account"""
    email = str(data.email).strip().lower()
    confirm_key = f"otp-confirm:register:{_client_ip(request)}|{email}"
    _throttle(confirm_key, 10, 600)

    with immediate_transaction(db):
        user = db.query(UserModel).filter(func.lower(UserModel.email) == email).first()
        if not user:
            raise HTTPException(status_code=404, detail="User not found")
        if user.is_verified:
            raise HTTPException(status_code=400, detail="Account already verified")

        consume_otp(db, email, "register", data.otp)
        affected = (
            db.query(UserModel)
            .filter(UserModel.id == user.id, UserModel.is_verified == False)
            .update(
                {
                    UserModel.is_verified: True,
                    UserModel.updated_at: datetime.now(timezone.utc),
                },
                synchronize_session=False,
            )
        )
        if affected != 1:
            raise HTTPException(status_code=400, detail="Account already verified")
        user_id = str(user.id)
        db.flush()

    user = db.query(UserModel).filter(UserModel.id == user_id).first()
    rate_limiter.reset(confirm_key)

    send_welcome_email(email, user.username)

    access_token = _issue_token(db, user)

    return {
        "message": "Registration successful",
        "access_token": access_token,
        "token_type": "bearer",
        "user": {
            "id": user.id,
            "username": user.username,
            "email": user.email,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url,
            "role": normalize_role(user.role),
        },
    }


# ============================================
# LOGIN ENDPOINT
# ============================================

@router.post("/login")
def login(
    data: LoginRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Login with username/email and password"""
    ip = _client_ip(request)
    norm_id = normalize_username(data.username_or_email)
    login_key = f"login:{ip}|{norm_id}"
    _throttle(f"login-ip:{ip}", 30, 60)
    _throttle(login_key, 10, 60)

    user = _find_by_login(db, data.username_or_email)
    if not user:
        raise HTTPException(status_code=401, detail="Invalid credentials")

    if not user.is_verified:
        raise HTTPException(status_code=403, detail="Account not verified. Please check your email for OTP.")

    if not verify_password(data.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Invalid credentials")

    rate_limiter.reset(login_key)
    access_token = _issue_token(db, user)

    return {
        "access_token": access_token,
        "token_type": "bearer",
        "user": {
            "id": user.id,
            "username": user.username,
            "email": user.email,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url,
            "role": normalize_role(user.role),
            "is_verified": user.is_verified,
            "has_passkey": bool(user.passkey_hash),
        },
    }


# ============================================
# GET CURRENT USER
# ============================================

@router.get("/me")
def get_me(current_user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Get current user info"""
    user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    return {
        "id": user.id,
        "username": user.username,
        "email": user.email,
        "display_name": user.display_name,
        "avatar_url": user.avatar_url,
        "role": normalize_role(user.role),
        "is_verified": user.is_verified,
        "has_passkey": bool(user.passkey_hash),
    }


# ============================================
# PASSWORD RESET ENDPOINTS
# ============================================

@router.post("/password/request-otp")
def password_reset_request_otp(
    data: PasswordResetRequestOTP,
    request: Request,
    db: Session = Depends(get_db),
):
    """Request OTP for password reset (never leaks account existence or email)"""
    _throttle(f"otp:{_client_ip(request)}", 10, 600)

    user = _find_by_login(db, data.username_or_email)
    if not user or not user.is_verified:
        return {"message": "If the account exists, an OTP has been sent to the registered email"}

    existing_otp = get_valid_otp(db, user.email, "reset_password")
    if _resend_wait_seconds(existing_otp) is not None:
        return {"message": "If the account exists, an OTP has been sent to the registered email"}

    with immediate_transaction(db):
        otp_code, otp_id = store_otp(db, user.email, "reset_password")

    if not send_otp_email(user.email, otp_code, "reset_password"):
        with immediate_transaction(db):
            db.query(EmailOtpModel).filter(EmailOtpModel.id == otp_id).delete(synchronize_session=False)
        raise HTTPException(status_code=500, detail="Failed to send OTP email")

    return {"message": "If the account exists, an OTP has been sent to the registered email"}


@router.post("/password/confirm")
async def password_reset_confirm(
    data: PasswordResetConfirm,
    request: Request,
    db: Session = Depends(get_db),
):
    """Confirm OTP and reset password"""
    identifier = (
        data.username_or_email.strip()
        if data.username_or_email and data.username_or_email.strip()
        else (str(data.email).strip() if data.email else "")
    )
    if not identifier:
        raise HTTPException(status_code=422, detail="username_or_email is required")

    _ensure_bcrypt_limit(data.new_password, "Password")

    confirm_key = f"otp-confirm:reset:{_client_ip(request)}|{identifier.lower()}"
    _throttle(confirm_key, 10, 600)

    user = _find_by_login(db, identifier)
    if not user or not user.is_verified:
        raise HTTPException(status_code=400, detail="OTP expired or not found")

    kicked_uid = str(user.id)
    with immediate_transaction(db):
        consume_otp(db, user.email, "reset_password", data.otp)
        user.password_hash = hash_password(data.new_password)
        user.updated_at = datetime.now(timezone.utc)
        _bump_user_token_version(db, kicked_uid)
        db.flush()

    await manager.kick_user(kicked_uid)
    rate_limiter.reset(confirm_key)

    return {"message": "Password reset successfully"}


# ============================================
# PASSKEY ENDPOINTS
# ============================================

@router.post("/passkey/request-otp")
def passkey_change_request_otp(
    data: PasskeyChangeRequestOTP,
    current_user: dict = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Request OTP for passkey change - requires password verification first"""
    _throttle(f"passkey-otp:{current_user['id']}", 5, 300)

    user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    if not verify_password(data.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Mật khẩu không đúng")

    existing_otp = get_valid_otp(db, user.email, "change_passkey")
    if _resend_wait_seconds(existing_otp) is not None:
        raise HTTPException(status_code=429, detail="Please wait before requesting a new OTP")

    with immediate_transaction(db):
        otp_code, otp_id = store_otp(db, user.email, "change_passkey")

    if not send_otp_email(user.email, otp_code, "change_passkey"):
        with immediate_transaction(db):
            db.query(EmailOtpModel).filter(EmailOtpModel.id == otp_id).delete(synchronize_session=False)
        raise HTTPException(status_code=500, detail="Failed to send OTP email")

    return {"message": "OTP sent to your email"}


@router.post("/passkey/confirm")
def passkey_change_confirm(
    data: PasskeyChangeConfirm,
    current_user: dict = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Confirm OTP and change passkey"""
    _ensure_bcrypt_limit(data.new_passkey, "Passkey")

    confirm_key = f"otp-confirm:passkey:{current_user['id']}"
    _throttle(confirm_key, 10, 600)

    user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    with immediate_transaction(db):
        consume_otp(db, user.email, "change_passkey", data.otp)
        user.passkey_hash = hash_password(data.new_passkey)
        user.updated_at = datetime.now(timezone.utc)
        db.flush()
    rate_limiter.reset(confirm_key)

    return {"message": "Passkey updated successfully"}


# ============================================
# CHANGE PASSWORD & LOGOUT ENDPOINTS
# ============================================

@router.post("/change-password")
async def change_password(
    data: ChangePasswordRequest,
    current_user: dict = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Change password for the currently logged-in user and revoke active sessions."""
    _ensure_bcrypt_limit(data.new_password, "Password")

    change_key = f"change-password:{current_user['id']}"
    _throttle(change_key, 5, 300)

    user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not user or user.email.lower() != str(data.email).strip().lower():
        raise HTTPException(status_code=400, detail="Email không khớp với tài khoản đang đăng nhập")

    if not verify_password(data.old_password, user.password_hash):
        raise HTTPException(status_code=401, detail="Mật khẩu cũ không đúng")

    if data.old_password == data.new_password:
        raise HTTPException(status_code=400, detail="Mật khẩu mới phải khác mật khẩu cũ")

    kicked_uid = str(user.id)
    with immediate_transaction(db):
        user.password_hash = hash_password(data.new_password)
        user.updated_at = datetime.now(timezone.utc)
        _bump_user_token_version(db, kicked_uid)
        db.flush()

    await manager.kick_user(kicked_uid)
    rate_limiter.reset(change_key)

    return {"message": "Password changed successfully"}


@router.post("/logout")
async def logout(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_security),
    db: Session = Depends(get_db),
):
    """Revoke active tokens for the authenticated caller by incrementing token_version."""
    if credentials is not None:
        current_user = get_current_user(credentials, db)
        kicked_uid = str(current_user["id"])
        with immediate_transaction(db):
            _bump_user_token_version(db, kicked_uid)
            db.flush()
        await manager.kick_user(kicked_uid)

    return {"message": "Logged out"}
