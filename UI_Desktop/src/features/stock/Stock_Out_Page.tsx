/**
 * Stock_Out_Page.tsx - Trang Xuất kho
 * 
 * Tính năng:
 * - Hiển thị danh sách các phiếu xuất kho
 * - Bộ lọc theo người nhận, mã hàng, ngày
 * - Modal tạo phiếu xuất kho mới (xuất nhiều sản phẩm cùng lúc)
 */

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import Modal from '../../components/ui/Modal';
import CustomSelect from '../../components/ui/CustomSelect';
import DatePicker from '../../components/ui/DatePicker';
import ProductCodeInput from '../../components/ui/ProductCodeInput';
import PasskeyModal from '../../components/ui/PasskeyModal';
import Icon from '../../components/ui/Icon';
import { ProductLookupResult, clearProductCache } from '../../app/product_lookup';
import { ExportVoucherButtons } from '../../components/export/ExportVoucherButtons';
import { stockOutToVoucherData } from '../../utils/export/voucherConverter';
import {
  apiGetStockOutRecords,
  apiCreateStockOut,
  apiDeleteStockOut,
  apiGetWarehouseInventory,
  ApiError,
  hasMinRole,
} from '../../app/api_client';
import { rtWSClient } from '../../services/rt_ws_client';
import { useAuthStore } from '../../state/auth_store';
import { useCompanyStore } from '../../state/company_store';
import { showSuccess, showError, showWarning } from '../../utils/toast';

// ============================================
// INTERFACES
// ============================================

// Interface cho phiếu xuất kho
interface StockOutRecord {
  id: string;
  warehouse_code: string;  // Mã kho (K1, K2,...)
  recipient: string;
  purpose: string;
  date: string;
  note: string;
  items: StockOutItem[];
  total_quantity: number;
  total_amount?: number; // Tổng tiền (chỉ có khi purpose = "Bán hàng")
  created_at: string;
  status: 'completed' | 'pending' | 'cancelled';
  tax_rate?: number;  // Thuế suất (%)
  payment_method?: 'tiền_mặt' | 'chuyển_khoản' | 'công_nợ';  // Phương thức thanh toán
  payment_bank_account?: string;  // Số tài khoản (nếu chuyển khoản)
  payment_bank_name?: string;  // Tên ngân hàng (nếu chuyển khoản)
}

interface StockOutItem {
  item_id: string;
  item_code: string;
  item_name: string;
  quantity: number;
  unit: string;
  sell_price?: number; // Giá bán (chỉ có khi purpose = "Bán hàng")
}

// Interface cho form row
interface ProductRow {
  id: string;
  itemId: string;
  itemName: string;
  itemCode: string;
  quantity: string;
  unit: string;
  availableStock: number | null;
  globalStock: number | null;
  isLookedUp: boolean;
  sellPrice: string; // Giá bán (cho trường hợp "Bán hàng")
}

// Purpose options
const PURPOSE_OPTIONS = [
  { value: 'Bán hàng', label: 'Bán hàng' },
  { value: 'Chuyển kho', label: 'Chuyển kho' },
  { value: 'Sử dụng nội bộ', label: 'Sử dụng nội bộ' },
  { value: 'Bảo hành/Đổi trả', label: 'Bảo hành/Đổi trả' },
  { value: 'Khác', label: 'Khác' },
];

// ============================================
// HELPER FUNCTIONS
// ============================================

const createEmptyRow = (): ProductRow => ({
  id: crypto.randomUUID(),
  itemId: '',
  itemName: '',
  itemCode: '',
  quantity: '',
  unit: '',
  availableStock: null,
  globalStock: null,
  isLookedUp: false,
  sellPrice: '', // Giá bán cho trường hợp "Bán hàng"
});

const getLocalDateString = (date: Date = new Date()): string => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const formatDate = (dateString: string): string => {
  const datePart = dateString.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    const [year, month, day] = datePart.split('-').map(Number);
    return new Date(year, month - 1, day).toLocaleDateString('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  }
  const date = new Date(dateString);
  return date.toLocaleDateString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
};

// ============================================
// COMPONENT
// ============================================

export default function Stock_Out_Page() {
  const user = useAuthStore((state) => state.user);
  const canCancelVoucher = hasMinRole(user?.role, 'manager');
  // Company store - lấy kho active
  const { warehouses, activeWarehouseId } = useCompanyStore();
  const activeWarehouse = warehouses.find(wh => wh.id === activeWarehouseId);

  // Data states
  const [records, setRecords] = useState<StockOutRecord[]>([]);
  const [loading, setLoading] = useState(true);

  // Filter states
  const [filterRecipient, setFilterRecipient] = useState('');
  const [filterItemCode, setFilterItemCode] = useState('');
  const [filterDateFrom, setFilterDateFrom] = useState('');
  const [filterDateTo, setFilterDateTo] = useState('');

  // Modal states
  const [showModal, setShowModal] = useState(false);
  const [products, setProducts] = useState<ProductRow[]>([createEmptyRow()]);
  const [activeWarehouseAvailMap, setActiveWarehouseAvailMap] = useState<{
    warehouseId: string;
    byItem: Record<string, number>;
  } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const [batchInfo, setBatchInfo] = useState({
    recipient: '',
    purpose: '',
    date: getLocalDateString(),
    note: '',
    tax_rate: 0,
    payment_method: 'tiền_mặt' as 'tiền_mặt' | 'chuyển_khoản' | 'công_nợ',
    payment_bank_account: '',
    payment_bank_name: '',
  });

  // Detail modal
  const [showDetailModal, setShowDetailModal] = useState(false);
  const [selectedRecord, setSelectedRecord] = useState<StockOutRecord | null>(null);
  
  // Delete passkey modal
  const [showDeletePasskeyModal, setShowDeletePasskeyModal] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteRetryAfter, setDeleteRetryAfter] = useState<number | null>(null);

  const loadRecords = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiGetStockOutRecords();
      // Convert API response to local type
      const converted: StockOutRecord[] = data.map(r => ({
        ...r,
        status: r.status as 'completed' | 'pending' | 'cancelled',
      }));
      setRecords(converted);
    } catch (error) {
      console.error('Lỗi tải dữ liệu:', error);
      setRecords([]);
    } finally {
      setLoading(false);
    }
  }, []);

  const inventoryReqSeqRef = useRef(0);
  const showModalRef = useRef(showModal);
  showModalRef.current = showModal;

  const loadActiveWarehouseInventory = useCallback(async () => {
    const reqSeq = ++inventoryReqSeqRef.current;
    if (!activeWarehouse?.id) {
      setActiveWarehouseAvailMap(null);
      return;
    }
    const whIdStr = String(activeWarehouse.id);
    const whIdNum = Number(activeWarehouse.id);
    if (!Number.isFinite(whIdNum) || whIdNum <= 0) {
      return;
    }
    try {
      const stats = await apiGetWarehouseInventory(whIdNum);
      if (reqSeq !== inventoryReqSeqRef.current) return;
      if (stats.available_by_item) {
        setActiveWarehouseAvailMap({ warehouseId: whIdStr, byItem: stats.available_by_item });
      } else {
        const fallbackMap: Record<string, number> = {};
        for (const row of stats.items || []) {
          fallbackMap[String(row.item_id)] = row.available_stock ?? row.current_stock;
        }
        setActiveWarehouseAvailMap({ warehouseId: whIdStr, byItem: fallbackMap });
      }
    } catch (error) {
      if (reqSeq !== inventoryReqSeqRef.current) return;
      console.error('Lỗi tải tồn kho theo kho active:', error);
    }
  }, [activeWarehouse?.id]);

  const loadActiveWarehouseInventoryRef = useRef(loadActiveWarehouseInventory);
  loadActiveWarehouseInventoryRef.current = loadActiveWarehouseInventory;

  // Fetch active warehouse per-item availability only when modal is open or warehouse changes
  useEffect(() => {
    if (!showModal) return;
    void loadActiveWarehouseInventory();
  }, [showModal, loadActiveWarehouseInventory]);

  // Load data & subscribe to realtime inventory updates without re-fetching on modal toggle
  useEffect(() => {
    loadRecords();
    const handleInventoryUpdated = () => {
      clearProductCache();
      loadRecords();
      if (showModalRef.current) {
        void loadActiveWarehouseInventoryRef.current();
      }
    };
    rtWSClient.on('inventory:updated', handleInventoryUpdated);
    return () => {
      rtWSClient.off('inventory:updated', handleInventoryUpdated);
    };
  }, [loadRecords]);

  const resolveAvailableStock = useCallback(
    (itemId: string, globalQty: number): number => {
      if (activeWarehouse?.id && activeWarehouseAvailMap?.warehouseId === String(activeWarehouse.id)) {
        return activeWarehouseAvailMap.byItem[String(itemId)] ?? 0;
      }
      return Math.max(0, globalQty);
    },
    [activeWarehouse?.id, activeWarehouseAvailMap]
  );

  // Recalculate availableStock on already-selected rows when active warehouse availability resolves/changes
  useEffect(() => {
    setProducts((prev) =>
      prev.map((row) => {
        if (!row.isLookedUp || !row.itemId || row.globalStock === null) {
          return row;
        }
        const nextAvail = resolveAvailableStock(row.itemId, row.globalStock);
        return nextAvail === row.availableStock ? row : { ...row, availableStock: nextAvail };
      })
    );
  }, [resolveAvailableStock]);

  // Product row handlers
  const addProduct = () => {
    setProducts(prev => [...prev, createEmptyRow()]);
  };

  const removeProduct = (id: string) => {
    setProducts(prev => (prev.length > 1 ? prev.filter(p => p.id !== id) : prev));
  };

  const updateProduct = (id: string, updates: Partial<ProductRow>) => {
    setProducts(prev => prev.map(p => p.id === id ? { ...p, ...updates } : p));
  };

  const handleProductFound = (rowId: string, product: ProductLookupResult) => {
    const avail = resolveAvailableStock(product.id, product.quantity);
    updateProduct(rowId, {
      itemId: product.id,
      itemName: product.name,
      itemCode: product.sku,
      unit: product.unit,
      globalStock: product.quantity,
      availableStock: avail,
      isLookedUp: true,
    });
  };

  const handleProductNotFound = (rowId: string) => {
    updateProduct(rowId, {
      itemId: '',
      itemName: '',
      unit: '',
      globalStock: null,
      availableStock: null,
      isLookedUp: false,
    });
    showWarning('Không tìm thấy sản phẩm với mã này!');
  };
  
  // Delete handlers
  const handleDeleteClick = (id: string) => {
    setPendingDeleteId(id);
    setDeleteError(null);
    setDeleteRetryAfter(null);
    setShowDeletePasskeyModal(true);
  };
  
  const handleDeleteConfirm = async (passkey: string) => {
    if (!pendingDeleteId || isDeleting) return;

    setIsDeleting(true);
    setDeleteError(null);
    setDeleteRetryAfter(null);

    try {
      await apiDeleteStockOut(pendingDeleteId, passkey);
      clearProductCache();
      await loadRecords();
      setShowDeletePasskeyModal(false);
      setPendingDeleteId(null);
      showSuccess('Đã hủy phiếu xuất kho thành công!');
    } catch (error) {
      console.error('Delete stock out error:', error);
      const message = error instanceof Error ? error.message : 'Không thể hủy phiếu xuất kho!';
      setDeleteError(message);
      if (error instanceof ApiError && error.status === 429 && error.retryAfter) {
        setDeleteRetryAfter(error.retryAfter);
      }
      showError(message);
    } finally {
      setIsDeleting(false);
    }
  };
  
  const handleDeleteCancel = () => {
    if (isDeleting) return;
    setShowDeletePasskeyModal(false);
    setPendingDeleteId(null);
    setDeleteError(null);
    setDeleteRetryAfter(null);
  };

  // Kiểm tra có phải bán hàng không
  const isSale = batchInfo.purpose === 'Bán hàng';

  // Cộng dồn số lượng xuất theo từng SKU/itemId để phát hiện vượt tồn khi chọn trùng mã
  const aggregatedQtyBySku = useMemo(() => {
    const totals = new Map<string, number>();
    for (const row of products) {
      const key = row.itemId || row.itemCode.trim().toLowerCase();
      if (!key) continue;
      const qty = parseInt(row.quantity, 10);
      if (Number.isInteger(qty) && qty > 0) {
        totals.set(key, (totals.get(key) ?? 0) + qty);
      }
    }
    return totals;
  }, [products]);

  // Submit handler
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingRef.current) return;

    // Kiểm tra warehouse
    if (!activeWarehouse) {
      showWarning('Vui lòng chọn kho hàng trước khi tạo phiếu xuất!');
      return;
    }

    const filledRows = products.filter(
      p => p.itemCode.trim() || p.itemName.trim() || p.quantity.trim()
    );

    if (filledRows.length === 0) {
      showWarning('Vui lòng nhập ít nhất 1 sản phẩm!');
      return;
    }

    const unverifiedRows = filledRows.filter(p => !p.itemId || !p.isLookedUp || !p.unit);
    if (unverifiedRows.length > 0) {
      showWarning('Vui lòng tra cứu và chọn sản phẩm hợp lệ từ danh mục (nhấn Enter hoặc nút tìm kiếm)!');
      return;
    }

    for (const row of filledRows) {
      const qtyStr = row.quantity.trim();
      const qty = Number(qtyStr);
      if (!/^\d+$/.test(qtyStr) || !Number.isInteger(qty) || qty <= 0) {
        showWarning(`Số lượng của "${row.itemName || row.itemCode}" phải là số nguyên lớn hơn 0!`);
        return;
      }
    }

    if (!batchInfo.recipient.trim()) {
      showWarning('Vui lòng nhập tên người nhận!');
      return;
    }

    // Cộng dồn số lượng trùng SKU trước khi kiểm tra tồn kho
    const stockCheckMap = new Map<string, { code: string; name: string; totalQty: number; available: number }>();
    for (const row of filledRows) {
      if (row.availableStock === null) continue;
      const key = row.itemId || row.itemCode.trim().toLowerCase();
      const qty = parseInt(row.quantity.trim(), 10);
      const existing = stockCheckMap.get(key);
      if (existing) {
        existing.totalQty += qty;
        existing.available = Math.min(existing.available, row.availableStock);
      } else {
        stockCheckMap.set(key, {
          code: row.itemCode,
          name: row.itemName,
          totalQty: qty,
          available: row.availableStock,
        });
      }
    }

    const overStockItems = Array.from(stockCheckMap.values()).filter(
      entry => entry.totalQty > entry.available
    );
    if (overStockItems.length > 0) {
      const first = overStockItems[0];
      showError(
        `Sản phẩm "${first.name}" (${first.code}) xuất tổng ${first.totalQty} vượt quá tồn kho hiện có (${first.available})!`
      );
      return;
    }

    // Nếu bán hàng, phải nhập giá bán hợp lệ cho tất cả sản phẩm
    if (isSale) {
      for (const row of filledRows) {
        const sellPrice = Number(row.sellPrice);
        if (!row.sellPrice.trim() || !Number.isFinite(sellPrice) || sellPrice <= 0) {
          showWarning(`Vui lòng nhập giá bán hợp lệ (> 0) cho "${row.itemName || row.itemCode}"!`);
          return;
        }
      }
      if (!Number.isFinite(batchInfo.tax_rate) || batchInfo.tax_rate < 0 || batchInfo.tax_rate > 100) {
        showWarning('Thuế suất phải nằm trong khoảng 0% đến 100%!');
        return;
      }
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);

    try {
      // Gọi API tạo phiếu xuất kho
      const newRecord = await apiCreateStockOut({
        warehouse_code: activeWarehouse.code,
        recipient: batchInfo.recipient.trim(),
        purpose: batchInfo.purpose || 'Khác',
        date: batchInfo.date,
        note: batchInfo.note,
        tax_rate: isSale ? batchInfo.tax_rate : 0,
        payment_method: batchInfo.payment_method,
        payment_bank_account: batchInfo.payment_method === 'chuyển_khoản' ? batchInfo.payment_bank_account : undefined,
        payment_bank_name: batchInfo.payment_method === 'chuyển_khoản' ? batchInfo.payment_bank_name : undefined,
        items: filledRows.map(p => ({
          item_id: p.itemId,
          item_code: p.itemCode,
          item_name: p.itemName,
          quantity: parseInt(p.quantity.trim(), 10),
          unit: p.unit,
          sell_price: isSale ? parseFloat(p.sellPrice) : undefined,
        })),
      });

      clearProductCache();

      // Thêm vào danh sách local
      const convertedRecord: StockOutRecord = {
        ...newRecord,
        status: newRecord.status as 'completed' | 'pending' | 'cancelled',
      };
      setRecords(prev => [convertedRecord, ...prev]);
      setShowModal(false);
      resetForm();
      showSuccess('Xuất kho thành công!');
    } catch (error) {
      console.error('Lỗi tạo phiếu xuất:', error);
      showError(error instanceof Error ? error.message : 'Không thể tạo phiếu xuất kho');
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const resetForm = () => {
    setProducts([createEmptyRow()]);
    setBatchInfo({
      recipient: '',
      purpose: '',
      date: getLocalDateString(),
      note: '',
      tax_rate: 0,
      payment_method: 'tiền_mặt',
      payment_bank_account: '',
      payment_bank_name: '',
    });
  };

  const handleOpenModal = () => {
    resetForm();
    setShowModal(true);
  };

  const handleViewDetail = (record: StockOutRecord) => {
    setSelectedRecord(record);
    setShowDetailModal(true);
  };

  // Filter logic
  const filteredRecords = records.filter(record => {
    // Filter by warehouse - CHỈ HIỂN THỊ PHIẾU CỦA KHO ĐANG ACTIVE
    if (activeWarehouse && record.warehouse_code !== activeWarehouse.code) {
      return false;
    }
    if (filterRecipient && !record.recipient.toLowerCase().includes(filterRecipient.toLowerCase())) {
      return false;
    }
    if (filterItemCode) {
      const hasItem = record.items.some(item => 
        item.item_code.toLowerCase().includes(filterItemCode.toLowerCase())
      );
      if (!hasItem) return false;
    }
    if (filterDateFrom && record.date < filterDateFrom) return false;
    if (filterDateTo && record.date > filterDateTo) return false;
    return true;
  });

  // Calculate totals for modal
  const totalQuantity = products.reduce((sum, p) => sum + (parseInt(p.quantity) || 0), 0);

  // Reusable classes
  const inputClass = "w-full h-11 px-4 text-[14px] text-[var(--text-1)] bg-[var(--surface-1)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-colors duration-150 placeholder:text-[var(--text-3)] hover:border-[var(--border-hover)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--primary)]/20";
  const inputCompactClass = "w-full h-10 px-3 text-[14px] text-[var(--text-1)] bg-[var(--surface-1)] border border-[var(--border)] rounded-[var(--radius-md)] transition-colors duration-150 placeholder:text-[var(--text-3)] hover:border-[var(--border-hover)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--primary)]/20";
  const inputReadonlyClass = "w-full h-10 px-3 text-[14px] text-[var(--text-1)] bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-md)] cursor-not-allowed";
  const labelClass = "flex items-center gap-2 text-[13px] font-medium text-[var(--text-2)] mb-2";
  const filterInputClass = "h-10 px-3 text-[14px] text-[var(--text-1)] bg-[var(--surface-1)] border border-[var(--border)] rounded-[var(--radius-md)] transition-colors duration-150 placeholder:text-[var(--text-3)] hover:border-[var(--border-hover)] focus:outline-none focus:border-[var(--primary)]";

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-[24px] font-semibold text-[var(--text-1)]">Xuất kho</h1>
          <p className="text-[13px] text-[var(--text-3)] mt-1">Quản lý các phiếu xuất kho</p>
        </div>
        <button
          type="button"
          data-shortcut="add"
          onClick={handleOpenModal}
          className="flex items-center gap-2 h-11 px-5 rounded-[var(--radius-lg)] bg-[var(--warning)] text-white font-medium hover:opacity-90 transition-opacity"
        >
          <Icon name="plus" size="sm" />
          Tạo phiếu xuất
        </button>
      </div>

      {/* Main Content */}
      <div className="bg-[var(--surface-1)] rounded-[var(--radius-2xl)] border border-[var(--border)]">
        {/* Filters */}
        <div className="p-4 border-b border-[var(--border)]">
          <div className="flex flex-wrap items-center gap-3">
            {/* Filter by Recipient */}
            <div className="relative">
              <Icon name="search" size="sm" className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
              <input
                type="text"
                placeholder="Người nhận..."
                value={filterRecipient}
                onChange={(e) => setFilterRecipient(e.target.value)}
                className={`${filterInputClass} pl-9 w-[180px]`}
              />
            </div>

            {/* Filter by Item Code */}
            <div className="relative">
              <Icon name="barcode" size="sm" className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
              <input
                type="text"
                placeholder="Mã mặt hàng..."
                value={filterItemCode}
                onChange={(e) => setFilterItemCode(e.target.value)}
                className={`${filterInputClass} pl-9 w-[180px]`}
              />
            </div>

            {/* Date Range */}
            <div className="flex items-center gap-2">
              <span className="text-[13px] text-[var(--text-3)]">Từ</span>
              <DatePicker
                value={filterDateFrom}
                onChange={setFilterDateFrom}
                placeholder="Chọn ngày"
                className="w-[140px]"
              />
              <span className="text-[13px] text-[var(--text-3)]">Đến</span>
              <DatePicker
                value={filterDateTo}
                onChange={setFilterDateTo}
                placeholder="Chọn ngày"
                className="w-[140px]"
                minDate={filterDateFrom || undefined}
              />
            </div>

            {/* Clear filters */}
            {(filterRecipient || filterItemCode || filterDateFrom || filterDateTo) && (
              <button
                onClick={() => {
                  setFilterRecipient('');
                  setFilterItemCode('');
                  setFilterDateFrom('');
                  setFilterDateTo('');
                }}
                className="h-10 px-3 text-[13px] text-[var(--text-3)] hover:text-[var(--text-1)] transition-colors"
              >
                Xóa bộ lọc
              </button>
            )}
          </div>
        </div>

        {/* Table */}
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-[var(--surface-2)]">
                <th className="px-4 py-3 text-left text-[12px] font-semibold text-[var(--text-2)] uppercase tracking-wider">Mã phiếu</th>
                <th className="px-4 py-3 text-left text-[12px] font-semibold text-[var(--text-2)] uppercase tracking-wider">Người nhận</th>
                <th className="px-4 py-3 text-left text-[12px] font-semibold text-[var(--text-2)] uppercase tracking-wider">Mục đích</th>
                <th className="px-4 py-3 text-left text-[12px] font-semibold text-[var(--text-2)] uppercase tracking-wider">Ngày xuất</th>
                <th className="px-4 py-3 text-center text-[12px] font-semibold text-[var(--text-2)] uppercase tracking-wider">Số SP</th>
                <th className="px-4 py-3 text-right text-[12px] font-semibold text-[var(--text-2)] uppercase tracking-wider">Tổng SL</th>
                <th className="px-4 py-3 text-center text-[12px] font-semibold text-[var(--text-2)] uppercase tracking-wider">Trạng thái</th>
                <th className="px-4 py-3 text-center text-[12px] font-semibold text-[var(--text-2)] uppercase tracking-wider">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {loading ? (
                <tr>
                  <td colSpan={8} className="px-4 py-12 text-center">
                    <div className="flex items-center justify-center gap-2 text-[var(--text-3)]">
                      <Icon name="spinner" size="md" spin />
                      <span>Đang tải...</span>
                    </div>
                  </td>
                </tr>
              ) : filteredRecords.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-12 text-center text-[var(--text-3)]">
                    Không có phiếu xuất kho nào
                  </td>
                </tr>
              ) : (
                filteredRecords.map(record => (
                  <tr key={record.id} className="hover:bg-[var(--surface-2)]/50 transition-colors">
                    <td className="px-4 py-3.5">
                      <span className="text-[14px] font-medium text-[var(--primary)]">{record.id}</span>
                    </td>
                    <td className="px-4 py-3.5">
                      <span className="text-[14px] text-[var(--text-1)]">{record.recipient}</span>
                    </td>
                    <td className="px-4 py-3.5">
                      <span className="text-[14px] text-[var(--text-2)]">{record.purpose}</span>
                    </td>
                    <td className="px-4 py-3.5">
                      <span className="text-[14px] text-[var(--text-2)]">{formatDate(record.date)}</span>
                    </td>
                    <td className="px-4 py-3.5 text-center">
                      <span className="text-[14px] text-[var(--text-2)]">{record.items.length}</span>
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <span className="text-[14px] font-medium text-[var(--warning)]">-{record.total_quantity}</span>
                    </td>
                    <td className="px-4 py-3.5 text-center">
                      <span className={`inline-flex px-2.5 py-1 rounded-full text-[12px] font-medium ${
                        record.status === 'completed' 
                          ? 'bg-[var(--success-light)] text-[var(--success)] border border-[var(--success)]/20'
                          : record.status === 'pending'
                          ? 'bg-[var(--warning-light)] text-[var(--warning)] border border-[var(--warning)]/20'
                          : 'bg-[var(--danger-light)] text-[var(--danger)] border border-[var(--danger)]/20'
                      }`}>
                        {record.status === 'completed' ? 'Hoàn thành' : record.status === 'pending' ? 'Chờ xử lý' : 'Đã hủy'}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-center">
                      <div className="flex items-center justify-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleViewDetail(record)}
                          className="h-8 px-3 rounded-[var(--radius-sm)] bg-[var(--primary-light)] text-[var(--primary)] text-[13px] font-medium border border-[var(--primary)]/20 hover:border-[var(--primary)]/40 transition-colors"
                        >
                          Chi tiết
                        </button>
                        {canCancelVoucher && record.status !== 'cancelled' && (
                          <button
                            type="button"
                            onClick={() => handleDeleteClick(record.id)}
                            className="h-8 px-3 rounded-[var(--radius-sm)] bg-[var(--danger-light)] text-[var(--danger)] text-[13px] font-medium border border-[var(--danger)]/20 hover:border-[var(--danger)]/40 transition-colors"
                            title="Hủy phiếu"
                          >
                            <Icon name="trash" size="sm" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ============================================ */}
      {/* MODAL TẠO PHIẾU XUẤT KHO */}
      {/* ============================================ */}
      <Modal
        isOpen={showModal}
        onClose={() => setShowModal(false)}
        title="Tạo phiếu xuất kho"
        size="xl"
      >
        <form onSubmit={handleSubmit} className="space-y-6">
          {/* Batch Info */}
          <div className="pb-5 border-b border-[var(--border)]">
            <h3 className="text-[14px] font-semibold text-[var(--text-1)] mb-4">Thông tin xuất kho</h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className={labelClass}>
                  <Icon name="user" size="sm" className="opacity-60" />
                  Người nhận <span className="text-[var(--danger)]">*</span>
                </label>
                <input
                  type="text"
                  value={batchInfo.recipient}
                  onChange={(e) => setBatchInfo({ ...batchInfo, recipient: e.target.value })}
                  className={inputClass}
                  placeholder="VD: Tên Người/Đơn Vị Nhận"
                />
              </div>
              <div>
                <label className={labelClass}>Mục đích xuất kho</label>
                <CustomSelect
                  value={batchInfo.purpose}
                  onChange={(val) => setBatchInfo({ ...batchInfo, purpose: val })}
                  placeholder="Chọn mục đích"
                  className="w-full"
                  size="md"
                  options={PURPOSE_OPTIONS}
                />
              </div>
              <div>
                <label className={labelClass}>
                  <Icon name="calendar" size="sm" className="opacity-60" />
                  Ngày xuất
                </label>
                <DatePicker
                  value={batchInfo.date}
                  onChange={(date) => setBatchInfo({ ...batchInfo, date })}
                  className="w-full"
                />
              </div>
            </div>
          </div>

          {/* Products List */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-[14px] font-semibold text-[var(--text-1)]">
                Danh sách sản phẩm xuất ({products.length})
              </h3>
              <button
                type="button"
                onClick={addProduct}
                className="flex items-center gap-1.5 h-9 px-4 rounded-[var(--radius-md)] bg-[var(--primary-light)] text-[var(--primary)] text-[13px] font-medium border border-[var(--primary)]/20 hover:border-[var(--primary)]/40 transition-colors"
              >
                <Icon name="plus" size="xs" />
                Thêm sản phẩm
              </button>
            </div>

            {/* Hint */}
            <div className="mb-4 p-3 rounded-[var(--radius-md)] bg-[var(--info-light)] border border-[var(--info)]/20">
              <p className="text-[13px] text-[var(--text-2)]">
                <span className="font-medium">Hướng dẫn:</span> Nhập mã hàng và nhấn Enter hoặc nút tìm kiếm. Thông tin sản phẩm và tồn kho sẽ được tự động điền.
                {isSale && <span className="text-[var(--warning)]"> Mục đích "Bán hàng" yêu cầu nhập giá bán cho từng sản phẩm.</span>}
              </p>
            </div>

            {/* Table Header - động theo isSale */}
            <div className={`grid ${isSale ? 'grid-cols-[110px_1fr_55px_65px_80px_50px_32px]' : 'grid-cols-[120px_1fr_60px_70px_50px_32px]'} gap-1.5 px-2 py-2 text-[10px] font-semibold text-[var(--text-2)] uppercase tracking-wider border-b border-[var(--border)]`}>
              <div>Mã hàng</div>
              <div>Tên hàng</div>
              <div className="text-center">Tồn</div>
              <div className="text-center">SL</div>
              {isSale && <div className="text-center">Giá</div>}
              <div className="text-center">ĐVT</div>
              <div></div>
            </div>

            {/* Product Rows */}
            <div className="divide-y divide-dashed divide-[var(--border)]">
              {products.map((product) => {
                const qtyNum = parseInt(product.quantity, 10) || 0;
                const skuKey = product.itemId || product.itemCode.trim().toLowerCase();
                const aggregatedQty = skuKey ? (aggregatedQtyBySku.get(skuKey) ?? qtyNum) : qtyNum;
                const isOverStock = product.availableStock !== null && aggregatedQty > product.availableStock;
                const lineTotal = isSale ? qtyNum * (parseFloat(product.sellPrice) || 0) : 0;

                return (
                  <div key={product.id} className={`grid ${isSale ? 'grid-cols-[110px_1fr_55px_65px_80px_50px_32px]' : 'grid-cols-[120px_1fr_60px_70px_50px_32px]'} gap-1.5 py-2 items-center`}>
                    {/* Mã hàng */}
                    <ProductCodeInput
                      value={product.itemCode}
                      onChange={(val) =>
                        updateProduct(product.id, {
                          itemCode: val,
                          itemId: '',
                          unit: '',
                          globalStock: null,
                          availableStock: null,
                          isLookedUp: false,
                        })
                      }
                      onProductFound={(p) => handleProductFound(product.id, p)}
                      onProductNotFound={() => handleProductNotFound(product.id)}
                      placeholder="Mã SKU"
                      className="h-10"
                      searchMode="sku"
                    />

                    {/* Tên hàng - Cho phép tìm kiếm */}
                    <ProductCodeInput
                      value={product.itemName}
                      onChange={(val) =>
                        updateProduct(product.id, {
                          itemName: val,
                          itemId: '',
                          unit: '',
                          globalStock: null,
                          availableStock: null,
                          isLookedUp: false,
                        })
                      }
                      onProductFound={(p) => handleProductFound(product.id, p)}
                      onProductNotFound={() => handleProductNotFound(product.id)}
                      placeholder="Tên hàng hoá"
                      className="h-10"
                      searchMode="name"
                    />

                    {/* Tồn kho */}
                    <div className="text-center text-[14px] text-[var(--text-3)]">
                      {product.availableStock !== null ? product.availableStock : '—'}
                    </div>

                    {/* Số lượng */}
                    <div>
                      <input
                        type="number"
                        value={product.quantity}
                        onChange={(e) => updateProduct(product.id, { quantity: e.target.value })}
                        className={`${inputCompactClass} text-center ${isOverStock ? 'border-[var(--danger)] focus:border-[var(--danger)]' : ''}`}
                        placeholder="0"
                        min="1"
                        max={product.availableStock || undefined}
                      />
                      {isOverStock && (
                        <p className="text-[11px] text-[var(--danger)] text-center mt-0.5">Vượt tồn kho!</p>
                      )}
                    </div>

                    {/* Giá bán - chỉ hiện khi mục đích là "Bán hàng" */}
                    {isSale && (
                      <div>
                        <input
                          type="number"
                          value={product.sellPrice}
                          onChange={(e) => updateProduct(product.id, { sellPrice: e.target.value })}
                          className={`${inputCompactClass} text-right`}
                          placeholder="VNĐ"
                          min="0"
                        />
                        {lineTotal > 0 && (
                          <p className="text-[10px] text-[var(--text-3)] text-right mt-0.5">
                            = {lineTotal.toLocaleString('vi-VN')}đ
                          </p>
                        )}
                      </div>
                    )}

                    {/* Đơn vị */}
                    <div className="text-center text-[14px] text-[var(--text-2)]">
                      {product.unit || '—'}
                    </div>

                    {/* Xóa */}
                    <button
                      type="button"
                      onClick={() => removeProduct(product.id)}
                      disabled={products.length <= 1}
                      className="w-10 h-10 flex items-center justify-center rounded-[var(--radius-md)] text-[var(--text-3)] hover:text-[var(--danger)] hover:bg-[var(--danger-light)] disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[var(--text-3)] transition-colors"
                    >
                      <Icon name="trash" size="sm" />
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Add more button */}
            <button
              type="button"
              onClick={addProduct}
              className="w-full mt-2 py-3 border-2 border-dashed border-[var(--border)] rounded-[var(--radius-md)] text-[13px] text-[var(--text-3)] hover:text-[var(--primary)] hover:border-[var(--primary)] transition-colors"
            >
              + Thêm sản phẩm khác
            </button>
          </div>

          {/* Note */}
          <div>
            <label className={labelClass}>
              <Icon name="sticky-note" size="sm" className="opacity-60" />
              Ghi chú chung
            </label>
            <textarea
              value={batchInfo.note}
              onChange={(e) => setBatchInfo({ ...batchInfo, note: e.target.value })}
              className={`${inputClass} h-auto min-h-[80px] py-3 resize-none`}
              placeholder="Ghi chú thêm về xuất kho (tùy chọn)"
            />
          </div>

          {/* Tax Rate - chỉ hiện khi mục đích là "Bán hàng" */}
          {isSale && (
            <div>
              <label className={labelClass}>
                <Icon name="percent" size="sm" className="opacity-60" />
                Thuế suất (%)
              </label>
              <div className="flex items-center gap-3">
                <input
                  type="number"
                  value={batchInfo.tax_rate}
                  onChange={(e) => setBatchInfo({ ...batchInfo, tax_rate: parseFloat(e.target.value) || 0 })}
                  className={`${inputClass} w-28`}
                  placeholder="0"
                  min="0"
                  max="100"
                  step="0.1"
                />
                <span className="text-[var(--text-3)]">%</span>
                <div className="flex gap-2">
                  {[0, 5, 8, 10].map((rate) => (
                    <button
                      key={rate}
                      type="button"
                      onClick={() => setBatchInfo({ ...batchInfo, tax_rate: rate })}
                      className={`h-9 px-3 rounded-[var(--radius-md)] text-[13px] font-medium border transition-colors ${
                        batchInfo.tax_rate === rate
                          ? 'bg-[var(--primary)] text-white border-[var(--primary)]'
                          : 'bg-[var(--surface-2)] text-[var(--text-2)] border-[var(--border)] hover:border-[var(--primary)]'
                      }`}
                    >
                      {rate}%
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Payment Method - chỉ hiện khi mục đích là "Bán hàng" */}
          {isSale && (
            <div className="pb-5 border-b border-[var(--border)]">
              <h3 className="text-[14px] font-semibold text-[var(--text-1)] mb-4">Phương thức thanh toán</h3>
              <div className="space-y-4">
                {/* Payment method selector */}
                <div>
                  <label className={labelClass}>
                    <Icon name="credit-card" size="sm" className="opacity-60" />
                    Hình thức
                  </label>
                  <div className="flex gap-3">
                    {[
                      { value: 'tiền_mặt', label: 'Tiền mặt', icon: 'dollar' },
                      { value: 'chuyển_khoản', label: 'Chuyển khoản', icon: 'bank' },
                      { value: 'công_nợ', label: 'Công nợ', icon: 'clock' },
                    ].map((method) => (
                      <button
                        key={method.value}
                        type="button"
                        onClick={() => {
                          setBatchInfo({
                            ...batchInfo,
                            payment_method: method.value as 'tiền_mặt' | 'chuyển_khoản' | 'công_nợ',
                          });
                        }}
                        className={`flex-1 h-11 px-4 rounded-[var(--radius-md)] flex items-center justify-center gap-2 font-medium text-[14px] border transition-all duration-150 ${
                          batchInfo.payment_method === method.value
                            ? 'bg-[var(--primary)] text-white border-[var(--primary)]'
                            : 'bg-[var(--surface-2)] text-[var(--text-2)] border-[var(--border)] hover:border-[var(--primary)]'
                        }`}
                      >
                        <Icon name={method.icon === 'dollar' ? 'dollar' : method.icon === 'bank' ? 'university' : method.icon} size="sm" />
                        {method.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Bank info - only show if chuyển_khoản */}
                {batchInfo.payment_method === 'chuyển_khoản' && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 p-4 bg-[var(--surface-2)] rounded-[var(--radius-md)] border border-[var(--border)]">
                    <div>
                      <label className={labelClass}>
                        <Icon name="hashtag" size="sm" className="opacity-60" />
                        Số tài khoản người nhận
                      </label>
                      <input
                        type="text"
                        value={batchInfo.payment_bank_account}
                        onChange={(e) => setBatchInfo({ ...batchInfo, payment_bank_account: e.target.value })}
                        className={inputClass}
                        placeholder="Nhập số TK nhận tiền"
                      />
                    </div>
                    <div>
                      <label className={labelClass}>
                        <Icon name="university" size="sm" className="opacity-60" />
                        Tên ngân hàng
                      </label>
                      <input
                        type="text"
                        value={batchInfo.payment_bank_name}
                        onChange={(e) => setBatchInfo({ ...batchInfo, payment_bank_name: e.target.value })}
                        className={inputClass}
                        placeholder="Nhập tên ngân hàng"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Summary & Actions */}
          <div className="flex items-center justify-between pt-4 border-t border-[var(--border)]">
            <div className="flex gap-6">
              <div>
                <p className="text-[12px] text-[var(--text-3)]">Tổng SL xuất</p>
                <p className="text-[18px] font-semibold text-[var(--warning)]">-{totalQuantity}</p>
              </div>
              {/* Tổng tiền - chỉ hiện khi mục đích là "Bán hàng" */}
              {isSale && (() => {
                const subtotal = products.reduce((sum, p) => sum + (parseInt(p.quantity) || 0) * (parseFloat(p.sellPrice) || 0), 0);
                const taxAmount = subtotal * batchInfo.tax_rate / 100;
                const grandTotal = subtotal + taxAmount;
                return (
                  <>
                    <div>
                      <p className="text-[12px] text-[var(--text-3)]">Tạm tính</p>
                      <p className="text-[15px] font-medium text-[var(--text-2)]">{subtotal.toLocaleString('vi-VN')}đ</p>
                    </div>
                    {batchInfo.tax_rate > 0 && (
                      <div>
                        <p className="text-[12px] text-[var(--text-3)]">Thuế ({batchInfo.tax_rate}%)</p>
                        <p className="text-[15px] font-medium text-[var(--warning)]">{taxAmount.toLocaleString('vi-VN')}đ</p>
                      </div>
                    )}
                    <div>
                      <p className="text-[12px] text-[var(--text-3)]">Tổng cộng</p>
                      <p className="text-[18px] font-semibold text-[var(--success)]">{grandTotal.toLocaleString('vi-VN')}đ</p>
                    </div>
                  </>
                );
              })()}
            </div>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowModal(false)}
                disabled={isSubmitting}
                className="h-11 px-6 rounded-[var(--radius-md)] bg-[var(--surface-2)] text-[var(--text-2)] font-medium border border-[var(--border)] hover:border-[var(--border-hover)] transition-colors disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="h-11 px-8 rounded-[var(--radius-md)] bg-[var(--warning)] text-white font-medium hover:opacity-90 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSubmitting
                  ? 'Đang lưu...'
                  : `Xác nhận xuất kho (${products.filter(p => p.itemId && p.quantity).length} sản phẩm)`}
              </button>
            </div>
          </div>
        </form>
      </Modal>

      {/* ============================================ */}
      {/* MODAL CHI TIẾT PHIẾU */}
      {/* ============================================ */}
      <Modal
        isOpen={showDetailModal}
        onClose={() => setShowDetailModal(false)}
        title={`Chi tiết phiếu xuất - ${selectedRecord?.id}`}
        size="lg"
      >
        {selectedRecord && (
          <div className="space-y-5">
            {/* Info */}
            <div className="grid grid-cols-2 gap-4 p-4 bg-[var(--surface-2)] rounded-[var(--radius-md)]">
              <div>
                <p className="text-[12px] text-[var(--text-3)]">Người nhận</p>
                <p className="text-[14px] font-medium text-[var(--text-1)]">{selectedRecord.recipient}</p>
              </div>
              <div>
                <p className="text-[12px] text-[var(--text-3)]">Mục đích</p>
                <p className="text-[14px] font-medium text-[var(--text-1)]">{selectedRecord.purpose}</p>
              </div>
              <div>
                <p className="text-[12px] text-[var(--text-3)]">Ngày xuất</p>
                <p className="text-[14px] font-medium text-[var(--text-1)]">{formatDate(selectedRecord.date)}</p>
              </div>
              <div>
                <p className="text-[12px] text-[var(--text-3)]">Tổng số lượng</p>
                <p className="text-[14px] font-semibold text-[var(--warning)]">-{selectedRecord.total_quantity}</p>
              </div>
              {/* Tổng tiền - chỉ hiện khi mục đích là "Bán hàng" */}
              {selectedRecord.purpose === 'Bán hàng' && selectedRecord.total_amount && (
                <div className="col-span-2">
                  <p className="text-[12px] text-[var(--text-3)]">Tổng tiền bán (trước thuế)</p>
                  <p className="text-[16px] font-semibold text-[var(--success)]">{selectedRecord.total_amount.toLocaleString('vi-VN')}đ</p>
                </div>
              )}
              {selectedRecord.note && (
                <div className="col-span-2">
                  <p className="text-[12px] text-[var(--text-3)]">Ghi chú</p>
                  <p className="text-[14px] text-[var(--text-2)]">{selectedRecord.note}</p>
                </div>
              )}
            </div>

            {/* Items */}
            <div>
              <h4 className="text-[14px] font-semibold text-[var(--text-1)] mb-3">Danh sách sản phẩm</h4>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead>
                    <tr className="bg-[var(--surface-2)]">
                      <th className="px-3 py-2 text-left text-[12px] font-semibold text-[var(--text-2)]">Mã hàng</th>
                      <th className="px-3 py-2 text-left text-[12px] font-semibold text-[var(--text-2)]">Tên hàng</th>
                      <th className="px-3 py-2 text-center text-[12px] font-semibold text-[var(--text-2)]">Số lượng</th>
                      <th className="px-3 py-2 text-center text-[12px] font-semibold text-[var(--text-2)]">Đơn vị</th>
                      {/* Cột giá bán - chỉ hiện khi "Bán hàng" */}
                      {selectedRecord.purpose === 'Bán hàng' && (
                        <>
                          <th className="px-3 py-2 text-right text-[12px] font-semibold text-[var(--text-2)]">Đơn giá</th>
                          <th className="px-3 py-2 text-right text-[12px] font-semibold text-[var(--text-2)]">Thành tiền</th>
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {selectedRecord.items.map((item, idx) => (
                      <tr key={idx}>
                        <td className="px-3 py-2.5 text-[13px] text-[var(--primary)] font-medium">{item.item_code}</td>
                        <td className="px-3 py-2.5 text-[13px] text-[var(--text-1)]">{item.item_name}</td>
                        <td className="px-3 py-2.5 text-[13px] text-[var(--warning)] text-center font-medium">-{item.quantity}</td>
                        <td className="px-3 py-2.5 text-[13px] text-[var(--text-2)] text-center">{item.unit}</td>
                        {/* Cột giá bán - chỉ hiện khi "Bán hàng" */}
                        {selectedRecord.purpose === 'Bán hàng' && (
                          <>
                            <td className="px-3 py-2.5 text-[13px] text-[var(--text-1)] text-right">
                              {item.sell_price != null ? item.sell_price.toLocaleString('vi-VN') + 'đ' : '—'}
                            </td>
                            <td className="px-3 py-2.5 text-[13px] text-[var(--success)] text-right font-medium">
                              {item.sell_price != null ? (item.quantity * item.sell_price).toLocaleString('vi-VN') + 'đ' : '—'}
                            </td>
                          </>
                        )}
                      </tr>
                    ))}
                  </tbody>
                  {/* Footer tổng tiền */}
                  {selectedRecord.purpose === 'Bán hàng' && selectedRecord.total_amount && (
                    <tfoot className="border-t-2 border-[var(--border)]">
                      <tr>
                        <td colSpan={4}></td>
                        <td className="px-3 py-3 text-[13px] font-semibold text-[var(--text-1)] text-right">TỔNG CỘNG:</td>
                        <td className="px-3 py-3 text-[14px] font-bold text-[var(--success)] text-right">
                          {selectedRecord.total_amount.toLocaleString('vi-VN')}đ
                        </td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>

            {/* Tax Summary - read only from record */}
            {selectedRecord.purpose === 'Bán hàng' && selectedRecord.total_amount && (selectedRecord.tax_rate ?? 0) > 0 && (
              <div className="p-4 bg-[var(--surface-2)] rounded-[var(--radius-md)]">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-[12px] text-[var(--text-3)]">Thuế suất</p>
                    <p className="text-[16px] font-medium text-[var(--text-1)]">{selectedRecord.tax_rate}%</p>
                  </div>
                  <div className="text-right">
                    <p className="text-[12px] text-[var(--text-3)]">Tiền thuế</p>
                    <p className="text-[14px] font-medium text-[var(--warning)]">
                      +{(selectedRecord.total_amount * (selectedRecord.tax_rate ?? 0) / 100).toLocaleString('vi-VN')}đ
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-[12px] text-[var(--text-3)]">Tổng sau thuế</p>
                    <p className="text-[18px] font-semibold text-[var(--text-1)]">
                      {(selectedRecord.total_amount * (1 + (selectedRecord.tax_rate ?? 0) / 100)).toLocaleString('vi-VN')}đ
                    </p>
                  </div>
                </div>
              </div>
            )}

            {/* Action Buttons */}
            <div className="flex justify-between pt-3 border-t border-[var(--border)]">
              {/* Export buttons */}
              {selectedRecord && (() => {
                const matchedWarehouse = warehouses.find(
                  (wh) => wh.code === selectedRecord.warehouse_code
                ) || activeWarehouse;
                const warehouseCode = selectedRecord.warehouse_code || matchedWarehouse?.code || '';
                const warehouseLocation = matchedWarehouse?.address || matchedWarehouse?.name || '';
                return (
                  <ExportVoucherButtons 
                    data={stockOutToVoucherData(selectedRecord, warehouseCode, warehouseLocation, selectedRecord.tax_rate ?? 0)}
                  />
                );
              })()}

              {/* Close button */}
              <button
                onClick={() => setShowDetailModal(false)}
                className="h-10 px-6 rounded-[var(--radius-md)] bg-[var(--surface-2)] text-[var(--text-2)] font-medium border border-[var(--border)] hover:border-[var(--border-hover)] transition-colors"
              >
                Đóng
              </button>
            </div>
          </div>
        )}
      </Modal>
      
      {/* Passkey Modal for Delete */}
      <PasskeyModal
        isOpen={showDeletePasskeyModal}
        onClose={handleDeleteCancel}
        onConfirm={handleDeleteConfirm}
        loading={isDeleting}
        error={deleteError}
        retryAfter={deleteRetryAfter}
        title="Xác nhận hủy phiếu xuất kho"
        message="Vui lòng nhập Passkey 6 chữ số để xác thực"
      />
    </div>
  );
}
