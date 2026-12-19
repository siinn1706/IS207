"""db_helpers.py - Helper functions to convert between SQLAlchemy models and Pydantic schemas"""

from datetime import datetime
from typing import List, Optional
from sqlalchemy.orm import Session

from . import schemas
from .enums import PaymentMethod, RecordStatus
from .database import (
    SupplierModel, ItemModel, StockTransactionModel, WarehouseModel,
    CompanyInfoModel, StockInRecordModel, StockOutRecordModel, UserModel
)


# =============================================================
# SUPPLIER HELPERS
# =============================================================

def supplier_model_to_schema(model: SupplierModel) -> schemas.Supplier:
    """Convert SupplierModel to Supplier schema"""
    return schemas.Supplier(
        id=model.id,
        name=model.name,
        tax_id=model.tax_id or "",
        address=model.address or "",
        phone=model.phone or "",
        email=model.email or "",
        bank_account=model.bank_account or "",
        bank_name=model.bank_name or "",
        notes=model.notes or "",
        outstanding_debt=model.outstanding_debt or 0.0,
    )


def supplier_schema_to_dict(schema: schemas.SupplierCreate) -> dict:
    """Convert SupplierCreate schema to dict for database"""
    return schema.model_dump()


# =============================================================
# ITEM HELPERS
# =============================================================

def item_model_to_schema(model: ItemModel) -> schemas.Item:
    """Convert ItemModel to Item schema"""
    expiry_val = getattr(model, "expiry_date", None)
    if isinstance(expiry_val, datetime):
        expiry_str = expiry_val.strftime("%Y-%m-%d")
    elif isinstance(expiry_val, str) and expiry_val:
        expiry_str = expiry_val[:10]
    else:
        expiry_str = None
    purchase_price = getattr(model, "purchase_price", None)
    return schemas.Item(
        id=model.id,
        name=model.name,
        sku=model.sku,
        unit=model.unit,
        price=model.price,
        category=model.category,
        supplier_id=model.supplier_id,
        min_stock=int(model.min_stock) if model.min_stock is not None else 10,
        quantity=getattr(model, 'quantity', 0) or 0,  # Current stock
        description=getattr(model, "description", None) or "",
        expiry_date=expiry_str,
        purchase_price=float(purchase_price) if purchase_price is not None else None,
        image_url=getattr(model, "image_url", None) or None,
    )


def item_schema_to_dict(schema: schemas.ItemCreate) -> dict:
    """Convert ItemCreate schema to dict for database"""
    return schema.model_dump()


# =============================================================
# WAREHOUSE HELPERS
# =============================================================

def warehouse_model_to_schema(model: WarehouseModel) -> schemas.Warehouse:
    """Convert WarehouseModel to Warehouse schema"""
    managers = model.managers if model.managers else []
    return schemas.Warehouse(
        id=model.id,
        name=model.name,
        code=model.code,
        address=model.address or "",
        phone=model.phone or "",
        managers=[schemas.WarehouseManager(**m) if isinstance(m, dict) else m for m in managers],
        notes=model.notes or "",
        created_at=model.created_at,
        is_active=model.is_active or False,
    )


def warehouse_schema_to_dict(schema: schemas.WarehouseCreate) -> dict:
    """Convert WarehouseCreate schema to dict for database"""
    data = schema.model_dump()
    # Convert managers list to JSON-serializable format
    if 'managers' in data:
        data['managers'] = [m if isinstance(m, dict) else m.model_dump() for m in data['managers']]
    return data


# =============================================================
# STOCK TRANSACTION HELPERS
# =============================================================

def stock_transaction_model_to_schema(model: StockTransactionModel) -> schemas.StockTransaction:
    """Convert StockTransactionModel to StockTransaction schema"""
    return schemas.StockTransaction(
        id=model.id,
        type=model.type,
        item_id=model.item_id,
        quantity=model.quantity,
        note=model.note,
        timestamp=model.timestamp,
        warehouse_code=getattr(model, "warehouse_code", None),
        voucher_id=getattr(model, "voucher_id", None),
        actor_user_id=getattr(model, "actor_user_id", None),
    )


# =============================================================
# COMPANY INFO HELPERS
# =============================================================

def company_info_model_to_schema(model: CompanyInfoModel) -> schemas.CompanyInfo:
    """Convert CompanyInfoModel to CompanyInfo schema"""
    return schemas.CompanyInfo(
        id=model.id,
        name=model.name or "",
        logo=model.logo or "",
        tax_id=model.tax_id or "",
        address=model.address or "",
        phone=model.phone or "",
        email=model.email or "",
        bank_name=model.bank_name or "",
        bank_account=model.bank_account or "",
        bank_branch=model.bank_branch or "",
    )


# =============================================================
# STOCK IN/OUT RECORD HELPERS
# =============================================================

def stock_in_record_model_to_schema(model: StockInRecordModel) -> schemas.StockInRecord:
    """Convert StockInRecordModel to StockInRecord schema"""
    items = model.items if model.items else []
    return schemas.StockInRecord(
        id=model.id,
        warehouse_code=model.warehouse_code,
        supplier=model.supplier,
        date=model.date,
        note=model.note or "",
        tax_rate=model.tax_rate or 0.0,
        payment_method=model.payment_method or PaymentMethod.CASH.value,
        payment_bank_account=model.payment_bank_account or "",
        payment_bank_name=model.payment_bank_name or "",
        items=[schemas.StockInItem(**item) if isinstance(item, dict) else item for item in items],
        total_quantity=model.total_quantity or 0,
        total_amount=model.total_amount or 0.0,
        created_at=model.created_at.isoformat() if isinstance(model.created_at, datetime) else model.created_at,
        status=model.status or RecordStatus.COMPLETED.value,
    )


def stock_out_record_model_to_schema(model: StockOutRecordModel) -> schemas.StockOutRecord:
    """Convert StockOutRecordModel to StockOutRecord schema"""
    raw_items = model.items if model.items else []
    serialized_items = []
    for item in raw_items:
        if isinstance(item, dict):
            sell_price = item.get("sell_price")
            if sell_price is None:
                sell_price = item.get("price")
            serialized_items.append(
                schemas.StockOutItem(
                    item_id=str(item.get("item_id", "")),
                    item_code=str(item.get("item_code", "")),
                    item_name=str(item.get("item_name", "")),
                    quantity=int(item.get("quantity", 0)),
                    unit=str(item.get("unit", "")),
                    sell_price=float(sell_price) if sell_price is not None else None,
                )
            )
        else:
            serialized_items.append(item)

    return schemas.StockOutRecord(
        id=model.id,
        warehouse_code=model.warehouse_code,
        recipient=model.recipient,
        purpose=model.purpose,
        date=model.date,
        note=model.note or "",
        tax_rate=model.tax_rate or 0.0,
        items=serialized_items,
        total_quantity=model.total_quantity or 0,
        total_amount=model.total_amount,
        created_at=model.created_at.isoformat() if isinstance(model.created_at, datetime) else model.created_at,
        status=model.status or RecordStatus.COMPLETED.value,
    )

