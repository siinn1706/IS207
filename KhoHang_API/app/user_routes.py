"""user_routes.py - User profile management endpoints"""

import os
import uuid
from pathlib import Path
from typing import Optional, List
from io import BytesIO
from fastapi import APIRouter, Depends, HTTPException, File, UploadFile, Query, Header
from sqlalchemy.orm import Session
from sqlalchemy import or_, text
from pydantic import BaseModel, Field
from PIL import Image
from datetime import datetime, timezone

from .database import get_db, UserModel, get_datadir
from .auth_middleware import get_current_user
from .rbac import ROLES, has_permission, require_min_role
from .security import verify_password

router = APIRouter(prefix="/users", tags=["Users"])

# Upload directory - use DATA_DIR to ensure consistency with main.py
DATA_DIR = get_datadir()
UPLOAD_DIR = DATA_DIR / "uploads" / "avatars"
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

# Avatar settings
MAX_AVATAR_SIZE = 800  # Max width/height in pixels
WEBP_QUALITY = 85  # WebP quality (0-100)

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
    if all:
        if not has_permission(current_user.get("role", ""), "admin"):
            raise HTTPException(status_code=403, detail="Chỉ admin mới được xem toàn bộ danh sách người dùng")
        users = (
            db.query(UserModel)
            .filter(UserModel.is_verified == True)
            .order_by(UserModel.username.asc())
            .limit(limit)
            .all()
        )
    else:
        if not search:
            return {"users": []}

        escaped = search.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        search_term = f"%{escaped}%"

        users = db.query(UserModel).filter(
            or_(
                UserModel.email.ilike(search_term, escape="\\"),
                UserModel.display_name.ilike(search_term, escape="\\"),
                UserModel.username.ilike(search_term, escape="\\")
            )
        ).limit(limit).all()

    return {
        "users": [
            {
                "id": u.id,
                "username": u.username,
                "email": u.email,
                "display_name": u.display_name,
                "avatar_url": u.avatar_url,
                "role": u.role,
                "is_verified": bool(u.is_verified),
            }
            for u in users
        ]
    }


@router.patch("/{user_id}/role")
def update_user_role(
    user_id: str,
    data: UpdateRoleRequest,
    header_passkey: Optional[str] = Header(None, alias="X-Passkey"),
    current_user: dict = Depends(require_min_role("admin")),
    db: Session = Depends(get_db),
):
    """Update a verified user's role (admin + X-Passkey required)."""
    if not header_passkey:
        raise HTTPException(status_code=400, detail="Thiếu passkey (X-Passkey)")
    actor = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not actor or not actor.passkey_hash:
        raise HTTPException(status_code=403, detail="User chưa thiết lập passkey")
    if len(header_passkey.encode("utf-8")) > 72 or not verify_password(header_passkey, actor.passkey_hash):
        raise HTTPException(status_code=403, detail="Passkey không hợp lệ")

    new_role = data.role.strip().lower()
    if new_role not in ("staff", "manager", "admin"):
        raise HTTPException(status_code=400, detail="Vai trò không hợp lệ (chỉ chấp nhận 'staff', 'manager', 'admin')")

    target = db.query(UserModel).filter(UserModel.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="User not found")
    if not target.is_verified:
        raise HTTPException(status_code=400, detail="Cannot change role of an unverified user")

    old_role = (target.role or "staff").lower()
    if old_role == "admin" and new_role != "admin":
        admin_count = db.query(UserModel).filter(UserModel.role == "admin", UserModel.is_verified == True).count()
        if admin_count <= 1:
            raise HTTPException(status_code=400, detail="Không thể hạ quyền admin duy nhất cuối cùng")

    old_level = ROLES.get(old_role, 0)
    new_level = ROLES.get(new_role, 0)
    target.role = new_role
    target.updated_at = datetime.now(timezone.utc)
    if new_level < old_level:
        try:
            db.execute(
                text("UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = :uid"),
                {"uid": target.id},
            )
        except Exception:
            pass
    db.commit()
    db.refresh(target)

    return {
        "message": "Role updated successfully",
        "user": {
            "id": target.id,
            "username": target.username,
            "email": target.email,
            "display_name": target.display_name,
            "avatar_url": target.avatar_url,
            "role": target.role,
        },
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
        "role": user.role,
        "is_verified": user.is_verified,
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
    user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    
    # Update fields
    if data.display_name is not None:
        user.display_name = data.display_name
    
    if data.avatar_url is not None:
        user.avatar_url = data.avatar_url
    
    db.commit()
    db.refresh(user)
    
    return {
        "message": "Profile updated successfully",
        "user": {
            "id": user.id,
            "username": user.username,
            "email": user.email,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url,
            "role": user.role
        }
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
    
    # Read file contents
    contents = await file.read()
    
    # Validate file size before processing (max 10MB for upload)
    if len(contents) > 10 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="File too large. Max 10MB allowed.")
    
    try:
        # Open image with PIL
        image = Image.open(BytesIO(contents))
        
        # Convert to RGB if necessary (WebP doesn't support all modes)
        if image.mode in ('RGBA', 'LA', 'P'):
            # Create white background for transparency
            background = Image.new('RGB', image.size, (255, 255, 255))
            if image.mode == 'P':
                image = image.convert('RGBA')
            background.paste(image, mask=image.split()[-1] if image.mode in ('RGBA', 'LA') else None)
            image = background
        elif image.mode != 'RGB':
            image = image.convert('RGB')
        
        # Resize if image is too large
        if image.width > MAX_AVATAR_SIZE or image.height > MAX_AVATAR_SIZE:
            # Calculate new size maintaining aspect ratio
            ratio = min(MAX_AVATAR_SIZE / image.width, MAX_AVATAR_SIZE / image.height)
            new_size = (int(image.width * ratio), int(image.height * ratio))
            image = image.resize(new_size, Image.Resampling.LANCZOS)
        
        # Generate unique filename with .webp extension
        filename = f"{uuid.uuid4()}.webp"
        file_path = UPLOAD_DIR / filename
        
        # Save as WebP
        image.save(file_path, 'WEBP', quality=WEBP_QUALITY, method=6)
        
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Failed to process image: {str(e)}")
    
    # Update user avatar_url
    user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    
    # Delete old avatar if exists
    if user.avatar_url and user.avatar_url.startswith("/uploads/avatars/"):
        old_filename = user.avatar_url.split("/")[-1]
        old_file = UPLOAD_DIR / old_filename
        if old_file.exists():
            try:
                old_file.unlink()
            except:
                pass  # Ignore errors when deleting old file
    
    # Update URL
    avatar_url = f"/uploads/avatars/{filename}"
    user.avatar_url = avatar_url
    db.commit()
    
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
    user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    
    # Delete file if exists
    if user.avatar_url and user.avatar_url.startswith("/uploads/avatars/"):
        file_path = Path(user.avatar_url.lstrip("/"))
        if file_path.exists():
            file_path.unlink()
    
    user.avatar_url = None
    db.commit()
    
    return {"message": "Avatar deleted successfully"}
