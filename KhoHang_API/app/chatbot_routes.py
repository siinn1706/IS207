# app/chatbot_routes.py
"""API endpoints cho cấu hình chatbot"""

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from sqlalchemy import text
from sqlalchemy.orm import Session
from pathlib import Path
from PIL import Image
from datetime import datetime, timezone
import io
import os
import uuid
import aiofiles
from typing import Optional

from .database import get_db, ChatbotConfigModel, get_datadir
from .auth_middleware import get_current_user
from .rbac import require_min_role
from .user_routes import safe_unlink_upload_url, MAX_UPLOAD_BYTES, MAX_IMAGE_DIM, MAX_IMAGE_PIXELS
from pydantic import BaseModel

router = APIRouter(prefix="/api/chatbot", tags=["chatbot"])

# Thư mục lưu avatar chatbot
DATA_DIR = get_datadir()
CHATBOT_AVATAR_DIR = DATA_DIR / "uploads" / "chatbot"
CHATBOT_AVATAR_DIR.mkdir(parents=True, exist_ok=True)

CHAT_FILES_DIR = DATA_DIR / "uploads" / "chat_files"
CHAT_FILES_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.txt', '.zip', '.rar'}
MAX_FILE_SIZE = 10 * 1024 * 1024

MAX_AVATAR_SIZE = 800  # px
WEBP_QUALITY = 85

class ChatbotConfigResponse(BaseModel):
    avatar_url: Optional[str]
    bot_name: str
    bot_description: str

@router.get("/config", response_model=ChatbotConfigResponse)
def get_chatbot_config(db: Session = Depends(get_db)):
    """Lấy cấu hình chatbot (avatar, tên, mô tả)"""
    config = db.query(ChatbotConfigModel).first()
    
    if not config:
        # Tạo config mặc định nếu chưa có
        config = ChatbotConfigModel(
            bot_name="N3T Assistant",
            bot_description="Trợ lý quản lý kho",
            avatar_url=None
        )
        db.add(config)
        db.commit()
        db.refresh(config)
    
    return ChatbotConfigResponse(
        avatar_url=config.avatar_url,
        bot_name=config.bot_name,
        bot_description=config.bot_description
    )

@router.post("/avatar")
async def upload_chatbot_avatar(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_min_role("admin"))
):
    """Upload avatar cho chatbot (chỉ admin) - validate via Pillow and re-encode WebP"""

    allowed_types = {"image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", "image/bmp"}
    if not file.content_type or file.content_type.lower() not in allowed_types:
        raise HTTPException(status_code=400, detail="File must be a supported raster image")

    contents = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(contents) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="File too large. Max 10MB allowed.")
    if len(contents) == 0:
        raise HTTPException(status_code=400, detail="Empty file")

    filename = f"chatbot_avatar_{uuid.uuid4().hex}.webp"
    filepath = CHATBOT_AVATAR_DIR / filename

    try:
        img = Image.open(io.BytesIO(contents))
        w, h = img.size
        if w <= 0 or h <= 0 or w > MAX_IMAGE_DIM or h > MAX_IMAGE_DIM or (w * h) > MAX_IMAGE_PIXELS:
            raise ValueError("Image dimensions exceed safety limits")
        img.load()

        if img.mode in ("RGBA", "LA", "P"):
            bg = Image.new("RGB", img.size, (255, 255, 255))
            if img.mode == "P":
                img = img.convert("RGBA")
            bg.paste(img, mask=img.split()[-1] if img.mode in ("RGBA", "LA") else None)
            img = bg
        elif img.mode != "RGB":
            img = img.convert("RGB")

        if img.width > MAX_AVATAR_SIZE or img.height > MAX_AVATAR_SIZE:
            ratio = min(MAX_AVATAR_SIZE / img.width, MAX_AVATAR_SIZE / img.height)
            new_size = (max(1, int(img.width * ratio)), max(1, int(img.height * ratio)))
            img = img.resize(new_size, Image.Resampling.LANCZOS)

        img.save(filepath, "WEBP", quality=WEBP_QUALITY, method=6)
    except HTTPException:
        raise
    except Exception:
        filepath.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="File is not a valid image")

    new_url = f"/uploads/chatbot/{filename}"
    try:
        config = db.query(ChatbotConfigModel).first()
        if not config:
            config = ChatbotConfigModel(
                bot_name="N3T Assistant",
                bot_description="Trợ lý quản lý kho"
            )
            db.add(config)

        old_url = config.avatar_url
        config.avatar_url = new_url
        db.commit()
        db.refresh(config)
    except Exception as e:
        filepath.unlink(missing_ok=True)
        debug_mode = os.getenv("APP_DEBUG", "false").lower() == "true"
        raise HTTPException(
            status_code=500,
            detail=f"Error uploading avatar: {e}" if debug_mode else "Error uploading avatar",
        )

    if old_url and old_url != new_url:
        ref_count = db.query(ChatbotConfigModel).filter(ChatbotConfigModel.avatar_url == old_url).count()
        safe_unlink_upload_url(old_url, "/uploads/chatbot/", CHATBOT_AVATAR_DIR, ref_count=ref_count)

    return {
        "success": True,
        "avatar_url": config.avatar_url,
        "message": "Chatbot avatar updated successfully"
    }

@router.put("/config")
def update_chatbot_config(
    bot_name: Optional[str] = None,
    bot_description: Optional[str] = None,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_min_role("admin"))
):
    """Cập nhật tên và mô tả chatbot (chỉ admin)"""
    
    config = db.query(ChatbotConfigModel).first()
    if not config:
        config = ChatbotConfigModel()
        db.add(config)
    
    if bot_name is not None:
        config.bot_name = bot_name
    if bot_description is not None:
        config.bot_description = bot_description
    
    db.commit()
    db.refresh(config)
    
    return {
        "success": True,
        "bot_name": config.bot_name,
        "bot_description": config.bot_description
    }


class FileUploadResponse(BaseModel):
    file_id: str
    url: str
    name: str
    size: int
    mime_type: str


@router.post("/files", response_model=FileUploadResponse)
async def upload_chatbot_file(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: dict = Depends(get_current_user)
):
    """
    API: POST /api/chatbot/files
    Purpose: Upload file attachment for chatbot
    Request (JSON): multipart/form-data with 'file' field
    Response (JSON) [200]: { file_id, url, name, size, mime_type }
    Response Errors:
    - 400: { "detail": "Invalid file type or size" }
    - 401: { "detail": "Unauthorized" }
    - 413: { "detail": "File too large" }
    - 500: { "detail": "Internal Server Error" }
    Notes: Max 10MB, allowed exts: png/jpg/jpeg/gif/webp/pdf/doc/docx/xls/xlsx/txt/zip/rar
    """
    if not file.filename:
        raise HTTPException(400, "Filename required")
    
    ext = Path(file.filename).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(400, f"File type not allowed. Allowed: {', '.join(ALLOWED_EXTENSIONS)}")
    
    file_id = str(uuid.uuid4())
    safe_filename = f"{file_id}{ext}"
    file_path = CHAT_FILES_DIR / safe_filename
    
    size = 0
    async with aiofiles.open(file_path, 'wb') as f:
        while chunk := await file.read(8192):
            size += len(chunk)
            if size > MAX_FILE_SIZE:
                await f.close()
                file_path.unlink(missing_ok=True)
                raise HTTPException(413, "File too large (max 10MB)")
            await f.write(chunk)
    
    print(f"[Chatbot Upload] File saved: {file_path} (exists: {file_path.exists()})")

    try:
        db.execute(
            text(
                "CREATE TABLE IF NOT EXISTS uploaded_files ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                "folder VARCHAR(32) NOT NULL, "
                "filename VARCHAR(255) NOT NULL, "
                "owner_user_id VARCHAR(36) NOT NULL, "
                "created_at DATETIME NOT NULL)"
            )
        )
        db.execute(
            text(
                "INSERT OR REPLACE INTO uploaded_files (folder, filename, owner_user_id, created_at) "
                "VALUES (:folder, :filename, :owner, :created_at)"
            ),
            {
                "folder": "chat_files",
                "filename": safe_filename,
                "owner": str(current_user["id"]),
                "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f"),
            },
        )
        db.commit()
    except Exception:
        file_path.unlink(missing_ok=True)
        raise

    url = f"/uploads/chat_files/{safe_filename}"
    
    return FileUploadResponse(
        file_id=file_id,
        url=url,
        name=file.filename,
        size=size,
        mime_type=file.content_type or "application/octet-stream"
    )
