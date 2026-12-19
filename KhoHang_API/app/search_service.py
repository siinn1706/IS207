"""search_service.py - Shared search, filter, and pagination utilities."""

from typing import Optional, Any

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from .database import ItemModel, SupplierModel, StockInRecordModel, StockOutRecordModel


def paginate_query(query: Any, page: Optional[int], page_size: Optional[int], max_page_size: int = 200) -> tuple[list[Any], Optional[int], Optional[int], Optional[int], bool]:
    """Paginate a SQLAlchemy query. Returns (items, total, page, page_size, is_paginated)."""
    if page is None and page_size is None:
        return list(query.all()), None, None, None, False

    page = page or 1
    page_size = min(page_size or 20, max_page_size)
    total = query.count()
    items = query.offset((page - 1) * page_size).limit(page_size).all()
    return list(items), int(total), int(page), int(page_size), True


def _escape_like(term: str) -> str:
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def unicode_ilike(column: Any, term: str) -> Any:
    """Case-insensitive LIKE supporting Unicode diacritics via SQLite UNICODE_LOWER UDF."""
    return func.unicode_lower(column).like(_escape_like(term.lower()), escape="\\")


def global_search(db: Session, q: str, limit: int = 5) -> dict[str, list[dict[str, object]]]:
    items = (
        db.query(ItemModel)
        .filter(
            or_(
                unicode_ilike(ItemModel.name, q),
                unicode_ilike(ItemModel.sku, q),
            )
        )
        .order_by(ItemModel.updated_at.desc())
        .limit(limit)
        .all()
    )
    suppliers = (
        db.query(SupplierModel)
        .filter(
            or_(
                unicode_ilike(SupplierModel.name, q),
                unicode_ilike(SupplierModel.phone, q),
                unicode_ilike(SupplierModel.tax_id, q),
            )
        )
        .order_by(SupplierModel.updated_at.desc())
        .limit(limit)
        .all()
    )
    stock_in = (
        db.query(StockInRecordModel)
        .filter(
            or_(StockInRecordModel.status.is_(None), StockInRecordModel.status != "cancelled"),
            or_(
                unicode_ilike(StockInRecordModel.id, q),
                unicode_ilike(StockInRecordModel.supplier, q),
                unicode_ilike(StockInRecordModel.note, q),
            ),
        )
        .order_by(StockInRecordModel.created_at.desc())
        .limit(limit)
        .all()
    )
    stock_out = (
        db.query(StockOutRecordModel)
        .filter(
            or_(StockOutRecordModel.status.is_(None), StockOutRecordModel.status != "cancelled"),
            or_(
                unicode_ilike(StockOutRecordModel.id, q),
                unicode_ilike(StockOutRecordModel.recipient, q),
                unicode_ilike(StockOutRecordModel.note, q),
            ),
        )
        .order_by(StockOutRecordModel.created_at.desc())
        .limit(limit)
        .all()
    )

    return {
        "items": [
            {
                "id": i.id,
                "sku": i.sku,
                "name": i.name,
                "unit": i.unit,
                "quantity": i.quantity or 0,
            }
            for i in items
        ],
        "suppliers": [
            {
                "id": s.id,
                "name": s.name,
                "phone": s.phone or "",
                "tax_id": s.tax_id or "",
            }
            for s in suppliers
        ],
        "stock_in": [
            {
                "id": r.id,
                "warehouse_code": r.warehouse_code,
                "supplier": r.supplier,
                "date": r.date,
            }
            for r in stock_in
        ],
        "stock_out": [
            {
                "id": r.id,
                "warehouse_code": r.warehouse_code,
                "recipient": r.recipient,
                "date": r.date,
            }
            for r in stock_out
        ],
    }
