/** Reports_Page.tsx - Báo cáo tổng hợp */

import { useState, useEffect } from "react";
import { useThemeStore } from "../../theme/themeStore";
import { useCompanyStore } from "../../state/company_store";
import {
  apiFetch,
  apiGetProfitAnalysis,
  BASE_URL,
  type ProfitAnalysisResponse,
} from "../../app/api_client";
import CustomSelect from "../../components/ui/CustomSelect";
import DatePicker from "../../components/ui/DatePicker";
import Icon from "../../components/ui/Icon";

/** /reports/inventory-by-category trả về giá trị tồn kho (số lượng × đơn giá), đơn vị VNĐ. */
const formatVnd = (v: number) => `${Math.round(v).toLocaleString('vi-VN')}₫`;

export default function Reports_Page() {
  const [selectedReport, setSelectedReport] = useState<string>("inventory");
  const isDarkMode = useThemeStore((state) => state.isDarkMode);
  const warehouses = useCompanyStore((state) => state.warehouses);

  const [inventoryData, setInventoryData] = useState<Array<{category: string, value: number, color: string}>>([]);
  const [monthlyTrend, setMonthlyTrend] = useState<Array<{month: string, import: number, export: number}>>([]);
  const [lowStockItems, setLowStockItems] = useState<Array<{name: string, stock: number, min: number, status: string}>>([]);
  const [damageStats] = useState({damaged: 0, discarded: 0, processing: 0, rate: 0});

  const [profitAnalysis, setProfitAnalysis] = useState<ProfitAnalysisResponse | null>(null);
  const [profitLoading, setProfitLoading] = useState(false);
  const [profitWarehouseCode, setProfitWarehouseCode] = useState('');
  const [profitDateFrom, setProfitDateFrom] = useState('');
  const [profitDateTo, setProfitDateTo] = useState('');

  useEffect(() => {
    const fetchReportsData = async () => {
      try {
        const [inventoryRes, trendRes, lowStockRes] = await Promise.all([
          apiFetch(`${BASE_URL}/reports/inventory-by-category`).catch(() => null),
          apiFetch(`${BASE_URL}/reports/monthly-trend`).catch(() => null),
          apiFetch(`${BASE_URL}/reports/low-stock-items`).catch(() => null),
        ]);

        if (inventoryRes?.ok) {
          const data = await inventoryRes.json();
          setInventoryData(data || []);
        }
        /* Expected JSON structure from BE (GET /reports/inventory-by-category):
        [
          {
            "category": "Điện tử",
            "value": 450,
            "color": "#00BCD4"
          },
          {
            "category": "Thực phẩm",
            "value": 320,
            "color": "#4CAF50"
          }
        ]
        */

        if (trendRes?.ok) {
          const data = await trendRes.json();
          setMonthlyTrend(data || []);
        }
        /* Expected JSON structure from BE (GET /reports/monthly-trend):
        [
          {
            "month": "T1",
            "import": 120,
            "export": 80
          },
          {
            "month": "T2",
            "import": 150,
            "export": 100
          }
        ]
        */

        if (lowStockRes?.ok) {
          const data = await lowStockRes.json();
          setLowStockItems(data || []);
        }
        /* Expected JSON structure from BE (GET /reports/low-stock-items):
        [
          {
            "name": "Laptop Dell XPS",
            "stock": 5,
            "min": 10,
            "status": "danger"
          },
          {
            "name": "iPhone 15 Pro",
            "stock": 8,
            "min": 15,
            "status": "warning"
          }
        ]
        Note: status can be "danger" | "warning"
        */
      } catch (error) {
        console.error('Error fetching reports data:', error);
      }
    };

    fetchReportsData();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setProfitLoading(true);
    apiGetProfitAnalysis({
      warehouse_code: profitWarehouseCode || undefined,
      date_from: profitDateFrom || undefined,
      date_to: profitDateTo || undefined,
    })
      .then((data) => {
        if (!cancelled) setProfitAnalysis(data);
      })
      .catch((error) => {
        if (!cancelled) {
          console.error('Error fetching FIFO profit analysis:', error);
          setProfitAnalysis(null);
        }
      })
      .finally(() => {
        if (!cancelled) setProfitLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [profitWarehouseCode, profitDateFrom, profitDateTo]);

  const totalInventoryValue = inventoryData.reduce((acc, item) => acc + item.value, 0);
  const maxValue = Math.max(...inventoryData.map(d => d.value), 1);
  const maxMonthly = Math.max(...monthlyTrend.flatMap(d => [d.import, d.export]), 1);
  const maxProfitMonthly = Math.max(
    ...(profitAnalysis?.monthly || []).flatMap((m) => [m.revenue, m.cogs, Math.max(m.profit, 0)]),
    1
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-[var(--text-1)]">Báo cáo & Thống kê</h1>
          <p className="text-[var(--text-3)] text-sm mt-1">Phân tích dữ liệu kho hàng</p>
        </div>
        <button className="flex items-center gap-2 bg-info text-white px-6 py-3 rounded-[var(--radius-lg)] font-medium transition-all duration-[180ms] hover:opacity-90 active:scale-[0.98]">
          <Icon name="file-export" />
          Xuất báo cáo
        </button>
      </div>

      {/* Report Type Selector */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <button
          type="button"
          onClick={() => setSelectedReport("inventory")}
          className={`p-6 rounded-[var(--radius-xl)] border bg-[var(--surface-1)] transition-all duration-[180ms] hover:scale-[1.02] active:scale-[0.98] ${
            selectedReport === "inventory"
              ? "border-primary bg-primary/10"
              : "border-[var(--border)]"
          }`}
        >
          <Icon name="chart-pie" size="2x" className={`mb-2 ${selectedReport === "inventory" ? "text-primary" : "text-[var(--text-2)]"}`} />
          <div className="font-semibold text-[var(--text-1)]">Tồn kho</div>
          <div className="text-sm text-[var(--text-3)]">Theo danh mục</div>
        </button>

        <button
          type="button"
          onClick={() => setSelectedReport("profit")}
          className={`p-6 rounded-[var(--radius-xl)] border bg-[var(--surface-1)] transition-all duration-[180ms] hover:scale-[1.02] active:scale-[0.98] ${
            selectedReport === "profit"
              ? "border-emerald-500 bg-emerald-500/10"
              : "border-[var(--border)]"
          }`}
        >
          <Icon name="dollar" size="2x" className={`mb-2 ${selectedReport === "profit" ? "text-emerald-500" : "text-[var(--text-2)]"}`} />
          <div className="font-semibold text-[var(--text-1)]">Lợi nhuận (FIFO)</div>
          <div className="text-sm text-[var(--text-3)]">Doanh thu & giá vốn</div>
        </button>

        <button
          type="button"
          onClick={() => setSelectedReport("trend")}
          className={`p-6 rounded-[var(--radius-xl)] border bg-[var(--surface-1)] transition-all duration-[180ms] hover:scale-[1.02] active:scale-[0.98] ${
            selectedReport === "trend"
              ? "border-success bg-success/10"
              : "border-[var(--border)]"
          }`}
        >
          <Icon name="chart-line" size="2x" className={`mb-2 ${selectedReport === "trend" ? "text-success" : "text-[var(--text-2)]"}`} />
          <div className="font-semibold text-[var(--text-1)]">Xu hướng</div>
          <div className="text-sm text-[var(--text-3)]">Nhập/Xuất kho</div>
        </button>

        <button
          onClick={() => setSelectedReport("lowstock")}
          className={`p-6 rounded-[var(--radius-xl)] border bg-[var(--surface-1)] transition-all duration-[180ms] hover:scale-[1.02] active:scale-[0.98] ${
            selectedReport === "lowstock"
              ? "border-warning bg-warning/10"
              : "border-[var(--border)]"
          }`}
        >
          <Icon name="chart-bar" size="2x" className={`mb-2 ${selectedReport === "lowstock" ? "text-warning" : "text-[var(--text-2)]"}`} />
          <div className="font-semibold text-[var(--text-1)]">Cảnh báo</div>
          <div className="text-sm text-[var(--text-3)]">Hàng sắp hết</div>
        </button>

        <button
          onClick={() => setSelectedReport("damage")}
          className={`p-6 rounded-[var(--radius-xl)] border bg-[var(--surface-1)] transition-all duration-[180ms] hover:scale-[1.02] active:scale-[0.98] ${
            selectedReport === "damage"
              ? "border-danger bg-danger/10"
              : "border-[var(--border)]"
          }`}
        >
          <Icon name="chart-bar" size="2x" className={`mb-2 ${selectedReport === "damage" ? "text-danger" : "text-[var(--text-2)]"}`} />
          <div className="font-semibold text-[var(--text-1)]">Hư hỏng</div>
          <div className="text-sm text-[var(--text-3)]">Hàng lỗi/hủy</div>
        </button>
      </div>

      {/* Report Content */}
      <div className="bg-[var(--surface-1)] rounded-[var(--radius-xl)] border border-[var(--border)] p-6">
        {/* Inventory Report */}
        {selectedReport === "inventory" && (
          <div className="space-y-6">
            <h2 className="text-xl font-bold flex items-center gap-2">
              <Icon name="chart-pie" className="text-primary" />
              Báo cáo tồn kho theo danh mục
            </h2>
            
            {/* Pie Chart */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
              <div className="space-y-4">
                <div className="font-semibold text-sm text-[var(--text-3)]">Phân bố hàng tồn kho</div>
                {inventoryData.map((item) => (
                  <div key={item.category} className="space-y-2">
                    <div className="flex justify-between text-sm">
                      <span className="font-medium">{item.category}</span>
                      <span className="font-bold">{formatVnd(item.value)}</span>
                    </div>
                    <div className="h-8 rounded-full overflow-hidden bg-[var(--surface-2)]">
                      <div
                        className="h-full flex items-center justify-end pr-3 text-white text-xs font-bold transition-all duration-500"
                        style={{
                          width: `${Math.min(Math.max((item.value / maxValue) * 100, 0), 100)}%`,
                          backgroundColor: item.color,
                        }}
                      >
                        {totalInventoryValue > 0 ? Math.round((item.value / totalInventoryValue) * 100) : 0}%
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Summary Stats */}
              <div className="space-y-4">
                <div className="font-semibold text-sm text-[var(--text-3)]">Tổng quan</div>
                <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
                  <div className="text-3xl font-bold text-primary">
                    {formatVnd(inventoryData.reduce((acc, item) => acc + item.value, 0))}
                  </div>
                  <div className="text-sm text-[var(--text-3)]">Tổng giá trị tồn kho</div>
                </div>
                <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
                  <div className="text-3xl font-bold text-success">
                    {inventoryData.length}
                  </div>
                  <div className="text-sm text-[var(--text-3)]">Danh mục sản phẩm</div>
                </div>
                <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
                  <div className="text-3xl font-bold text-warning">
                    {formatVnd(inventoryData.length > 0 ? Math.max(...inventoryData.map(d => d.value)) : 0)}
                  </div>
                  <div className="text-sm text-[var(--text-3)]">Giá trị danh mục lớn nhất</div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* FIFO Profit Analysis Report */}
        {selectedReport === "profit" && (
          <div className="space-y-6">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <h2 className="text-xl font-bold flex items-center gap-2">
                <Icon name="dollar" className="text-emerald-500" />
                Phân tích lợi nhuận & tồn kho (FIFO)
              </h2>
              <div className="flex flex-wrap items-center gap-3">
                <CustomSelect
                  value={profitWarehouseCode}
                  onChange={setProfitWarehouseCode}
                  placeholder="Tất cả kho"
                  className="w-48"
                  size="sm"
                  options={[
                    { value: '', label: 'Tất cả kho' },
                    ...warehouses.map((wh) => ({
                      value: wh.code,
                      label: `${wh.code} - ${wh.name}`,
                    })),
                  ]}
                />
                <div className="flex items-center gap-2">
                  <span className="text-xs text-[var(--text-3)]">Từ</span>
                  <DatePicker
                    value={profitDateFrom}
                    onChange={(date) => {
                      setProfitDateFrom(date);
                      if (profitDateTo && date > profitDateTo) {
                        setProfitDateTo('');
                      }
                    }}
                    placeholder="Ngày bắt đầu"
                    className="w-36"
                  />
                  <span className="text-xs text-[var(--text-3)]">Đến</span>
                  <DatePicker
                    value={profitDateTo}
                    onChange={setProfitDateTo}
                    minDate={profitDateFrom || undefined}
                    placeholder="Ngày kết thúc"
                    className="w-36"
                  />
                </div>
                {(profitWarehouseCode || profitDateFrom || profitDateTo) && (
                  <button
                    type="button"
                    onClick={() => {
                      setProfitWarehouseCode('');
                      setProfitDateFrom('');
                      setProfitDateTo('');
                    }}
                    className="h-9 px-3 text-xs text-[var(--text-3)] hover:text-[var(--text-1)] transition-colors"
                  >
                    Xóa bộ lọc
                  </button>
                )}
              </div>
            </div>

            {profitLoading ? (
              <div className="py-12 text-center text-[var(--text-3)] flex items-center justify-center gap-2">
                <Icon name="spinner" size="md" spin />
                <span>Đang tính toán báo cáo FIFO...</span>
              </div>
            ) : !profitAnalysis ? (
              <div className="py-12 text-center text-[var(--text-3)]">
                Chưa có dữ liệu lợi nhuận FIFO
              </div>
            ) : (
              <div className="space-y-8">
                {/* 4 KPI Summary Cards */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)]">
                    <div className="text-xs text-[var(--text-3)] mb-1">Doanh thu bán hàng</div>
                    <div className="text-2xl font-bold text-[var(--primary)] tabular-nums">
                      {formatVnd(profitAnalysis.summary.total_revenue)}
                    </div>
                  </div>
                  <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)]">
                    <div className="text-xs text-[var(--text-3)] mb-1">Giá vốn hàng bán (FIFO)</div>
                    <div className="text-2xl font-bold text-[var(--warning)] tabular-nums">
                      {formatVnd(profitAnalysis.summary.total_cogs)}
                    </div>
                  </div>
                  <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)]">
                    <div className="text-xs text-[var(--text-3)] mb-1">Lợi nhuận gộp</div>
                    <div className={`text-2xl font-bold tabular-nums ${profitAnalysis.summary.gross_profit >= 0 ? 'text-[var(--success)]' : 'text-[var(--danger)]'}`}>
                      {formatVnd(profitAnalysis.summary.gross_profit)}
                    </div>
                    <div className="text-xs text-[var(--text-3)] mt-1">
                      Biên lợi nhuận: {profitAnalysis.summary.margin_percent.toFixed(2)}%
                    </div>
                  </div>
                  <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)]">
                    <div className="text-xs text-[var(--text-3)] mb-1">Giá trị tồn kho (FIFO)</div>
                    <div className="text-2xl font-bold text-[var(--info)] tabular-nums">
                      {formatVnd(profitAnalysis.summary.fifo_inventory_value)}
                    </div>
                  </div>
                </div>

                {/* Monthly Revenue / COGS / Profit Bar Chart */}
                {profitAnalysis.monthly.length > 0 && (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between flex-wrap gap-3">
                      <h3 className="font-semibold text-[var(--text-1)]">Diễn biến theo tháng</h3>
                      <div className="flex gap-5 text-xs">
                        <span className="flex items-center gap-1.5">
                          <span className="w-3 h-3 rounded bg-primary inline-block" />
                          Doanh thu
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span className="w-3 h-3 rounded bg-warning inline-block" />
                          Giá vốn FIFO
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span className="w-3 h-3 rounded bg-success inline-block" />
                          Lợi nhuận
                        </span>
                      </div>
                    </div>
                    <div className="overflow-x-auto pt-6">
                      <div
                        className="grid gap-3 items-end h-64 min-w-[420px]"
                        style={{
                          gridTemplateColumns: `repeat(${Math.max(profitAnalysis.monthly.length, 1)}, minmax(0, 1fr))`,
                        }}
                      >
                        {profitAnalysis.monthly.map((m) => (
                          <div key={m.month} className="space-y-2 flex flex-col items-center h-full justify-end">
                            <div className="flex gap-1 w-full justify-center items-end flex-1 h-full">
                              <div className="relative group flex-1 h-full flex items-end">
                                <div
                                  className="w-full bg-primary rounded-t transition-all duration-500 hover:opacity-80"
                                  style={{ height: `${Math.min(Math.max((m.revenue / maxProfitMonthly) * 100, 0), 100)}%` }}
                                />
                                <div className="absolute -top-6 left-1/2 -translate-x-1/2 opacity-0 group-hover:opacity-100 transition text-[11px] font-bold whitespace-nowrap">
                                  {formatVnd(m.revenue)}
                                </div>
                              </div>
                              <div className="relative group flex-1 h-full flex items-end">
                                <div
                                  className="w-full bg-warning rounded-t transition-all duration-500 hover:opacity-80"
                                  style={{ height: `${Math.min(Math.max((m.cogs / maxProfitMonthly) * 100, 0), 100)}%` }}
                                />
                                <div className="absolute -top-6 left-1/2 -translate-x-1/2 opacity-0 group-hover:opacity-100 transition text-[11px] font-bold whitespace-nowrap">
                                  {formatVnd(m.cogs)}
                                </div>
                              </div>
                              <div className="relative group flex-1 h-full flex items-end">
                                <div
                                  className="w-full bg-success rounded-t transition-all duration-500 hover:opacity-80"
                                  style={{ height: `${Math.min(Math.max((Math.max(m.profit, 0) / maxProfitMonthly) * 100, 0), 100)}%` }}
                                />
                                <div className="absolute -top-6 left-1/2 -translate-x-1/2 opacity-0 group-hover:opacity-100 transition text-[11px] font-bold whitespace-nowrap">
                                  {formatVnd(m.profit)}
                                </div>
                              </div>
                            </div>
                            <div className="text-xs font-medium text-[var(--text-2)]">{m.month}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* Profit By Item Table */}
                <div className="space-y-3">
                  <h3 className="font-semibold text-[var(--text-1)]">Lợi nhuận theo sản phẩm</h3>
                  <div className="overflow-x-auto border border-[var(--border)] rounded-[var(--radius-lg)]">
                    <table className="w-full text-sm">
                      <thead className="bg-[var(--surface-2)] border-b border-[var(--border)]">
                        <tr>
                          <th className="px-4 py-3 text-left text-xs font-semibold text-[var(--text-2)]">SKU</th>
                          <th className="px-4 py-3 text-left text-xs font-semibold text-[var(--text-2)]">Sản phẩm</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">SL bán</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">Doanh thu</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">Giá vốn FIFO</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">Lợi nhuận</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">Biên LN</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border)]">
                        {profitAnalysis.by_item.length === 0 ? (
                          <tr>
                            <td colSpan={7} className="px-4 py-8 text-center text-[var(--text-3)]">
                              Chưa có giao dịch bán hàng trong khoảng lọc
                            </td>
                          </tr>
                        ) : (
                          profitAnalysis.by_item.map((row) => (
                            <tr key={`${row.item_id}-${row.sku}`} className="hover:bg-[var(--surface-2)]/50">
                              <td className="px-4 py-3 font-mono text-[var(--primary)]">{row.sku}</td>
                              <td className="px-4 py-3 font-medium text-[var(--text-1)]">{row.name}</td>
                              <td className="px-4 py-3 text-right tabular-nums">
                                {row.quantity_sold} {row.unit}
                              </td>
                              <td className="px-4 py-3 text-right tabular-nums">{formatVnd(row.revenue)}</td>
                              <td className="px-4 py-3 text-right tabular-nums text-[var(--text-2)]">{formatVnd(row.cogs)}</td>
                              <td className={`px-4 py-3 text-right tabular-nums font-semibold ${row.profit >= 0 ? 'text-[var(--success)]' : 'text-[var(--danger)]'}`}>
                                {formatVnd(row.profit)}
                              </td>
                              <td className="px-4 py-3 text-right tabular-nums">{row.margin_percent.toFixed(1)}%</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Profit & FIFO Valuation By Warehouse Table */}
                <div className="space-y-3">
                  <h3 className="font-semibold text-[var(--text-1)]">Lợi nhuận & tồn kho FIFO theo kho</h3>
                  <div className="overflow-x-auto border border-[var(--border)] rounded-[var(--radius-lg)]">
                    <table className="w-full text-sm">
                      <thead className="bg-[var(--surface-2)] border-b border-[var(--border)]">
                        <tr>
                          <th className="px-4 py-3 text-left text-xs font-semibold text-[var(--text-2)]">Mã kho</th>
                          <th className="px-4 py-3 text-left text-xs font-semibold text-[var(--text-2)]">Tên kho</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">Doanh thu</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">Giá vốn FIFO</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">Lợi nhuận</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">Biên LN</th>
                          <th className="px-4 py-3 text-right text-xs font-semibold text-[var(--text-2)]">Tồn kho FIFO</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border)]">
                        {profitAnalysis.by_warehouse.length === 0 ? (
                          <tr>
                            <td colSpan={7} className="px-4 py-8 text-center text-[var(--text-3)]">
                              Chưa có dữ liệu kho
                            </td>
                          </tr>
                        ) : (
                          profitAnalysis.by_warehouse.map((row) => (
                            <tr key={row.warehouse_code} className="hover:bg-[var(--surface-2)]/50">
                              <td className="px-4 py-3 font-mono font-medium text-[var(--primary)]">{row.warehouse_code}</td>
                              <td className="px-4 py-3 text-[var(--text-1)]">{row.warehouse_name}</td>
                              <td className="px-4 py-3 text-right tabular-nums">{formatVnd(row.revenue)}</td>
                              <td className="px-4 py-3 text-right tabular-nums text-[var(--text-2)]">{formatVnd(row.cogs)}</td>
                              <td className={`px-4 py-3 text-right tabular-nums font-semibold ${row.profit >= 0 ? 'text-[var(--success)]' : 'text-[var(--danger)]'}`}>
                                {formatVnd(row.profit)}
                              </td>
                              <td className="px-4 py-3 text-right tabular-nums">{row.margin_percent.toFixed(1)}%</td>
                              <td className="px-4 py-3 text-right tabular-nums font-medium text-[var(--info)]">
                                {formatVnd(row.fifo_inventory_value)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Monthly Trend Report */}
        {selectedReport === "trend" && (
          <div className="space-y-6">
            <h2 className="text-xl font-bold flex items-center gap-2">
              <Icon name="chart-line" className="text-success" />
              Xu hướng nhập/xuất kho theo tháng
            </h2>

            <div className="space-y-8">
              {/* Bar Chart */}
              <div className="space-y-4">
                <div className="flex gap-6 text-sm">
                  <div className="flex items-center gap-2">
                    <div className="w-4 h-4 rounded bg-primary"></div>
                    <span>Nhập kho</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="w-4 h-4 rounded bg-success"></div>
                    <span>Xuất kho</span>
                  </div>
                </div>
                
                <div className="overflow-x-auto pt-6">
                  <div
                    className="grid gap-3 items-end h-80 min-w-[480px]"
                    style={{
                      gridTemplateColumns: `repeat(${Math.max(monthlyTrend.length, 1)}, minmax(0, 1fr))`,
                    }}
                  >
                    {monthlyTrend.map((data) => (
                      <div key={data.month} className="space-y-2 flex flex-col items-center h-full justify-end">
                        <div className="flex gap-1.5 w-full justify-center items-end flex-1 h-full">
                          <div className="relative group flex-1 h-full flex items-end">
                            <div
                              className="w-full bg-primary rounded-t transition-all duration-500 hover:opacity-80"
                              style={{ height: `${Math.min(Math.max((data.import / maxMonthly) * 100, 0), 100)}%` }}
                            />
                            <div className="absolute -top-6 left-1/2 -translate-x-1/2 opacity-0 group-hover:opacity-100 transition text-xs font-bold whitespace-nowrap">
                              {data.import}
                            </div>
                          </div>
                          <div className="relative group flex-1 h-full flex items-end">
                            <div
                              className="w-full bg-success rounded-t transition-all duration-500 hover:opacity-80"
                              style={{ height: `${Math.min(Math.max((data.export / maxMonthly) * 100, 0), 100)}%` }}
                            />
                            <div className="absolute -top-6 left-1/2 -translate-x-1/2 opacity-0 group-hover:opacity-100 transition text-xs font-bold whitespace-nowrap">
                              {data.export}
                            </div>
                          </div>
                        </div>
                        <div className="text-sm font-medium">{data.month}</div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Summary */}
              <div className="grid grid-cols-3 gap-4">
                <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
                  <div className="text-2xl font-bold text-primary">
                    {monthlyTrend.length > 0 ? monthlyTrend.reduce((a, b) => a + b.import, 0) : 0}
                  </div>
                  <div className="text-sm text-[var(--text-3)]">Tổng nhập kho</div>
                </div>
                <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
                  <div className="text-2xl font-bold text-success">
                    {monthlyTrend.length > 0 ? monthlyTrend.reduce((a, b) => a + b.export, 0) : 0}
                  </div>
                  <div className="text-sm text-[var(--text-3)]">Tổng xuất kho</div>
                </div>
                <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
                  <div className="text-2xl font-bold text-info">
                    {monthlyTrend.length > 0 ? (monthlyTrend.reduce((a, b) => a + b.import, 0) - monthlyTrend.reduce((a, b) => a + b.export, 0)) : 0}
                  </div>
                  <div className="text-sm text-[var(--text-3)]">Chênh lệch</div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Low Stock Report */}
        {selectedReport === "lowstock" && (
          <div className="space-y-6">
            <h2 className="text-xl font-bold flex items-center gap-2">
              <Icon name="chart-bar" className="text-warning" />
              Cảnh báo hàng sắp hết
            </h2>

            <div className="space-y-3">
              {lowStockItems.map((item, idx) => (
                <div
                  key={idx}
                  className={`p-4 rounded-xl border-l-4 ${
                    item.status === "danger"
                      ? "border-danger bg-danger/10"
                      : "border-warning bg-warning/10"
                  } ${isDarkMode ? "" : ""}`}
                >
                  <div className="flex justify-between items-center mb-2">
                    <div className="font-semibold text-[var(--text-1)]">{item.name}</div>
                    <span className={`px-3 py-1 rounded-full text-xs font-bold ${
                      item.status === "danger"
                        ? "bg-danger text-white"
                        : "bg-warning text-white"
                    }`}>
                      {item.status === "danger" ? "Khẩn cấp" : "Cảnh báo"}
                    </span>
                  </div>
                  <div className="flex items-center gap-4 text-sm">
                    <div>
                      <span className="text-[var(--text-3)]">Tồn kho: </span>
                      <span className="font-bold text-[var(--text-1)]">{item.stock}</span>
                    </div>
                    <div>
                      <span className="text-[var(--text-3)]">Tối thiểu: </span>
                      <span className="font-bold text-[var(--text-1)]">{item.min}</span>
                    </div>
                    <div className="flex-1">
                      <div className="h-2 rounded-full overflow-hidden bg-[var(--surface-2)]">
                        <div
                          className={`h-full transition-all duration-500 ${
                            item.status === "danger" ? "bg-danger" : "bg-warning"
                          }`}
                          style={{
                            width: `${item.min > 0 ? Math.min(Math.max((item.stock / item.min) * 100, 0), 100) : 0}%`,
                          }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Damage Report */}
        {selectedReport === "damage" && (
          <div className="space-y-6">
            <h2 className="text-xl font-bold flex items-center gap-2">
              <Icon name="chart-bar" className="text-danger" />
              Báo cáo hàng hư hỏng
            </h2>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="p-6 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
                <div className="text-3xl font-bold text-danger">{damageStats.damaged}</div>
                <div className="text-sm text-[var(--text-3)]">Hàng hư hỏng</div>
              </div>
              <div className="p-6 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
                <div className="text-3xl font-bold text-warning">{damageStats.discarded}</div>
                <div className="text-sm text-[var(--text-3)]">Hàng hủy</div>
              </div>
              <div className="p-6 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
                <div className="text-3xl font-bold text-info">{damageStats.processing}</div>
                <div className="text-sm text-[var(--text-3)]">Đang xử lý</div>
              </div>
            </div>

            <div className="p-4 bg-[var(--surface-2)] border border-[var(--border)] rounded-[var(--radius-lg)] transition-all duration-[180ms] hover:scale-[1.02]">
              <div className="text-sm text-[var(--text-3)] mb-2">Tỷ lệ hư hỏng theo tháng</div>
              <div className="text-2xl font-bold text-[var(--text-1)]">{damageStats.rate}%</div>
              <div className="text-xs text-[var(--text-3)]">Chưa có dữ liệu so sánh</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
