/** api_client.ts
 * - Chịu trách nhiệm gọi API BE thống nhất qua apiFetch / apiFetchRaw.
 * - KHÔNG chứa logic nghiệp vụ (tính toán tồn kho, xuất/nhập), chỉ truyền/nhận dữ liệu.
 * - Mọi lỗi HTTP đều ném ApiError có status, retryAfter và thông điệp đã định dạng.
 */

import { useAuthStore } from '../state/auth_store';
import { resetUserSession } from './auth_service';
import { type MessageReaction } from '../state/chat_store';

export const BASE_URL = import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000";

export class ApiError extends Error {
  status: number;
  retryAfter?: number;
  detail?: unknown;

  constructor(message: string, status: number, retryAfter?: number, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfter = retryAfter;
    this.detail = detail;
  }
}

export function parseRetryAfter(res: Response): number | undefined {
  const raw = res.headers.get('Retry-After');
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = parseInt(trimmed, 10);
    return Number.isFinite(secs) && secs >= 0 ? secs : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diffSecs = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSecs > 0 ? diffSecs : 0;
  }
  return undefined;
}

export function formatApiErrorDetail(payload: unknown, fallback: string): string {
  if (typeof payload === 'string') {
    return payload.trim() || fallback;
  }
  if (!payload || typeof payload !== 'object') {
    return fallback;
  }

  const record = payload as Record<string, unknown>;
  const detail = record.detail ?? record.message ?? record.error;

  if (typeof detail === 'string') {
    return detail.trim() || fallback;
  }

  if (Array.isArray(detail)) {
    const parts = detail
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object') {
          const item = entry as Record<string, unknown>;
          const msg = typeof item.msg === 'string'
            ? item.msg
            : typeof item.message === 'string'
              ? item.message
              : JSON.stringify(item);
          if (Array.isArray(item.loc)) {
            const loc = item.loc
              .filter((segment) => segment !== 'body' && segment !== 'query' && segment !== 'path')
              .join('.');
            return loc ? `${loc}: ${msg}` : msg;
          }
          return msg;
        }
        return String(entry);
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join('; ') : fallback;
  }

  if (detail && typeof detail === 'object') {
    const parts = Object.entries(detail as Record<string, unknown>)
      .map(([key, value]) => {
        if (Array.isArray(value)) {
          return `${key}: ${value.map(String).join(', ')}`;
        }
        return `${key}: ${String(value)}`;
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join('; ') : fallback;
  }

  return fallback;
}

export async function throwApiError(res: Response, fallback: string): Promise<never> {
  const retryAfter = parseRetryAfter(res);
  let parsedBody: unknown = null;
  const contentType = res.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    parsedBody = await res.json().catch(() => null);
  } else {
    const text = await res.text().catch(() => '');
    if (text) {
      try {
        parsedBody = JSON.parse(text);
      } catch {
        parsedBody = text;
      }
    }
  }

  const message = formatApiErrorDetail(parsedBody, fallback);
  throw new ApiError(message, res.status, retryAfter, parsedBody);
}

const AUTH_401_EXEMPT_PATHS = [
  '/auth/login',
  '/auth/change-password',
  '/auth/passkey/request-otp',
];

export function isBackendOrigin(url: string): boolean {
  if (!url || url.startsWith('data:') || url.startsWith('blob:')) {
    return false;
  }
  try {
    const fallbackOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8000';
    const backendOrigin = new URL(BASE_URL, fallbackOrigin).origin;
    const runtimeBase = typeof window !== 'undefined' ? window.location.href : backendOrigin;
    return new URL(url, runtimeBase).origin === backendOrigin;
  } catch {
    return false;
  }
}

function is401ExemptUrl(url: string): boolean {
  try {
    const pathname = new URL(url, BASE_URL).pathname;
    return AUTH_401_EXEMPT_PATHS.some((exempt) => pathname.endsWith(exempt));
  } catch {
    return AUTH_401_EXEMPT_PATHS.some((exempt) => url.includes(exempt));
  }
}

function buildRequestHeaders(url: string, options: RequestInit): Headers {
  const headers = new Headers(options.headers || {});
  const body = options.body;

  const isBinaryOrFormBody =
    body instanceof FormData ||
    body instanceof Blob ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body);

  if (body instanceof FormData) {
    // Browser must generate the multipart boundary automatically
    headers.delete('Content-Type');
  } else if (!isBinaryOrFormBody && typeof body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  if (!headers.has('Authorization') && isBackendOrigin(url)) {
    try {
      const token = useAuthStore.getState().token;
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }
    } catch (e) {
      console.warn('Error reading token from store:', e);
    }
  }

  return headers;
}

/**
 * Low-level authenticated fetch returning the raw Response.
 * Safe for FormData/Blob/URLSearchParams bodies and binary downloads.
 */
export async function apiFetchRaw(url: string, options: RequestInit = {}): Promise<Response> {
  const headers = buildRequestHeaders(url, options);

  try {
    const response = await fetch(url, {
      ...options,
      headers,
    });

    if (
      response.status === 401 &&
      isBackendOrigin(url) &&
      !is401ExemptUrl(url) &&
      useAuthStore.getState().token
    ) {
      resetUserSession();
    }

    return response;
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw error;
    }
    if (error?.name === 'TypeError' && String(error?.message || '').toLowerCase().includes('fetch')) {
      console.error(`[API Error] Failed to fetch: ${url}`);
      throw new ApiError(
        `Không thể kết nối tới server (${BASE_URL}). Vui lòng kiểm tra kết nối và trạng thái backend.`,
        0
      );
    }
    throw error;
  }
}

/**
 * Standard authenticated fetch wrapper.
 */
export async function apiFetch(url: string, options: RequestInit = {}): Promise<Response> {
  return apiFetchRaw(url, options);
}

// Types cho dữ liệu (match với response từ BE)
export interface Item {
  id: number;
  name: string;
  sku: string;
  quantity: number;
  unit: string;
  price: number;
  purchase_price?: number | null;
  image_url?: string | null;
  category: string;
  supplier_id?: number;
  expiry_date?: string | null;
  min_stock?: number;
  description?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface ItemImageUploadResponse {
  image_url: string;
  filename: string;
  item?: Item;
}

export interface StockTransaction {
  id: number;
  type: 'in' | 'out';
  item_id: number;
  quantity: number;
  timestamp: string;
  note?: string;
}

export interface Supplier {
  id: string;
  name: string;
  tax_id: string;
  address: string;
  phone: string;
  email: string;
  bank_account: string;
  bank_name: string;
  notes: string;
  outstanding_debt: number;
}

// === API Hàng hoá ===
export async function apiGetItems(): Promise<Item[]> {
  const res = await apiFetch(`${BASE_URL}/items`);
  if (!res.ok) await throwApiError(res, 'Không thể tải danh sách hàng hoá');
  return res.json();
}

export async function apiCreateItem(item: Omit<Item, 'id'>): Promise<Item> {
  const res = await apiFetch(`${BASE_URL}/items`, {
    method: 'POST',
    body: JSON.stringify(item),
  });
  if (!res.ok) await throwApiError(res, 'Không thể thêm hàng hoá');
  return res.json();
}

export async function apiUpdateItem(id: string, item: Partial<Item> & Record<string, unknown>): Promise<Item> {
  const res = await apiFetch(`${BASE_URL}/items/${id}`, {
    method: 'PUT',
    body: JSON.stringify(item),
  });
  if (!res.ok) await throwApiError(res, 'Không thể cập nhật hàng hoá');
  return res.json();
}

export async function apiUploadItemImage(
  file: File,
  itemId?: string | number
): Promise<ItemImageUploadResponse> {
  const formData = new FormData();
  formData.append('file', file);

  const endpoint =
    itemId !== undefined && itemId !== null
      ? `${BASE_URL}/items/${itemId}/image`
      : `${BASE_URL}/items/upload-image`;

  const res = await apiFetch(endpoint, {
    method: 'POST',
    body: formData,
  });
  if (!res.ok) await throwApiError(res, 'Không thể tải lên ảnh sản phẩm');
  return res.json();
}

export async function apiDeleteItem(id: string, passkey?: string): Promise<void> {
  const headers: Record<string, string> = {};
  if (passkey) {
    headers['X-Passkey'] = passkey;
  }

  const res = await apiFetch(`${BASE_URL}/items/${id}`, {
    method: 'DELETE',
    headers,
  });
  if (!res.ok) await throwApiError(res, 'Không thể xoá hàng hoá');
}

// === API Nhập/Xuất kho ===
export async function apiGetStockTransactions(): Promise<StockTransaction[]> {
  const res = await apiFetch(`${BASE_URL}/stock/transactions`);
  if (!res.ok) await throwApiError(res, 'Không thể tải lịch sử nhập/xuất');
  return res.json();
}

export async function apiCreateStockTransaction(
  transaction: Omit<StockTransaction, 'id' | 'timestamp'>
): Promise<StockTransaction> {
  const res = await apiFetch(`${BASE_URL}/stock/transactions`, {
    method: 'POST',
    body: JSON.stringify(transaction),
  });
  if (!res.ok) await throwApiError(res, 'Không thể tạo giao dịch nhập/xuất');
  return res.json();
}

// === API Nhà cung cấp ===
export async function apiGetSuppliers(): Promise<Supplier[]> {
  const res = await apiFetch(`${BASE_URL}/suppliers`);
  if (!res.ok) await throwApiError(res, 'Không thể tải danh sách nhà cung cấp');
  return res.json();
}

export async function apiCreateSupplier(supplier: Omit<Supplier, 'id' | 'outstanding_debt'>): Promise<Supplier> {
  const res = await apiFetch(`${BASE_URL}/suppliers`, {
    method: 'POST',
    body: JSON.stringify(supplier),
  });
  if (!res.ok) await throwApiError(res, 'Không thể thêm nhà cung cấp');
  return res.json();
}

export async function apiUpdateSupplier(id: number, supplier: Partial<Supplier>): Promise<Supplier> {
  const res = await apiFetch(`${BASE_URL}/suppliers/${id}`, {
    method: 'PUT',
    body: JSON.stringify(supplier),
  });
  if (!res.ok) await throwApiError(res, 'Không thể cập nhật nhà cung cấp');
  return res.json();
}

export async function apiDeleteSupplier(id: number, passkey: string): Promise<void> {
  const res = await apiFetch(`${BASE_URL}/suppliers/${id}`, {
    method: 'DELETE',
    headers: {
      'X-Passkey': passkey,
    },
  });
  if (!res.ok) await throwApiError(res, 'Không thể xóa nhà cung cấp');
}

export interface SupplierTransactions {
  stock_in: StockInRecord[];
  stock_out: StockOutRecord[];
  total_transactions: number;
  outstanding_debt: number;
}

export async function apiGetSupplierTransactions(
  supplierId: number,
  signal?: AbortSignal
): Promise<SupplierTransactions> {
  const res = await apiFetch(`${BASE_URL}/suppliers/${supplierId}/transactions`, { signal });
  if (!res.ok) await throwApiError(res, 'Không thể tải lịch sử giao dịch');
  return res.json();
}

// === API Dashboard Stats ===
export interface DashboardStats {
  total_items: number;
  low_stock_count: number;
  total_value: number;
  recent_transactions: StockTransaction[];
  system_uptime?: number;
  warehouse_usage?: number;
}

export async function apiGetDashboardStats(): Promise<DashboardStats> {
  const res = await apiFetch(`${BASE_URL}/dashboard/stats`);
  if (!res.ok) await throwApiError(res, 'Không thể tải thống kê dashboard');
  return res.json();
}

// === API AI Chat (Gemini via BE) ===
export interface AIChatRequest {
  prompt: string;
  system_instruction?: string;
}

export interface AIChatResponse {
  reply: string;
  model: string;
}

export async function apiChat(req: AIChatRequest): Promise<AIChatResponse> {
  const res = await apiFetch(`${BASE_URL}/ai/chat`, {
    method: 'POST',
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const retryAfter = parseRetryAfter(res);
    if (res.status === 429) {
      const minutes = retryAfter ? Math.ceil(retryAfter / 60) : null;
      const msg = minutes && minutes > 0
        ? `⚠️ Đã vượt quá giới hạn sử dụng API Gemini.\n\nVui lòng thử lại sau ${minutes} phút.\n\nBạn có thể:\n• Chờ đợi và thử lại sau\n• Nâng cấp gói API Gemini để tăng quota\n• Liên hệ admin để được hỗ trợ`
        : `⚠️ Đã vượt quá giới hạn sử dụng API Gemini.\n\nVui lòng thử lại sau một lúc.\n\nBạn có thể:\n• Chờ đợi và thử lại sau\n• Nâng cấp gói API Gemini để tăng quota\n• Liên hệ admin để được hỗ trợ`;
      throw new ApiError(msg, 429, retryAfter);
    }
    await throwApiError(res, 'Gọi AI thất bại');
  }
  return res.json();
}

export async function apiUploadChatbotFile(
  file: File
): Promise<{ file_id: string; url: string; name: string; size: number; mime_type: string }> {
  const formData = new FormData();
  formData.append('file', file);

  const res = await apiFetch(`${BASE_URL}/api/chatbot/files`, {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) await throwApiError(res, 'Không thể tải tệp lên');
  return res.json();
}

// === API Authentication ===
export interface LoginRequest {
  email: string;
  password: string;
}

export interface RegisterRequest {
  email: string;
  password: string;
  name: string;
}

export interface AuthResponse {
  user: {
    id: string;
    email: string;
    name: string;
    role?: string;
  };
  token?: string;
}

export async function apiLogin(credentials: LoginRequest): Promise<AuthResponse> {
  const res = await apiFetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    body: JSON.stringify(credentials),
  });
  if (!res.ok) await throwApiError(res, 'Đăng nhập thất bại');
  return res.json();
}

export async function apiRegister(data: RegisterRequest): Promise<AuthResponse> {
  const res = await apiFetch(`${BASE_URL}/auth/register`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Đăng ký thất bại');
  return res.json();
}

export async function apiLogout(): Promise<void> {
  const res = await apiFetch(`${BASE_URL}/auth/logout`, {
    method: 'POST',
  });
  if (!res.ok) await throwApiError(res, 'Đăng xuất thất bại');
}

export async function apiForgotPassword(email: string): Promise<void> {
  const res = await apiFetch(`${BASE_URL}/auth/forgot-password`, {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
  if (!res.ok) await throwApiError(res, 'Không thể gửi email khôi phục mật khẩu');
}

// === API OTP Verification ===
export interface VerifyOtpRequest {
  email: string;
  otp: string;
}

export async function apiVerifyOtp(data: VerifyOtpRequest): Promise<AuthResponse> {
  const res = await apiFetch(`${BASE_URL}/auth/verify-otp`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Xác thực OTP thất bại');
  return res.json();
}

export interface ResendOtpRequest {
  email: string;
}

export async function apiResendOtp(data: ResendOtpRequest): Promise<{ message: string }> {
  const res = await apiFetch(`${BASE_URL}/auth/resend-otp`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Không thể gửi lại OTP');
  return res.json();
}

// === API Stock In (Phiếu nhập kho) ===
export interface StockInItem {
  item_id: string;
  item_code: string;
  item_name: string;
  quantity: number;
  unit: string;
  price: number;
}

export interface StockInRecord {
  id: string;
  warehouse_code: string;
  supplier: string;
  date: string;
  note: string;
  tax_rate: number;
  items: StockInItem[];
  total_quantity: number;
  total_amount: number;
  created_at: string;
  status: string;
}

export interface StockInBatchCreate {
  warehouse_code: string;
  supplier: string;
  date: string;
  note?: string;
  tax_rate?: number;
  payment_method?: 'tiền_mặt' | 'chuyển_khoản' | 'công_nợ';
  payment_bank_account?: string;
  payment_bank_name?: string;
  items: Array<{
    item_id: string;
    item_code: string;
    item_name: string;
    quantity: number;
    unit: string;
    price: number;
  }>;
}

export async function apiGetStockInRecords(): Promise<StockInRecord[]> {
  const res = await apiFetch(`${BASE_URL}/stock/in`);
  if (!res.ok) await throwApiError(res, 'Không thể tải danh sách phiếu nhập kho');
  return res.json();
}

export async function apiGetStockInRecord(id: string): Promise<StockInRecord> {
  const res = await apiFetch(`${BASE_URL}/stock/in/${id}`);
  if (!res.ok) await throwApiError(res, 'Không tìm thấy phiếu nhập kho');
  return res.json();
}

export async function apiCreateStockIn(data: StockInBatchCreate): Promise<StockInRecord> {
  const res = await apiFetch(`${BASE_URL}/stock/in`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Không thể tạo phiếu nhập kho');
  return res.json();
}

export async function apiDeleteStockIn(id: string, passkey: string): Promise<void> {
  const res = await apiFetch(`${BASE_URL}/stock/in/${id}`, {
    method: 'DELETE',
    headers: {
      'X-Passkey': passkey,
    },
  });
  if (!res.ok) await throwApiError(res, 'Không thể xóa phiếu nhập kho');
}

// === API Stock Out (Phiếu xuất kho) ===
export interface StockOutItem {
  item_id: string;
  item_code: string;
  item_name: string;
  quantity: number;
  unit: string;
  sell_price?: number;
}

export interface StockOutRecord {
  id: string;
  warehouse_code: string;
  recipient: string;
  purpose: string;
  date: string;
  note: string;
  tax_rate: number;
  items: StockOutItem[];
  total_quantity: number;
  total_amount?: number;
  created_at: string;
  status: string;
}

export interface StockOutBatchCreate {
  warehouse_code: string;
  recipient: string;
  purpose: string;
  date: string;
  note?: string;
  tax_rate?: number;
  payment_method?: 'tiền_mặt' | 'chuyển_khoản' | 'công_nợ';
  payment_bank_account?: string;
  payment_bank_name?: string;
  items: Array<{
    item_id: string;
    item_code: string;
    item_name: string;
    quantity: number;
    unit: string;
    sell_price?: number;
  }>;
}

export async function apiGetStockOutRecords(): Promise<StockOutRecord[]> {
  const res = await apiFetch(`${BASE_URL}/stock/out`);
  if (!res.ok) await throwApiError(res, 'Không thể tải danh sách phiếu xuất kho');
  return res.json();
}

export async function apiGetStockOutRecord(id: string): Promise<StockOutRecord> {
  const res = await apiFetch(`${BASE_URL}/stock/out/${id}`);
  if (!res.ok) await throwApiError(res, 'Không tìm thấy phiếu xuất kho');
  return res.json();
}

export async function apiCreateStockOut(data: StockOutBatchCreate): Promise<StockOutRecord> {
  const res = await apiFetch(`${BASE_URL}/stock/out`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Không thể tạo phiếu xuất kho');
  return res.json();
}

export async function apiDeleteStockOut(id: string, passkey: string): Promise<void> {
  const res = await apiFetch(`${BASE_URL}/stock/out/${id}`, {
    method: 'DELETE',
    headers: {
      'X-Passkey': passkey,
    },
  });
  if (!res.ok) await throwApiError(res, 'Không thể xóa phiếu xuất kho');
}

// ========================================
// COMPANY & WAREHOUSE APIs
// ========================================

export interface CompanyInfo {
  id: number;
  name: string;
  logo: string;
  tax_id: string;
  address: string;
  phone: string;
  email: string;
  bank_name: string;
  bank_account: string;
  bank_branch: string;
}

export interface CompanyInfoUpdate {
  name?: string;
  logo?: string;
  tax_id?: string;
  address?: string;
  phone?: string;
  email?: string;
  bank_name?: string;
  bank_account?: string;
  bank_branch?: string;
}

export interface WarehouseManager {
  email: string;
  position: string;
}

export interface Warehouse {
  id: number;
  name: string;
  code: string;
  address: string;
  phone: string;
  managers: WarehouseManager[];
  notes: string;
  created_at: string;
  is_active: boolean;
}

export interface WarehouseCreate {
  name: string;
  code: string;
  address?: string;
  phone?: string;
  managers: WarehouseManager[];
  notes: string;
}

export interface WarehouseUpdate {
  name?: string;
  code?: string;
  address?: string;
  phone?: string;
  managers?: WarehouseManager[];
  notes?: string;
}

export async function apiGetCompanyInfo(): Promise<CompanyInfo | null> {
  const res = await apiFetch(`${BASE_URL}/company`);
  if (!res.ok) await throwApiError(res, 'Không thể tải thông tin công ty');
  const data = await res.json();
  return data || null;
}

export async function apiCreateOrUpdateCompanyInfo(data: CompanyInfoUpdate): Promise<CompanyInfo> {
  const res = await apiFetch(`${BASE_URL}/company`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Không thể lưu thông tin công ty');
  return res.json();
}

export async function apiUpdateCompanyInfo(data: CompanyInfoUpdate): Promise<CompanyInfo> {
  const res = await apiFetch(`${BASE_URL}/company`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Không thể cập nhật thông tin công ty');
  return res.json();
}

export interface LogoUploadResponse {
  logo_url: string;
  filename: string;
  size: number;
  dimensions: { width: number; height: number };
}

export async function apiUploadCompanyLogo(file: File): Promise<LogoUploadResponse> {
  const formData = new FormData();
  formData.append('file', file);

  const res = await apiFetch(`${BASE_URL}/company/upload-logo`, {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) await throwApiError(res, 'Không thể tải logo lên');
  return res.json();
}

export async function apiGetWarehouses(): Promise<Warehouse[]> {
  const res = await apiFetch(`${BASE_URL}/warehouses`);
  if (!res.ok) await throwApiError(res, 'Không thể tải danh sách kho');
  return res.json();
}

export async function apiGetActiveWarehouse(): Promise<Warehouse | null> {
  const res = await apiFetch(`${BASE_URL}/warehouses/active`);
  if (!res.ok) await throwApiError(res, 'Không thể tải kho active');
  const data = await res.json();
  return data || null;
}

export async function apiCreateWarehouse(data: WarehouseCreate): Promise<Warehouse> {
  const res = await apiFetch(`${BASE_URL}/warehouses`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Không thể tạo kho');
  return res.json();
}

export async function apiUpdateWarehouse(id: number, data: WarehouseUpdate, passkey: string): Promise<Warehouse> {
  const res = await apiFetch(`${BASE_URL}/warehouses/${id}`, {
    method: 'PUT',
    headers: { 'X-Passkey': passkey },
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Không thể cập nhật kho');
  return res.json();
}

export async function apiDeleteWarehouse(id: number, passkey: string): Promise<void> {
  const res = await apiFetch(`${BASE_URL}/warehouses/${id}`, {
    method: 'DELETE',
    headers: { 'X-Passkey': passkey },
  });
  if (!res.ok) await throwApiError(res, 'Không thể xóa kho');
}

export async function apiSetActiveWarehouse(id: number): Promise<void> {
  const res = await apiFetch(`${BASE_URL}/warehouses/${id}/set-active`, {
    method: 'PUT',
  });
  if (!res.ok) await throwApiError(res, 'Không thể đổi kho active');
}

// === API Warehouse Inventory Statistics ===
export interface WarehouseItemStatus {
  item_id: string;
  item_code: string;
  item_name: string;
  unit: string;
  total_in: number;
  total_out: number;
  current_stock: number;
  available_stock?: number;
  damaged: number;
  missing: number;
  min_stock: number;
  status: 'normal' | 'low_stock' | 'out_of_stock' | 'damaged';
}

export interface WarehouseInventoryStats {
  warehouse_id: number;
  warehouse_code: string;
  warehouse_name: string;
  total_items: number;
  total_quantity: number;
  items_in_stock: number;
  items_low_stock: number;
  items_out_of_stock: number;
  items_damaged: number;
  items_missing: number;
  total_damaged: number;
  total_missing: number;
  items: WarehouseItemStatus[];
  available_by_item?: Record<string, number>;
}

export async function apiGetWarehouseInventory(warehouseId: number): Promise<WarehouseInventoryStats> {
  const res = await apiFetch(`${BASE_URL}/warehouses/${warehouseId}/inventory`);
  if (!res.ok) await throwApiError(res, 'Không thể tải thống kê hàng hóa trong kho');
  return res.json();
}

// =============================================================
// CHAT MESSAGES API
// =============================================================

export interface ReplyInfo {
  id: string;
  text: string;
  sender: string;
}

export interface ChatMessage {
  id: string;
  conversation_id: string;
  sender: "user" | "agent" | "bot";
  text: string;
  reply_to?: ReplyInfo | null;
  reactions: string[];
  created_at: string;
  updated_at?: string;
}

export interface ChatMessageCreate {
  id: string;
  conversation_id: string;
  sender: "user" | "agent" | "bot";
  text: string;
  reply_to?: ReplyInfo | null;
  reactions?: string[];
}

export async function apiGetChatMessages(conversationId: string): Promise<ChatMessage[]> {
  const res = await apiFetch(`${BASE_URL}/chat/messages/${conversationId}`);
  if (!res.ok) await throwApiError(res, 'Không thể tải tin nhắn');
  return res.json();
}

export async function apiCreateChatMessage(message: ChatMessageCreate): Promise<ChatMessage> {
  const res = await apiFetch(`${BASE_URL}/chat/messages`, {
    method: 'POST',
    body: JSON.stringify(message),
  });
  if (!res.ok) await throwApiError(res, 'Không thể lưu tin nhắn');
  return res.json();
}

export async function apiUpdateMessageReactions(
  messageId: string,
  reactions: MessageReaction[]
): Promise<ChatMessage> {
  const reactionsArray = reactions.map(r => r.emoji);

  const res = await apiFetch(`${BASE_URL}/chat/messages/${messageId}/reactions`, {
    method: 'PUT',
    body: JSON.stringify({ reactions: reactionsArray }),
  });
  if (!res.ok) await throwApiError(res, 'Không thể cập nhật reactions');
  return res.json();
}

export async function apiClearChatMessages(conversationId: string): Promise<void> {
  const res = await apiFetch(`${BASE_URL}/chat/messages/${conversationId}`, {
    method: 'DELETE',
  });
  if (!res.ok) await throwApiError(res, 'Không thể xóa tin nhắn');
}

// =============================================================
// USER PREFERENCES API (Theme settings)
// =============================================================

export interface ChatThemeConfig {
  gradient_id: string;
  pattern_id: string | null;
  pattern_opacity: number;
  pattern_size_px: number;
  pattern_tint: string | null;
}

export interface UserPreferences {
  id: number;
  user_id: string;
  accent_id: string;
  light_mode_theme: ChatThemeConfig;
  dark_mode_theme: ChatThemeConfig;
  created_at: string;
  updated_at?: string;
}

export interface UserPreferencesUpdate {
  accent_id?: string;
  light_mode_theme?: ChatThemeConfig;
  dark_mode_theme?: ChatThemeConfig;
}

export async function apiGetUserPreferences(): Promise<UserPreferences> {
  const res = await apiFetch(`${BASE_URL}/user/preferences`);
  if (!res.ok) await throwApiError(res, 'Không thể tải user preferences');
  return res.json();
}

export async function apiUpdateUserPreferences(
  data: UserPreferencesUpdate
): Promise<UserPreferences> {
  const res = await apiFetch(`${BASE_URL}/user/preferences`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
  if (!res.ok) await throwApiError(res, 'Không thể cập nhật preferences');
  return res.json();
}

// =============================================================
// GLOBAL SEARCH API
// =============================================================

export interface ItemSearchResult {
  id: number;
  sku: string;
  name: string;
  unit: string;
  quantity: number;
}

export interface SupplierSearchResult {
  id: number;
  name: string;
  phone: string;
  tax_id: string;
}

export interface WarehouseSearchResult {
  id: number;
  code: string;
  name: string;
  address: string;
}

export interface StockInSearchResult {
  id: string;
  warehouse_code: string;
  supplier: string;
  date: string;
  total_quantity?: number;
}

export interface StockOutSearchResult {
  id: string;
  warehouse_code: string;
  recipient: string;
  date: string;
  purpose?: string;
}

export interface GlobalSearchResponse {
  items: ItemSearchResult[];
  suppliers: SupplierSearchResult[];
  warehouses?: WarehouseSearchResult[];
  stock_in: StockInSearchResult[];
  stock_out: StockOutSearchResult[];
}

export async function apiGlobalSearch(
  q: string,
  limit: number = 5,
  signal?: AbortSignal
): Promise<GlobalSearchResponse> {
  const res = await apiFetch(
    `${BASE_URL}/search/global?q=${encodeURIComponent(q)}&limit=${limit}`,
    { signal }
  );
  if (!res.ok) {
    return { items: [], suppliers: [], stock_in: [], stock_out: [] };
  }
  return res.json();
}

// =============================================================
// ITEMS ALERTS & TRACKING API
// =============================================================

export interface ItemAlert {
  id: string;
  name: string;
  sku: string;
  currentStock: number;
  minStock: number;
  maxStock: number;
  category: string;
  lastUpdate: string;
  status: 'critical' | 'warning' | 'low' | 'overstock';
}

export interface TopItem {
  name: string;
  value: number;
}

export interface MonthlyTrend {
  month: string;
  value: number;
}

export interface CategoryDistribution {
  name: string;
  value: number;
  color: string;
}

export async function apiGetItemsAlerts(): Promise<ItemAlert[]> {
  const res = await apiFetch(`${BASE_URL}/items/alerts`);
  if (!res.ok) await throwApiError(res, 'Không thể tải cảnh báo tồn kho');
  return res.json();
}

export async function apiGetTopItems(): Promise<TopItem[]> {
  const res = await apiFetch(`${BASE_URL}/items/top-items`);
  if (!res.ok) return [];
  return res.json();
}

export async function apiGetMonthlyTrend(): Promise<MonthlyTrend[]> {
  const res = await apiFetch(`${BASE_URL}/items/monthly-trend`);
  if (!res.ok) return [];
  return res.json();
}

export async function apiGetCategoryDistribution(): Promise<CategoryDistribution[]> {
  const res = await apiFetch(`${BASE_URL}/items/category-distribution`);
  if (!res.ok) return [];
  return res.json();
}

// =============================================================
// FIFO PROFIT ANALYSIS API
// =============================================================

export interface ProfitAnalysisSummary {
  total_revenue: number;
  total_cogs: number;
  gross_profit: number;
  margin_percent: number;
  fifo_inventory_value: number;
}

export interface ProfitAnalysisByItem {
  item_id: string;
  sku: string;
  name: string;
  unit: string;
  quantity_sold: number;
  revenue: number;
  cogs: number;
  profit: number;
  margin_percent: number;
}

export interface ProfitAnalysisByWarehouse {
  warehouse_code: string;
  warehouse_name: string;
  revenue: number;
  cogs: number;
  profit: number;
  margin_percent: number;
  fifo_inventory_value: number;
}

export interface ProfitAnalysisMonthly {
  month: string;
  revenue: number;
  cogs: number;
  profit: number;
}

export interface ProfitAnalysisResponse {
  summary: ProfitAnalysisSummary;
  by_item: ProfitAnalysisByItem[];
  by_warehouse: ProfitAnalysisByWarehouse[];
  monthly: ProfitAnalysisMonthly[];
}

export async function apiGetProfitAnalysis(params?: {
  warehouse_code?: string;
  date_from?: string;
  date_to?: string;
}): Promise<ProfitAnalysisResponse> {
  const search = new URLSearchParams();
  if (params?.warehouse_code) search.set('warehouse_code', params.warehouse_code);
  if (params?.date_from) search.set('date_from', params.date_from);
  if (params?.date_to) search.set('date_to', params.date_to);
  const query = search.toString();
  const url = `${BASE_URL}/reports/profit-analysis${query ? `?${query}` : ''}`;

  const res = await apiFetch(url);
  if (!res.ok) await throwApiError(res, 'Không thể tải báo cáo lợi nhuận FIFO');
  return res.json();
}

// =============================================================
// RBAC HELPERS & USER ROLE MANAGEMENT API
// =============================================================

export type UserRole = 'staff' | 'manager' | 'admin';

export const ROLE_LEVEL: Record<UserRole, number> = {
  staff: 1,
  manager: 2,
  admin: 3,
};

export function hasMinRole(
  userRole: string | null | undefined,
  minRole: UserRole
): boolean {
  const normalized = (userRole || '').toLowerCase().trim() as UserRole;
  return (ROLE_LEVEL[normalized] ?? 0) >= ROLE_LEVEL[minRole];
}

export interface ManagedUser {
  id: string;
  username: string;
  email: string;
  display_name?: string | null;
  avatar_url?: string | null;
  role: UserRole;
  is_verified: boolean;
}

export async function apiListUsers(params?: {
  all?: boolean;
  search?: string;
  limit?: number;
}): Promise<ManagedUser[]> {
  const search = new URLSearchParams();
  if (params?.all) search.set('all', 'true');
  if (params?.search) search.set('search', params.search);
  if (params?.limit) search.set('limit', String(params.limit));
  const query = search.toString();
  const res = await apiFetch(`${BASE_URL}/users${query ? `?${query}` : ''}`);
  if (!res.ok) await throwApiError(res, 'Không thể tải danh sách người dùng');
  const data = await res.json();
  return Array.isArray(data?.users) ? data.users : [];
}

export async function apiUpdateUserRole(
  userId: string,
  role: UserRole,
  passkey: string
): Promise<{ message: string; user: ManagedUser }> {
  const res = await apiFetch(`${BASE_URL}/users/${encodeURIComponent(userId)}/role`, {
    method: 'PATCH',
    headers: {
      'X-Passkey': passkey,
    },
    body: JSON.stringify({ role }),
  });
  if (!res.ok) await throwApiError(res, 'Không thể cập nhật vai trò người dùng');
  return res.json();
}
