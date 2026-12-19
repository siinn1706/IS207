/**
 * exportApi.ts - API client để gọi backend export Excel/PDF
 *
 * Hỗ trợ cả Tauri desktop (save dialog + writeFile) và trình duyệt web (Blob download fallback).
 */

import { apiFetchRaw, BASE_URL, throwApiError } from './api_client';
import { showToast } from '../utils/toast';

export const MAX_VOUCHER_EXPORT_ITEMS = 18;

// ============================================
// TYPES
// ============================================

export interface VoucherItem {
  sku: string;
  name: string;
  unit: string;
  qty_doc: number;
  qty_actual: number;
  unit_price: number;
}

export interface VoucherExportData {
  voucher_type: 'PN' | 'PX';
  voucher_no: string;
  voucher_date: string;
  partner_name: string;
  invoice_no?: string;
  invoice_date?: string;
  warehouse_code: string;
  warehouse_location?: string;
  attachments?: string;
  tax_rate?: number;
  prepared_by?: string;
  receiver?: string;
  storekeeper?: string;
  director?: string;
  items: VoucherItem[];
}

// ============================================
// HELPER FUNCTIONS
// ============================================

export function sanitizeFilename(rawName: string, fallback: string): string {
  const base = rawName.split(/[\\/]/).pop() || '';
  const cleaned = base
    .replace(/[\x00-\x1f<>:"|?*]/g, '')
    .replace(/\.\./g, '')
    .trim();
  return cleaned || fallback;
}

export function extractFilename(contentDisposition: string | null, defaultName: string): string {
  const safeDefault = sanitizeFilename(defaultName, 'voucher');
  if (!contentDisposition) return safeDefault;

  const utf8Match = contentDisposition.match(/filename\*\s*=\s*UTF-8''([^;\n]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      return sanitizeFilename(decodeURIComponent(utf8Match[1]), safeDefault);
    } catch {
      return sanitizeFilename(utf8Match[1], safeDefault);
    }
  }

  const match = contentDisposition.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/i);
  if (match && match[1]) {
    return sanitizeFilename(match[1].replace(/['"]/g, ''), safeDefault);
  }
  return safeDefault;
}

function isTauriEnvironment(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function triggerBrowserDownload(arrayBuffer: ArrayBuffer, filename: string, mimeType: string): void {
  const blob = new Blob([arrayBuffer], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
}

export interface SaveBinaryFileOptions {
  dialogTitle?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
  successToastPrefix?: string;
}

export async function saveBinaryFile(
  arrayBuffer: ArrayBuffer,
  suggestedFilename: string,
  mimeType: string,
  options: SaveBinaryFileOptions = {}
): Promise<boolean> {
  const safeName = sanitizeFilename(suggestedFilename, 'download');
  const dialogTitle = options.dialogTitle || 'Lưu tệp';

  if (isTauriEnvironment()) {
    const [{ save }, { writeFile }] = await Promise.all([
      import('@tauri-apps/plugin-dialog'),
      import('@tauri-apps/plugin-fs'),
    ]);

    const filePath = await save({
      defaultPath: safeName,
      ...(options.filters && options.filters.length > 0 ? { filters: options.filters } : {}),
      title: dialogTitle,
    });

    if (!filePath) {
      return false;
    }

    await writeFile(filePath, new Uint8Array(arrayBuffer));
    showToast.success(`${options.successToastPrefix || 'Đã lưu file thành công'}: ${filePath}`);
    return true;
  }

  triggerBrowserDownload(arrayBuffer, safeName, mimeType);
  showToast.success(`Đã tải xuống file: ${safeName}`);
  return true;
}

async function saveExportedFile(
  arrayBuffer: ArrayBuffer,
  suggestedFilename: string,
  mimeType: string,
  filterName: string,
  extension: string,
  dialogTitle: string
): Promise<boolean> {
  return saveBinaryFile(arrayBuffer, suggestedFilename, mimeType, {
    dialogTitle,
    filters: [{ name: filterName, extensions: [extension] }],
    successToastPrefix: 'Đã xuất file thành công',
  });
}

// ============================================
// EXPORT FUNCTIONS
// ============================================

export async function exportToExcel(data: VoucherExportData): Promise<boolean> {
  try {
    if (data.items.length > MAX_VOUCHER_EXPORT_ITEMS) {
      showToast.warning(`Template chỉ hỗ trợ tối đa ${MAX_VOUCHER_EXPORT_ITEMS} dòng hàng hóa.`);
      return false;
    }

    const response = await apiFetchRaw(`${BASE_URL}/export/excel`, {
      method: 'POST',
      body: JSON.stringify(data),
    });

    if (!response.ok) {
      await throwApiError(response, `Không thể xuất Excel (HTTP ${response.status})`);
    }

    const contentDisposition = response.headers.get('Content-Disposition');
    const defaultFilename = `${data.voucher_type}_${data.warehouse_code}_${data.voucher_no}.xlsx`;
    const suggestedFilename = extractFilename(contentDisposition, defaultFilename);
    const arrayBuffer = await response.arrayBuffer();

    return await saveExportedFile(
      arrayBuffer,
      suggestedFilename,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Excel Files',
      'xlsx',
      `Lưu ${data.voucher_type === 'PN' ? 'Phiếu Nhập' : 'Phiếu Xuất'} Kho`
    );
  } catch (error) {
    console.error('Export Excel error:', error);
    const errorMsg = error instanceof Error ? error.message : String(error);
    showToast.error(`Lỗi khi xuất Excel: ${errorMsg}`);
    return false;
  }
}

export async function exportToPdf(data: VoucherExportData): Promise<boolean> {
  try {
    if (data.items.length > MAX_VOUCHER_EXPORT_ITEMS) {
      showToast.warning(`Template chỉ hỗ trợ tối đa ${MAX_VOUCHER_EXPORT_ITEMS} dòng hàng hóa.`);
      return false;
    }

    const response = await apiFetchRaw(`${BASE_URL}/export/pdf`, {
      method: 'POST',
      body: JSON.stringify(data),
    });

    if (!response.ok) {
      await throwApiError(response, `Không thể xuất PDF (HTTP ${response.status})`);
    }

    const contentDisposition = response.headers.get('Content-Disposition');
    const defaultFilename = `${data.voucher_type}_${data.warehouse_code}_${data.voucher_no}.pdf`;
    const suggestedFilename = extractFilename(contentDisposition, defaultFilename);
    const arrayBuffer = await response.arrayBuffer();

    return await saveExportedFile(
      arrayBuffer,
      suggestedFilename,
      'application/pdf',
      'PDF Files',
      'pdf',
      `Lưu ${data.voucher_type === 'PN' ? 'Phiếu Nhập' : 'Phiếu Xuất'} Kho`
    );
  } catch (error) {
    console.error('Export PDF error:', error);
    const errorMsg = error instanceof Error ? error.message : String(error);
    showToast.error(`Lỗi khi xuất PDF: ${errorMsg}`);
    return false;
  }
}
