# app/main.py
from typing import List, Any, Dict, Optional
import json
import os
import shutil
from pathlib import Path
import re
import uuid
import io
import math
import asyncio
import threading
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone

from fastapi import FastAPI, HTTPException, status, File, UploadFile, Depends, Query, Header
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPAuthorizationCredentials
import requests
from PIL import Image
from sqlalchemy import func, or_, text
from sqlalchemy.orm import Session
from sqlalchemy.exc import IntegrityError, OperationalError

from . import schemas
from .config import GEMINI_API_KEY, CORS_ALLOWED_ORIGINS
from .enums import TransactionType, RecordStatus
from .gemini_client import generate_reply, is_configured as gemini_ready, MODEL_NAME, QuotaExceededError
from .export_service import VoucherExportRequest, export_to_excel, export_to_pdf
from .database import (
    get_db, SupplierModel, ItemModel, StockTransactionModel, WarehouseModel,
    CompanyInfoModel, StockInRecordModel, StockOutRecordModel, UserModel, get_datadir,
    immediate_transaction
)
from .inventory_service import (
    create_stock_in_record,
    create_stock_out_record,
    cancel_stock_in_record,
    cancel_stock_out_record,
    ensure_warehouse_exists,
    available_stock_in_warehouse,
    manual_net_by_warehouse,
    all_allocated_warehouse_codes,
    profit_analysis,
)
from .rt_chat_ws import manager
from .search_service import paginate_query, global_search, unicode_ilike
from .security import verify_password, rate_limiter
from .auth_middleware import get_current_user, get_current_user_optional, security as bearer_security
from .rbac import has_permission, require_min_role

# Type alias for authenticated user payload returned by auth_middleware
AuthUserModel = Dict[str, Any]

# Backwards-compatible dependency name (was require_auth with Firebase)
require_auth = get_current_user
require_manager = require_min_role("manager")
require_admin = require_min_role("admin")


def _verify_user_passkey(
    current_user: AuthUserModel,
    db: Session,
    header_passkey: Optional[str],
) -> AuthUserModel:
    if not header_passkey:
        raise HTTPException(status_code=400, detail="Thiếu passkey (X-Passkey)")

    rate_key = f"passkey:{current_user['id']}"
    limited, retry_after = rate_limiter.is_limited(rate_key, 5, 300)
    if limited:
        raise HTTPException(
            status_code=429,
            detail=f"Nhập sai passkey quá nhiều lần. Vui lòng thử lại sau {retry_after} giây",
            headers={"Retry-After": str(retry_after)},
        )

    user = db.query(UserModel).filter(UserModel.id == current_user["id"]).first()
    if not user or not user.passkey_hash:
        raise HTTPException(status_code=403, detail="User chưa thiết lập passkey")

    if len(header_passkey.encode("utf-8")) > 72 or not verify_password(header_passkey, user.passkey_hash):
        rate_limiter.hit(rate_key, 300)
        raise HTTPException(status_code=403, detail="Passkey không hợp lệ")

    rate_limiter.reset(rate_key)
    return current_user


def require_passkey(
    current_user: AuthUserModel = Depends(require_auth),
    db: Session = Depends(get_db),
    header_passkey: Optional[str] = Header(None, alias="X-Passkey"),
) -> AuthUserModel:
    """Validate user's passkey from X-Passkey header for destructive operations."""
    return _verify_user_passkey(current_user, db, header_passkey)


def require_manager_passkey(
    current_user: AuthUserModel = Depends(require_manager),
    db: Session = Depends(get_db),
    header_passkey: Optional[str] = Header(None, alias="X-Passkey"),
) -> AuthUserModel:
    return _verify_user_passkey(current_user, db, header_passkey)


def require_admin_passkey(
    current_user: AuthUserModel = Depends(require_admin),
    db: Session = Depends(get_db),
    header_passkey: Optional[str] = Header(None, alias="X-Passkey"),
) -> AuthUserModel:
    return _verify_user_passkey(current_user, db, header_passkey)
from .db_helpers import (
    supplier_model_to_schema, supplier_schema_to_dict,
    item_model_to_schema, item_schema_to_dict,
    warehouse_model_to_schema, warehouse_schema_to_dict,
    stock_transaction_model_to_schema,
    company_info_model_to_schema,
    stock_in_record_model_to_schema,
    stock_out_record_model_to_schema,
)

# Import new auth routes
from .auth_routes import router as auth_router
from .user_routes import router as user_router, safe_unlink_upload_url
from .chatbot_routes import router as chatbot_router
from .rt_chat_routes import router as rt_chat_router
from .rt_chat_ws import websocket_endpoint

DATA_DIR = get_datadir()
UPLOADS_DIR = DATA_DIR / "uploads"
UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
LOGO_DIR = UPLOADS_DIR / "logos"
LOGO_DIR.mkdir(parents=True, exist_ok=True)

# Ensure all upload subdirectories exist
RT_FILES_DIR = UPLOADS_DIR / "rt_files"
RT_FILES_DIR.mkdir(parents=True, exist_ok=True)
CHAT_FILES_DIR = UPLOADS_DIR / "chat_files"
CHAT_FILES_DIR.mkdir(parents=True, exist_ok=True)
CHATBOT_AVATAR_DIR = UPLOADS_DIR / "chatbot"
CHATBOT_AVATAR_DIR.mkdir(parents=True, exist_ok=True)
ITEM_IMAGES_DIR = UPLOADS_DIR / "items"
ITEM_IMAGES_DIR.mkdir(parents=True, exist_ok=True)

ITEM_IMAGE_URL_RE = re.compile(r"^/uploads/items/[0-9a-f-]{36}\.webp$", re.IGNORECASE)
MAX_ITEM_IMAGE_BYTES = 10 * 1024 * 1024
MAX_ITEM_IMAGE_DIM = 8192
MAX_ITEM_IMAGE_PIXELS = 25_000_000


def _validate_item_image_url(raw: Optional[str]) -> Optional[str]:
    if raw is None or raw.strip() == "":
        return None
    if not ITEM_IMAGE_URL_RE.match(raw):
        raise HTTPException(status_code=400, detail="Đường dẫn ảnh sản phẩm không hợp lệ")
    return raw


def _parse_item_expiry_date(raw: Optional[str]) -> Optional[datetime]:
    if raw is None or raw.strip() == "":
        return None
    val = raw.strip().replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(val)
    except ValueError:
        raise HTTPException(status_code=400, detail="Ngày hết hạn không hợp lệ (định dạng YYYY-MM-DD)")
    if dt.tzinfo is not None:
        dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
    return dt


def _safe_unlink_item_image(db: Session, image_url: Optional[str]) -> None:
    if not image_url or not ITEM_IMAGE_URL_RE.match(image_url):
        return
    refs = db.query(ItemModel).filter(ItemModel.image_url == image_url).count()
    safe_unlink_upload_url(image_url, "/uploads/items/", ITEM_IMAGES_DIR, ref_count=refs)


def _convert_item_image_to_webp(contents: bytes, dest: Path) -> None:
    if len(contents) == 0 or len(contents) > MAX_ITEM_IMAGE_BYTES:
        raise HTTPException(status_code=413 if len(contents) > MAX_ITEM_IMAGE_BYTES else 400, detail="Kích thước ảnh vượt quá 10MB")
    try:
        img = Image.open(io.BytesIO(contents))
        w, h = img.size
        if w <= 0 or h <= 0 or w > MAX_ITEM_IMAGE_DIM or h > MAX_ITEM_IMAGE_DIM or (w * h) > MAX_ITEM_IMAGE_PIXELS:
            raise ValueError("image dimensions exceed safety limits")
        img.load()
        if img.mode in ("RGBA", "LA", "P"):
            bg = Image.new("RGB", img.size, (255, 255, 255))
            if img.mode == "P":
                img = img.convert("RGBA")
            bg.paste(img, mask=img.split()[-1] if img.mode in ("RGBA", "LA") else None)
            img = bg
        elif img.mode != "RGB":
            img = img.convert("RGB")
        max_dim = 800
        if img.width > max_dim or img.height > max_dim:
            ratio = min(max_dim / img.width, max_dim / img.height)
            new_size = (max(1, round(img.width * ratio)), max(1, round(img.height * ratio)))
            img = img.resize(new_size, Image.Resampling.LANCZOS)
        img.save(dest, "WEBP", quality=85, method=6)
    except HTTPException:
        raise
    except Exception:
        dest.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="File không phải ảnh hợp lệ")

print(f"[Startup] DATA_DIR: {DATA_DIR}")
print(f"[Startup] UPLOADS_DIR: {UPLOADS_DIR}")
print(f"[Startup] RT_FILES_DIR: {RT_FILES_DIR} (exists: {RT_FILES_DIR.exists()})")
print(f"[Startup] CHAT_FILES_DIR: {CHAT_FILES_DIR} (exists: {CHAT_FILES_DIR.exists()})")
print(f"[Startup] Directories created successfully")

app = FastAPI(title="N3T KhoHang API", version="0.1.0")

PUBLIC_UPLOAD_FOLDERS = {"logos", "chatbot", "avatars", "items"}
PRIVATE_UPLOAD_FOLDERS = {"rt_files", "chat_files"}
ALL_UPLOAD_FOLDERS = PUBLIC_UPLOAD_FOLDERS | PRIVATE_UPLOAD_FOLDERS


def _like_escape(term: str) -> str:
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _resolve_upload_file(folder: str, filename: str) -> Path:
    if folder not in ALL_UPLOAD_FOLDERS:
        raise HTTPException(status_code=404, detail="Not Found")
    lower_name = filename.lower() if filename else ""
    if (
        not filename
        or "/" in filename
        or "\\" in filename
        or "%2f" in lower_name
        or "%5c" in lower_name
        or ".." in filename
        or "\x00" in filename
        or Path(filename).name != filename
    ):
        raise HTTPException(status_code=404, detail="Not Found")
    base = (UPLOADS_DIR / folder).resolve()
    target = UPLOADS_DIR / folder / filename
    if target.is_symlink():
        raise HTTPException(status_code=404, detail="Not Found")
    try:
        resolved = target.resolve()
    except OSError:
        raise HTTPException(status_code=404, detail="Not Found")
    if not resolved.is_relative_to(base) or resolved.parent != base or not resolved.is_file():
        raise HTTPException(status_code=404, detail="Not Found")
    return resolved


def _assert_private_file_access(db: Session, current_user: dict, folder: str, filename: str) -> None:
    uid = str(current_user["id"])
    try:
        owner = db.execute(
            text(
                "SELECT 1 FROM uploaded_files "
                "WHERE folder = :folder AND filename = :filename AND owner_user_id = :uid LIMIT 1"
            ),
            {"folder": folder, "filename": filename, "uid": uid},
        ).fetchone()
        if owner:
            return
    except Exception:
        pass

    if folder == "rt_files":
        expected_url = f"/uploads/rt_files/{filename}"
        rows = db.execute(
            text(
                "SELECT m.attachments_json "
                "FROM rt_messages m "
                "JOIN rt_conversation_members cm ON cm.conversation_id = m.conversation_id "
                "WHERE cm.user_id = :uid AND m.deleted_at IS NULL "
                "AND m.attachments_json LIKE :pat ESCAPE '\\'"
            ),
            {"uid": uid, "pat": _like_escape(filename)},
        ).fetchall()
        for (raw_att,) in rows:
            try:
                att_list = json.loads(raw_att) if isinstance(raw_att, str) else raw_att
            except Exception:
                continue
            if isinstance(att_list, list):
                for att in att_list:
                    if isinstance(att, dict) and att.get("url") == expected_url:
                        return

    raise HTTPException(status_code=403, detail="Access denied to this file")


@app.get("/uploads/{folder}/{filename}")
def serve_upload_file(
    folder: str,
    filename: str,
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_security),
    db: Session = Depends(get_db),
):
    if folder not in ALL_UPLOAD_FOLDERS:
        raise HTTPException(status_code=404, detail="Not Found")
    if folder in PRIVATE_UPLOAD_FOLDERS:
        current_user = get_current_user(credentials, db)
        _assert_private_file_access(db, current_user, folder, filename)
    file_path = _resolve_upload_file(folder, filename)
    import mimetypes
    media_type = mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"
    return FileResponse(
        path=str(file_path),
        media_type=media_type,
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
        },
    )

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Include routers
app.include_router(auth_router)
app.include_router(user_router)
app.include_router(chatbot_router)
app.include_router(rt_chat_router)

# WebSocket endpoint for realtime chat
app.websocket("/ws/rt")(websocket_endpoint)

# -------------------------------------------------
# ROOT
# -------------------------------------------------
@app.get("/")
def root():
    return {"message": "N3T KhoHang API is running with JWT Auth"}

@app.get("/debug/paths")
def debug_paths(current_user: dict = Depends(require_admin)):
    """Debug endpoint to check upload directories (debug mode + admin only)"""
    if os.getenv("APP_DEBUG", "false").lower() != "true":
        raise HTTPException(status_code=404, detail="Not Found")
    return {
        "DATA_DIR": str(DATA_DIR),
        "UPLOADS_DIR": str(UPLOADS_DIR),
        "UPLOADS_DIR_exists": UPLOADS_DIR.exists(),
        "rt_files": str(UPLOADS_DIR / "rt_files"),
        "rt_files_exists": (UPLOADS_DIR / "rt_files").exists(),
        "chat_files": str(UPLOADS_DIR / "chat_files"),
        "chat_files_exists": (UPLOADS_DIR / "chat_files").exists(),
        "rt_files_count": len(list((UPLOADS_DIR / "rt_files").glob("*"))) if (UPLOADS_DIR / "rt_files").exists() else 0,
        "chat_files_count": len(list((UPLOADS_DIR / "chat_files").glob("*"))) if (UPLOADS_DIR / "chat_files").exists() else 0,
    }

@app.get("/download/{folder}/{filename}")
async def download_file(
    folder: str,
    filename: str,
    current_user: dict = Depends(require_auth),
    db: Session = Depends(get_db),
):
    """
    Force download endpoint with Content-Disposition header.
    Supports folders: rt_files, chat_files, chatbot, logos, avatars, items
    """
    allowed_folders = ["rt_files", "chat_files", "chatbot", "logos", "avatars", "items"]
    if folder not in allowed_folders:
        raise HTTPException(status_code=400, detail="Invalid folder")
    if folder in PRIVATE_UPLOAD_FOLDERS:
        _assert_private_file_access(db, current_user, folder, filename)

    try:
        file_path = _resolve_upload_file(folder, filename)
    except HTTPException:
        raise HTTPException(status_code=404, detail="File not found")

    import mimetypes
    media_type = mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", file_path.name) or "download"

    return FileResponse(
        path=str(file_path),
        media_type=media_type,
        headers={
            "Content-Disposition": f'attachment; filename="{safe_name}"',
            "Access-Control-Expose-Headers": "Content-Disposition",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
        },
    )

# -------------------------------------------------
# OLD AUTH ROUTES (DEPRECATED - KEPT FOR REFERENCE)
# Use /auth/* and /users/* routes instead
# -------------------------------------------------

# @app.post("/auth/register") - DEPRECATED, use /auth/register/request-otp
# @app.post("/auth/login") - DEPRECATED, use /auth/login  
# @app.post("/auth/change-password") - DEPRECATED, use /auth/password/*
# @app.post("/auth/logout") - DEPRECATED
# @app.post("/auth/forgot-password") - DEPRECATED, use /auth/password/request-otp


# -------------------------------------------------
# SUPPLIERS
# -------------------------------------------------

@app.get("/suppliers", response_model=schemas.PaginatedSuppliers | List[schemas.Supplier])
def get_suppliers(
    q: Optional[str] = Query(None, description="Tìm theo tên/số điện thoại/mã số thuế"),
    page: Optional[int] = Query(None, ge=1),
    page_size: Optional[int] = Query(None, ge=1, le=200),
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth),
):
    query = db.query(SupplierModel)
    if q:
        query = query.filter(
            or_(
                unicode_ilike(SupplierModel.name, q),
                unicode_ilike(SupplierModel.phone, q),
                unicode_ilike(SupplierModel.tax_id, q),
            )
        )

    suppliers, total, page_val, page_size_val, paginated = paginate_query(
        query.order_by(SupplierModel.updated_at.desc()), page, page_size
    )
    supplier_schemas = [supplier_model_to_schema(s) for s in suppliers]
    if paginated:
        return {
            "data": supplier_schemas,
            "page": page_val,
            "page_size": page_size_val,
            "total": total,
        }
    return supplier_schemas


@app.post("/suppliers", response_model=schemas.Supplier)
def create_supplier(
    supplier: schemas.SupplierCreate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_manager)
):
    trimmed_name = (supplier.name or "").strip()
    if not trimmed_name:
        raise HTTPException(status_code=400, detail="Tên nhà cung cấp không được để trống")

    payload = supplier_schema_to_dict(supplier)
    payload["name"] = trimmed_name

    with immediate_transaction(db):
        existing = db.query(SupplierModel).filter(SupplierModel.name == trimmed_name).first()
        if existing:
            raise HTTPException(status_code=400, detail="Nhà cung cấp đã tồn tại")

        db_supplier = SupplierModel(**payload)
        db.add(db_supplier)
        db.flush()
        result = supplier_model_to_schema(db_supplier)
    return result


@app.put("/suppliers/{supplier_id}", response_model=schemas.Supplier)
def update_supplier(
    supplier_id: int,
    supplier: schemas.SupplierUpdate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_manager)
):
    update_data = supplier.model_dump(exclude_unset=True)
    if "name" in update_data:
        raw_name = update_data["name"]
        if raw_name is None or not str(raw_name).strip():
            raise HTTPException(status_code=400, detail="Tên nhà cung cấp không được để trống")
        update_data["name"] = str(raw_name).strip()

    with immediate_transaction(db):
        db_supplier = db.query(SupplierModel).filter(SupplierModel.id == supplier_id).first()
        if not db_supplier:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhà cung cấp")

        old_name = db_supplier.name
        if "name" in update_data and update_data["name"] != old_name:
            dup = db.query(SupplierModel).filter(
                SupplierModel.name == update_data["name"],
                SupplierModel.id != supplier_id,
            ).first()
            if dup:
                raise HTTPException(status_code=400, detail="Nhà cung cấp đã tồn tại")

        for key, value in update_data.items():
            setattr(db_supplier, key, value)
        db_supplier.updated_at = datetime.now(timezone.utc)

        if "name" in update_data and update_data["name"] != old_name:
            db.query(StockInRecordModel).filter(StockInRecordModel.supplier == old_name).update(
                {StockInRecordModel.supplier: update_data["name"]},
                synchronize_session=False,
            )

        db.flush()
        result = supplier_model_to_schema(db_supplier)
    return result


@app.delete("/suppliers/{supplier_id}", status_code=204)
def delete_supplier(
    supplier_id: int,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_manager_passkey)
):
    with immediate_transaction(db):
        db_supplier = db.query(SupplierModel).filter(SupplierModel.id == supplier_id).first()
        if not db_supplier:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhà cung cấp")

        db.delete(db_supplier)
        db.flush()
    return None


@app.get("/suppliers/{supplier_id}/transactions")
def get_supplier_transactions(
    supplier_id: int,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth),
):
    supplier = db.query(SupplierModel).filter(SupplierModel.id == supplier_id).first()
    if not supplier:
        raise HTTPException(status_code=404, detail="Không tìm thấy nhà cung cấp")
    
    db_stock_in_records = db.query(StockInRecordModel).filter(
        StockInRecordModel.supplier == supplier.name,
        or_(
            StockInRecordModel.status.is_(None),
            StockInRecordModel.status != RecordStatus.CANCELLED.value,
        ),
    ).all()
    stock_in_records = [stock_in_record_model_to_schema(r) for r in db_stock_in_records]
    
    return {
        "stock_in": stock_in_records,
        "stock_out": [],
        "total_transactions": len(stock_in_records),
        "outstanding_debt": supplier.outstanding_debt or 0.0
    }

# -------------------------------------------------
# ITEMS
# -------------------------------------------------

@app.get("/items", response_model=schemas.PaginatedItems | List[schemas.Item])
def get_items(
    q: Optional[str] = Query(None, description="Tìm theo tên hoặc SKU"),
    category: Optional[str] = Query(None),
    supplier_id: Optional[int] = Query(None),
    low_stock: Optional[bool] = Query(False, description="Chỉ lấy hàng tồn thấp"),
    page: Optional[int] = Query(None, ge=1),
    page_size: Optional[int] = Query(None, ge=1, le=200),
    sort: Optional[str] = Query(None, description="name,name_desc,quantity,quantity_desc,created_at,created_at_desc"),
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth),
):
    query = db.query(ItemModel)
    if q:
        query = query.filter(
            or_(
                unicode_ilike(ItemModel.name, q),
                unicode_ilike(ItemModel.sku, q),
            )
        )
    if category:
        query = query.filter(ItemModel.category == category)
    if supplier_id is not None:
        query = query.filter(ItemModel.supplier_id == supplier_id)
    if low_stock:
        query = query.filter(
            func.coalesce(ItemModel.min_stock, 10) > 0,
            func.coalesce(ItemModel.quantity, 0) < func.coalesce(ItemModel.min_stock, 10),
        )

    sort_map = {
        "name": ItemModel.name,
        "name_desc": ItemModel.name.desc(),
        "quantity": ItemModel.quantity,
        "quantity_desc": ItemModel.quantity.desc(),
        "created_at": ItemModel.created_at,
        "created_at_desc": ItemModel.created_at.desc(),
    }
    if sort and sort in sort_map:
        query = query.order_by(sort_map[sort])
    else:
        query = query.order_by(ItemModel.updated_at.desc())

    items, total, page_val, page_size_val, paginated = paginate_query(query, page, page_size)
    item_schemas = [item_model_to_schema(i) for i in items]
    if paginated:
        return {
            "data": item_schemas,
            "page": page_val,
            "page_size": page_size_val,
            "total": total,
        }
    return item_schemas


@app.post("/items", response_model=schemas.Item)
def create_item(
    item: schemas.ItemCreate, 
    db: Session = Depends(get_db),
    current_user: AuthUserModel = Depends(require_manager) 
):
    if not math.isfinite(item.price) or item.price < 0:
        raise HTTPException(status_code=400, detail="Giá bán không hợp lệ")
    if item.purchase_price is not None and (not math.isfinite(item.purchase_price) or item.purchase_price < 0):
        raise HTTPException(status_code=400, detail="Giá nhập không hợp lệ")
    image_url = _validate_item_image_url(item.image_url)
    expiry_dt = _parse_item_expiry_date(item.expiry_date)
    payload = item_schema_to_dict(item)
    payload["image_url"] = image_url
    payload["expiry_date"] = expiry_dt
    payload["description"] = payload.get("description") or ""
    with immediate_transaction(db):
        if item.supplier_id is not None and not db.query(SupplierModel).filter(SupplierModel.id == item.supplier_id).first():
            raise HTTPException(status_code=400, detail="Không tìm thấy nhà cung cấp")
        existing = db.query(ItemModel).filter(ItemModel.sku == item.sku).first()
        if existing:
            raise HTTPException(status_code=400, detail="SKU đã tồn tại")
        db_item = ItemModel(**payload)
        db.add(db_item)
        db.flush()
    return item_model_to_schema(db_item)


@app.post("/items/upload-image")
async def upload_item_image(
    file: UploadFile = File(...),
    current_user: AuthUserModel = Depends(require_manager),
):
    contents = await file.read(MAX_ITEM_IMAGE_BYTES + 1)
    filename = f"{uuid.uuid4()}.webp"
    dest = ITEM_IMAGES_DIR / filename
    _convert_item_image_to_webp(contents, dest)
    return {
        "image_url": f"/uploads/items/{filename}",
        "filename": filename,
    }


@app.post("/items/{item_id}/image")
async def upload_item_image_for_item(
    item_id: int,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: AuthUserModel = Depends(require_manager),
):
    db_item = db.query(ItemModel).filter(ItemModel.id == item_id).first()
    if not db_item:
        raise HTTPException(status_code=404, detail="Không tìm thấy hàng hoá")
    contents = await file.read(MAX_ITEM_IMAGE_BYTES + 1)
    filename = f"{uuid.uuid4()}.webp"
    dest = ITEM_IMAGES_DIR / filename
    _convert_item_image_to_webp(contents, dest)
    new_url = f"/uploads/items/{filename}"
    try:
        with immediate_transaction(db):
            target_item = db.query(ItemModel).filter(ItemModel.id == item_id).first()
            if not target_item:
                raise HTTPException(status_code=404, detail="Không tìm thấy hàng hoá")
            old_url = target_item.image_url
            target_item.image_url = new_url
            target_item.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
            db.flush()
    except Exception:
        dest.unlink(missing_ok=True)
        raise
    if old_url != new_url:
        _safe_unlink_item_image(db, old_url)
    return {
        "image_url": new_url,
        "filename": filename,
        "item": item_model_to_schema(target_item),
    }


@app.put("/items/{item_id}", response_model=schemas.Item)
def update_item(
    item_id: int, 
    item: schemas.ItemUpdate, 
    db: Session = Depends(get_db),
    current_user: AuthUserModel = Depends(require_manager)
):
    update_data = item.model_dump(exclude_unset=True)
    for col in ("name", "sku", "unit", "price", "category"):
        if col in update_data and update_data[col] is None:
            raise HTTPException(status_code=400, detail=f"Trường '{col}' không được để trống")
    if "price" in update_data and (not math.isfinite(update_data["price"]) or update_data["price"] < 0):
        raise HTTPException(status_code=400, detail="Giá bán không hợp lệ")
    if "purchase_price" in update_data and update_data["purchase_price"] is not None:
        if not math.isfinite(update_data["purchase_price"]) or update_data["purchase_price"] < 0:
            raise HTTPException(status_code=400, detail="Giá nhập không hợp lệ")
    if "image_url" in update_data:
        update_data["image_url"] = _validate_item_image_url(update_data["image_url"])
    if "expiry_date" in update_data:
        update_data["expiry_date"] = _parse_item_expiry_date(update_data["expiry_date"])

    with immediate_transaction(db):
        db_item = db.query(ItemModel).filter(ItemModel.id == item_id).first()
        if not db_item:
            raise HTTPException(status_code=404, detail="Không tìm thấy hàng hoá")
        if (
            "quantity" in update_data
            and update_data["quantity"] is not None
            and int(update_data["quantity"]) != int(db_item.quantity or 0)
            and not has_permission(current_user.get("role", ""), "admin")
        ):
            raise HTTPException(status_code=403, detail="Chỉ admin mới được điều chỉnh trực tiếp số lượng tồn kho")
        if "supplier_id" in update_data and update_data["supplier_id"] is not None:
            if not db.query(SupplierModel).filter(SupplierModel.id == update_data["supplier_id"]).first():
                raise HTTPException(status_code=400, detail="Không tìm thấy nhà cung cấp")
        if 'sku' in update_data and update_data['sku'] != db_item.sku:
            existing = db.query(ItemModel).filter(ItemModel.sku == update_data['sku']).first()
            if existing:
                raise HTTPException(status_code=400, detail="SKU đã tồn tại")

        old_image_url = db_item.image_url
        for key, value in update_data.items():
            setattr(db_item, key, value)
        db_item.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
        db.flush()

    if "image_url" in update_data and old_image_url != db_item.image_url:
        _safe_unlink_item_image(db, old_image_url)
    return item_model_to_schema(db_item)


@app.delete("/items/{item_id}", status_code=204)
def delete_item(
    item_id: int, 
    db: Session = Depends(get_db),
    current_user: AuthUserModel = Depends(require_manager_passkey)
):
    with immediate_transaction(db):
        db_item = db.query(ItemModel).filter(ItemModel.id == item_id).first()
        if not db_item:
            raise HTTPException(status_code=404, detail="Không tìm thấy hàng hoá")

        has_tx = db.query(StockTransactionModel).filter(StockTransactionModel.item_id == item_id).first()
        if has_tx:
            raise HTTPException(status_code=409, detail="Không thể xóa hàng hoá đã có lịch sử giao dịch")

        old_image_url = db_item.image_url
        db.delete(db_item)
        db.flush()
    if old_image_url:
        _safe_unlink_item_image(db, old_image_url)
    return None


@app.get("/items/alerts", response_model=List[schemas.ItemAlert])
def get_items_alerts(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    """Lấy danh sách cảnh báo tồn kho"""
    items = db.query(ItemModel).all()
    alerts = []
    
    for item in items:
        current_stock = item.quantity or 0
        min_stock = int(item.min_stock) if item.min_stock is not None else 10
        max_stock = max(min_stock * 10, 100)

        if min_stock == 0:
            if current_stock < 0:
                status = "critical"
            elif current_stock > max_stock:
                status = "overstock"
            else:
                continue
        elif current_stock <= 0 or current_stock < min_stock * 0.2:
            status = "critical"
        elif current_stock < min_stock * 0.5:
            status = "warning"
        elif current_stock < min_stock:
            status = "low"
        elif current_stock > max_stock:
            status = "overstock"
        else:
            continue
        
        alert = schemas.ItemAlert(
            id=str(item.id),
            name=item.name,
            sku=item.sku,
            currentStock=current_stock,
            minStock=min_stock,
            maxStock=max_stock,
            category=item.category,
            lastUpdate=item.updated_at.isoformat() if item.updated_at else item.created_at.isoformat(),
            status=status
        )
        alerts.append(alert)
    
    return alerts


@app.get("/items/top-items", response_model=List[schemas.TopItem])
def get_top_items(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    items = db.query(ItemModel).order_by(ItemModel.quantity.desc()).limit(10).all()
    return [schemas.TopItem(name=item.name, value=item.quantity or 0) for item in items]


@app.get("/items/monthly-trend", response_model=List[schemas.MonthlyTrend])
def get_monthly_trend(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    from datetime import timedelta
    month_names = ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12"]
    twelve_months_ago = datetime.now(timezone.utc) - timedelta(days=365)

    records = db.query(StockInRecordModel).filter(
        or_(
            StockInRecordModel.status.is_(None),
            StockInRecordModel.status != RecordStatus.CANCELLED.value,
        )
    ).all()

    monthly_data = {month: 0 for month in month_names}
    for rec in records:
        dt = None
        if rec.date:
            try:
                dt = datetime.fromisoformat(str(rec.date).strip().replace("Z", "+00:00"))
            except ValueError:
                dt = None
        if dt is None and rec.created_at is not None:
            dt = rec.created_at
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            else:
                dt = dt.astimezone(timezone.utc)
            if dt >= twelve_months_ago:
                month_key = dt.month - 1
                if 0 <= month_key < 12:
                    monthly_data[month_names[month_key]] += int(rec.total_quantity or 0)

    return [schemas.MonthlyTrend(month=month, value=monthly_data[month]) for month in month_names]


@app.get("/items/category-distribution", response_model=List[schemas.CategoryDistribution])
def get_category_distribution(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    items = db.query(ItemModel).all()
    category_data = {}
    colors = ["#00BCD4", "#4CAF50", "#FF9800", "#F44336", "#9C27B0", "#2196F3", "#FFC107", "#795548", "#607D8B", "#E91E63"]
    
    for item in items:
        category = item.category or "Khác"
        if category not in category_data:
            category_data[category] = 0
        category_data[category] += item.quantity or 0
    
    result = []
    for idx, (category, total_qty) in enumerate(sorted(category_data.items(), key=lambda x: x[1], reverse=True)):
        result.append(schemas.CategoryDistribution(
            name=category, value=total_qty, color=colors[idx % len(colors)]
        ))
    return result


# -------------------------------------------------
# GLOBAL SEARCH
# -------------------------------------------------


@app.get("/search/global", response_model=schemas.GlobalSearchResponse)
def search_global(
    q: str = Query(..., min_length=1, description="Từ khóa tìm kiếm toàn hệ thống"),
    limit: int = Query(5, ge=1, le=50, description="Số kết quả tối đa mỗi danh mục"),
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth),
):
    results = global_search(db, q, limit)
    return schemas.GlobalSearchResponse(**results)


# -------------------------------------------------
# STOCK TRANSACTIONS
# -------------------------------------------------

@app.get("/stock/transactions", response_model=List[schemas.StockTransaction])
def get_transactions(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    transactions = db.query(StockTransactionModel).order_by(StockTransactionModel.timestamp.desc()).all()
    return [stock_transaction_model_to_schema(t) for t in transactions]


@app.post("/stock/transactions", response_model=schemas.StockTransaction)
async def create_transaction(
    tx: schemas.StockTransactionCreate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_admin)
):
    if tx.voucher_id is not None and str(tx.voucher_id).strip() != "":
        raise HTTPException(status_code=400, detail="Không được gán voucher_id thủ công cho giao dịch điều chỉnh")

    warehouse_code = tx.warehouse_code.strip() if (tx.warehouse_code and tx.warehouse_code.strip()) else None

    with immediate_transaction(db):
        if warehouse_code:
            ensure_warehouse_exists(db, warehouse_code)

        db_item = db.query(ItemModel).filter(ItemModel.id == tx.item_id).first()
        if not db_item:
            raise HTTPException(status_code=404, detail="Không tìm thấy hàng hoá")

        current_qty = db_item.quantity or 0
        if tx.type == TransactionType.IN.value:
            new_qty = current_qty + tx.quantity
        elif tx.type == TransactionType.OUT.value:
            available = (
                available_stock_in_warehouse(db, db_item.id, warehouse_code, q_global=current_qty)
                if warehouse_code
                else current_qty
            )
            if available < tx.quantity:
                raise HTTPException(status_code=400, detail="Không đủ tồn kho để xuất")
            new_qty = current_qty - tx.quantity
        else:
            raise HTTPException(status_code=400, detail="Loại giao dịch phải là 'in' hoặc 'out'")

        now = datetime.now(timezone.utc).replace(tzinfo=None)
        db_item.quantity = new_qty
        db_item.updated_at = now

        db_tx = StockTransactionModel(
            type=tx.type,
            item_id=tx.item_id,
            quantity=tx.quantity,
            note=tx.note,
            timestamp=now,
            warehouse_code=warehouse_code,
            voucher_id=None,
            actor_user_id=current_user.get("id") if current_user else None,
        )
        db.add(db_tx)
        db.flush()
        tx_id = int(db_tx.id)
        item_id = int(db_tx.item_id)
        result = stock_transaction_model_to_schema(db_tx)

    await manager.broadcast_system_event(
        "inventory:updated",
        {"type": "stock_transaction", "transaction_id": tx_id, "item_id": item_id},
    )
    return result


# -------------------------------------------------
# DASHBOARD
# -------------------------------------------------

@app.get("/dashboard/stats", response_model=schemas.DashboardStats)
def get_dashboard_stats(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    items = db.query(ItemModel).all()
    total_items = len(items)
    low_stock_count = sum(
        1 for i in items if (i.quantity or 0) < (int(i.min_stock) if i.min_stock is not None else 10)
    )
    total_value = sum((i.quantity or 0) * i.price for i in items)
    
    recent_transactions = db.query(StockTransactionModel).order_by(
        StockTransactionModel.timestamp.desc()
    ).limit(10).all()
    
    return schemas.DashboardStats(
        total_items=total_items,
        low_stock_count=low_stock_count,
        total_value=total_value,
        recent_transactions=[stock_transaction_model_to_schema(t) for t in recent_transactions],
    )


# -------------------------------------------------
# AI CHAT
# -------------------------------------------------

_AI_RATE_LOCK = threading.Lock()
_AI_RATE_BUCKETS: Dict[str, List[float]] = defaultdict(list)
AI_RATE_LIMIT_MAX = 10
AI_RATE_LIMIT_WINDOW_S = 60
AI_PROMPT_MAX_LEN = 8000
AI_SYSTEM_MAX_LEN = 2000


def _invoke_ai_reply(req: schemas.AIChatRequest, current_user: dict) -> str:
    now = time.monotonic()
    key = str(current_user["id"])
    with _AI_RATE_LOCK:
        bucket = [ts for ts in _AI_RATE_BUCKETS[key] if now - ts < AI_RATE_LIMIT_WINDOW_S]
        if len(bucket) >= AI_RATE_LIMIT_MAX:
            retry_after = max(1, int(AI_RATE_LIMIT_WINDOW_S - (now - bucket[0])) + 1)
            _AI_RATE_BUCKETS[key] = bucket
            raise HTTPException(
                status_code=429,
                detail="Quá nhiều yêu cầu AI, vui lòng thử lại sau",
                headers={"Retry-After": str(retry_after)},
            )
        bucket.append(now)
        _AI_RATE_BUCKETS[key] = bucket

    prompt = (req.prompt or "").strip()
    if not prompt or len(prompt) > AI_PROMPT_MAX_LEN:
        raise HTTPException(
            status_code=400,
            detail=f"Prompt phải từ 1 đến {AI_PROMPT_MAX_LEN} ký tự",
        )
    if req.system_instruction is not None and len(req.system_instruction) > AI_SYSTEM_MAX_LEN:
        raise HTTPException(
            status_code=400,
            detail=f"system_instruction không được vượt quá {AI_SYSTEM_MAX_LEN} ký tự",
        )

    if not gemini_ready():
        raise HTTPException(status_code=501, detail="Gemini API chưa được cấu hình")
    try:
        return generate_reply(prompt, req.system_instruction)
    except QuotaExceededError as e:
        headers = {}
        if e.retry_after:
            headers["Retry-After"] = str(int(e.retry_after))
        raise HTTPException(status_code=429, detail=str(e), headers=headers)
    except Exception as e:
        debug_mode = os.getenv("APP_DEBUG", "false").lower() == "true"
        raise HTTPException(
            status_code=500,
            detail=f"Gemini error: {e}" if debug_mode else "Gemini service error",
        )


@app.post("/ai/chat", response_model=schemas.AIChatResponse)
def ai_chat(req: schemas.AIChatRequest, current_user: dict = Depends(require_auth)):
    reply = _invoke_ai_reply(req, current_user)
    return schemas.AIChatResponse(reply=reply, model=MODEL_NAME)


@app.post(
    "/ai/chat-md",
    response_class=PlainTextResponse,
    responses={200: {"content": {"text/markdown": {}}}},
)
def ai_chat_markdown(req: schemas.AIChatRequest, current_user: dict = Depends(require_auth)):
    reply = _invoke_ai_reply(req, current_user)
    return PlainTextResponse(reply, media_type="text/markdown")


# -------------------------------------------------
# STOCK IN
# -------------------------------------------------

def _apply_date_to_filter(query, column, date_to: Optional[str]):
    if not date_to:
        return query
    trimmed = date_to.strip()
    if re.match(r"^\d{4}-\d{2}-\d{2}$", trimmed):
        try:
            dt = datetime.fromisoformat(trimmed)
            next_day = (dt + timedelta(days=1)).strftime("%Y-%m-%d")
            return query.filter(column < next_day)
        except ValueError:
            pass
    return query.filter(column <= trimmed)


@app.get("/stock/in", response_model=schemas.PaginatedStockInRecords | List[schemas.StockInRecord])
def get_stock_in_records(
    q: Optional[str] = Query(None, description="Tìm theo mã phiếu / ghi chú / nhà cung cấp"),
    warehouse_code: Optional[str] = Query(None),
    supplier: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    include_cancelled: bool = Query(False, description="Bao gồm phiếu đã hủy"),
    page: Optional[int] = Query(None, ge=1),
    page_size: Optional[int] = Query(None, ge=1, le=200),
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth),
):
    query = db.query(StockInRecordModel)
    if not include_cancelled:
        query = query.filter(
            or_(
                StockInRecordModel.status.is_(None),
                StockInRecordModel.status != RecordStatus.CANCELLED.value,
            )
        )
    if q:
        query = query.filter(
            or_(
                unicode_ilike(StockInRecordModel.id, q),
                unicode_ilike(StockInRecordModel.note, q),
                unicode_ilike(StockInRecordModel.supplier, q),
            )
        )
    if warehouse_code:
        query = query.filter(StockInRecordModel.warehouse_code == warehouse_code)
    if supplier:
        query = query.filter(StockInRecordModel.supplier == supplier)
    if date_from:
        query = query.filter(StockInRecordModel.date >= date_from)
    if date_to:
        query = _apply_date_to_filter(query, StockInRecordModel.date, date_to)

    query = query.order_by(StockInRecordModel.created_at.desc())
    records, total, page_val, page_size_val, paginated = paginate_query(query, page, page_size)
    result = [stock_in_record_model_to_schema(r) for r in records]
    if paginated:
        return {
            "data": result,
            "page": page_val,
            "page_size": page_size_val,
            "total": total,
        }
    return result


@app.get("/stock/in/{record_id}", response_model=schemas.StockInRecord)
def get_stock_in_record(record_id: str, db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    record = db.query(StockInRecordModel).filter(StockInRecordModel.id == record_id).first()
    if not record:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiếu nhập kho")
    return stock_in_record_model_to_schema(record)


@app.post("/stock/in", response_model=schemas.StockInRecord, status_code=201)
async def create_stock_in(
    data: schemas.StockInBatchCreate, 
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth)
):
    max_retries = 5
    for attempt in range(max_retries):
        try:
            db_record = await create_stock_in_record(db, data, None, current_user)
            return stock_in_record_model_to_schema(db_record)
        except (IntegrityError, OperationalError):
            db.rollback()
            if attempt == max_retries - 1:
                raise HTTPException(
                    status_code=409,
                    detail=f"Không thể tạo phiếu nhập sau {max_retries} lần thử. Vui lòng thử lại."
                )
            await asyncio.sleep((attempt + 1) * 0.1)
            continue
        except Exception:
            raise


@app.delete("/stock/in/{record_id}", response_model=schemas.StockInRecord)
async def delete_stock_in(
    record_id: str, 
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_manager_passkey)
):
    # Requires passkey - any authenticated user with passkey can delete
    record = db.query(StockInRecordModel).filter(StockInRecordModel.id == record_id).first()
    if not record:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiếu nhập kho")

    cancelled = await cancel_stock_in_record(db, record, current_user.get("id") if current_user else None)
    return stock_in_record_model_to_schema(cancelled)


# -------------------------------------------------
# STOCK OUT
# -------------------------------------------------

@app.get("/stock/out", response_model=schemas.PaginatedStockOutRecords | List[schemas.StockOutRecord])
def get_stock_out_records(
    q: Optional[str] = Query(None, description="Tìm theo mã phiếu / ghi chú / người nhận"),
    warehouse_code: Optional[str] = Query(None),
    recipient: Optional[str] = Query(None),
    purpose: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    include_cancelled: bool = Query(False),
    page: Optional[int] = Query(None, ge=1),
    page_size: Optional[int] = Query(None, ge=1, le=200),
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth),
):
    query = db.query(StockOutRecordModel)
    if not include_cancelled:
        query = query.filter(
            or_(
                StockOutRecordModel.status.is_(None),
                StockOutRecordModel.status != RecordStatus.CANCELLED.value,
            )
        )
    if q:
        query = query.filter(
            or_(
                unicode_ilike(StockOutRecordModel.id, q),
                unicode_ilike(StockOutRecordModel.note, q),
                unicode_ilike(StockOutRecordModel.recipient, q),
            )
        )
    if warehouse_code:
        query = query.filter(StockOutRecordModel.warehouse_code == warehouse_code)
    if recipient:
        query = query.filter(StockOutRecordModel.recipient == recipient)
    if purpose:
        query = query.filter(StockOutRecordModel.purpose == purpose)
    if date_from:
        query = query.filter(StockOutRecordModel.date >= date_from)
    if date_to:
        query = _apply_date_to_filter(query, StockOutRecordModel.date, date_to)

    query = query.order_by(StockOutRecordModel.created_at.desc())
    records, total, page_val, page_size_val, paginated = paginate_query(query, page, page_size)
    result = [stock_out_record_model_to_schema(r) for r in records]
    if paginated:
        return {
            "data": result,
            "page": page_val,
            "page_size": page_size_val,
            "total": total,
        }
    return result


@app.get("/stock/out/{record_id}", response_model=schemas.StockOutRecord)
def get_stock_out_record(record_id: str, db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    record = db.query(StockOutRecordModel).filter(StockOutRecordModel.id == record_id).first()
    if not record:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiếu xuất kho")
    return stock_out_record_model_to_schema(record)


@app.post("/stock/out", response_model=schemas.StockOutRecord, status_code=201)
async def create_stock_out(
    data: schemas.StockOutBatchCreate, 
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth)
):
    max_retries = 5
    for attempt in range(max_retries):
        try:
            db_record = await create_stock_out_record(db, data, None, current_user)
            return stock_out_record_model_to_schema(db_record)
        except (IntegrityError, OperationalError):
            db.rollback()
            if attempt == max_retries - 1:
                raise HTTPException(
                    status_code=409,
                    detail=f"Không thể tạo phiếu xuất sau {max_retries} lần thử. Vui lòng thử lại."
                )
            await asyncio.sleep((attempt + 1) * 0.1)
            continue
        except Exception:
            raise


@app.delete("/stock/out/{record_id}", response_model=schemas.StockOutRecord)
async def delete_stock_out(
    record_id: str, 
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_manager_passkey)
):
    # Requires passkey - any authenticated user with passkey can delete
    record = db.query(StockOutRecordModel).filter(StockOutRecordModel.id == record_id).first()
    if not record:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiếu xuất kho")

    cancelled = await cancel_stock_out_record(db, record, current_user.get("id") if current_user else None)
    return stock_out_record_model_to_schema(cancelled)


# -------------------------------------------------
# EXPORT
# -------------------------------------------------

@app.post("/export/excel")
def export_voucher_excel(data: VoucherExportRequest, current_user: dict = Depends(require_auth)):
    if data.voucher_type not in ("PN", "PX"):
        raise HTTPException(status_code=400, detail="voucher_type phải là 'PN' hoặc 'PX'")
    if len(data.items) > 18:
        raise HTTPException(status_code=400, detail="Template chỉ hỗ trợ tối đa 18 dòng hàng hóa")
    try:
        buffer, filename = export_to_excel(data)
        safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", filename) or "export.xlsx"
        return StreamingResponse(
            buffer,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={
                "Content-Disposition": f'attachment; filename="{safe_name}"',
                "Access-Control-Expose-Headers": "Content-Disposition",
                "X-Content-Type-Options": "nosniff",
            }
        )
    except HTTPException:
        raise
    except Exception as e:
        debug_mode = os.getenv("APP_DEBUG", "false").lower() == "true"
        raise HTTPException(
            status_code=500,
            detail=f"Export Excel error: {str(e)}" if debug_mode else "Export Excel error",
        )


@app.post("/export/pdf")
def export_voucher_pdf(
    data: VoucherExportRequest,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth),
):
    if data.voucher_type not in ("PN", "PX"):
        raise HTTPException(status_code=400, detail="voucher_type phải là 'PN' hoặc 'PX'")
    if len(data.items) > 18:
        raise HTTPException(status_code=400, detail="Template chỉ hỗ trợ tối đa 18 dòng hàng hóa")
    try:
        buffer, filename = export_to_pdf(data, db=db)
        safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", filename) or "export.pdf"
        return StreamingResponse(
            buffer,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f'attachment; filename="{safe_name}"',
                "Access-Control-Expose-Headers": "Content-Disposition",
                "X-Content-Type-Options": "nosniff",
            }
        )
    except HTTPException:
        raise
    except Exception as e:
        debug_mode = os.getenv("APP_DEBUG", "false").lower() == "true"
        raise HTTPException(
            status_code=500,
            detail=f"Export PDF error: {str(e)}" if debug_mode else "Export PDF error",
        )


# -------------------------------------------------
# COMPANY INFO
# -------------------------------------------------

LOGO_FORMAT_EXT = {
    "png": "png",
    "jpeg": "jpg",
    "webp": "webp",
}


@app.post("/company/upload-logo")
async def upload_company_logo(file: UploadFile = File(...), current_user: dict = Depends(require_admin)):
    try:
        MAX_SIZE = 10 * 1024 * 1024
        contents = await file.read(MAX_SIZE + 1)

        if len(contents) > MAX_SIZE:
            raise HTTPException(status_code=413, detail="Kích thước file vượt quá 10MB")
        if len(contents) == 0:
            raise HTTPException(status_code=400, detail="File rỗng")

        try:
            image = Image.open(io.BytesIO(contents))
            width, height = image.size
            if (
                width <= 0
                or height <= 0
                or width > MAX_ITEM_IMAGE_DIM
                or height > MAX_ITEM_IMAGE_DIM
                or (width * height) > MAX_ITEM_IMAGE_PIXELS
            ):
                raise HTTPException(status_code=400, detail="Kích thước ảnh vượt giới hạn cho phép")
            if width != height:
                raise HTTPException(status_code=400, detail=f"Ảnh phải vuông (1:1). Hiện tại: {width}x{height}")
            img_format = (image.format or "").lower()
            file_ext = LOGO_FORMAT_EXT.get(img_format)
            if not file_ext:
                raise HTTPException(status_code=400, detail="Chỉ hỗ trợ PNG, JPG, JPEG, WEBP")
            image.load()
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=400, detail="File không phải ảnh hợp lệ")

        new_filename = f"{uuid.uuid4()}.{file_ext}"
        file_path = LOGO_DIR / new_filename

        with open(file_path, "wb") as f:
            f.write(contents)

        return {
            "logo_url": f"/uploads/logos/{new_filename}",
            "filename": new_filename,
            "size": len(contents),
            "dimensions": f"{width}x{height}"
        }
    except HTTPException:
        raise
    except Exception as e:
        debug_mode = os.getenv("APP_DEBUG", "false").lower() == "true"
        raise HTTPException(
            status_code=500,
            detail=f"Lỗi upload logo: {str(e)}" if debug_mode else "Lỗi upload logo",
        )


@app.get("/company", response_model=schemas.CompanyInfo | None)
def get_company_info(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    company = db.query(CompanyInfoModel).first()
    if not company:
        return None
    return company_info_model_to_schema(company)


@app.post("/company", response_model=schemas.CompanyInfo)
def create_or_update_company_info(
    data: schemas.CompanyInfoCreate, 
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_admin)
):
    with immediate_transaction(db):
        company = db.query(CompanyInfoModel).first()
        if company is None:
            company = CompanyInfoModel(**data.model_dump())
            db.add(company)
        else:
            for key, value in data.model_dump(exclude_unset=True).items():
                setattr(company, key, value)
            company.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
        db.flush()
    return company_info_model_to_schema(company)


@app.put("/company", response_model=schemas.CompanyInfo)
def update_company_info(
    data: schemas.CompanyInfoUpdate, 
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_admin)
):
    with immediate_transaction(db):
        company = db.query(CompanyInfoModel).first()
        if company is None:
            raise HTTPException(status_code=404, detail="Chưa có thông tin công ty")
        for key, value in data.model_dump(exclude_unset=True).items():
            if value is not None:
                setattr(company, key, value)
        company.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
        db.flush()
    return company_info_model_to_schema(company)


# -------------------------------------------------
# WAREHOUSES
# -------------------------------------------------

@app.get("/warehouses", response_model=List[schemas.Warehouse])
def get_warehouses(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    warehouses = db.query(WarehouseModel).all()
    active_warehouse = db.query(WarehouseModel).filter(WarehouseModel.is_active == True).first()
    active_id = active_warehouse.id if active_warehouse else None
    
    result = []
    for wh in warehouses:
        schema = warehouse_model_to_schema(wh)
        schema.is_active = (wh.id == active_id)
        result.append(schema)
    return result


@app.get("/warehouses/active", response_model=schemas.Warehouse | None)
def get_active_warehouse(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    active_warehouse = db.query(WarehouseModel).filter(WarehouseModel.is_active == True).first()
    if not active_warehouse:
        return None
    return warehouse_model_to_schema(active_warehouse)


@app.post("/warehouses", response_model=schemas.Warehouse)
def create_warehouse(
    data: schemas.WarehouseCreate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_admin)
):
    trimmed_name = (data.name or "").strip()
    trimmed_code = (data.code or "").strip()
    if not trimmed_name:
        raise HTTPException(status_code=400, detail="Tên kho không được để trống")
    if not trimmed_code:
        raise HTTPException(status_code=400, detail="Mã kho không được để trống")

    payload = warehouse_schema_to_dict(data)
    payload["name"] = trimmed_name
    payload["code"] = trimmed_code

    with immediate_transaction(db):
        existing = db.query(WarehouseModel).filter(WarehouseModel.code == trimmed_code).first()
        if existing:
            raise HTTPException(status_code=400, detail=f"Mã kho '{trimmed_code}' đã tồn tại")

        db_warehouse = WarehouseModel(**payload)

        active_count = db.query(WarehouseModel).filter(WarehouseModel.is_active == True).count()
        if active_count == 0:
            db_warehouse.is_active = True

        db.add(db_warehouse)
        db.flush()
    return warehouse_model_to_schema(db_warehouse)


@app.put("/warehouses/{warehouse_id}", response_model=schemas.Warehouse)
def update_warehouse(
    warehouse_id: int,
    data: schemas.WarehouseUpdate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_manager_passkey)
):
    update_data = data.model_dump(exclude_unset=True)
    if "name" in update_data:
        raw_name = update_data["name"]
        if raw_name is None or not str(raw_name).strip():
            raise HTTPException(status_code=400, detail="Tên kho không được để trống")
        update_data["name"] = str(raw_name).strip()
    if "code" in update_data:
        raw_code = update_data["code"]
        if raw_code is None or not str(raw_code).strip():
            raise HTTPException(status_code=400, detail="Mã kho không được để trống")
        update_data["code"] = str(raw_code).strip()

    with immediate_transaction(db):
        db_warehouse = db.query(WarehouseModel).filter(WarehouseModel.id == warehouse_id).first()
        if not db_warehouse:
            raise HTTPException(status_code=404, detail="Không tìm thấy kho")

        old_code = db_warehouse.code
        new_code = update_data.get("code")
        if new_code is not None and new_code != old_code:
            existing = db.query(WarehouseModel).filter(
                WarehouseModel.code == new_code,
                WarehouseModel.id != warehouse_id
            ).first()
            if existing:
                raise HTTPException(status_code=400, detail=f"Mã kho '{new_code}' đã tồn tại")

        if 'managers' in update_data and update_data['managers'] is not None:
            update_data['managers'] = [m if isinstance(m, dict) else m.model_dump() for m in update_data['managers']]

        for key, value in update_data.items():
            if value is not None:
                setattr(db_warehouse, key, value)

        if new_code is not None and new_code != old_code:
            db.query(StockInRecordModel).filter(StockInRecordModel.warehouse_code == old_code).update(
                {StockInRecordModel.warehouse_code: new_code},
                synchronize_session=False,
            )
            db.query(StockOutRecordModel).filter(StockOutRecordModel.warehouse_code == old_code).update(
                {StockOutRecordModel.warehouse_code: new_code},
                synchronize_session=False,
            )
            db.query(StockTransactionModel).filter(StockTransactionModel.warehouse_code == old_code).update(
                {StockTransactionModel.warehouse_code: new_code},
                synchronize_session=False,
            )

        db_warehouse.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
        db.flush()
    return warehouse_model_to_schema(db_warehouse)


@app.delete("/warehouses/{warehouse_id}")
def delete_warehouse(
    warehouse_id: int,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_admin_passkey)
):
    with immediate_transaction(db):
        db_warehouse = db.query(WarehouseModel).filter(WarehouseModel.id == warehouse_id).first()
        if not db_warehouse:
            raise HTTPException(status_code=404, detail="Không tìm thấy kho")

        wh_code = db_warehouse.code
        has_refs = (
            db.query(StockInRecordModel).filter(StockInRecordModel.warehouse_code == wh_code).first()
            or db.query(StockOutRecordModel).filter(StockOutRecordModel.warehouse_code == wh_code).first()
            or db.query(StockTransactionModel).filter(StockTransactionModel.warehouse_code == wh_code).first()
        )
        if has_refs:
            raise HTTPException(
                status_code=409,
                detail=f"Không thể xóa kho '{wh_code}' vì vẫn còn phiếu hoặc giao dịch liên quan",
            )

        was_active = db_warehouse.is_active
        db.delete(db_warehouse)
        db.flush()

        if was_active:
            first_warehouse = db.query(WarehouseModel).first()
            if first_warehouse:
                first_warehouse.is_active = True
        db.flush()

    return {"message": "Đã xóa kho"}


@app.put("/warehouses/{warehouse_id}/set-active")
def set_active_warehouse(
    warehouse_id: int,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_manager)
):
    with immediate_transaction(db):
        db_warehouse = db.query(WarehouseModel).filter(WarehouseModel.id == warehouse_id).first()
        if not db_warehouse:
            raise HTTPException(status_code=404, detail="Không tìm thấy kho")

        db.query(WarehouseModel).update({WarehouseModel.is_active: False})
        db_warehouse.is_active = True
        db.flush()

    return {"message": "Đã đổi kho active", "warehouse_id": warehouse_id}


@app.get("/warehouses/{warehouse_id}/inventory", response_model=schemas.WarehouseInventoryStats)
def get_warehouse_inventory(
    warehouse_id: int,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth),
):
    warehouse = db.query(WarehouseModel).filter(WarehouseModel.id == warehouse_id).first()
    if not warehouse:
        raise HTTPException(status_code=404, detail="Không tìm thấy kho")

    warehouse_code = warehouse.code

    stock_in_records = db.query(StockInRecordModel).filter(
        StockInRecordModel.warehouse_code == warehouse_code,
        or_(
            StockInRecordModel.status.is_(None),
            StockInRecordModel.status != RecordStatus.CANCELLED.value,
        ),
    ).all()
    stock_out_records = db.query(StockOutRecordModel).filter(
        StockOutRecordModel.warehouse_code == warehouse_code,
        or_(
            StockOutRecordModel.status.is_(None),
            StockOutRecordModel.status != RecordStatus.CANCELLED.value,
        ),
    ).all()
    manual_txs = (
        db.query(StockTransactionModel)
        .filter(
            StockTransactionModel.warehouse_code == warehouse_code,
            StockTransactionModel.voucher_id.is_(None),
        )
        .order_by(StockTransactionModel.id.asc())
        .all()
    )

    all_items = db.query(ItemModel).all()
    items_by_id: Dict[int, ItemModel] = {int(it.id): it for it in all_items}

    def _resolve_min(item_id_int: int) -> int:
        row = items_by_id.get(item_id_int)
        return int(row.min_stock) if (row is not None and row.min_stock is not None) else 10

    item_stats: Dict[str, schemas.WarehouseItemStatus] = {}

    for db_record in stock_in_records:
        record = stock_in_record_model_to_schema(db_record)
        for item in record.items:
            key = str(item.item_id)
            if key not in item_stats:
                item_stats[key] = schemas.WarehouseItemStatus(
                    item_id=key,
                    item_code=item.item_code,
                    item_name=item.item_name,
                    unit=item.unit,
                    total_in=0,
                    total_out=0,
                    current_stock=0,
                    available_stock=0,
                    damaged=0,
                    missing=0,
                    min_stock=_resolve_min(int(key)) if key.isdigit() else 10,
                    status="normal",
                )
            item_stats[key].total_in += item.quantity

    for db_record in stock_out_records:
        record = stock_out_record_model_to_schema(db_record)
        for item in record.items:
            key = str(item.item_id)
            if key not in item_stats:
                item_stats[key] = schemas.WarehouseItemStatus(
                    item_id=key,
                    item_code=item.item_code,
                    item_name=item.item_name,
                    unit=item.unit,
                    total_in=0,
                    total_out=0,
                    current_stock=0,
                    available_stock=0,
                    damaged=0,
                    missing=0,
                    min_stock=_resolve_min(int(key)) if key.isdigit() else 10,
                    status="normal",
                )
            item_stats[key].total_out += item.quantity

    for tx in manual_txs:
        item_id_int = int(tx.item_id)
        key = str(item_id_int)
        if key not in item_stats:
            row = items_by_id.get(item_id_int)
            item_stats[key] = schemas.WarehouseItemStatus(
                item_id=key,
                item_code=str(row.sku) if row else key,
                item_name=str(row.name) if row else key,
                unit=str(row.unit) if row else "",
                total_in=0,
                total_out=0,
                current_stock=0,
                available_stock=0,
                damaged=0,
                missing=0,
                min_stock=_resolve_min(item_id_int),
                status="normal",
            )
        if tx.type == TransactionType.IN.value:
            item_stats[key].total_in += int(tx.quantity or 0)
        elif tx.type == TransactionType.OUT.value:
            item_stats[key].total_out += int(tx.quantity or 0)

    all_wh_codes = all_allocated_warehouse_codes(db)
    lines_by_warehouse: Dict[str, Dict[str, List[tuple]]] = {}
    manual_net = manual_net_by_warehouse(db)
    available_by_item: Dict[str, int] = {}

    for item_id_int, item_row in items_by_id.items():
        q_global = int(item_row.quantity or 0)
        key = str(item_id_int)
        if q_global > 0 or key in item_stats:
            available_by_item[key] = available_stock_in_warehouse(
                db,
                item_id_int,
                warehouse_code,
                q_global=q_global,
                current_layers=None,
                lines_by_warehouse=lines_by_warehouse,
                manual_net=manual_net,
                all_wh_codes=all_wh_codes,
            )

    items_list = []
    total_quantity = 0
    items_in_stock = 0
    items_low_stock = 0
    items_out_of_stock = 0
    items_damaged = 0
    items_missing = 0
    total_damaged = 0
    total_missing = 0

    for key, item_stat in item_stats.items():
        item_stat.current_stock = max(0, item_stat.total_in - item_stat.total_out)
        item_stat.available_stock = available_by_item.get(key, 0)

        if item_stat.current_stock < item_stat.min_stock:
            item_stat.missing = item_stat.min_stock - item_stat.current_stock
            total_missing += item_stat.missing
            items_missing += 1

        if item_stat.current_stock <= 0:
            item_stat.status = "out_of_stock"
            items_out_of_stock += 1
        elif item_stat.current_stock < item_stat.min_stock:
            item_stat.status = "low_stock"
            items_low_stock += 1
        else:
            item_stat.status = "normal"
            items_in_stock += 1

        total_quantity += item_stat.current_stock
        items_list.append(item_stat)

    return schemas.WarehouseInventoryStats(
        warehouse_id=warehouse_id,
        warehouse_code=warehouse.code,
        warehouse_name=warehouse.name,
        total_items=len(items_list),
        total_quantity=total_quantity,
        items_in_stock=items_in_stock,
        items_low_stock=items_low_stock,
        items_out_of_stock=items_out_of_stock,
        items_damaged=items_damaged,
        items_missing=items_missing,
        total_damaged=total_damaged,
        total_missing=total_missing,
        items=items_list,
        available_by_item=available_by_item,
    )


# -------------------------------------------------
# REPORTS & ANALYTICS
# -------------------------------------------------

@app.get("/reports/inventory-by-category")
def get_inventory_by_category(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    items = db.query(ItemModel).all()
    category_stats: Dict[str, float] = {}
    category_colors = ["#00BCD4", "#4CAF50", "#FF9800", "#9C27B0", "#F44336", "#2196F3", "#FFC107", "#795548", "#607D8B", "#E91E63"]
    
    for item in items:
        category = item.category or "Khác"
        value = (item.quantity or 0) * item.price
        if category not in category_stats:
            category_stats[category] = 0
        category_stats[category] += value
    
    result = []
    for idx, (category, value) in enumerate(category_stats.items()):
        result.append({
            "category": category,
            "value": round(value, 2),
            "color": category_colors[idx % len(category_colors)]
        })
    return sorted(result, key=lambda x: x["value"], reverse=True)


@app.get("/reports/monthly-trend")
def get_monthly_trend_report(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    db_stock_in_records = db.query(StockInRecordModel).filter(
        or_(
            StockInRecordModel.status.is_(None),
            StockInRecordModel.status != RecordStatus.CANCELLED.value,
        )
    ).all()
    db_stock_out_records = db.query(StockOutRecordModel).filter(
        or_(
            StockOutRecordModel.status.is_(None),
            StockOutRecordModel.status != RecordStatus.CANCELLED.value,
        )
    ).all()
    
    monthly_data: Dict[str, Dict[str, int]] = {}
    
    for db_record in db_stock_in_records:
        try:
            date_obj = datetime.fromisoformat(db_record.date.replace('Z', '+00:00'))
            month_key = date_obj.strftime("%Y-%m")
            if month_key not in monthly_data:
                monthly_data[month_key] = {"import": 0, "export": 0}
            monthly_data[month_key]["import"] += db_record.total_quantity or 0
        except Exception:
            pass
    
    for db_record in db_stock_out_records:
        try:
            date_obj = datetime.fromisoformat(db_record.date.replace('Z', '+00:00'))
            month_key = date_obj.strftime("%Y-%m")
            if month_key not in monthly_data:
                monthly_data[month_key] = {"import": 0, "export": 0}
            monthly_data[month_key]["export"] += db_record.total_quantity or 0
        except Exception:
            pass
    
    result = []
    month_names = ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12"]
    
    for month_key in sorted(monthly_data.keys()):
        year, month = month_key.split("-")
        month_num = int(month)
        result.append({
            "month": f"{month_names[month_num - 1]} {year}",
            "import": monthly_data[month_key]["import"],
            "export": monthly_data[month_key]["export"]
        })
    
    return result[-12:]


@app.get("/reports/low-stock-items")
def get_low_stock_items(db: Session = Depends(get_db), current_user: dict = Depends(require_auth)):
    items = db.query(ItemModel).all()
    result = []
    for item in items:
        quantity = item.quantity or 0
        min_stock = int(item.min_stock) if item.min_stock is not None else 10
        if quantity < min_stock:
            item_status = "danger" if quantity <= 0 else "warning"
            result.append({
                "name": item.name,
                "stock": quantity,
                "min": min_stock,
                "status": item_status
            })
    return sorted(result, key=lambda x: (x["status"] != "danger", x["stock"]))


@app.get("/reports/profit-analysis")
def get_profit_analysis_report(
    warehouse_code: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth),
):
    return profit_analysis(db, warehouse_code=warehouse_code, date_from=date_from, date_to=date_to)


# -------------------------------------------------
# CHAT MESSAGES (Lưu tin nhắn với reactions, reply)
# -------------------------------------------------

from .database import ChatMessageModel, UserPreferencesModel

@app.get("/chat/messages/{conversation_id}", response_model=List[schemas.ChatMessage])
def get_chat_messages(
    conversation_id: str,
    db: Session = Depends(get_db),
    current_user: AuthUserModel = Depends(require_auth)
):
    """
    API: GET /chat/messages/{conversation_id}
    Purpose: Lấy tất cả tin nhắn của một conversation (per-user isolation)
    Request: None
    Response (JSON) [200]: [
        {
            "id": "uuid",
            "conversation_id": "bot_user123",
            "sender": "user",
            "text": "Hello",
            "reply_to": {"id": "msg_id", "text": "...", "sender": "bot"} | null,
            "reactions": ["👍", "❤️"],
            "created_at": "2024-01-01T00:00:00Z",
            "updated_at": "2024-01-01T00:00:00Z"
        }
    ]
    Notes: conversation_id should be "bot_{user_id}" for bot conversations to ensure isolation
    """
    expected_conversation_id = f"bot_{current_user['id']}"
    if conversation_id != expected_conversation_id:
        raise HTTPException(status_code=403, detail="Access denied to this conversation")
    
    messages = db.query(ChatMessageModel).filter(
        ChatMessageModel.conversation_id == conversation_id
    ).order_by(ChatMessageModel.created_at.asc()).all()
    
    return [
        schemas.ChatMessage(
            id=m.id,
            conversation_id=m.conversation_id,
            sender=m.sender,
            text=m.text,
            reply_to=schemas.ReplyInfo(**m.reply_to) if m.reply_to else None,
            reactions=m.reactions or [],
            created_at=m.created_at,
            updated_at=m.updated_at
        )
        for m in messages
    ]


@app.post("/chat/messages", response_model=schemas.ChatMessage, status_code=201)
def create_chat_message(
    message: schemas.ChatMessageCreate,
    db: Session = Depends(get_db),
    current_user: AuthUserModel = Depends(require_auth)
):
    """
    API: POST /chat/messages
    Purpose: Tạo tin nhắn mới (per-user isolation)
    Request (JSON): {
        "id": "uuid",
        "conversation_id": "bot_user123",
        "sender": "user",
        "text": "Hello",
        "reply_to": {"id": "msg_id", "text": "...", "sender": "bot"} | null,
        "reactions": []
    }
    Response (JSON) [201]: ChatMessage object
    Notes: conversation_id must be "bot_{user_id}" for bot conversations to ensure isolation
    Response Errors:
    - 403: { "detail": "Access denied to this conversation" }
    """
    expected_conversation_id = f"bot_{current_user['id']}"
    if message.conversation_id != expected_conversation_id:
        raise HTTPException(status_code=403, detail="Access denied to this conversation")
    
    with immediate_transaction(db):
        existing = db.query(ChatMessageModel).filter(ChatMessageModel.id == message.id).first()
        if existing:
            if existing.conversation_id != expected_conversation_id:
                raise HTTPException(status_code=403, detail="Access denied to this conversation")
            db_message = existing
        else:
            db_message = ChatMessageModel(
                id=message.id,
                conversation_id=message.conversation_id,
                sender=message.sender,
                text=message.text,
                reply_to=message.reply_to.model_dump() if message.reply_to else None,
                reactions=message.reactions or [],
            )
            db.add(db_message)
            db.flush()

    return schemas.ChatMessage(
        id=db_message.id,
        conversation_id=db_message.conversation_id,
        sender=db_message.sender,
        text=db_message.text,
        reply_to=schemas.ReplyInfo(**db_message.reply_to) if db_message.reply_to else None,
        reactions=db_message.reactions or [],
        created_at=db_message.created_at,
        updated_at=db_message.updated_at
    )


@app.put("/chat/messages/{message_id}/reactions", response_model=schemas.ChatMessage)
def update_message_reactions(
    message_id: str,
    update_data: schemas.ChatMessageUpdate,
    db: Session = Depends(get_db),
    current_user: AuthUserModel = Depends(require_auth)
):
    """
    API: PUT /chat/messages/{message_id}/reactions
    Purpose: Cập nhật reactions của tin nhắn (per-user isolation)
    Request (JSON): { "reactions": ["👍", "❤️"] }
    Response (JSON) [200]: ChatMessage object
    Response Errors:
    - 403: { "detail": "Access denied to this conversation" }
    - 404: { "detail": "Không tìm thấy tin nhắn" }
    Notes: Only owner of conversation can update reactions
    """
    expected_conversation_id = f"bot_{current_user['id']}"
    with immediate_transaction(db):
        db_message = db.query(ChatMessageModel).filter(ChatMessageModel.id == message_id).first()
        if not db_message:
            raise HTTPException(status_code=404, detail="Không tìm thấy tin nhắn")
        if db_message.conversation_id != expected_conversation_id:
            raise HTTPException(status_code=403, detail="Access denied to this conversation")
        if update_data.reactions is not None:
            db_message.reactions = update_data.reactions
        db_message.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
        db.flush()

    return schemas.ChatMessage(
        id=db_message.id,
        conversation_id=db_message.conversation_id,
        sender=db_message.sender,
        text=db_message.text,
        reply_to=schemas.ReplyInfo(**db_message.reply_to) if db_message.reply_to else None,
        reactions=db_message.reactions or [],
        created_at=db_message.created_at,
        updated_at=db_message.updated_at
    )


@app.delete("/chat/messages/{conversation_id}", status_code=204)
def clear_chat_messages(
    conversation_id: str,
    db: Session = Depends(get_db),
    current_user: AuthUserModel = Depends(require_auth)
):
    """
    API: DELETE /chat/messages/{conversation_id}
    Purpose: Xóa tất cả tin nhắn của một conversation (per-user isolation)
    Response Errors:
    - 403: { "detail": "Access denied to this conversation" }
    Notes: Only owner of conversation can delete messages
    """
    expected_conversation_id = f"bot_{current_user['id']}"
    if conversation_id != expected_conversation_id:
        raise HTTPException(status_code=403, detail="Access denied to this conversation")

    with immediate_transaction(db):
        db.query(ChatMessageModel).filter(
            ChatMessageModel.conversation_id == conversation_id
        ).delete()
        db.flush()
    return None


# -------------------------------------------------
# USER PREFERENCES (Theme settings)
# -------------------------------------------------

def _get_or_create_user_preferences(db: Session, user_id: str) -> UserPreferencesModel:
    prefs = db.query(UserPreferencesModel).filter(
        UserPreferencesModel.user_id == user_id
    ).first()
    if prefs:
        return prefs
    try:
        with immediate_transaction(db):
            prefs = UserPreferencesModel(
                user_id=user_id,
                accent_id="blue",
                light_mode_gradient_id="default",
                light_mode_pattern_id=None,
                light_mode_pattern_opacity=0.1,
                light_mode_pattern_size_px=300,
                light_mode_pattern_tint=None,
                dark_mode_gradient_id="default",
                dark_mode_pattern_id=None,
                dark_mode_pattern_opacity=0.1,
                dark_mode_pattern_size_px=300,
                dark_mode_pattern_tint=None,
            )
            db.add(prefs)
            db.flush()
    except IntegrityError:
        db.rollback()
        prefs = db.query(UserPreferencesModel).filter(
            UserPreferencesModel.user_id == user_id
        ).first()
    if not prefs:
        prefs = db.query(UserPreferencesModel).filter(
            UserPreferencesModel.user_id == user_id
        ).first()
    return prefs


@app.get("/user/preferences", response_model=schemas.UserPreferences)
def get_user_preferences(
    db: Session = Depends(get_db),
    current_user: AuthUserModel = Depends(require_auth)
):
    """
    API: GET /user/preferences
    Purpose: Lấy theme preferences của user hiện tại
    Response (JSON) [200]: {
        "id": 1,
        "user_id": "firebase_uid",
        "accent_id": "blue",
        "light_mode_theme": {
            "gradient_id": "default",
            "pattern_id": null,
            "pattern_opacity": 0.1,
            "pattern_size_px": 300,
            "pattern_tint": null
        },
        "dark_mode_theme": {
            "gradient_id": "polar-lights",
            "pattern_id": "hearts",
            "pattern_opacity": 0.08,
            "pattern_size_px": 250,
            "pattern_tint": "#ffffff"
        },
        "created_at": "2024-01-01T00:00:00Z",
        "updated_at": "2024-01-01T00:00:00Z"
    }
    """
    prefs = _get_or_create_user_preferences(db, current_user["id"])

    return schemas.UserPreferences(
        id=prefs.id,
        user_id=prefs.user_id,
        accent_id=prefs.accent_id,
        light_mode_theme=schemas.ChatThemeConfig(
            gradient_id=prefs.light_mode_gradient_id,
            pattern_id=prefs.light_mode_pattern_id,
            pattern_opacity=prefs.light_mode_pattern_opacity,
            pattern_size_px=prefs.light_mode_pattern_size_px,
            pattern_tint=prefs.light_mode_pattern_tint,
        ),
        dark_mode_theme=schemas.ChatThemeConfig(
            gradient_id=prefs.dark_mode_gradient_id,
            pattern_id=prefs.dark_mode_pattern_id,
            pattern_opacity=prefs.dark_mode_pattern_opacity,
            pattern_size_px=prefs.dark_mode_pattern_size_px,
            pattern_tint=prefs.dark_mode_pattern_tint,
        ),
        created_at=prefs.created_at,
        updated_at=prefs.updated_at,
    )


@app.put("/user/preferences", response_model=schemas.UserPreferences)
def update_user_preferences(
    update_data: schemas.UserPreferencesUpdate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_auth)
):
    """
    API: PUT /user/preferences
    Purpose: Cập nhật theme preferences
    Request (JSON): {
        "accent_id": "blue",
        "light_mode_theme": { ... },
        "dark_mode_theme": { ... }
    }
    Notes: Chỉ cần gửi các field cần cập nhật
    """
    _get_or_create_user_preferences(db, current_user["id"])
    with immediate_transaction(db):
        prefs = db.query(UserPreferencesModel).filter(
            UserPreferencesModel.user_id == current_user["id"]
        ).first()
        if update_data.accent_id is not None:
            prefs.accent_id = update_data.accent_id

        if update_data.light_mode_theme is not None:
            lt = update_data.light_mode_theme
            prefs.light_mode_gradient_id = lt.gradient_id
            prefs.light_mode_pattern_id = lt.pattern_id
            prefs.light_mode_pattern_opacity = lt.pattern_opacity
            prefs.light_mode_pattern_size_px = lt.pattern_size_px
            prefs.light_mode_pattern_tint = lt.pattern_tint

        if update_data.dark_mode_theme is not None:
            dt = update_data.dark_mode_theme
            prefs.dark_mode_gradient_id = dt.gradient_id
            prefs.dark_mode_pattern_id = dt.pattern_id
            prefs.dark_mode_pattern_opacity = dt.pattern_opacity
            prefs.dark_mode_pattern_size_px = dt.pattern_size_px
            prefs.dark_mode_pattern_tint = dt.pattern_tint

        prefs.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
        db.flush()

    return schemas.UserPreferences(
        id=prefs.id,
        user_id=prefs.user_id,
        accent_id=prefs.accent_id,
        light_mode_theme=schemas.ChatThemeConfig(
            gradient_id=prefs.light_mode_gradient_id,
            pattern_id=prefs.light_mode_pattern_id,
            pattern_opacity=prefs.light_mode_pattern_opacity,
            pattern_size_px=prefs.light_mode_pattern_size_px,
            pattern_tint=prefs.light_mode_pattern_tint,
        ),
        dark_mode_theme=schemas.ChatThemeConfig(
            gradient_id=prefs.dark_mode_gradient_id,
            pattern_id=prefs.dark_mode_pattern_id,
            pattern_opacity=prefs.dark_mode_pattern_opacity,
            pattern_size_px=prefs.dark_mode_pattern_size_px,
            pattern_tint=prefs.dark_mode_pattern_tint,
        ),
        created_at=prefs.created_at,
        updated_at=prefs.updated_at,
    )