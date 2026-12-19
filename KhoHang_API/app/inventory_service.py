"""inventory_service.py - Stock in/out business logic with atomic quantity updates.

This module centralizes the core warehouse logic: resolving item identifiers, updating
ItemModel.quantity, creating StockTransactionModel entries with trace metadata,
enforcing per-warehouse availability and 2-pass FIFO costing, safe voucher cancellation,
and multi-warehouse FIFO profit analysis.
"""

from datetime import datetime, timedelta, timezone
import re
from typing import Optional, List, Dict, Tuple, Any

from fastapi import HTTPException
from sqlalchemy.orm import Session
from sqlalchemy import case, func, or_, text

from . import schemas
from .database import (
    ItemModel,
    StockTransactionModel,
    StockInRecordModel,
    StockOutRecordModel,
    WarehouseModel,
    immediate_transaction,
)
from .enums import TransactionType, RecordStatus, PaymentMethod
from .rt_chat_ws import manager


def _get_attr(data: Any, field: str, default: Any = None) -> Any:
    if isinstance(data, dict):
        return data.get(field, default)
    return getattr(data, field, default)


def _format_db_dt(val: Any) -> str:
    if isinstance(val, datetime):
        if val.tzinfo is not None:
            val = val.astimezone(timezone.utc).replace(tzinfo=None)
        return val.strftime("%Y-%m-%d %H:%M:%S.%f")
    return str(val or "")


def _parse_iso_date(raw: Optional[str]) -> Optional[datetime]:
    if not raw or not str(raw).strip():
        return None
    try:
        return datetime.fromisoformat(str(raw).strip().replace("Z", "+00:00"))
    except ValueError:
        return None


def next_voucher_id(
    db: Session,
    table_name: str,
    kind: str,
    warehouse_code: str,
    date_str: str,
) -> str:
    """Compute the next sequential voucher ID numerically inside the current transaction."""
    if table_name not in ("stock_in_records", "stock_out_records"):
        raise ValueError(f"Unsupported voucher table: {table_name}")
    dt = _parse_iso_date(date_str) or datetime.now(timezone.utc)
    prefix = f"{warehouse_code}_{kind}_{dt.strftime('%m%y')}_"
    prefix_len = len(prefix)
    start_pos = prefix_len + 1
    upper = prefix[:-1] + chr(ord(prefix[-1]) + 1)

    row = db.execute(
        text(
            f"SELECT MAX(CAST(substr(id, :start_pos) AS INTEGER)) AS max_seq "
            f"FROM {table_name} "
            f"WHERE id >= :prefix AND id < :upper "
            f"AND length(id) > :prefix_len "
            f"AND substr(id, :start_pos) NOT GLOB '*[^0-9]*'"
        ),
        {
            "start_pos": start_pos,
            "prefix": prefix,
            "upper": upper,
            "prefix_len": prefix_len,
        },
    ).fetchone()
    next_seq = (int(row[0]) + 1) if (row and row[0] is not None) else 1
    return f"{prefix}{next_seq:04d}"


def ensure_warehouse_exists(db: Session, warehouse_code: str) -> None:
    if not warehouse_code or not db.query(WarehouseModel).filter(WarehouseModel.code == warehouse_code).first():
        raise HTTPException(status_code=400, detail=f"Không tìm thấy kho '{warehouse_code}'")


def resolve_item_by_identifier(
    db: Session,
    item_id: Optional[str],
    item_code: Optional[str],
    for_update: bool = False,
) -> ItemModel:
    """Resolve an item either by numeric item_id or by item_code/sku. Raises 400 if missing."""
    candidate = None
    query_builder = db.query(ItemModel)
    if for_update:
        query_builder = query_builder.with_for_update()

    if item_id is not None and str(item_id).strip() != "":
        try:
            candidate = query_builder.filter(ItemModel.id == int(str(item_id).strip())).first()
        except (TypeError, ValueError):
            candidate = None
    if not candidate and item_code:
        query_builder = db.query(ItemModel)
        if for_update:
            query_builder = query_builder.with_for_update()
        candidate = query_builder.filter(ItemModel.sku == item_code).first()
    if not candidate:
        raise HTTPException(
            status_code=400,
            detail=f"Không tìm thấy hàng hoá (item_id={item_id}, item_code={item_code})",
        )
    return candidate


def _materialize_item_payload(
    db_item: ItemModel,
    quantity: int,
    unit: str,
    price: float | None = None,
    cost: float | None = None,
    fifo: Optional[List[Dict[str, Any]]] = None,
) -> dict:
    """Materialize item data for storage, including COGS and optional FIFO allocation."""
    payload: Dict[str, Any] = {
        "item_id": str(db_item.id),
        "item_code": db_item.sku,
        "item_name": db_item.name,
        "quantity": quantity,
        "unit": unit,
        "price": price if price is not None else 0,
        "cost": cost if cost is not None else 0,
    }
    if fifo is not None:
        payload["fifo"] = fifo
    return payload


def _validate_and_get_sell_price(
    db_item: ItemModel,
    requested_price: float | None,
    item_name: str,
) -> Tuple[float, Optional[str]]:
    """Validate sell_price from client against ItemModel.price (database source of truth)."""
    db_price = float(getattr(db_item, "price", None) or 0)
    item_name_str = str(getattr(db_item, "name", item_name) or item_name)

    if requested_price is None or requested_price <= 0:
        audit_note = (
            f"[SECURITY] Price override: Client provided {requested_price}, "
            f"using database price {db_price:.2f} for '{item_name_str}'"
        )
        return db_price, audit_note

    requested_price = float(requested_price)

    if db_price <= 0:
        audit_note = (
            f"[AUDIT] Price set for '{item_name_str}': "
            f"Client requested {requested_price:.2f} (database price is 0.00). "
            f"Using requested price."
        )
        return requested_price, audit_note

    price_diff_percent = abs(requested_price - db_price) / db_price * 100
    if price_diff_percent <= 5:
        return requested_price, None

    if requested_price < db_price * 0.95:
        audit_note = (
            f"[SECURITY ALERT] Price reduction flagged for '{item_name_str}': "
            f"Client requested {requested_price:.2f}, database price {db_price:.2f} "
            f"(reduction: {((db_price - requested_price) / db_price * 100):.1f}%). "
            f"Using database price {db_price:.2f} to prevent fraud."
        )
        return db_price, audit_note

    if requested_price > db_price:
        audit_note = (
            f"[AUDIT] Price increase for '{item_name_str}': "
            f"Client requested {requested_price:.2f}, database price {db_price:.2f} "
            f"(increase: {((requested_price - db_price) / db_price * 100):.1f}%). "
            f"Using requested price."
        )
        return requested_price, audit_note

    return requested_price, None


# =============================================================
# 2-PASS FIFO & PER-WAREHOUSE STOCK AVAILABILITY
# =============================================================

def fifo_lines(db: Session, warehouse_code: str) -> Dict[str, List[tuple]]:
    """Non-cancelled voucher lines in a warehouse grouped by item_id, ordered chronologically."""
    events: List[tuple] = []

    in_records = (
        db.query(StockInRecordModel)
        .filter(
            StockInRecordModel.warehouse_code == warehouse_code,
            or_(
                StockInRecordModel.status.is_(None),
                StockInRecordModel.status != RecordStatus.CANCELLED.value,
            ),
        )
        .all()
    )
    for rec in in_records:
        created_str = _format_db_dt(rec.created_at)
        for line_idx, it in enumerate(rec.items or []):
            qty = int(_get_attr(it, "quantity", 0) or 0)
            if qty > 0:
                events.append((created_str, 0, str(rec.id), line_idx, qty, it))

    out_records = (
        db.query(StockOutRecordModel)
        .filter(
            StockOutRecordModel.warehouse_code == warehouse_code,
            or_(
                StockOutRecordModel.status.is_(None),
                StockOutRecordModel.status != RecordStatus.CANCELLED.value,
            ),
        )
        .all()
    )
    for rec in out_records:
        created_str = _format_db_dt(rec.created_at)
        for line_idx, it in enumerate(rec.items or []):
            qty = int(_get_attr(it, "quantity", 0) or 0)
            if qty > 0:
                events.append((created_str, 1, str(rec.id), line_idx, qty, it))

    events.sort(key=lambda e: (e[0], e[1], e[2], e[3]))
    by_item: Dict[str, List[tuple]] = {}
    for ev in events:
        item_key = str(_get_attr(ev[5], "item_id", "") or "")
        by_item.setdefault(item_key, []).append(ev)
    return by_item


def fifo_layers(
    db: Session,
    item_id: int,
    warehouse_code: str,
    lines: Optional[Dict[str, List[tuple]]] = None,
) -> Dict[str, Dict[str, Any]]:
    """Compute remaining FIFO layers ('<stock_in_id>#<line>') via 2-pass replay."""
    if lines is None:
        lines = fifo_lines(db, warehouse_code)
    events = lines.get(str(item_id), [])

    # Pass 1: load all non-cancelled stock-in layers and subtract explicit 'fifo' allocations
    layers: Dict[str, Dict[str, Any]] = {}
    for created_at, kind, rec_id, line_idx, qty, it in events:
        if kind == 0:
            layers[f"{rec_id}#{line_idx}"] = {
                "qty": qty,
                "price": float(_get_attr(it, "price", 0) or 0),
                "created_at": created_at,
            }

    for _, kind, _, _, _, it in events:
        fifo_alloc = _get_attr(it, "fifo", None)
        if kind == 1 and isinstance(fifo_alloc, list):
            for part in fifo_alloc:
                if not isinstance(part, dict):
                    continue
                layer_key = part.get("layer")
                if layer_key is not None and layer_key in layers:
                    layers[layer_key]["qty"] = max(0, layers[layer_key]["qty"] - int(part.get("qty", 0) or 0))

    # Pass 2: replay legacy stock-outs without stored 'fifo' allocations chronologically
    for out_created_at, kind, _, _, qty, it in events:
        fifo_alloc = _get_attr(it, "fifo", None)
        if kind == 1 and not isinstance(fifo_alloc, list):
            remaining = qty
            for layer_key, layer in layers.items():
                if remaining <= 0:
                    break
                if layer["created_at"] > out_created_at or layer["qty"] <= 0:
                    continue
                take = min(layer["qty"], remaining)
                layer["qty"] -= take
                remaining -= take

    return {
        k: {"qty": v["qty"], "price": v["price"], "created_at": v["created_at"]}
        for k, v in layers.items()
        if v["qty"] > 0
    }


def fifo_issue(
    layers: Dict[str, Dict[str, Any]],
    quantity: int,
    list_price: float,
) -> Tuple[float, List[Dict[str, Any]]]:
    """Consume quantity units oldest-first from layers in-place. Excess uses list_price with layer=None."""
    total_cost = 0.0
    parts: List[Dict[str, Any]] = []
    remaining = quantity

    for key, layer in layers.items():
        if remaining <= 0:
            break
        take = min(int(layer["qty"]), remaining)
        if take <= 0:
            continue
        layer["qty"] -= take
        unit_price = float(layer["price"])
        total_cost += take * unit_price
        parts.append({"layer": str(key), "qty": take, "price": unit_price})
        remaining -= take

    if remaining > 0:
        total_cost += remaining * list_price
        parts.append({"layer": None, "qty": remaining, "price": list_price})

    return float(total_cost), parts


def _sum_layer_qty(layers: Dict[str, Dict[str, Any]]) -> int:
    return sum(int(layer.get("qty", 0) or 0) for layer in layers.values())


def _unlayered_voucher_outs(
    db: Session,
    warehouse_code: str,
    lines: Optional[Dict[str, List[tuple]]] = None,
) -> Dict[int, List[tuple]]:
    """
    Unlayered voucher stock-out events per item for a warehouse:
    {item_id: [(created_at, seq, qty), ...]}.
    Captures explicit 'fifo' parts with layer=None (or missing layer) plus Pass-2 legacy excess.
    """
    if lines is None:
        lines = fifo_lines(db, warehouse_code)
    out: Dict[int, List[tuple]] = {}
    for item_key, events in lines.items():
        if not str(item_key).isdigit():
            continue
        item_id = int(item_key)
        layers: Dict[str, Dict[str, Any]] = {}
        for created_at, kind, rec_id, line_idx, qty, _it in events:
            if kind == 0:
                layers[f"{rec_id}#{line_idx}"] = {"qty": qty, "created_at": created_at}

        seq = 0
        item_outs: List[tuple] = []
        for out_created_at, kind, _, _, _, it in events:
            fifo_alloc = _get_attr(it, "fifo", None)
            if kind == 1 and isinstance(fifo_alloc, list):
                for part in fifo_alloc:
                    if not isinstance(part, dict):
                        continue
                    part_qty = int(part.get("qty", 0) or 0)
                    if part_qty <= 0:
                        continue
                    layer_key = part.get("layer")
                    if layer_key is not None and layer_key in layers:
                        layers[layer_key]["qty"] = max(0, layers[layer_key]["qty"] - part_qty)
                    else:
                        item_outs.append((out_created_at, seq, part_qty))
                        seq += 1

        for out_created_at, kind, _, _, qty, it in events:
            fifo_alloc = _get_attr(it, "fifo", None)
            if kind == 1 and not isinstance(fifo_alloc, list):
                remaining = qty
                for layer in layers.values():
                    if remaining <= 0:
                        break
                    if layer["created_at"] > out_created_at or layer["qty"] <= 0:
                        continue
                    take = min(layer["qty"], remaining)
                    layer["qty"] -= take
                    remaining -= take
                if remaining > 0:
                    item_outs.append((out_created_at, seq, remaining))
                    seq += 1

        if item_outs:
            out[item_id] = item_outs
    return out


def manual_net_by_warehouse(
    db: Session,
    item_id: Optional[int] = None,
    lines_by_warehouse: Optional[Dict[str, Dict[str, List[tuple]]]] = None,
) -> Dict[str, Dict[int, int]]:
    """
    Effective net manual warehouse-scoped adjustments (voucher_id IS NULL), replayed
    chronologically with unlayered voucher stock-outs so manual stock-in consumed by a
    stock-out voucher cannot be spent again against another warehouse.
    """
    q = db.query(StockTransactionModel).filter(
        StockTransactionModel.voucher_id.is_(None),
        StockTransactionModel.warehouse_code.isnot(None),
        StockTransactionModel.warehouse_code != "",
    )
    if item_id is not None:
        q = q.filter(StockTransactionModel.item_id == item_id)
    rows = q.order_by(StockTransactionModel.timestamp.asc(), StockTransactionModel.id.asc()).all()

    manual_events: Dict[str, Dict[int, List[tuple]]] = {}
    for row in rows:
        wh = str(row.warehouse_code or "")
        iid = int(row.item_id)
        qty = int(row.quantity or 0)
        if not wh or qty <= 0:
            continue
        ts_str = _format_db_dt(row.timestamp)
        if row.type == TransactionType.IN.value:
            manual_events.setdefault(wh, {}).setdefault(iid, []).append((ts_str, 0, int(row.id), qty))
        elif row.type == TransactionType.OUT.value:
            manual_events.setdefault(wh, {}).setdefault(iid, []).append((ts_str, 1, int(row.id), qty))

    if not manual_events:
        return {}

    local_cache: Dict[str, Dict[str, List[tuple]]] = {}
    out: Dict[str, Dict[int, int]] = {}
    for wh, items_map in manual_events.items():
        if lines_by_warehouse is not None:
            if wh not in lines_by_warehouse:
                lines_by_warehouse[wh] = fifo_lines(db, wh)
            wh_lines = lines_by_warehouse[wh]
        else:
            if wh not in local_cache:
                local_cache[wh] = fifo_lines(db, wh)
            wh_lines = local_cache[wh]
        unlayered_by_item = _unlayered_voucher_outs(db, wh, wh_lines)

        for iid, events in items_map.items():
            for out_ts, seq, out_qty in unlayered_by_item.get(iid, []):
                events.append((out_ts, 2, seq, out_qty))
            events.sort(key=lambda e: (e[0], e[1], e[2]))

            manual_pool = 0
            layer_deficit = 0
            for _, kind, _, qty in events:
                if kind == 0:
                    manual_pool += qty
                elif kind == 1:
                    take = min(manual_pool, qty)
                    manual_pool -= take
                    layer_deficit += qty - take
                else:
                    manual_pool = max(0, manual_pool - qty)
            out.setdefault(wh, {})[iid] = manual_pool - layer_deficit
    return out


def all_allocated_warehouse_codes(db: Session) -> List[str]:
    """All warehouse codes holding non-cancelled stock-in vouchers or manual warehouse adjustments."""
    voucher_rows = (
        db.query(StockInRecordModel.warehouse_code)
        .filter(
            or_(
                StockInRecordModel.status.is_(None),
                StockInRecordModel.status != RecordStatus.CANCELLED.value,
            ),
        )
        .distinct()
        .all()
    )
    manual_rows = (
        db.query(StockTransactionModel.warehouse_code)
        .filter(
            StockTransactionModel.voucher_id.is_(None),
            StockTransactionModel.warehouse_code.isnot(None),
            StockTransactionModel.warehouse_code != "",
        )
        .distinct()
        .all()
    )
    seen = []
    seen_set = set()
    for (code,) in list(voucher_rows) + list(manual_rows):
        code_str = str(code or "")
        if code_str and code_str not in seen_set:
            seen_set.add(code_str)
            seen.append(code_str)
    return seen


def _other_warehouses_remaining(
    db: Session,
    item_id: int,
    exclude_warehouse: str,
    lines_by_warehouse: Dict[str, Dict[str, List[tuple]]],
    manual_net: Dict[str, Dict[int, int]],
    all_wh_codes: Optional[List[str]] = None,
) -> int:
    codes = all_wh_codes if all_wh_codes is not None else all_allocated_warehouse_codes(db)
    total_other = 0
    for code_str in codes:
        if not code_str or code_str == exclude_warehouse:
            continue
        if code_str not in lines_by_warehouse:
            lines_by_warehouse[code_str] = fifo_lines(db, code_str)
        r_voucher = _sum_layer_qty(fifo_layers(db, item_id, code_str, lines_by_warehouse[code_str]))
        total_other += max(0, r_voucher + manual_net.get(code_str, {}).get(item_id, 0))
    return total_other


def available_stock_in_warehouse(
    db: Session,
    item_id: int,
    warehouse_code: str,
    q_global: Optional[int] = None,
    current_layers: Optional[Dict[str, Dict[str, Any]]] = None,
    lines_by_warehouse: Optional[Dict[str, Dict[str, List[tuple]]]] = None,
    manual_net: Optional[Dict[str, Dict[int, int]]] = None,
    all_wh_codes: Optional[List[str]] = None,
) -> int:
    """
    Leak-free per-warehouse availability compatible with unallocated opening stock
    and warehouse-scoped manual adjustments (voucher_id IS NULL):
      R'_w = max(0, sum remainingQty(fifo_layers(item_id, w)) + manualIn_w - manualOut_w)
      U    = max(0, Q_global - sum_{w'} R'_{w'})
      A_w  = min(R'_w + U, max(0, Q_global))
    """
    if q_global is None:
        item = db.query(ItemModel).filter(ItemModel.id == item_id).first()
        q_global = int(item.quantity or 0) if item else 0
    if lines_by_warehouse is None:
        lines_by_warehouse = {}
    if current_layers is None:
        if warehouse_code not in lines_by_warehouse:
            lines_by_warehouse[warehouse_code] = fifo_lines(db, warehouse_code)
        current_layers = fifo_layers(db, item_id, warehouse_code, lines_by_warehouse[warehouse_code])
    if manual_net is None:
        manual_net = manual_net_by_warehouse(db, item_id, lines_by_warehouse)

    r_w = max(0, _sum_layer_qty(current_layers) + manual_net.get(warehouse_code, {}).get(item_id, 0))
    r_other = _other_warehouses_remaining(db, item_id, warehouse_code, lines_by_warehouse, manual_net, all_wh_codes)
    unallocated = max(0, q_global - (r_w + r_other))
    return min(r_w + unallocated, max(0, q_global))


def calculate_fifo_cost(db: Session, item_id: int, warehouse_code: str, quantity: int) -> Tuple[float, List[Dict]]:
    """Backwards-compatible wrapper using 2-pass FIFO layers."""
    layers = fifo_layers(db, item_id, warehouse_code)
    db_item = db.query(ItemModel).filter(ItemModel.id == item_id).first()
    fallback_price = float(getattr(db_item, "price", 0) or 0) if db_item else 0.0
    total_cost, parts = fifo_issue(layers, quantity, fallback_price)
    breakdown = [
        {
            "stock_in_id": p["layer"].split("#")[0] if p["layer"] else "fallback",
            "quantity": p["qty"],
            "unit_price": p["price"],
            "subtotal": p["qty"] * p["price"],
        }
        for p in parts
    ]
    return total_cost, breakdown


# =============================================================
# CREATE STOCK IN / STOCK OUT
# =============================================================

async def create_stock_in_record(
    db: Session,
    data: schemas.StockInBatchCreate,
    record_id: Optional[str],
    current_user: Optional[dict],
) -> StockInRecordModel:
    """Create stock-in voucher, update inventory, and log transactions atomically."""
    now = datetime.now(timezone.utc)
    actor_id = current_user.get("id") if current_user else None
    items_payload = []

    with immediate_transaction(db):
        ensure_warehouse_exists(db, data.warehouse_code)
        if not record_id:
            record_id = next_voucher_id(db, "stock_in_records", "PN", data.warehouse_code, data.date)

        sorted_items = sorted(data.items, key=lambda x: x.item_id if x.item_id else x.item_code or "")

        for item in sorted_items:
            db_item = resolve_item_by_identifier(db, item.item_id, item.item_code, for_update=True)
            db_item.quantity = (db_item.quantity or 0) + item.quantity  # type: ignore
            db_item.updated_at = now  # type: ignore

            items_payload.append(_materialize_item_payload(db_item, item.quantity, item.unit, item.price))

            db.add(
                StockTransactionModel(
                    type=TransactionType.IN.value,
                    item_id=db_item.id,
                    quantity=item.quantity,
                    note=data.note or "",
                    timestamp=now,
                    warehouse_code=data.warehouse_code,
                    voucher_id=record_id,
                    actor_user_id=actor_id,
                )
            )

        total_qty = sum(i["quantity"] for i in items_payload)
        total_amt = sum((i["price"] or 0) * i["quantity"] for i in items_payload)

        record = StockInRecordModel(
            id=record_id,
            warehouse_code=data.warehouse_code,
            supplier=data.supplier,
            date=data.date,
            note=data.note or "",
            tax_rate=data.tax_rate or 0.0,
            payment_method=getattr(data, "payment_method", PaymentMethod.CASH.value) or PaymentMethod.CASH.value,
            payment_bank_account=getattr(data, "payment_bank_account", "") or "",
            payment_bank_name=getattr(data, "payment_bank_name", "") or "",
            items=items_payload,
            total_quantity=total_qty,
            total_amount=total_amt,
            status=RecordStatus.COMPLETED.value,
            created_at=now,
        )
        db.add(record)
        db.flush()
        created_record_id = str(record.id)

    await manager.broadcast_system_event("inventory:updated", {"type": "stock_in", "record_id": created_record_id})
    return record


async def create_stock_out_record(
    db: Session,
    data: schemas.StockOutBatchCreate,
    record_id: Optional[str],
    current_user: Optional[dict],
) -> StockOutRecordModel:
    """Create stock-out voucher with per-warehouse availability check and 2-pass FIFO costing."""
    norm_purpose = re.sub(r"\s+", " ", (data.purpose or "").strip())
    if not norm_purpose:
        raise HTTPException(status_code=400, detail="Mục đích xuất kho không được để trống")
    canonical_purpose = "Bán hàng" if norm_purpose.lower() == "bán hàng" else norm_purpose

    now = datetime.now(timezone.utc)
    actor_id = current_user.get("id") if current_user else None
    items_payload = []
    price_audit_notes = []

    with immediate_transaction(db):
        ensure_warehouse_exists(db, data.warehouse_code)
        if not record_id:
            record_id = next_voucher_id(db, "stock_out_records", "PX", data.warehouse_code, data.date)

        sorted_items = sorted(data.items, key=lambda x: x.item_id if x.item_id else x.item_code or "")
        lines_by_warehouse: Dict[str, Dict[str, List[tuple]]] = {
            data.warehouse_code: fifo_lines(db, data.warehouse_code)
        }
        layers_by_item: Dict[int, Dict[str, Dict[str, Any]]] = {}
        manual_net = manual_net_by_warehouse(db, None, lines_by_warehouse)
        all_wh_codes = all_allocated_warehouse_codes(db)

        for item in sorted_items:
            db_item = resolve_item_by_identifier(db, item.item_id, item.item_code, for_update=True)
            item_db_id = int(getattr(db_item, "id", 0) or 0)
            q_global = int(db_item.quantity or 0)

            if item_db_id not in layers_by_item:
                layers_by_item[item_db_id] = fifo_layers(
                    db, item_db_id, data.warehouse_code, lines_by_warehouse[data.warehouse_code]
                )

            available = available_stock_in_warehouse(
                db,
                item_db_id,
                data.warehouse_code,
                q_global=q_global,
                current_layers=layers_by_item[item_db_id],
                lines_by_warehouse=lines_by_warehouse,
                manual_net=manual_net,
                all_wh_codes=all_wh_codes,
            )
            if available < item.quantity:
                raise HTTPException(
                    status_code=400,
                    detail=f"Không đủ tồn kho cho hàng hoá {db_item.name} (có {available}, cần {item.quantity})",
                )

            db_item.quantity = q_global - item.quantity  # type: ignore
            db_item.updated_at = now  # type: ignore

            if canonical_purpose == "Bán hàng":
                validated_price, price_audit_note = _validate_and_get_sell_price(
                    db_item,
                    item.sell_price,
                    str(db_item.name),
                )
                if price_audit_note:
                    price_audit_notes.append(price_audit_note)
            else:
                validated_price = float(item.sell_price) if item.sell_price is not None else 0.0

            list_price = float(getattr(db_item, "price", 0) or 0)
            fifo_cost, allocation = fifo_issue(layers_by_item[item_db_id], item.quantity, list_price)
            unlayered_taken = sum(
                int(part.get("qty", 0) or 0) for part in allocation if part.get("layer") is None
            )
            wh_manual = manual_net.get(data.warehouse_code)
            if unlayered_taken > 0 and wh_manual is not None and wh_manual.get(item_db_id, 0) > 0:
                wh_manual[item_db_id] = max(0, wh_manual[item_db_id] - unlayered_taken)
            avg_cost_per_unit = fifo_cost / item.quantity if item.quantity > 0 else 0.0

            items_payload.append(
                _materialize_item_payload(
                    db_item,
                    item.quantity,
                    item.unit,
                    price=validated_price,
                    cost=avg_cost_per_unit,
                    fifo=allocation,
                )
            )

            db.add(
                StockTransactionModel(
                    type=TransactionType.OUT.value,
                    item_id=db_item.id,
                    quantity=item.quantity,
                    note=data.note or "",
                    timestamp=now,
                    warehouse_code=data.warehouse_code,
                    voucher_id=record_id,
                    actor_user_id=actor_id,
                )
            )

        total_qty = sum(i["quantity"] for i in items_payload)
        total_amt = None
        if canonical_purpose == "Bán hàng":
            total_amt = sum((i["price"] or 0) * i["quantity"] for i in items_payload)

        combined_note = str(data.note or "").strip()
        if price_audit_notes:
            combined_note = (combined_note + "\n" + "\n".join(price_audit_notes)).strip()

        record = StockOutRecordModel(
            id=record_id,
            warehouse_code=data.warehouse_code,
            recipient=data.recipient,
            purpose=canonical_purpose,
            date=data.date,
            note=combined_note,
            tax_rate=data.tax_rate or 0.0,
            payment_method=getattr(data, "payment_method", PaymentMethod.CASH.value) or PaymentMethod.CASH.value,
            payment_bank_account=getattr(data, "payment_bank_account", "") or "",
            payment_bank_name=getattr(data, "payment_bank_name", "") or "",
            items=items_payload,
            total_quantity=total_qty,
            total_amount=total_amt,
            status=RecordStatus.COMPLETED.value,
            created_at=now,
        )
        db.add(record)
        db.flush()
        created_record_id = str(record.id)

    await manager.broadcast_system_event("inventory:updated", {"type": "stock_out", "record_id": created_record_id})
    return record


# =============================================================
# CANCEL STOCK IN / STOCK OUT
# =============================================================

async def cancel_stock_in_record(
    db: Session,
    record: StockInRecordModel,
    actor_user_id: Optional[str],
) -> StockInRecordModel:
    """Rollback stock-in voucher after verifying FIFO layers are unconsumed and locking cancellation atomically."""
    if str(record.status or "") == RecordStatus.CANCELLED.value:
        return record

    now = datetime.now(timezone.utc)
    rec_id = str(record.id)
    did_cancel = False
    tx_count = 0

    with immediate_transaction(db):
        fresh = db.query(StockInRecordModel).filter(StockInRecordModel.id == rec_id).first()
        if not fresh:
            raise HTTPException(status_code=404, detail="Không tìm thấy phiếu nhập kho")
        if str(fresh.status or "") == RecordStatus.CANCELLED.value:
            return fresh

        raw_items = fresh.items or []
        wh_code = str(fresh.warehouse_code)
        lines_by_warehouse = {wh_code: fifo_lines(db, wh_code)}
        layers_cache: Dict[int, Dict[str, Dict[str, Any]]] = {}
        aggregated: Dict[int, Dict[str, Any]] = {}

        # Check FIFO consumption using raw JSON line indices BEFORE sorting/dedup.
        for raw_idx, item in enumerate(raw_items):
            qty = int(_get_attr(item, "quantity", 0) or 0)
            if qty <= 0:
                continue
            item_name = str(_get_attr(item, "item_name", "Unknown") or "Unknown")
            price_per_unit = float(_get_attr(item, "price", 0) or 0)
            db_item = resolve_item_by_identifier(
                db,
                _get_attr(item, "item_id"),
                _get_attr(item, "item_code"),
                for_update=True,
            )
            item_id = int(db_item.id)
            if item_id not in layers_cache:
                layers_cache[item_id] = fifo_layers(db, item_id, wh_code, lines_by_warehouse[wh_code])

            layer_key = f"{fresh.id}#{raw_idx}"
            remaining = int((layers_cache[item_id].get(layer_key) or {}).get("qty", 0))
            if remaining < qty:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        f"Không thể hủy phiếu nhập {fresh.id}: lô hàng '{item_name}' "
                        f"đã được tiêu thụ FIFO (còn {remaining}/{qty})"
                    ),
                )

            if item_id not in aggregated:
                aggregated[item_id] = {
                    "db_item": db_item,
                    "name": item_name,
                    "total_qty": 0,
                    "lines": [],
                }
            aggregated[item_id]["total_qty"] += qty
            aggregated[item_id]["lines"].append((qty, price_per_unit))

        for item_id in sorted(aggregated.keys()):
            entry = aggregated[item_id]
            q_global = int(entry["db_item"].quantity or 0)
            available = available_stock_in_warehouse(
                db,
                item_id,
                wh_code,
                q_global=q_global,
                current_layers=layers_cache.get(item_id),
                lines_by_warehouse=lines_by_warehouse,
            )
            if available < entry["total_qty"]:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Không đủ tồn kho để hủy phiếu nhập {fresh.id} cho hàng '{entry['name']}': "
                        f"hiện có {available}, cần trừ {entry['total_qty']}. "
                        f"Tồn kho có thể đã bị thay đổi bởi phiếu khác."
                    ),
                )

        cancelled_by = actor_user_id or "system"
        audit_entry = f"[CANCELLED by {cancelled_by} at {now.isoformat()}]"
        new_note = f"{str(fresh.note or '').strip()}\n{audit_entry}".strip()

        res = db.execute(
            text(
                "UPDATE stock_in_records SET status = :st, note = :note "
                "WHERE id = :id AND (status IS NULL OR status != :st)"
            ),
            {"st": RecordStatus.CANCELLED.value, "note": new_note, "id": rec_id},
        )
        if res.rowcount == 1:
            did_cancel = True
            for item_id in sorted(aggregated.keys()):
                entry = aggregated[item_id]
                db_item = entry["db_item"]
                db_item.quantity = int(db_item.quantity or 0) - entry["total_qty"]  # type: ignore
                db_item.updated_at = now  # type: ignore

                for qty, price_per_unit in entry["lines"]:
                    total_cost = price_per_unit * qty
                    transaction_note = (
                        f"Cancel stock-in {rec_id} | "
                        f"Original cost: {price_per_unit:.2f}/unit × {qty} = {total_cost:.2f}"
                    )
                    db.add(
                        StockTransactionModel(
                            type=TransactionType.OUT.value,
                            item_id=item_id,
                            quantity=qty,
                            note=transaction_note,
                            timestamp=now,
                            warehouse_code=wh_code,
                            voucher_id=rec_id,
                            actor_user_id=actor_user_id,
                        )
                    )
                    tx_count += 1
        db.flush()

    if did_cancel:
        await manager.broadcast_system_event(
            "inventory:updated",
            {
                "type": "cancel_stock_in",
                "record_id": rec_id,
                "total_items_removed": tx_count,
            },
        )
    refreshed = db.query(StockInRecordModel).filter(StockInRecordModel.id == rec_id).first()
    return refreshed or record


async def cancel_stock_out_record(
    db: Session,
    record: StockOutRecordModel,
    actor_user_id: Optional[str],
) -> StockOutRecordModel:
    """Rollback stock-out voucher with aggregated capacity validation and atomic cancellation lock."""
    if str(record.status or "") == RecordStatus.CANCELLED.value:
        return record

    now = datetime.now(timezone.utc)
    rec_id = str(record.id)
    did_cancel = False
    tx_count = 0

    with immediate_transaction(db):
        fresh = db.query(StockOutRecordModel).filter(StockOutRecordModel.id == rec_id).first()
        if not fresh:
            raise HTTPException(status_code=404, detail="Không tìm thấy phiếu xuất kho")
        if str(fresh.status or "") == RecordStatus.CANCELLED.value:
            return fresh

        wh_code = str(fresh.warehouse_code)
        aggregated: Dict[int, Dict[str, Any]] = {}
        sorted_items = sorted(
            fresh.items or [],
            key=lambda x: str(_get_attr(x, "item_id") or _get_attr(x, "item_code") or ""),
        )
        for item in sorted_items:
            qty = int(_get_attr(item, "quantity", 0) or 0)
            if qty <= 0:
                continue
            cost_per_unit = float(_get_attr(item, "cost", 0) or 0)
            item_name = str(_get_attr(item, "item_name", "Unknown") or "Unknown")
            db_item = resolve_item_by_identifier(
                db,
                _get_attr(item, "item_id"),
                _get_attr(item, "item_code"),
                for_update=True,
            )
            item_id = int(db_item.id)
            if item_id not in aggregated:
                aggregated[item_id] = {
                    "db_item": db_item,
                    "name": item_name,
                    "total_qty": 0,
                    "lines": [],
                }
            aggregated[item_id]["total_qty"] += qty
            aggregated[item_id]["lines"].append((qty, cost_per_unit))

        max_capacity = 10000
        for item_id in sorted(aggregated.keys()):
            entry = aggregated[item_id]
            current_qty = int(entry["db_item"].quantity or 0)
            proposed_qty = current_qty + entry["total_qty"]
            if proposed_qty > max_capacity:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Dung lượng kho vượt giới hạn cho '{entry['name']}': "
                        f"hiện có {current_qty}, hoàn lại {entry['total_qty']} → "
                        f"tổng {proposed_qty} (tối đa {max_capacity}). "
                        f"Vui lòng liên hệ quản lý kho."
                    ),
                )

        cancelled_by = actor_user_id or "system"
        audit_entry = f"[CANCELLED by {cancelled_by} at {now.isoformat()}]"
        new_note = f"{str(fresh.note or '').strip()}\n{audit_entry}".strip()

        res = db.execute(
            text(
                "UPDATE stock_out_records SET status = :st, note = :note "
                "WHERE id = :id AND (status IS NULL OR status != :st)"
            ),
            {"st": RecordStatus.CANCELLED.value, "note": new_note, "id": rec_id},
        )
        if res.rowcount == 1:
            did_cancel = True
            for item_id in sorted(aggregated.keys()):
                entry = aggregated[item_id]
                db_item = entry["db_item"]
                db_item.quantity = int(db_item.quantity or 0) + entry["total_qty"]  # type: ignore
                db_item.updated_at = now  # type: ignore

                for qty, cost_per_unit in entry["lines"]:
                    total_cost = cost_per_unit * qty
                    transaction_note = (
                        f"Restock from cancelled stock-out {rec_id} | "
                        f"Original COGS: {cost_per_unit:.2f}/unit × {qty} = {total_cost:.2f}"
                    )
                    db.add(
                        StockTransactionModel(
                            type=TransactionType.IN.value,
                            item_id=item_id,
                            quantity=qty,
                            note=transaction_note,
                            timestamp=now,
                            warehouse_code=wh_code,
                            voucher_id=rec_id,
                            actor_user_id=actor_user_id,
                        )
                    )
                    tx_count += 1
        db.flush()

    if did_cancel:
        await manager.broadcast_system_event(
            "inventory:updated",
            {
                "type": "cancel_stock_out",
                "record_id": rec_id,
                "total_items_restored": tx_count,
            },
        )
    refreshed = db.query(StockOutRecordModel).filter(StockOutRecordModel.id == rec_id).first()
    return refreshed or record


# =============================================================
# FIFO PROFIT ANALYSIS & MULTI-WAREHOUSE VALUATION
# =============================================================

def profit_analysis(
    db: Session,
    warehouse_code: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Compute FIFO revenue, COGS, gross profit, margin, and live FIFO inventory valuation
    across all warehouses (never filtering warehouses.is_active).
    """
    wh_filter = warehouse_code.strip() if (warehouse_code and warehouse_code.strip()) else None

    sales_q = db.query(StockOutRecordModel).filter(
        or_(
            StockOutRecordModel.status.is_(None),
            StockOutRecordModel.status != RecordStatus.CANCELLED.value,
        ),
        StockOutRecordModel.purpose == "Bán hàng",
    )
    if wh_filter:
        sales_q = sales_q.filter(StockOutRecordModel.warehouse_code == wh_filter)
    if date_from and date_from.strip():
        sales_q = sales_q.filter(StockOutRecordModel.date >= date_from.strip())
    if date_to and date_to.strip():
        dt_to_str = date_to.strip()
        if re.match(r"^\d{4}-\d{2}-\d{2}$", dt_to_str):
            dt_to = _parse_iso_date(dt_to_str)
            if dt_to:
                next_day = (dt_to + timedelta(days=1)).strftime("%Y-%m-%d")
                sales_q = sales_q.filter(StockOutRecordModel.date < next_day)
            else:
                sales_q = sales_q.filter(StockOutRecordModel.date <= dt_to_str)
        else:
            sales_q = sales_q.filter(StockOutRecordModel.date <= dt_to_str)

    all_warehouses = db.query(WarehouseModel).order_by(WarehouseModel.id.asc()).all()

    warehouse_names: Dict[str, str] = {}
    by_warehouse: Dict[str, Dict[str, Any]] = {}
    for wh in all_warehouses:
        code = str(wh.code)
        warehouse_names[code] = str(wh.name)
        if not wh_filter or code == wh_filter:
            by_warehouse[code] = {
                "warehouse_code": code,
                "warehouse_name": str(wh.name),
                "revenue": 0.0,
                "cogs": 0.0,
                "profit": 0.0,
                "margin_percent": 0.0,
                "fifo_inventory_value": 0.0,
            }

    total_revenue = 0.0
    total_cogs = 0.0
    by_item: Dict[str, Dict[str, Any]] = {}
    monthly: Dict[str, Dict[str, float]] = {}

    for rec in sales_q.all():
        wh = str(rec.warehouse_code)
        if wh not in by_warehouse:
            by_warehouse[wh] = {
                "warehouse_code": wh,
                "warehouse_name": warehouse_names.get(wh, wh),
                "revenue": 0.0,
                "cogs": 0.0,
                "profit": 0.0,
                "margin_percent": 0.0,
                "fifo_inventory_value": 0.0,
            }
        dt = _parse_iso_date(rec.date) or (rec.created_at if isinstance(rec.created_at, datetime) else None)
        ym = dt.strftime("%Y-%m") if dt else None
        if ym and ym not in monthly:
            monthly[ym] = {"revenue": 0.0, "cogs": 0.0, "profit": 0.0}

        for it in rec.items or []:
            qty = int(_get_attr(it, "quantity", 0) or 0)
            if qty <= 0:
                continue
            sp = _get_attr(it, "sell_price", None)
            sell_price = float(sp) if sp is not None else float(_get_attr(it, "price", 0.0) or 0.0)
            unit_cost = float(_get_attr(it, "cost", 0.0) or 0.0)
            rev = qty * sell_price
            cogs = qty * unit_cost
            profit = rev - cogs

            total_revenue += rev
            total_cogs += cogs

            by_warehouse[wh]["revenue"] += rev
            by_warehouse[wh]["cogs"] += cogs
            by_warehouse[wh]["profit"] += profit

            if ym:
                monthly[ym]["revenue"] += rev
                monthly[ym]["cogs"] += cogs
                monthly[ym]["profit"] += profit

            item_id_val = str(_get_attr(it, "item_id", "") or "")
            item_code_val = str(_get_attr(it, "item_code", "") or "")
            item_key = item_id_val or item_code_val
            if item_key not in by_item:
                by_item[item_key] = {
                    "item_id": item_id_val,
                    "sku": item_code_val,
                    "name": str(_get_attr(it, "item_name", "") or ""),
                    "unit": str(_get_attr(it, "unit", "") or ""),
                    "quantity_sold": 0,
                    "revenue": 0.0,
                    "cogs": 0.0,
                    "profit": 0.0,
                    "margin_percent": 0.0,
                }
            by_item[item_key]["quantity_sold"] += qty
            by_item[item_key]["revenue"] += rev
            by_item[item_key]["cogs"] += cogs
            by_item[item_key]["profit"] += profit

    # Compute remaining FIFO inventory valuation globally across all warehouses capped to physical stock,
    # then project to the requested warehouse filter so filtered and unfiltered totals agree 1:1.
    manual_out_by_wh: Dict[str, Dict[int, int]] = {}
    manual_out_rows = (
        db.query(
            StockTransactionModel.warehouse_code,
            StockTransactionModel.item_id,
            func.sum(StockTransactionModel.quantity),
        )
        .filter(
            StockTransactionModel.voucher_id.is_(None),
            StockTransactionModel.warehouse_code.isnot(None),
            StockTransactionModel.warehouse_code != "",
            StockTransactionModel.type == TransactionType.OUT.value,
        )
        .group_by(StockTransactionModel.warehouse_code, StockTransactionModel.item_id)
        .all()
    )
    for wh_code_val, item_id_val, total_out_val in manual_out_rows:
        manual_out_by_wh.setdefault(str(wh_code_val), {})[int(item_id_val)] = int(total_out_val or 0)

    pooled_layers: Dict[int, List[Dict[str, Any]]] = {}
    for wh_row in all_warehouses:
        wh = str(wh_row.code)
        wh_id = int(wh_row.id)
        wh_lines = fifo_lines(db, wh)
        for item_id_key in wh_lines.keys():
            if not item_id_key or not item_id_key.isdigit():
                continue
            item_id_int = int(item_id_key)
            layers = fifo_layers(db, item_id_int, wh, wh_lines)
            manual_out = manual_out_by_wh.get(wh, {}).get(item_id_int, 0)
            if manual_out > 0:
                rem = manual_out
                for layer in layers.values():
                    if rem <= 0:
                        break
                    take = min(int(layer["qty"]), rem)
                    layer["qty"] -= take
                    rem -= take
            for layer_key, layer in layers.items():
                qty = int(layer.get("qty", 0) or 0)
                if qty <= 0:
                    continue
                parts = str(layer_key).split("#", 1)
                rec_id = parts[0]
                line_idx = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
                pooled_layers.setdefault(item_id_int, []).append(
                    {
                        "warehouse_code": wh,
                        "warehouse_id": wh_id,
                        "created_at": str(layer.get("created_at", "") or ""),
                        "rec_id": rec_id,
                        "line_idx": line_idx,
                        "qty": qty,
                        "price": float(layer.get("price", 0.0) or 0.0),
                    }
                )

    item_ids = list(pooled_layers.keys())
    item_qty_map: Dict[int, int] = {}
    if item_ids:
        for row_id, row_qty in db.query(ItemModel.id, ItemModel.quantity).filter(ItemModel.id.in_(item_ids)).all():
            item_qty_map[int(row_id)] = int(row_qty or 0)

    valued_by_warehouse: Dict[str, float] = {}
    for item_id_int, item_layers in pooled_layers.items():
        budget = max(0, item_qty_map.get(item_id_int, 0))
        if budget <= 0:
            continue
        item_layers.sort(
            key=lambda l: (l["created_at"], l["warehouse_id"], l["rec_id"], l["line_idx"]),
            reverse=True,
        )
        for layer in item_layers:
            if budget <= 0:
                break
            counted = min(layer["qty"], budget)
            wh_code_key = layer["warehouse_code"]
            valued_by_warehouse[wh_code_key] = valued_by_warehouse.get(wh_code_key, 0.0) + (counted * layer["price"])
            budget -= counted

    total_fifo_value = 0.0
    for wh in list(by_warehouse.keys()):
        wh_value = float(valued_by_warehouse.get(wh, 0.0))
        by_warehouse[wh]["fifo_inventory_value"] = round(wh_value, 2)
        total_fifo_value += wh_value

    def _margin(profit_val: float, rev_val: float) -> float:
        return round((profit_val / rev_val) * 100.0, 2) if rev_val > 0.0 else 0.0

    item_rows = []
    for row in by_item.values():
        rev = round(row["revenue"], 2)
        cogs = round(row["cogs"], 2)
        profit = round(rev - cogs, 2)
        item_rows.append(
            {
                "item_id": row["item_id"],
                "sku": row["sku"],
                "name": row["name"],
                "unit": row["unit"],
                "quantity_sold": int(row["quantity_sold"]),
                "revenue": rev,
                "cogs": cogs,
                "profit": profit,
                "margin_percent": _margin(profit, rev),
            }
        )
    item_rows.sort(key=lambda r: (-r["profit"], -r["revenue"], r["sku"]))

    warehouse_rows = []
    for row in by_warehouse.values():
        rev = round(row["revenue"], 2)
        cogs = round(row["cogs"], 2)
        profit = round(rev - cogs, 2)
        warehouse_rows.append(
            {
                "warehouse_code": row["warehouse_code"],
                "warehouse_name": row["warehouse_name"],
                "revenue": rev,
                "cogs": cogs,
                "profit": profit,
                "margin_percent": _margin(profit, rev),
                "fifo_inventory_value": round(float(row["fifo_inventory_value"]), 2),
            }
        )
    warehouse_rows.sort(key=lambda r: (-r["profit"], r["warehouse_code"]))

    month_names = ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12"]
    monthly_rows = []
    for ym in sorted(monthly.keys()):
        y_str, m_str = ym.split("-")
        vals = monthly[ym]
        rev = round(vals["revenue"], 2)
        cogs = round(vals["cogs"], 2)
        monthly_rows.append(
            {
                "month": f"{month_names[int(m_str) - 1]} {y_str}",
                "revenue": rev,
                "cogs": cogs,
                "profit": round(rev - cogs, 2),
            }
        )
    monthly_rows = monthly_rows[-12:]

    sum_rev = round(total_revenue, 2)
    sum_cogs = round(total_cogs, 2)
    sum_profit = round(sum_rev - sum_cogs, 2)

    return {
        "summary": {
            "total_revenue": sum_rev,
            "total_cogs": sum_cogs,
            "gross_profit": sum_profit,
            "margin_percent": _margin(sum_profit, sum_rev),
            "fifo_inventory_value": round(total_fifo_value, 2),
        },
        "by_item": item_rows,
        "by_warehouse": warehouse_rows,
        "monthly": monthly_rows,
    }
