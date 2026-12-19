# app/schemas.py
from datetime import datetime
from typing import Optional, List, Any

from pydantic import BaseModel, ConfigDict, EmailStr, Field

from .enums import PaymentMethod, RecordStatus, InventoryStatus


class ORMModel(BaseModel):
    # Cho phép Pydantic convert từ SQLAlchemy object
    model_config = ConfigDict(from_attributes=True)


# ---------- COMPANY INFO ----------

class CompanyInfoBase(BaseModel):
    name: str = ""
    logo: str = ""  # base64 hoặc URL
    tax_id: str = ""  # Mã số thuế
    address: str = ""
    phone: str = ""
    email: str = ""
    bank_name: str = ""
    bank_account: str = ""
    bank_branch: str = ""


class CompanyInfoCreate(CompanyInfoBase):
    pass


class CompanyInfoUpdate(BaseModel):
    name: Optional[str] = None
    logo: Optional[str] = None
    tax_id: Optional[str] = None
    address: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    bank_name: Optional[str] = None
    bank_account: Optional[str] = None
    bank_branch: Optional[str] = None


class CompanyInfo(CompanyInfoBase):
    id: int


# ---------- WAREHOUSE ----------

class WarehouseManager(BaseModel):
    email: EmailStr
    position: str  # Chức vụ: Chủ kho, Trưởng kho, Nhân viên

class WarehouseBase(BaseModel):
    name: str
    code: str  # Mã kho (K1, K2, KHO-HCM,...)
    address: str = ""
    phone: str = ""
    managers: List[WarehouseManager] = []  # Danh sách người quản lý
    notes: str = ""


class WarehouseCreate(WarehouseBase):
    pass


class WarehouseUpdate(BaseModel):
    name: Optional[str] = None
    code: Optional[str] = None
    address: Optional[str] = None
    phone: Optional[str] = None
    managers: Optional[List[WarehouseManager]] = None
    notes: Optional[str] = None


class Warehouse(WarehouseBase):
    id: int
    created_at: datetime
    is_active: bool = False  # Kho đang được chọn


# ---------- WAREHOUSE INVENTORY STATISTICS ----------

class WarehouseItemStatus(BaseModel):
    item_id: str
    item_code: str
    item_name: str
    unit: str
    total_in: int = 0  # Tổng số đã nhập
    total_out: int = 0  # Tổng số đã xuất
    current_stock: int = 0  # Tồn kho hiện tại
    available_stock: int = 0  # Tồn kho khả dụng theo kho
    damaged: int = 0  # Hàng hư hỏng
    missing: int = 0  # Hàng thiếu
    min_stock: int = 0  # Mức tồn kho tối thiểu
    status: str = InventoryStatus.NORMAL.value  # normal, low_stock, out_of_stock, damaged


class WarehouseInventoryStats(BaseModel):
    warehouse_id: int
    warehouse_code: str
    warehouse_name: str
    total_items: int  # Tổng số loại hàng hóa
    total_quantity: int  # Tổng số lượng hàng
    items_in_stock: int  # Số loại hàng còn tồn
    items_low_stock: int  # Số loại hàng sắp hết
    items_out_of_stock: int  # Số loại hàng hết
    items_damaged: int  # Số loại hàng hư hỏng
    items_missing: int  # Số loại hàng thiếu
    total_damaged: int  # Tổng số lượng hàng hư hỏng
    total_missing: int  # Tổng số lượng hàng thiếu
    items: List[WarehouseItemStatus]  # Chi tiết từng hàng hóa
    available_by_item: dict[str, int] = Field(default_factory=dict)


# ---------- SUPPLIER ----------

class SupplierBase(BaseModel):
    name: str
    tax_id: str = ""  # Mã số thuế
    address: str = ""
    phone: str = ""
    email: str = ""
    bank_account: str = ""  # Số tài khoản
    bank_name: str = ""  # Tên ngân hàng
    notes: str = ""


class SupplierCreate(SupplierBase):
    pass


class SupplierUpdate(BaseModel):
    name: Optional[str] = None
    tax_id: Optional[str] = None
    address: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    bank_account: Optional[str] = None
    bank_name: Optional[str] = None
    notes: Optional[str] = None


class Supplier(SupplierBase, ORMModel):
    id: int
    outstanding_debt: float = 0.0  # Công nợ còn lại


# ---------- ITEM ----------

class ItemBase(BaseModel):
    name: str
    sku: str
    unit: str
    price: float = Field(..., ge=0)
    category: str
    supplier_id: Optional[int] = None
    # Thêm trường này để biết khi nào là "Hàng thiếu"
    min_stock: int = Field(10, ge=0)  # Định mức tồn kho tối thiểu
    purchase_price: Optional[float] = Field(None, ge=0)
    image_url: Optional[str] = None
    description: Optional[str] = ""
    expiry_date: Optional[str] = None


class ItemCreate(ItemBase):
    pass


class ItemUpdate(BaseModel):
    name: Optional[str] = None
    sku: Optional[str] = None
    quantity: Optional[int] = Field(None, ge=0)
    unit: Optional[str] = None
    price: Optional[float] = Field(None, ge=0)
    category: Optional[str] = None
    supplier_id: Optional[int] = None
    min_stock: Optional[int] = Field(None, ge=0)
    purchase_price: Optional[float] = Field(None, ge=0)
    image_url: Optional[str] = None
    description: Optional[str] = None
    expiry_date: Optional[str] = None


class Item(ItemBase, ORMModel):
    id: int
    quantity: int = 0


class ItemAlert(BaseModel):
    """Schema cho cảnh báo tồn kho"""
    id: str  # item id as string
    name: str
    sku: str
    currentStock: int
    minStock: int
    maxStock: int
    category: str
    lastUpdate: str  # ISO datetime string
    status: str  # 'critical' | 'warning' | 'low' | 'overstock'


class TopItem(BaseModel):
    """Schema cho top items"""
    name: str
    value: int  # quantity hoặc total value


class MonthlyTrend(BaseModel):
    """Schema cho xu hướng theo tháng"""
    month: str  # "T1", "T2", ...
    value: int


class CategoryDistribution(BaseModel):
    """Schema cho phân bố theo category"""
    name: str
    value: int
    color: str


# ---------- STOCK TRANSACTION ----------

class StockTransactionBase(BaseModel):
    type: str  # 'in' | 'out'
    item_id: int
    quantity: int = Field(..., ge=1)
    note: Optional[str] = None
    warehouse_code: Optional[str] = None
    voucher_id: Optional[str] = None
    actor_user_id: Optional[str] = None


class StockTransactionCreate(StockTransactionBase):
    pass


class StockTransaction(StockTransactionBase, ORMModel):
    id: int
    timestamp: datetime


# ---------- PAGINATION WRAPPERS (Part 1 - Items & Suppliers) ----------


class PaginatedItems(BaseModel):
    data: List[Item]
    page: int
    page_size: int
    total: int


class PaginatedSuppliers(BaseModel):
    data: List[Supplier]
    page: int
    page_size: int
    total: int


# NOTE: PaginatedStockInRecords and PaginatedStockOutRecords are defined 
# after StockInRecord and StockOutRecord classes below


# ---------- DASHBOARD STATS ----------

class DashboardStats(ORMModel):
    total_items: int
    low_stock_count: int
    total_value: float
    recent_transactions: List[StockTransaction]

class AuthRegisterRequest(BaseModel):
    email: EmailStr
    password: str
    full_name: str | None = None


class AuthLoginRequest(BaseModel):
    email: EmailStr
    password: str

class AuthChangePasswordRequest(BaseModel):
    email: EmailStr
    old_password: str
    new_password: str

class User(BaseModel):
    id: str
    email: EmailStr
    name: str | None = None
    role: str | None = None


class AuthResponse(BaseModel):
    user: User
    token: str
    refresh_token: str | None = None

class AuthForgotPasswordRequest(BaseModel):
    email: EmailStr

# ---------- AI CHAT ----------

class AIChatRequest(BaseModel):
    prompt: str
    system_instruction: str | None = None

class AIChatResponse(BaseModel):
    reply: str
    model: str


# ---------- CHAT MESSAGE ----------

class ReplyInfo(BaseModel):
    """Thông tin tin nhắn đang reply"""
    id: str
    text: str
    sender: str


class ChatMessageBase(BaseModel):
    id: str
    conversation_id: str
    sender: str  # "user", "agent", "bot"
    text: str
    reply_to: ReplyInfo | None = None
    reactions: List[str] = []  # ["👍", "❤️", ...]


class ChatMessageCreate(ChatMessageBase):
    pass


class ChatMessageUpdate(BaseModel):
    reactions: List[str] | None = None  # Cập nhật reactions


class ChatMessage(ChatMessageBase, ORMModel):
    created_at: datetime
    updated_at: datetime | None = None


# ---------- USER PREFERENCES (Theme) ----------

class ChatThemeConfig(BaseModel):
    """Config theme cho một chế độ (light hoặc dark)"""
    gradient_id: str = "default"
    pattern_id: str | None = None
    pattern_opacity: float = 0.1
    pattern_size_px: int = 300
    pattern_tint: str | None = None


class UserPreferencesBase(BaseModel):
    accent_id: str = "blue"
    
    # Chat theme cho Light mode
    light_mode_theme: ChatThemeConfig = ChatThemeConfig()
    
    # Chat theme cho Dark mode
    dark_mode_theme: ChatThemeConfig = ChatThemeConfig()


class UserPreferencesCreate(UserPreferencesBase):
    pass


class UserPreferencesUpdate(BaseModel):
    accent_id: str | None = None
    light_mode_theme: ChatThemeConfig | None = None
    dark_mode_theme: ChatThemeConfig | None = None


class UserPreferences(UserPreferencesBase, ORMModel):
    id: int
    user_id: str
    created_at: datetime
    updated_at: datetime | None = None


# ---------- STOCK IN/OUT BATCH ----------

class StockInItemCreate(BaseModel):
    item_id: str
    item_code: str
    item_name: str
    quantity: int = Field(..., ge=1)
    unit: str
    price: float = Field(0, ge=0)


class StockInBatchCreate(BaseModel):
    warehouse_code: str  # Mã kho (K1, K2,...)
    supplier: str
    date: str
    note: str = ""
    tax_rate: float = Field(0, ge=0, le=100)
    payment_method: str = PaymentMethod.CASH.value  # tiền_mặt, chuyển_khoản, công_nợ
    payment_bank_account: str = ""  # Số TK nếu chuyển khoản
    payment_bank_name: str = ""  # Tên ngân hàng nếu chuyển khoản
    items: List[StockInItemCreate] = Field(..., min_length=1, max_length=200)


class StockInItem(BaseModel):
    item_id: str
    item_code: str
    item_name: str
    quantity: int
    unit: str
    price: float


class StockInRecord(BaseModel):
    id: str
    warehouse_code: str  # Mã kho (K1, K2,...)
    supplier: str
    date: str
    note: str
    tax_rate: float = 0
    payment_method: str = PaymentMethod.CASH.value
    payment_bank_account: str = ""
    payment_bank_name: str = ""
    items: List[StockInItem]
    total_quantity: int
    total_amount: float
    created_at: str
    status: str = RecordStatus.COMPLETED.value


class StockOutItemCreate(BaseModel):
    item_id: str
    item_code: str
    item_name: str
    quantity: int = Field(..., ge=1)
    unit: str
    sell_price: float | None = Field(None, ge=0)


class StockOutBatchCreate(BaseModel):
    warehouse_code: str  # Mã kho (K1, K2,...)
    recipient: str
    purpose: str
    date: str
    note: str = ""
    tax_rate: float = Field(0, ge=0, le=100)
    payment_method: str = PaymentMethod.CASH.value  # tiền_mặt, chuyển_khoản, công_nợ
    payment_bank_account: str = ""  # Số TK nếu chuyển khoản
    payment_bank_name: str = ""  # Tên ngân hàng nếu chuyển khoản
    items: List[StockOutItemCreate] = Field(..., min_length=1, max_length=200)


class StockOutItem(BaseModel):
    item_id: str
    item_code: str
    item_name: str
    quantity: int
    unit: str
    sell_price: float | None = None


class StockOutRecord(BaseModel):
    id: str
    warehouse_code: str  # Mã kho (K1, K2,...)
    recipient: str
    purpose: str
    date: str
    note: str
    tax_rate: float = 0
    items: List[StockOutItem]
    total_quantity: int
    total_amount: float | None = None
    created_at: str
    status: str = RecordStatus.COMPLETED.value


# ---------- PAGINATION WRAPPERS (Part 2 - Stock Records) ----------


class PaginatedStockInRecords(BaseModel):
    data: List[StockInRecord]
    page: int
    page_size: int
    total: int


class PaginatedStockOutRecords(BaseModel):
    data: List[StockOutRecord]
    page: int
    page_size: int
    total: int


# ---------- SEARCH SUMMARIES ----------


class ItemSearchResult(BaseModel):
    id: int
    sku: str
    name: str
    unit: str
    quantity: int


class SupplierSearchResult(BaseModel):
    id: int
    name: str
    phone: str
    tax_id: str


class StockInSearchResult(BaseModel):
    id: str
    warehouse_code: str
    supplier: str
    date: str


class StockOutSearchResult(BaseModel):
    id: str
    warehouse_code: str
    recipient: str
    date: str


class GlobalSearchResponse(BaseModel):
    items: List[ItemSearchResult]
    suppliers: List[SupplierSearchResult]
    stock_in: List[StockInSearchResult]
    stock_out: List[StockOutSearchResult]