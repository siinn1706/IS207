/** Dashboard_Page.tsx - Main dashboard
 *  - Display overview statistics: total items, low stock alerts, total warehouse value
 *  - Recent transactions table (stock in/out)
 *  - Item status charts
 */

import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  apiGetDashboardStats,
  apiGetProfitAnalysis,
  DashboardStats,
  ProfitAnalysisResponse,
} from '../../app/api_client';
import CustomSelect from '../../components/ui/CustomSelect';
import Icon from '../../components/ui/Icon';

export default function Dashboard_Page() {
  const navigate = useNavigate();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [profitAnalysis, setProfitAnalysis] = useState<ProfitAnalysisResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [timeRange, setTimeRange] = useState('7days');

  useEffect(() => {
    Promise.all([
      apiGetDashboardStats().catch((err) => {
        console.error('Error loading dashboard stats:', err);
        return null;
      }),
      apiGetProfitAnalysis().catch((err) => {
        console.error('Error loading FIFO profit summary:', err);
        return null;
      }),
    ])
      .then(([dashboardStats, fifoProfit]) => {
        setStats(dashboardStats);
        setProfitAnalysis(fifoProfit);
      })
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-center">
          <div className="w-16 h-16 border-4 border-[var(--primary)] border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
          <p className="text-[var(--text-3)]">Đang tải dữ liệu...</p>
        </div>
      </div>
    );
  }

  const safeStats = stats || {
    total_items: 0,
    low_stock_count: 0,
    total_value: 0,
    recent_transactions: [],
  };

  const fifoInventoryValue =
    profitAnalysis ? profitAnalysis.summary.fifo_inventory_value : safeStats.total_value || 0;
  const grossProfit = profitAnalysis?.summary.gross_profit ?? 0;
  const grossMargin = profitAnalysis?.summary.margin_percent ?? 0;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-6">
        <div 
          onClick={() => navigate('/items')}
          className="bg-[var(--surface-1)] rounded-[var(--radius-2xl)] border border-[var(--border)] p-6 hover:border-[var(--border-hover)] cursor-pointer group"
        >
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-medium text-[var(--text-3)]">
              Tổng số mặt hàng
            </h3>
            <span className="w-10 h-10 flex items-center justify-center rounded-[var(--radius-md)] bg-[var(--primary)]/15">
              <Icon name="boxes" size="lg" className="text-[var(--primary)]" />
            </span>
          </div>
          <p className="text-4xl font-bold text-[var(--primary)] mb-2">
            {(safeStats.total_items || 0).toLocaleString('vi-VN')}
          </p>
          <p className="text-sm text-[var(--text-3)]">
            Mặt hàng đang quản lý trong kho
          </p>
        </div>

        <div 
          onClick={() => navigate('/items/alerts')}
          className="bg-[var(--surface-1)] rounded-[var(--radius-2xl)] border border-[var(--border)] p-6 hover:border-[var(--border-hover)] cursor-pointer group"
        >
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-medium text-[var(--text-3)]">
              Cảnh báo hàng tồn kho
            </h3>
            <span className="w-10 h-10 flex items-center justify-center rounded-[var(--radius-md)] bg-[var(--danger)]/15">
              <Icon name="warning" size="lg" className="text-[var(--danger)]" />
            </span>
          </div>
          <p className="text-4xl font-bold text-[var(--danger)] mb-2">{safeStats.low_stock_count}</p>
          <p className="text-sm text-[var(--text-3)]">
            Hàng hoá cần nhập thêm
          </p>
        </div>

        <div 
          onClick={() => navigate('/reports')}
          className="bg-[var(--surface-1)] rounded-[var(--radius-2xl)] border border-[var(--border)] p-6 hover:border-[var(--border-hover)] cursor-pointer group"
        >
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-medium text-[var(--text-3)]">
              Giá trị tồn kho (FIFO)
            </h3>
            <span className="w-10 h-10 flex items-center justify-center rounded-[var(--radius-md)] bg-[var(--info)]/15">
              <Icon name="archive" size="lg" className="text-[var(--info)]" />
            </span>
          </div>
          <p className="text-3xl font-bold text-[var(--info)] mb-2 truncate tabular-nums" title={`${Math.round(fifoInventoryValue).toLocaleString('vi-VN')}₫`}>
            {Math.round(fifoInventoryValue).toLocaleString('vi-VN')}₫
          </p>
          <p className="text-sm text-[var(--text-3)]">
            Định giá theo giá vốn nhập FIFO
          </p>
        </div>

        <div 
          onClick={() => navigate('/reports')}
          className="bg-[var(--surface-1)] rounded-[var(--radius-2xl)] border border-[var(--border)] p-6 hover:border-[var(--border-hover)] cursor-pointer group"
        >
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-medium text-[var(--text-3)]">
              Lợi nhuận gộp (FIFO)
            </h3>
            <span className="w-10 h-10 flex items-center justify-center rounded-[var(--radius-md)] bg-[var(--success)]/15">
              <Icon name="dollar" size="lg" className="text-[var(--success)]" />
            </span>
          </div>
          <p className={`text-3xl font-bold mb-2 truncate tabular-nums ${grossProfit >= 0 ? 'text-[var(--success)]' : 'text-[var(--danger)]'}`} title={`${Math.round(grossProfit).toLocaleString('vi-VN')}₫`}>
            {Math.round(grossProfit).toLocaleString('vi-VN')}₫
          </p>
          <p className="text-sm text-[var(--text-3)]">
            Biên lợi nhuận: {grossMargin.toFixed(1)}%
          </p>
        </div>
      </div>

      <div className="bg-[var(--surface-1)] rounded-[var(--radius-2xl)] border border-[var(--border)]">
        <div className="p-6 border-b border-[var(--border)] flex items-center justify-between overflow-visible">
          <h2 className="text-xl font-semibold">Giao dịch gần đây</h2>
          <div className="flex gap-2 relative z-10">
            <CustomSelect
              value={selectedCategory}
              onChange={setSelectedCategory}
              size="sm"
              options={[
                { value: 'all', label: 'Tất cả danh mục' },
                { value: 'raw', label: 'Nguyên liệu' },
                { value: 'finished', label: 'Thành phẩm' },
                { value: 'semi', label: 'Bán thành phẩm' },
              ]}
            />
            <CustomSelect
              value={timeRange}
              onChange={setTimeRange}
              size="sm"
              options={[
                { value: '7days', label: '7 ngày qua' },
                { value: '15days', label: '15 ngày qua' },
                { value: '30days', label: '30 ngày qua' },
                { value: 'prev-month', label: 'Tháng trước' },
              ]}
            />
          </div>
        </div>

        <div className="overflow-x-auto overflow-y-visible">
          <table className="w-full">
            <thead className="bg-[var(--surface-2)] border-b border-[var(--border)]">
              <tr>
                <th className="px-6 py-3 text-left text-xs font-medium text-[var(--text-3)] uppercase tracking-wider">
                  STT
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-[var(--text-3)] uppercase tracking-wider">
                  Loại giao dịch
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-[var(--text-3)] uppercase tracking-wider">
                  Ghi chú
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-[var(--text-3)] uppercase tracking-wider">
                  Thời gian
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-[var(--text-3)] uppercase tracking-wider">
                  Trạng thái
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {safeStats.recent_transactions.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-8 text-center text-sm text-[var(--text-3)]">
                    Chưa có giao dịch nào
                  </td>
                </tr>
              ) : (
                safeStats.recent_transactions.map((txn, index) => (
                  <tr key={txn.id} className="hover:bg-[var(--surface-2)] transition-all duration-150">
                    <td className="px-6 py-4 whitespace-nowrap text-sm">{index + 1}</td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                      {txn.type === 'in' ? 'Nhập kho' : 'Xuất kho'} - Item {txn.item_id}
                    </td>
                    <td className="px-6 py-4 text-sm text-[var(--text-2)]">
                      {txn.note || `Số lượng: ${txn.quantity}`}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm">
                      {new Date(txn.timestamp).toLocaleString('vi-VN')}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <span className={`px-3 py-1 text-xs font-medium rounded-[var(--radius-sm)] ${txn.type === 'in' ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300'}`}>
                        {txn.type === 'in' ? 'Nhập kho' : 'Xuất kho'}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

    </div>
  );
}
