"""user_routes.py - User profile management endpoints"""

import os
import re
import uuid
from pathlib import Path
from typing import Optional, List
from io import BytesIO
from fastapi import APIRouter, Depends, HTTPException, File, UploadFile, Query, Header
from sqlalchemy.orm import Session
from sqlalchemy import func, or_, text
from pydantic import BaseModel, Field
from PIL import Image
from datetime import datetime, timezone

from .database import get_db, UserModel, get_datadir, immediate_transaction
from .auth_middleware import get_current_user, normalize_role
from .rbac import ROLES, has_permission, require_min_role
from .rt_chat_ws import manager
from .search_service import unicode_ilike
from .security import verify_password, rate_limiter

router = APIRouter(prefix="/users", tags=["Users"])

# Upload directory - use DATA_DIR to ensure consistency with main.py
DATA_DIR = get_datadir()
UPLOAD_DIR = DATA_DIR / "uploads" / "avatars"
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

# Avatar / image upload safety settings
MAX_AVATAR_SIZE = 800  # Max width/height in pixels
WEBP_QUALITY = 85  # WebP quality (0-100)
MAX_UPLOAD_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_IMAGE_DIM = 8192
MAX_IMAGE_PIXELS = 25_000_000


def safe_unlink(path: Path, expected_dir: Path, ref_count: int = 0) -> bool:
    """Safely delete a regular file strictly inside expected_dir when ref_count == 0."""
    if ref_count != 0:
        return False
    if path.is_symlink():
        return False
    try:
        base = expected_dir.resolve()
        resolved = path.resolve()
    except OSError:
        return False
    if resolved.parent != base or not resolved.is_relative_to(base) or not resolved.is_file():
        return False
    try:
        resolved.unlink()
        return True
    except OSError:
        return False


def safe_unlink_upload_url(
    url: Optional[str],
    url_prefix: str,
    expected_dir: Path,
    ref_count: int = 0,
) -> bool:
    """Resolve an upload URL strictly under expected_dir and unlink when unreferenced."""
    if not url or ref_count != 0 or not url.startswith(url_prefix):
        return False
    filename = url[len(url_prefix):]
    if (
        not filename
        or "/" in filename
        or "\\" in filename
        or ".." in filename
        or "\x00" in filename
        or Path(filename).name != filename
    ):
        return False
    return safe_unlink(expected_dir / filename, expected_dir, ref_count=ref_count)


def validate_external_avatar_url(avatar_url: Optional[str]) -> Optional[str]:
    """Allow only http(s) URLs for externally supplied avatar_url values."""
    if avatar_url is None or avatar_url == "":
        return None
    if not re.match(r"^https?://", avatar_url, re.IGNORECASE):
        raise HTTPException(status_code=400, detail="Invalid avatar_url: only http(s) URLs are allowed")
    return avatar_url

# ============================================
# SCHEMAS
# ============================================

class UpdateProfileRequest(BaseModel):
    display_name: Optional[str] = Field(None, min_length=1, max_length=100)
    avatar_url: Optional[str] = None


class UpdateRoleRequest(BaseModel):
    role: str


class UserSearchResult(BaseModel):
    id: int
    username: str
    email: str
    display_name: Optional[str]
    avatar_url: Optional[str]


# ============================================
# SEARCH USERS ENDPOINT
# ============================================

@router.get("")
def search_users(
    search: str = Query(None, min_length=1, description="Search by email or display_name"),
    limit: int = Query(10, ge=1, le=50),
    all: bool = Query(False),
    db: Session = Depends(get_db),
    current_user: dict = Depends(get_current_user)
):
    """
    Search users by email or display_name
    GET /users?search=query&limit=10
    """
    allowed, retry_after = rate_limiter.check_and_hit(f"users-search:{current_user['id']}", 30, 60)
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail="Quá nhiều yêu cầu tìm kiếm người dùng, vui lòng thử lại sau",
            headers={"Retry-After": str(retry_after)},
        )

    is_admin = has_permission(current_user.get("role", ""), "admin")
    if all:
        if not is_admin:
            raise HTTPException(status_code=403, detail="Chỉ admin mới được xem toàn bộ danh sách người dùng")
        query = db.query(UserModel).filter(UserModel.is_verified == True)
        if search:
            query = query.filter(
                or_(
                    unicode_ilike(UserModel.email, search),
                    unicode_ilike(UserModel.display_name, search),
                    unicode_ilike(UserModel.username, search),
                )
            )
        users = (
            query
            .order_by(UserModel.username.asc())
            .limit(limit)
            .all()
        )
    else:
        if not search:
            return {"users": []}

        users = (
            db.query(UserModel)
            .filter(
                UserModel.is_verified == True,
                or_(
                    unicode_ilike(UserModel.email, search),
                    unicode_ilike(UserModel.display_name, search),
                    unicode_ilike(UserModel.username, search),
                ),
            )
            .limit(limit)
            .all()
        )

    result_users = []
    for u in users:
        row = {
            "id": u.id,
            "username": u.username,
            "email": u.email,
            "display_name": u.display_name,
            "avatar_url": u.avatar_url,
        }
        if is_admin:
            row["role"] = normalize_role(u.role)
            row["is_verified"] = bool(u.is_verified)
        result_users.append(row)

    return {"users": result_users}


@router.patch("/{user_id}/role")
async def update_user_role(
    user_id: str,
    data: UpdateRoleRequest,
    header_passkey: Optional[str] = Header(None, alias="X-Passkey"),
    current_user: dict = Depends(require_min_role("admin")),
    db: Session = Depends(get_db),
):
    """Update a verified user's role (admin + X-Passkey required)."""
    if not header_passkey:
        raise HTTPException(status_code=400, detail="Thiếu passkey (X-Passkey)")
    passkey_rate_key = f"passkey:{current_user['id']}"
    limited, retry_after = rate_limiter.is_limited(passkey_rate_key, 5, 300)
    if limited:
        raise HTTPException(
            status_code=429,
            detail=f"Nhập sai passkey quá nhiều lần. Vui lòng thử lại sau {retry_after} giây",
            headers={"Retry-After": str(retry_after)},
        )
    actor = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not actor or not actor.passkey_hash:
        raise HTTPException(status_code=403, detail="User chưa thiết lập passkey")
    if len(header_passkey.encode("utf-8")) > 72 or not verify_password(header_passkey, actor.passkey_hash):
        rate_limiter.hit(passkey_rate_key, 300)
        raise HTTPException(status_code=403, detail="Passkey không hợp lệ")
    rate_limiter.reset(passkey_rate_key)

    new_role = data.role.strip().lower()
    if new_role not in ("staff", "manager", "admin"):
        raise HTTPException(status_code=400, detail="Vai trò không hợp lệ (chỉ chấp nhận 'staff', 'manager', 'admin')")

    demoted = False
    target_id = ""
    response_user: dict = {}
    with immediate_transaction(db):
        target = db.query(UserModel).filter(UserModel.id == user_id).first()
        if not target:
            raise HTTPException(status_code=404, detail="User not found")
        if not target.is_verified:
            raise HTTPException(status_code=400, detail="Cannot change role of an unverified user")

        old_role = normalize_role(target.role)
        if old_role == "admin" and new_role != "admin":
            admin_count = (
                db.query(UserModel)
                .filter(func.lower(func.trim(UserModel.role)) == "admin", UserModel.is_verified == True)
                .count()
            )
            if admin_count <= 1:
                raise HTTPException(status_code=400, detail="Không thể hạ quyền admin duy nhất cuối cùng")

        old_level = ROLES.get(old_role, 0)
        new_level = ROLES.get(new_role, 0)
        target.role = new_role
        target.updated_at = datetime.now(timezone.utc)
        target_id = str(target.id)
        if new_level < old_level:
            db.execute(
                text("UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = :uid"),
                {"uid": target_id},
            )
            demoted = True
        db.flush()
        response_user = {
            "id": target.id,
            "username": target.username,
            "email": target.email,
            "display_name": target.display_name,
            "avatar_url": target.avatar_url,
            "role": normalize_role(target.role),
        }

    if demoted:
        await manager.kick_user(target_id)

    return {
        "message": "Role updated successfully",
        "user": response_user,
    }


# ============================================
# PROFILE ENDPOINTS
# ============================================

@router.get("/me")
def get_current_user_profile(
    current_user: dict = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get current user profile"""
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
        "is_verified": bool(user.is_verified),
        "has_passkey": bool(user.passkey_hash),
        "created_at": user.created_at.isoformat(),
        "updated_at": user.updated_at.isoformat()
    }


@router.patch("/me")
def update_profile(
    data: UpdateProfileRequest,
    current_user: dict = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Update user profile"""
    if data.avatar_url is not None:
        if not re.match(r"^https?://", data.avatar_url, re.IGNORECASE):
            raise HTTPException(status_code=400, detail="Invalid avatar_url: only http(s) URLs are allowed")

    with immediate_transaction(db):
        user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
        if not user:
            raise HTTPException(status_code=404, detail="User not found")

        old_avatar = user.avatar_url

        if data.display_name is not None:
            user.display_name = data.display_name

        if data.avatar_url is not None:
            user.avatar_url = data.avatar_url

        user.updated_at = datetime.now(timezone.utc)
        db.flush()

        new_avatar = user.avatar_url
        response_user = {
            "id": user.id,
            "username": user.username,
            "email": user.email,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url,
            "role": normalize_role(user.role),
            "is_verified": bool(user.is_verified),
            "has_passkey": bool(user.passkey_hash),
        }

    if data.avatar_url is not None and old_avatar and old_avatar != new_avatar:
        ref_count = db.query(UserModel).filter(UserModel.avatar_url == old_avatar).count()
        safe_unlink_upload_url(old_avatar, "/uploads/avatars/", UPLOAD_DIR, ref_count=ref_count)

    return {
        "message": "Profile updated successfully",
        "user": response_user,
    }


@router.post("/me/avatar")
async def upload_avatar(
    file: UploadFile = File(...),
    current_user: dict = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Upload user avatar - converts to WebP format"""

    # Validate file type
    allowed_types = ["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", "image/bmp"]
    if file.content_type not in allowed_types:
        raise HTTPException(status_code=400, detail="Invalid file type. Only images are allowed.")

    user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    # Read bounded file contents before decoding
    contents = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(contents) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="File too large. Max 10MB allowed.")
    if len(contents) == 0:
        raise HTTPException(status_code=400, detail="Empty file")

    filename = f"{uuid.uuid4()}.webp"
    file_path = UPLOAD_DIR / filename

    try:
        image = Image.open(BytesIO(contents))
        w, h = image.size
        if w <= 0 or h <= 0 or w > MAX_IMAGE_DIM or h > MAX_IMAGE_DIM or (w * h) > MAX_IMAGE_PIXELS:
            raise ValueError("Image dimensions exceed safety limits")
        image.load()

        if image.mode in ('RGBA', 'LA', 'P'):
            background = Image.new('RGB', image.size, (255, 255, 255))
            if image.mode == 'P':
                image = image.convert('RGBA')
            background.paste(image, mask=image.split()[-1] if image.mode in ('RGBA', 'LA') else None)
            image = background
        elif image.mode != 'RGB':
            image = image.convert('RGB')

        if image.width > MAX_AVATAR_SIZE or image.height > MAX_AVATAR_SIZE:
            ratio = min(MAX_AVATAR_SIZE / image.width, MAX_AVATAR_SIZE / image.height)
            new_size = (max(1, int(image.width * ratio)), max(1, int(image.height * ratio)))
            image = image.resize(new_size, Image.Resampling.LANCZOS)

        image.save(file_path, 'WEBP', quality=WEBP_QUALITY, method=6)
    except HTTPException:
        raise
    except Exception:
        file_path.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="Failed to process image")

    avatar_url = f"/uploads/avatars/{filename}"
    try:
        with immediate_transaction(db):
            target_user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
            if not target_user:
                raise HTTPException(status_code=404, detail="User not found")
            old_url = target_user.avatar_url
            target_user.avatar_url = avatar_url
            target_user.updated_at = datetime.now(timezone.utc)
            db.flush()
    except Exception:
        file_path.unlink(missing_ok=True)
        raise

    if old_url and old_url != avatar_url:
        ref_count = db.query(UserModel).filter(UserModel.avatar_url == old_url).count()
        safe_unlink_upload_url(old_url, "/uploads/avatars/", UPLOAD_DIR, ref_count=ref_count)

    return {
        "message": "Avatar uploaded successfully",
        "avatar_url": avatar_url
    }


@router.delete("/me/avatar")
def delete_avatar(
    current_user: dict = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete user avatar"""
    with immediate_transaction(db):
        user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
        if not user:
            raise HTTPException(status_code=404, detail="User not found")
        old_url = user.avatar_url
        user.avatar_url = None
        user.updated_at = datetime.now(timezone.utc)
        db.flush()

    if old_url:
        ref_count = db.query(UserModel).filter(UserModel.avatar_url == old_url).count()
        safe_unlink_upload_url(old_url, "/uploads/avatars/", UPLOAD_DIR, ref_count=ref_count)

    return {"message": "Avatar deleted successfully"}
