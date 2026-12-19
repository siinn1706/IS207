# app/database.py
"""SQLite database setup with SQLAlchemy"""

from contextlib import contextmanager
from sqlalchemy import create_engine, event
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import sessionmaker, relationship, Session
from sqlalchemy import Column, Integer, String, Float, DateTime, Boolean, Text, ForeignKey, JSON, text
from datetime import datetime, timezone
from pathlib import Path
import os
import sys
from dotenv import load_dotenv

from .enums import PaymentMethod, RecordStatus, TransactionType

# Ensure .env is loaded before resolving DATA_DIR or DATABASE_URL regardless of import order
BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")


# --- SỬA ĐỔI QUAN TRỌNG: LƯU DB VÀO THƯ MỤC CỐ ĐỊNH ---
def get_datadir() -> Path:
    """Lấy đường dẫn lưu dữ liệu (ưu tiên KHOHANG_DATA_DIR, mặc định KhoHang_API/data)."""
    override = (os.getenv("KHOHANG_DATA_DIR") or "").strip()
    if override:
        data_dir = Path(override).expanduser().resolve()
    else:
        data_dir = BASE_DIR / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    return data_dir


# Thiết lập đường dẫn file DB cố định
DATA_DIR = get_datadir()
DB_FILE = DATA_DIR / "data.db"
_env_db_url = (os.getenv("DATABASE_URL") or "").strip()
DATABASE_URL = _env_db_url if _env_db_url else f"sqlite:///{DB_FILE}"

print(f"--- DATABASE PATH: {DB_FILE} ---") # In ra để bạn kiểm tra

# Create engine
_connect_args = {"check_same_thread": False} if DATABASE_URL.startswith("sqlite") else {}
engine = create_engine(
    DATABASE_URL,
    connect_args=_connect_args,
    echo=False,
)

def _unicode_lower(val: str | None) -> str | None:
    if val is None:
        return None
    return val.lower() if isinstance(val, str) else str(val).lower()


if DATABASE_URL.startswith("sqlite"):
    @event.listens_for(engine, "connect")
    def _set_sqlite_pragma(dbapi_connection, connection_record):
        """Enable SQLite WAL mode, busy_timeout, normal sync, and Unicode case folding."""
        dbapi_connection.create_function("UNICODE_LOWER", 1, _unicode_lower)
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL;")
        cursor.execute("PRAGMA synchronous=NORMAL;")
        cursor.execute("PRAGMA busy_timeout=5000;")
        cursor.close()


@contextmanager
def immediate_transaction(db: Session):
    """Acquire an explicit BEGIN IMMEDIATE write lock on SQLite for mutating blocks only."""
    if getattr(db, "_in_immediate_tx", False):
        yield db
        return
    if not DATABASE_URL.startswith("sqlite"):
        db._in_immediate_tx = True
        try:
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db._in_immediate_tx = False
        return
    if db.in_transaction():
        db.commit()
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    db._in_immediate_tx = True
    try:
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db._in_immediate_tx = False

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()

# =============================================================
# TIMEZONE UTILITIES
# =============================================================

def ensure_utc(dt: datetime | None) -> datetime | None:
    """
    Ensure datetime has UTC timezone info.
    SQLite returns naive datetime, so we need to force UTC timezone.
    
    Args:
        dt: datetime object (naive or aware) or None
    
    Returns:
        datetime with UTC timezone or None if input is None
    """
    if dt is None:
        return None
    if dt.tzinfo is None:
        # Naive datetime from SQLite - assume it's UTC and attach timezone
        return dt.replace(tzinfo=timezone.utc)
    return dt

def to_utc_iso(dt: datetime | None) -> str | None:
    """
    Convert datetime to ISO8601 string with UTC timezone.
    
    Args:
        dt: datetime object or None
    
    Returns:
        ISO8601 string with +00:00 suffix or None if input is None
    """
    if dt is None:
        return None
    return ensure_utc(dt).isoformat()

# =============================================================
# DATABASE MODELS (GIỮ NGUYÊN NHƯ CŨ)
# =============================================================

class CompanyInfoModel(Base):
    __tablename__ = "company_info"
    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, default="")
    logo = Column(Text, default="")
    tax_id = Column(String, default="")
    address = Column(String, default="")
    phone = Column(String, default="")
    email = Column(String, default="")
    bank_name = Column(String, default="")
    bank_account = Column(String, default="")
    bank_branch = Column(String, default="")
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))

class WarehouseModel(Base):
    __tablename__ = "warehouses"
    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, nullable=False)
    code = Column(String, nullable=False, unique=True)
    address = Column(String, default="")
    phone = Column(String, default="")
    managers = Column(JSON, default=list)
    notes = Column(Text, default="")
    is_active = Column(Boolean, default=False)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))

class SupplierModel(Base):
    __tablename__ = "suppliers"
    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, nullable=False)
    tax_id = Column(String, default="")
    address = Column(String, default="")
    phone = Column(String, default="")
    email = Column(String, default="")
    bank_account = Column(String, default="")
    bank_name = Column(String, default="")
    notes = Column(Text, default="")
    outstanding_debt = Column(Float, default=0.0)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))

class ItemModel(Base):
    __tablename__ = "items"
    id = Column(Integer, primary_key=True, index=True) # LƯU Ý: ID LÀ SỐ NGUYÊN
    name = Column(String, nullable=False)
    sku = Column(String, nullable=False, unique=True, index=True)
    unit = Column(String, nullable=False)
    price = Column(Float, nullable=False)
    category = Column(String, nullable=False)
    supplier_id = Column(Integer, ForeignKey("suppliers.id"), nullable=True)
    min_stock = Column(Integer, default=10)
    quantity = Column(Integer, default=0)
    description = Column(Text, default="")
    expiry_date = Column(DateTime, nullable=True)
    purchase_price = Column(Float, nullable=True)
    image_url = Column(Text, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))
    supplier = relationship("SupplierModel", backref="items")

class StockTransactionModel(Base):
    __tablename__ = "stock_transactions"
    id = Column(Integer, primary_key=True, index=True)
    type = Column(String, nullable=False)
    item_id = Column(Integer, ForeignKey("items.id"), nullable=False)
    quantity = Column(Integer, nullable=False)
    note = Column(Text, nullable=True)
    timestamp = Column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)
    warehouse_code = Column(String, nullable=True, index=True)
    voucher_id = Column(String, nullable=True, index=True)
    actor_user_id = Column(String, ForeignKey("users.id"), nullable=True, index=True)
    item = relationship("ItemModel", backref="transactions")

class StockInRecordModel(Base):
    __tablename__ = "stock_in_records"
    id = Column(String, primary_key=True)
    warehouse_code = Column(String, nullable=False, index=True)
    supplier = Column(String, nullable=False)
    date = Column(String, nullable=False)
    note = Column(Text, default="")
    tax_rate = Column(Float, default=0.0)
    payment_method = Column(String, default=PaymentMethod.CASH.value)
    payment_bank_account = Column(String, default="")
    payment_bank_name = Column(String, default="")
    items = Column(JSON, nullable=False)
    total_quantity = Column(Integer, default=0)
    total_amount = Column(Float, default=0.0)
    status = Column(String, default=RecordStatus.COMPLETED.value)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)

class StockOutRecordModel(Base):
    __tablename__ = "stock_out_records"
    id = Column(String, primary_key=True)
    warehouse_code = Column(String, nullable=False, index=True)
    recipient = Column(String, nullable=False)
    purpose = Column(String, nullable=False)
    date = Column(String, nullable=False)
    note = Column(Text, default="")
    tax_rate = Column(Float, default=0.0)
    payment_method = Column(String, default=PaymentMethod.CASH.value)
    payment_bank_account = Column(String, default="")
    payment_bank_name = Column(String, default="")
    items = Column(JSON, nullable=False)
    total_quantity = Column(Integer, default=0)
    total_amount = Column(Float, nullable=True)
    status = Column(String, default=RecordStatus.COMPLETED.value)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)

class UserModel(Base):
    __tablename__ = "users"
    id = Column(String, primary_key=True)  # UUID
    username = Column(String, unique=True, nullable=False, index=True)
    email = Column(String, unique=True, nullable=False, index=True)
    display_name = Column(String, nullable=True)
    avatar_url = Column(String, nullable=True)
    password_hash = Column(String, nullable=False)
    passkey_hash = Column(String, nullable=True)
    role = Column(String, default="staff")
    is_verified = Column(Boolean, default=False)
    token_version = Column(Integer, nullable=False, default=1)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))


class UploadedFileModel(Base):
    """Ownership registry for uploaded private files (chat_files, rt_files)."""
    __tablename__ = "uploaded_files"

    id = Column(Integer, primary_key=True, autoincrement=True)
    folder = Column(String(32), nullable=False)
    filename = Column(String(255), nullable=False)
    owner_user_id = Column(String(36), nullable=False)
    created_at = Column(DateTime, nullable=False, default=lambda: datetime.now(timezone.utc))


class EmailOtpModel(Base):
    """OTP verification codes"""
    __tablename__ = "email_otps"
    
    id = Column(Integer, primary_key=True, index=True)
    email = Column(String, nullable=False, index=True)
    purpose = Column(String, nullable=False)  # register, reset_password, change_passkey
    code_hash = Column(String, nullable=False)
    expires_at = Column(DateTime, nullable=False)
    attempts_left = Column(Integer, default=5)
    consumed_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))



# =============================================================
# CHAT & USER PREFERENCES MODELS
# =============================================================

class ChatMessageModel(Base):
    """Lưu tin nhắn chat với reactions và reply info"""
    __tablename__ = "chat_messages"
    
    id = Column(String, primary_key=True)  # UUID từ frontend
    conversation_id = Column(String, nullable=False, index=True)  # bot, user_id, etc.
    sender = Column(String, nullable=False)  # "user", "agent", "bot"
    text = Column(Text, nullable=False)
    
    # Reply info (JSON: {"id": "msg_id", "text": "...", "sender": "..."} hoặc null)
    reply_to = Column(JSON, nullable=True)
    
    # Reactions (JSON array: ["👍", "❤️", ...])
    reactions = Column(JSON, default=list)
    
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)
    updated_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))


class UserPreferencesModel(Base):
    """Lưu theme preferences theo user - hỗ trợ theme riêng cho light/dark mode"""
    __tablename__ = "user_preferences"
    
    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, ForeignKey("users.id"), unique=True, nullable=False, index=True)
    
    # Theme settings
    accent_id = Column(String, default="blue")  # Accent color id
    
    # Chat theme cho Light mode
    light_mode_gradient_id = Column(String, default="default")
    light_mode_pattern_id = Column(String, nullable=True)
    light_mode_pattern_opacity = Column(Float, default=0.1)
    light_mode_pattern_size_px = Column(Integer, default=300)
    light_mode_pattern_tint = Column(String, nullable=True)
    
    # Chat theme cho Dark mode
    dark_mode_gradient_id = Column(String, default="default")
    dark_mode_pattern_id = Column(String, nullable=True)
    dark_mode_pattern_opacity = Column(Float, default=0.1)
    dark_mode_pattern_size_px = Column(Integer, default=300)
    dark_mode_pattern_tint = Column(String, nullable=True)
    
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))
    
    # Relationship
    user = relationship("UserModel", backref="preferences")

class ChatbotConfigModel(Base):
    """Lưu cấu hình chatbot (avatar, tên, mô tả)"""
    __tablename__ = "chatbot_config"
    
    id = Column(Integer, primary_key=True, index=True)
    avatar_url = Column(Text, nullable=True)  # Đường dẫn đến avatar
    bot_name = Column(String, default="N3T Assistant")
    bot_description = Column(String, default="Trợ lý quản lý kho")
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))


# =============================================================
# REALTIME CHAT MODELS (USER-TO-USER)
# =============================================================

class RTConversationModel(Base):
    """Realtime chat conversations (direct, group, module-related)"""
    __tablename__ = "rt_conversations"
    
    id = Column(String, primary_key=True)  # UUID
    type = Column(String, nullable=False, index=True)  # 'direct', 'group', 'module'
    title = Column(String, nullable=True)
    related_entity_type = Column(String, nullable=True)  # 'stock_in', 'stock_out', 'item', 'warehouse'
    related_entity_id = Column(String, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)
    updated_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))
    
    members = relationship("RTConversationMemberModel", back_populates="conversation", cascade="all, delete-orphan")
    messages = relationship("RTMessageModel", back_populates="conversation", cascade="all, delete-orphan")


class RTConversationMemberModel(Base):
    """Members of realtime conversations"""
    __tablename__ = "rt_conversation_members"
    
    conversation_id = Column(String, ForeignKey("rt_conversations.id"), primary_key=True)
    user_id = Column(String, ForeignKey("users.id"), primary_key=True)
    role = Column(String, default="member")  # 'member', 'admin'
    joined_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    is_accepted = Column(Boolean, default=False)  # True = accepted, False = pending/spam
    
    conversation = relationship("RTConversationModel", back_populates="members")
    user = relationship("UserModel")


class RTMessageModel(Base):
    """Realtime chat messages"""
    __tablename__ = "rt_messages"
    
    id = Column(String, primary_key=True)  # serverMessageId (UUID)
    conversation_id = Column(String, ForeignKey("rt_conversations.id"), nullable=False, index=True)
    sender_id = Column(String, ForeignKey("users.id"), nullable=False)
    client_message_id = Column(String, nullable=False)  # For idempotency
    content = Column(Text, nullable=False)
    content_type = Column(String, default="text")  # 'text', 'image', 'file', 'system'
    attachments_json = Column(JSON(none_as_null=True), nullable=True)
    reply_to_id = Column(String, ForeignKey("rt_messages.id"), nullable=True)  # Message being replied to
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)
    edited_at = Column(DateTime, nullable=True)
    deleted_at = Column(DateTime, nullable=True)
    
    conversation = relationship("RTConversationModel", back_populates="messages")
    sender = relationship("UserModel")
    receipts = relationship("RTMessageReceiptModel", back_populates="message", cascade="all, delete-orphan")


class RTMessageReceiptModel(Base):
    """Message delivery and read receipts"""
    __tablename__ = "rt_message_receipts"
    
    message_id = Column(String, ForeignKey("rt_messages.id"), primary_key=True)
    user_id = Column(String, ForeignKey("users.id"), primary_key=True)
    delivered_at = Column(DateTime, nullable=True)
    read_at = Column(DateTime, nullable=True)
    
    message = relationship("RTMessageModel", back_populates="receipts")
    user = relationship("UserModel")


class RTMessageReactionModel(Base):
    """Message reactions (emoji) for realtime chat"""
    __tablename__ = "rt_message_reactions"
    
    message_id = Column(String, ForeignKey("rt_messages.id"), primary_key=True)
    user_id = Column(String, ForeignKey("users.id"), primary_key=True)
    emoji = Column(String, primary_key=True)  # Support multiple reactions per user
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    
    message = relationship("RTMessageModel", backref="reactions")
    user = relationship("UserModel")


class RTPinnedMessageModel(Base):
    """Pinned messages per conversation - persists across sessions"""
    __tablename__ = "rt_pinned_messages"
    
    conversation_id = Column(String, ForeignKey("rt_conversations.id"), primary_key=True)
    message_id = Column(String, ForeignKey("rt_messages.id"), primary_key=True)
    pinned_by = Column(String, ForeignKey("users.id"), nullable=False)
    pinned_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)
    
    conversation = relationship("RTConversationModel")
    message = relationship("RTMessageModel")
    user = relationship("UserModel")


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()

def ensure_stock_transaction_columns(engine):
    """Ensure new stock transaction columns exist for backward compatibility."""
    try:
        with engine.begin() as conn:
            existing_cols = [row[1] for row in conn.execute(text("PRAGMA table_info(stock_transactions)"))]
            if "warehouse_code" not in existing_cols:
                conn.execute(text("ALTER TABLE stock_transactions ADD COLUMN warehouse_code TEXT"))
            if "voucher_id" not in existing_cols:
                conn.execute(text("ALTER TABLE stock_transactions ADD COLUMN voucher_id TEXT"))
            if "actor_user_id" not in existing_cols:
                conn.execute(text("ALTER TABLE stock_transactions ADD COLUMN actor_user_id TEXT"))
    except Exception as e:
        print(f"[WARN] Could not migrate stock_transactions columns: {e}")


def ensure_rt_message_unique_constraint(engine):
    """Ensure unique constraint on (sender_id, client_message_id) for idempotency."""
    try:
        with engine.begin() as conn:
            conn.execute(text(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_rt_messages_sender_client "
                "ON rt_messages(sender_id, client_message_id)"
            ))
    except Exception as e:
        print(f"[WARN] Could not create rt_messages unique index: {e}")


def ensure_item_extra_columns(engine):
    """Ensure additive item columns exist for backward compatibility."""
    try:
        with engine.begin() as conn:
            existing_cols = [row[1] for row in conn.execute(text("PRAGMA table_info(items)"))]
            if "purchase_price" not in existing_cols:
                conn.execute(text("ALTER TABLE items ADD COLUMN purchase_price FLOAT"))
            if "image_url" not in existing_cols:
                conn.execute(text("ALTER TABLE items ADD COLUMN image_url TEXT"))
    except Exception as e:
        print(f"[WARN] Could not migrate items columns: {e}")


def ensure_user_token_version(engine):
    """Ensure users.token_version column exists for session revocation."""
    try:
        with engine.begin() as conn:
            existing_cols = [row[1] for row in conn.execute(text("PRAGMA table_info(users)"))]
            if "token_version" not in existing_cols:
                conn.execute(text("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1"))
    except Exception as e:
        print(f"[ERROR] Failed to migrate required users.token_version column: {e}")
        raise


def ensure_uploaded_files_table(engine):
    """Ensure uploaded_files table and unique index exist."""
    try:
        with engine.begin() as conn:
            conn.execute(text(
                "CREATE TABLE IF NOT EXISTS uploaded_files ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                "folder VARCHAR(32) NOT NULL, "
                "filename VARCHAR(255) NOT NULL, "
                "owner_user_id VARCHAR(36) NOT NULL, "
                "created_at DATETIME NOT NULL)"
            ))
            conn.execute(text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ix_uploaded_files_folder_filename "
                "ON uploaded_files(folder, filename)"
            ))
    except Exception as e:
        print(f"[ERROR] Failed to create required uploaded_files table/index: {e}")
        raise


def ensure_report_indexes(engine):
    """Ensure composite indexes for inventory and report queries exist."""
    stmts = [
        "CREATE INDEX IF NOT EXISTS idx_stock_in_wh_status_created ON stock_in_records(warehouse_code, status, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_stock_out_wh_status_created ON stock_out_records(warehouse_code, status, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_stock_out_purpose_status_date ON stock_out_records(purpose, status, date)",
        "CREATE INDEX IF NOT EXISTS idx_stock_tx_type_ts ON stock_transactions(type, timestamp)",
    ]
    try:
        with engine.begin() as conn:
            for stmt in stmts:
                conn.execute(text(stmt))
    except Exception as e:
        print(f"[WARN] Could not create report indexes: {e}")


def init_db():
    Base.metadata.create_all(bind=engine)
    ensure_stock_transaction_columns(engine)
    ensure_item_extra_columns(engine)
    ensure_user_token_version(engine)
    ensure_uploaded_files_table(engine)
    ensure_rt_message_unique_constraint(engine)
    ensure_report_indexes(engine)
    print(f"Database initialized at {DATABASE_URL}")

init_db()