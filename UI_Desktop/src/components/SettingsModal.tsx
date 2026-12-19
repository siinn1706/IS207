import { useState, useEffect, useRef, ChangeEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useThemeStore } from '../theme/themeStore';
import { useAuthStore } from '../state/auth_store';
import { useCompanyStore, Warehouse, type WarehouseManager } from '../state/company_store';
import {
  ApiError,
  apiListUsers,
  apiLogout,
  apiUpdateUserRole,
  apiUploadCompanyLogo,
  hasMinRole,
  type ManagedUser,
  type UserRole,
} from '../app/api_client';
import { authService, resetUserSession } from '../app/auth_service';
import { clearProductCache } from '../app/product_lookup';
import { clearNotificationCache } from '../services/notification_engine';
import { clearSearchCache } from '../hooks/useGlobalSearch';
import { resolveMediaUrl } from '../utils/mediaUrl';
import CustomSelect from './ui/CustomSelect';
import PasskeyModal from './ui/PasskeyModal';
import EditProfileModal from './EditProfileModal';
import Icon from './ui/Icon';
import { showToast } from '../utils/toast';
import AppearanceSettings from './theme/AppearanceSettings';

type TabKey = 'general' | 'appearance' | 'company' | 'warehouse' | 'roles' | 'account' | 'notifications' | 'about';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: TabKey;
}

export default function SettingsModal({ isOpen, onClose, initialTab = 'general' }: SettingsModalProps) {
  const { isDarkMode, toggleDarkMode } = useThemeStore();
  const { user } = useAuthStore();
  const isAdmin = hasMinRole(user?.role, 'admin');
  const isManager = hasMinRole(user?.role, 'manager');
  const { 
    companyInfo, updateCompanyInfo,
    warehouses, activeWarehouseId, addWarehouse, updateWarehouse, deleteWarehouse, setActiveWarehouse 
  } = useCompanyStore();
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<TabKey>(initialTab);
  const [language, setLanguage] = useState('vi');
  const [notifications, setNotifications] = useState({
    lowStock: true,
    newOrders: true,
    systemUpdates: false,
  });

  // Form states cho Company
  const [companyForm, setCompanyForm] = useState(companyInfo);
  const logoInputRef = useRef<HTMLInputElement>(null);

  // Form states cho Warehouse
  const [warehouseForm, setWarehouseForm] = useState<Omit<Warehouse, 'id' | 'createdAt'>>({
    name: '',
    code: '',
    address: '',
    phone: '',
    managers: [],
    notes: '',
  });
  const [editingWarehouseId, setEditingWarehouseId] = useState<string | null>(null);
  const [showWarehouseForm, setShowWarehouseForm] = useState(false);
  
  // Manager form states
  const [managerForm, setManagerForm] = useState<WarehouseManager>({ email: '', position: '' });
  const [editingManagerIndex, setEditingManagerIndex] = useState<number | null>(null);

  // Passkey states
  const [showChangePasskeyModal, setShowChangePasskeyModal] = useState(false);
  const [changePasskeyData, setChangePasskeyData] = useState({ 
    currentPassword: '', 
    newPasskey: '', 
    confirmPasskey: '' 
  });
  
  // Passkey flow states (step-based)
  const [passkeyStep, setPasskeyStep] = useState<1 | 2 | 3>(1); // 1=Password, 2=OTP, 3=Set Passkey
  const [passkeyOtp, setPasskeyOtp] = useState(['', '', '', '', '', '']);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [passkeyError, setPasskeyError] = useState('');
  const [otpResendCountdown, setOtpResendCountdown] = useState(0);
  
  // Passkey validation for warehouse & admin role operations
  const [showPasskeyModal, setShowPasskeyModal] = useState(false);
  const [passkeyAction, setPasskeyAction] = useState<'update' | 'delete' | 'role' | null>(null);
  const [pendingWarehouseId, setPendingWarehouseId] = useState<string | null>(null);
  const [pendingRoleChange, setPendingRoleChange] = useState<{
    userId: string;
    username: string;
    role: UserRole;
  } | null>(null);
  const [warehousePasskeyLoading, setWarehousePasskeyLoading] = useState(false);
  const [warehousePasskeyError, setWarehousePasskeyError] = useState<string | null>(null);
  const [warehousePasskeyRetryAfter, setWarehousePasskeyRetryAfter] = useState<number | null>(null);
  const [isSavingCompany, setIsSavingCompany] = useState(false);
  const [isSavingWarehouse, setIsSavingWarehouse] = useState(false);

  // Admin role management states
  const [managedUsers, setManagedUsers] = useState<ManagedUser[]>([]);
  const [roleDrafts, setRoleDrafts] = useState<Record<string, UserRole>>({});
  const [rolesLoading, setRolesLoading] = useState(false);
  const [roleSearch, setRoleSearch] = useState('');

  // Edit profile modal
  const [showEditProfileModal, setShowEditProfileModal] = useState(false);

  const APP_VERSION = '1.0.0';
  const BUILD_DATE = '13/11/2025';

  // Reset active tab, warehouse form, and stale role drafts when modal opens
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (isOpen) {
      const safeInitialTab =
        (initialTab === 'company' || initialTab === 'roles') && !isAdmin ? 'general' : initialTab;
      setActiveTab(safeInitialTab);
      setShowWarehouseForm(false);
      setEditingWarehouseId(null);
      if (justOpened) {
        setRoleDrafts({});
      }
    }
  }, [isOpen, initialTab, isAdmin]);

  // Load verified users list (with debounced server-side search) when Admin opens the Role Management tab
  useEffect(() => {
    if (!isOpen || activeTab !== 'roles' || !isAdmin) return;
    let cancelled = false;
    const query = roleSearch.trim();
    const delayMs = query ? 250 : 0;

    const timerId = window.setTimeout(() => {
      setRolesLoading(true);
      apiListUsers({ all: true, search: query || undefined, limit: 50 })
        .then((users) => {
          if (cancelled) return;
          setManagedUsers(users);
          setRoleDrafts((prev) => {
            const next: Record<string, UserRole> = { ...prev };
            users.forEach((u) => {
              if (!(u.id in next)) {
                next[u.id] = u.role;
              }
            });
            return next;
          });
        })
        .catch((error) => {
          if (!cancelled) {
            showToast.error(error instanceof Error ? error.message : 'Không thể tải danh sách người dùng');
          }
        })
        .finally(() => {
          if (!cancelled) setRolesLoading(false);
        });
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [isOpen, activeTab, isAdmin, roleSearch]);

  // Sync company form when modal opens or companyInfo updates without resetting activeTab
  useEffect(() => {
    if (isOpen) {
      setCompanyForm(companyInfo);
    }
  }, [isOpen, companyInfo]);

  // Close settings modal on Escape when no nested modal is open
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !showChangePasskeyModal && !showPasskeyModal && !showEditProfileModal) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, showChangePasskeyModal, showPasskeyModal, showEditProfileModal, onClose]);

  // OTP countdown effect for passkey modal
  useEffect(() => {
    if (otpResendCountdown > 0) {
      const timer = setTimeout(() => setOtpResendCountdown(otpResendCountdown - 1), 1000);
      return () => clearTimeout(timer);
    }
  }, [otpResendCountdown]);

  if (!isOpen) return null;

  const handleCheckUpdate = () => {
    showToast.info('Đang kiểm tra cập nhật...');
    setTimeout(() => {
      showToast.info('Bạn đang sử dụng phiên bản mới nhất!');
    }, 1000);
  };

  const handleClearCache = () => {
    if (confirm('Bạn có chắc muốn xóa bộ nhớ đệm ứng dụng?')) {
      clearNotificationCache();
      clearProductCache();
      clearSearchCache();
      localStorage.removeItem('n3t-ui-storage');
      showToast.success('Đã xóa bộ nhớ đệm an toàn!');
    }
  };

  const handleExportData = () => {
    showToast.info('Chức năng xuất dữ liệu đang được phát triển...');
  };

  const handleLogout = async () => {
    if (!confirm('Bạn có chắc muốn đăng xuất?')) return;
    try {
      await apiLogout();
    } catch {}
    resetUserSession();
    onClose();
    navigate('/login', { replace: true });
  };

  const handleChangePassword = () => {
    onClose();
    navigate('/change-password');
  };

  // ===== COMPANY HANDLERS =====
  const handleCompanyFormChange = (field: string, value: string) => {
    setCompanyForm((prev) => ({ ...prev, [field]: value }));
  };

  const handleSaveCompanyInfo = async () => {
    if (isSavingCompany) return;
    setIsSavingCompany(true);
    try {
      await updateCompanyInfo(companyForm);
      showToast.success('Đã lưu thông tin công ty!');
    } catch (error: any) {
      showToast.error(error?.message || 'Không thể lưu thông tin công ty');
    } finally {
      setIsSavingCompany(false);
    }
  };

  const handleLogoUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Check size (max 10MB)
    if (file.size > 10 * 1024 * 1024) {
      showToast.info('Kích thước ảnh tối đa 10MB!');
      return;
    }

    // Check file type
    const allowedTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      showToast.info('Định dạng ảnh phải là PNG, JPG, JPEG hoặc WEBP!');
      return;
    }

    try {
      // Upload via API
      const response = await apiUploadCompanyLogo(file);
      setCompanyForm((prev) => ({ ...prev, logo: response.logo_url }));
      showToast.info('Logo đã được tải lên thành công!');
    } catch (error) {
      console.error('Upload logo failed:', error);
      showToast.info(error instanceof Error ? error.message : 'Không thể tải logo lên. Vui lòng thử lại!');
    }
  };

  const handleRemoveLogo = () => {
    setCompanyForm((prev) => ({ ...prev, logo: '' }));
  };

  // ===== WAREHOUSE HANDLERS =====
  const resetWarehouseForm = () => {
    setWarehouseForm({
      name: '',
      code: '',
      address: '',
      phone: '',
      managers: [],
      notes: '',
    });
    setEditingWarehouseId(null);
    setShowWarehouseForm(false);
    setManagerForm({ email: '', position: '' });
    setEditingManagerIndex(null);
  };

  const handleWarehouseFormChange = (field: string, value: string) => {
    setWarehouseForm((prev) => ({ ...prev, [field]: value }));
  };
  
  // Manager handlers
  const handleAddManager = () => {
    if (!managerForm.email.trim() || !managerForm.position.trim()) {
      showToast.info('Vui lòng nhập email và chức vụ!');
      return;
    }
    
    if (editingManagerIndex !== null) {
      // Update existing
      const updated = [...warehouseForm.managers];
      updated[editingManagerIndex] = managerForm;
      setWarehouseForm((prev) => ({ ...prev, managers: updated }));
      setEditingManagerIndex(null);
    } else {
      // Add new
      setWarehouseForm((prev) => ({ 
        ...prev, 
        managers: [...prev.managers, managerForm] 
      }));
    }
    
    setManagerForm({ email: '', position: '' });
  };
  
  const handleEditManager = (index: number) => {
    setManagerForm(warehouseForm.managers[index]);
    setEditingManagerIndex(index);
  };
  
  const handleDeleteManager = (index: number) => {
    const updated = warehouseForm.managers.filter((_, i) => i !== index);
    setWarehouseForm((prev) => ({ ...prev, managers: updated }));
  };

  const handleAddWarehouse = async () => {
    if (isSavingWarehouse) return;
    if (!warehouseForm.name.trim() || !warehouseForm.code.trim()) {
      showToast.info('Vui lòng nhập tên kho và mã kho!');
      return;
    }
    setIsSavingWarehouse(true);
    try {
      await addWarehouse(warehouseForm);
      resetWarehouseForm();
      showToast.success('Đã thêm kho mới!');
    } catch (error: any) {
      showToast.error(error?.message || 'Không thể thêm kho mới');
    } finally {
      setIsSavingWarehouse(false);
    }
  };

  const handleSetActiveWarehouse = async (warehouseId: string) => {
    try {
      await setActiveWarehouse(warehouseId);
      showToast.success('Đã chuyển kho hoạt động!');
    } catch (error: any) {
      showToast.error(error?.message || 'Không thể đổi kho hoạt động');
    }
  };

  const handleEditWarehouse = (wh: Warehouse) => {
    setWarehouseForm({
      name: wh.name,
      code: wh.code,
      address: wh.address,
      phone: wh.phone,
      managers: wh.managers,
      notes: wh.notes,
    });
    setEditingWarehouseId(wh.id);
    setShowWarehouseForm(true);
  };

  const handleUpdateWarehouse = () => {
    if (!editingWarehouseId) return;
    if (!warehouseForm.name.trim() || !warehouseForm.code.trim()) {
      showToast.info('Vui lòng nhập tên kho và mã kho!');
      return;
    }
    // Yêu cầu passkey trước khi update
    setPasskeyAction('update');
    setPendingWarehouseId(editingWarehouseId);
    setShowPasskeyModal(true);
  };

  const handleDeleteWarehouse = (id: string) => {
    if (!confirm('Bạn có chắc muốn xóa kho này?')) return;
    // Yêu cầu passkey trước khi delete
    setPasskeyAction('delete');
    setPendingWarehouseId(id);
    setShowPasskeyModal(true);
  };
  
  const handleRequestRoleUpdate = (target: ManagedUser) => {
    const nextRole = roleDrafts[target.id];
    if (!nextRole || nextRole === target.role) return;
    setPasskeyAction('role');
    setPendingRoleChange({
      userId: target.id,
      username: target.display_name || target.username,
      role: nextRole,
    });
    setWarehousePasskeyError(null);
    setWarehousePasskeyRetryAfter(null);
    setShowPasskeyModal(true);
  };

  const handlePasskeyConfirm = async (passkey: string) => {
    if (warehousePasskeyLoading) return;
    setWarehousePasskeyLoading(true);
    setWarehousePasskeyError(null);
    setWarehousePasskeyRetryAfter(null);

    try {
      if (passkeyAction === 'update' && pendingWarehouseId) {
        await updateWarehouse(pendingWarehouseId, warehouseForm, passkey);
        resetWarehouseForm();
        showToast.success('Đã cập nhật kho thành công!');
      } else if (passkeyAction === 'delete' && pendingWarehouseId) {
        await deleteWarehouse(pendingWarehouseId, passkey);
        showToast.success('Đã xóa kho thành công!');
      } else if (passkeyAction === 'role' && pendingRoleChange) {
        const res = await apiUpdateUserRole(
          pendingRoleChange.userId,
          pendingRoleChange.role,
          passkey
        );
        setManagedUsers((prev) =>
          prev.map((u) => (u.id === pendingRoleChange.userId ? { ...u, role: res.user.role } : u))
        );
        setRoleDrafts((prev) => ({ ...prev, [pendingRoleChange.userId]: res.user.role }));
        showToast.success(`Đã cập nhật vai trò của ${pendingRoleChange.username} thành ${res.user.role}!`);
      }
      setShowPasskeyModal(false);
      setPasskeyAction(null);
      setPendingWarehouseId(null);
      setPendingRoleChange(null);
    } catch (error: any) {
      const msg = error?.message || 'Passkey không chính xác!';
      setWarehousePasskeyError(msg);
      if (error instanceof ApiError && error.status === 429) {
        setWarehousePasskeyRetryAfter(error.retryAfter ?? 60);
      }
      showToast.error(msg);
    } finally {
      setWarehousePasskeyLoading(false);
    }
  };
  
  const handlePasskeyCancel = () => {
    setShowPasskeyModal(false);
    setPasskeyAction(null);
    setPendingWarehouseId(null);
    setPendingRoleChange(null);
    setWarehousePasskeyError(null);
    setWarehousePasskeyRetryAfter(null);
  };

  // ===== PASSKEY HANDLERS =====
  
  const resetPasskeyModal = () => {
    setShowChangePasskeyModal(false);
    setPasskeyStep(1);
    setPasskeyOtp(['', '', '', '', '', '']);
    setChangePasskeyData({ currentPassword: '', newPasskey: '', confirmPasskey: '' });
    setPasskeyError('');
    setPasskeyLoading(false);
  };
  
  // Step 1: Verify password and request OTP
  const handlePasskeyStep1 = async () => {
    if (!changePasskeyData.currentPassword) {
      setPasskeyError('Vui lòng nhập mật khẩu!');
      return;
    }
    
    setPasskeyLoading(true);
    setPasskeyError('');
    
    try {
      await authService.passkeyRequestOTP(changePasskeyData.currentPassword);
      showToast.success('Mã OTP đã được gửi đến email của bạn');
      setPasskeyStep(2);
      setOtpResendCountdown(60);
    } catch (err: any) {
      setPasskeyError(err.message || 'Xác thực thất bại. Vui lòng thử lại.');
    } finally {
      setPasskeyLoading(false);
    }
  };
  
  // Step 2: Verify OTP and go to step 3
  const handlePasskeyStep2 = () => {
    const otpCode = passkeyOtp.join('');
    if (otpCode.length !== 6) {
      setPasskeyError('Vui lòng nhập đủ 6 số OTP');
      return;
    }
    setPasskeyError('');
    setPasskeyStep(3);
  };
  
  // Step 3: Set new passkey
  const handlePasskeyStep3 = async () => {
    if (!changePasskeyData.newPasskey) {
      setPasskeyError('Vui lòng nhập passkey mới');
      return;
    }
    if (changePasskeyData.newPasskey.length !== 6 || !/^\d{6}$/.test(changePasskeyData.newPasskey)) {
      setPasskeyError('Passkey phải là 6 chữ số!');
      return;
    }
    if (changePasskeyData.newPasskey !== changePasskeyData.confirmPasskey) {
      setPasskeyError('Passkey xác nhận không khớp!');
      return;
    }
    
    setPasskeyLoading(true);
    setPasskeyError('');
    
    try {
      const otpCode = passkeyOtp.join('');
      await authService.passkeyConfirm(otpCode, changePasskeyData.newPasskey);
      showToast.success(user?.has_passkey ? 'Đổi passkey thành công!' : 'Đặt passkey thành công!');
      resetPasskeyModal();
      // Update user state to reflect has_passkey
      if (user) {
        useAuthStore.getState().refreshUser({ ...user, has_passkey: true });
      }
    } catch (err: any) {
      setPasskeyError(err.message || 'Đặt passkey thất bại. Vui lòng thử lại.');
    } finally {
      setPasskeyLoading(false);
    }
  };
  
  // Resend OTP
  const handleResendOtp = async () => {
    if (otpResendCountdown > 0) return;
    
    setPasskeyLoading(true);
    try {
      await authService.passkeyRequestOTP(changePasskeyData.currentPassword);
      showToast.success('Mã OTP mới đã được gửi');
      setOtpResendCountdown(60);
      setPasskeyOtp(['', '', '', '', '', '']);
    } catch (err: any) {
      setPasskeyError(err.message || 'Không thể gửi lại OTP. Vui lòng thử lại.');
    } finally {
      setPasskeyLoading(false);
    }
  };
  
  // OTP input handlers
  const handleOtpChange = (index: number, value: string) => {
    if (!/^\d*$/.test(value)) return;
    
    const newOtp = [...passkeyOtp];
    newOtp[index] = value;
    setPasskeyOtp(newOtp);
    setPasskeyError('');

    // Auto-focus next input
    if (value && index < 5) {
      const nextInput = document.getElementById(`otp-input-${index + 1}`);
      nextInput?.focus();
    }
  };

  const handleOtpKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !passkeyOtp[index] && index > 0) {
      const prevInput = document.getElementById(`otp-input-${index - 1}`);
      prevInput?.focus();
    }
  };

  const handleOtpPaste = (e: React.ClipboardEvent) => {
    e.preventDefault();
    const pastedData = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    const newOtp = pastedData.split('').concat(Array(6 - pastedData.length).fill(''));
    setPasskeyOtp(newOtp);
  };

  const handleChangePasskey = () => {
    // This is now handled by step functions
    if (passkeyStep === 1) handlePasskeyStep1();
    else if (passkeyStep === 2) handlePasskeyStep2();
    else if (passkeyStep === 3) handlePasskeyStep3();
  };

  const handleForgotPasskey = () => {
    onClose();
    navigate('/change-passkey');
  };

  const userAvatarSrc = resolveMediaUrl(user?.avatar_url);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Cài đặt"
      className="fixed inset-0 z-[100] flex items-center justify-center liquid-glass-overlay"
    >
      <div className="w-[700px] h-[600px] rounded-[32px] flex overflow-hidden liquid-glass-card text-[var(--text-1)] animate-glass-in">
        {/* Sidebar */}
        <div className="w-48 border-r border-[var(--border)]/50 bg-[var(--surface-2)]/60 backdrop-blur-xl">
          <div className="h-16 px-6 flex items-center border-b border-[var(--border)]">
            <h2 className="font-bold text-lg">Cài đặt</h2>
          </div>
          <nav className="p-2">
            <button
              onClick={() => setActiveTab('general')}
              className={`w-full text-left px-4 py-3 rounded-xl mb-1 transition-all duration-180 ${
                activeTab === 'general'
                  ? 'liquid-glass-tab-item active text-[var(--primary)] font-medium'
                  : 'liquid-glass-hover text-[var(--text-2)]'
              }`}
            >
              Chung
            </button>
            <button
              onClick={() => setActiveTab('appearance')}
              className={`w-full text-left px-4 py-3 rounded-xl mb-1 transition-all duration-180 ${
                activeTab === 'appearance'
                  ? 'liquid-glass-tab-item active text-[var(--primary)] font-medium'
                  : 'liquid-glass-hover text-[var(--text-2)]'
              }`}
            >
              Giao diện
            </button>
            {isAdmin && (
              <button
                onClick={() => setActiveTab('company')}
                className={`w-full text-left px-4 py-3 rounded-xl mb-1 transition-all duration-180 ${
                  activeTab === 'company'
                    ? 'liquid-glass-tab-item active text-[var(--primary)] font-medium'
                    : 'liquid-glass-hover text-[var(--text-2)]'
                }`}
              >
                Công ty
              </button>
            )}
            <button
              onClick={() => setActiveTab('warehouse')}
              className={`w-full text-left px-4 py-3 rounded-xl mb-1 transition-all duration-180 ${
                activeTab === 'warehouse'
                  ? 'liquid-glass-tab-item active text-[var(--primary)] font-medium'
                  : 'liquid-glass-hover text-[var(--text-2)]'
              }`}
            >
              Kho hàng
            </button>
            {isAdmin && (
              <button
                onClick={() => setActiveTab('roles')}
                className={`w-full text-left px-4 py-3 rounded-xl mb-1 transition-all duration-180 ${
                  activeTab === 'roles'
                    ? 'liquid-glass-tab-item active text-[var(--primary)] font-medium'
                    : 'liquid-glass-hover text-[var(--text-2)]'
                }`}
              >
                Phân quyền
              </button>
            )}
            <button
              onClick={() => setActiveTab('account')}
              className={`w-full text-left px-4 py-3 rounded-xl mb-1 transition-all duration-180 ${
                activeTab === 'account'
                  ? 'liquid-glass-tab-item active text-[var(--primary)] font-medium'
                  : 'liquid-glass-hover text-[var(--text-2)]'
              }`}
            >
              Tài khoản
            </button>
            <button
              onClick={() => setActiveTab('notifications')}
              className={`w-full text-left px-4 py-3 rounded-xl mb-1 transition-all duration-180 ${
                activeTab === 'notifications'
                  ? 'liquid-glass-tab-item active text-[var(--primary)] font-medium'
                  : 'liquid-glass-hover text-[var(--text-2)]'
              }`}
            >
              Thông báo
            </button>
            <button
              onClick={() => setActiveTab('about')}
              className={`w-full text-left px-4 py-3 rounded-xl mb-1 transition-all duration-180 ${
                activeTab === 'about'
                  ? 'liquid-glass-tab-item active text-[var(--primary)] font-medium'
                  : 'liquid-glass-hover text-[var(--text-2)]'
              }`}
            >
              Thông tin
            </button>
          </nav>
        </div>

        {/* Content */}
        <div className="flex-1 flex flex-col bg-[var(--surface-1)]/50">
          {/* Header */}
          <div className="h-16 flex items-center justify-between px-6 border-b border-[var(--border)]/50">
            <h3 className="font-semibold text-lg">
              {activeTab === 'general' && 'Cài đặt chung'}
              {activeTab === 'appearance' && 'Giao diện'}
              {activeTab === 'company' && 'Thông tin công ty'}
              {activeTab === 'warehouse' && 'Quản lý kho hàng'}
              {activeTab === 'roles' && 'Phân quyền người dùng'}
              {activeTab === 'account' && 'Tài khoản'}
              {activeTab === 'notifications' && 'Cài đặt thông báo'}
              {activeTab === 'about' && 'Thông tin ứng dụng'}
            </h3>
            <button
              onClick={onClose}
              className="p-2 rounded-full liquid-glass-icon-btn"
            >
              <Icon name="close" size="md" />
            </button>
          </div>

          {/* Content Area */}
          <div className="flex-1 overflow-y-auto p-6">
            {activeTab === 'general' && (
              <div className="space-y-6">
                {/* Theme Toggle */}
                <div className="p-4 rounded-xl border transition-colors duration-150 bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--primary-light)]">
                        <Icon name={isDarkMode ? 'sun' : 'moon'} size="lg" className="text-[var(--primary)]" />
                      </div>
                      <div>
                        <h4 className="font-semibold">Giao diện</h4>
                        <p className="text-sm text-[var(--text-2)]">
                          Chuyển đổi giữa chế độ sáng và tối
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={toggleDarkMode}
                      className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                        isDarkMode ? 'bg-[var(--primary)]' : 'bg-[var(--surface-3)]'
                      }`}
                    >
                      <span
                        className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                          isDarkMode ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {/* Language */}
                <div className="p-4 rounded-xl border transition-colors duration-150 bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center gap-3 mb-3">
                    <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--info-light)]">
                      <Icon name="globe" size="lg" className="text-[var(--info)]" />
                    </div>
                    <div>
                      <h4 className="font-semibold">Ngôn ngữ</h4>
                      <p className="text-sm text-[var(--text-2)]">
                        Chọn ngôn ngữ hiển thị
                      </p>
                    </div>
                  </div>
                  <CustomSelect
                    value={language}
                    onChange={setLanguage}
                    className="w-full"
                    size="md"
                    options={[
                      { value: 'vi', label: 'Tiếng Việt' },
                      { value: 'en', label: 'English' },
                    ]}
                  />
                </div>

                {/* Data Management */}
                <div className="p-4 rounded-xl border transition-colors duration-150 bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center gap-3 mb-3">
                    <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--overstock-light)]">
                      <Icon name="database" size="lg" className="text-[var(--overstock)]" />
                    </div>
                    <div>
                      <h4 className="font-semibold">Quản lý dữ liệu</h4>
                      <p className="text-sm text-[var(--text-2)]">
                        Sao lưu và xóa dữ liệu
                      </p>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={handleExportData}
                      className="flex-1 px-4 py-2 rounded-xl border transition-colors duration-150 bg-[var(--surface-1)] border-[var(--border)] hover:bg-[var(--surface-3)]"
                    >
                      <Icon name="download" size="sm" className="inline mr-2" />
                      Xuất dữ liệu
                    </button>
                    <button
                      onClick={handleClearCache}
                      className="flex-1 px-4 py-2 rounded-xl border transition-colors duration-150 border-[var(--danger)]/50 text-[var(--danger)] hover:bg-[var(--danger-light)]"
                    >
                      <Icon name="trash" size="sm" className="inline mr-2" />
                      Xóa cache
                    </button>
                  </div>
                </div>

                {/* Security */}
                <div className="p-4 rounded-xl border transition-colors duration-150 bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center gap-3 mb-3">
                    <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--success-light)]">
                      <Icon name="shield" size="lg" className="text-[var(--success)]" />
                    </div>
                    <div>
                      <h4 className="font-semibold">Bảo mật</h4>
                      <p className="text-sm text-[var(--text-2)]">
                        Cài đặt bảo mật tài khoản
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      onClose();
                      navigate('/change-password');
                    }}
                    className="w-full px-4 py-2 rounded-xl border transition-colors duration-150 bg-[var(--surface-1)] border-[var(--border)] hover:bg-[var(--surface-3)]"
                  >
                    <Icon name="key" size="sm" className="inline mr-2" />
                    Đổi mật khẩu
                  </button>
                </div>
              </div>
            )}

            {/* ===== APPEARANCE TAB ===== */}
            {activeTab === 'appearance' && (
              <AppearanceSettings />
            )}

            {/* ===== COMPANY TAB ===== */}
            {activeTab === 'company' && isAdmin && (
              <div className="space-y-6">
                {/* Logo Upload */}
                <div className="p-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                  <h4 className="font-semibold mb-3">Logo công ty</h4>
                  <div className="flex items-center gap-4">
                    <div className="w-24 h-24 rounded-xl border-2 border-dashed border-[var(--border)] flex items-center justify-center overflow-hidden bg-[var(--surface-1)]">
                      {resolveMediaUrl(companyForm.logo) ? (
                        <img 
                          src={resolveMediaUrl(companyForm.logo)!} 
                          alt="Logo" 
                          className="w-full h-full object-contain" 
                        />
                      ) : (
                        <Icon name="image" size="xl" className="text-[var(--text-2)]" />
                      )}
                    </div>
                    <div className="flex flex-col gap-2">
                      <input
                        ref={logoInputRef}
                        type="file"
                        accept="image/*"
                        onChange={handleLogoUpload}
                        className="hidden"
                      />
                      <button
                        onClick={() => logoInputRef.current?.click()}
                        className="px-4 py-2 rounded-xl border bg-[var(--surface-1)] border-[var(--border)] hover:bg-[var(--surface-3)] transition-colors text-sm"
                      >
                        <Icon name="upload" size="sm" className="inline mr-2" />
                        Tải lên
                      </button>
                      {companyForm.logo && (
                        <button
                          onClick={handleRemoveLogo}
                          className="px-4 py-2 rounded-xl border border-[var(--danger)]/50 text-[var(--danger)] hover:bg-[var(--danger-light)] transition-colors text-sm"
                        >
                          <Icon name="trash" size="sm" className="inline mr-2" />
                          Xóa logo
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-[var(--text-2)] mt-2">Định dạng: PNG, JPG, JPEG, WEBP. Tối đa 10MB. Ảnh phải vuông (1:1).</p>
                </div>

                {/* Basic Info */}
                <div className="p-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                  <h4 className="font-semibold mb-4">Thông tin cơ bản</h4>
                  <div className="space-y-4">
                    <div>
                      <label className="block text-sm font-medium mb-1">Tên công ty</label>
                      <input
                        type="text"
                        value={companyForm.name}
                        onChange={(e) => handleCompanyFormChange('name', e.target.value)}
                        placeholder="Công ty TNHH ABC"
                        className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium mb-1">Mã số thuế (MST)</label>
                      <input
                        type="text"
                        value={companyForm.taxId}
                        onChange={(e) => handleCompanyFormChange('taxId', e.target.value)}
                        placeholder="0123456789"
                        className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium mb-1">Địa chỉ</label>
                      <input
                        type="text"
                        value={companyForm.address}
                        onChange={(e) => handleCompanyFormChange('address', e.target.value)}
                        placeholder="123 Đường ABC, Quận X, TP.HCM"
                        className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                      />
                    </div>
                  </div>
                </div>

                {/* Contact Info */}
                <div className="p-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                  <h4 className="font-semibold mb-4">Thông tin liên hệ</h4>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm font-medium mb-1">Điện thoại</label>
                      <input
                        type="tel"
                        value={companyForm.phone}
                        onChange={(e) => handleCompanyFormChange('phone', e.target.value)}
                        placeholder="028 1234 5678"
                        className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium mb-1">Email</label>
                      <input
                        type="email"
                        value={companyForm.email}
                        onChange={(e) => handleCompanyFormChange('email', e.target.value)}
                        placeholder="info@company.com"
                        className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                      />
                    </div>
                  </div>
                </div>

                {/* Bank Info */}
                <div className="p-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                  <h4 className="font-semibold mb-4">Thông tin ngân hàng</h4>
                  <div className="space-y-4">
                    <div>
                      <label className="block text-sm font-medium mb-1">Tên ngân hàng</label>
                      <input
                        type="text"
                        value={companyForm.bankName}
                        onChange={(e) => handleCompanyFormChange('bankName', e.target.value)}
                        placeholder="Ngân hàng TMCP Ngoại Thương (Vietcombank)"
                        className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <label className="block text-sm font-medium mb-1">Số tài khoản</label>
                        <input
                          type="text"
                          value={companyForm.bankAccount}
                          onChange={(e) => handleCompanyFormChange('bankAccount', e.target.value)}
                          placeholder="0123456789"
                          className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium mb-1">Chi nhánh</label>
                        <input
                          type="text"
                          value={companyForm.bankBranch}
                          onChange={(e) => handleCompanyFormChange('bankBranch', e.target.value)}
                          placeholder="Chi nhánh Quận 1"
                          className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                        />
                      </div>
                    </div>
                  </div>
                </div>

                {/* Save Button */}
                <button
                  type="button"
                  onClick={handleSaveCompanyInfo}
                  disabled={isSavingCompany}
                  className="w-full py-3 rounded-xl bg-[var(--primary)] text-white font-semibold hover:bg-[var(--primary-hover)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Icon name={isSavingCompany ? 'spinner' : 'save'} size="sm" className={`inline mr-2 ${isSavingCompany ? 'animate-spin' : ''}`} />
                  {isSavingCompany ? 'Đang lưu...' : 'Lưu thông tin'}
                </button>
              </div>
            )}

            {/* ===== WAREHOUSE TAB ===== */}
            {activeTab === 'warehouse' && (
              <div className="space-y-6">
                {/* Active Warehouse */}
                {warehouses.length > 0 && (
                  <div className="p-4 rounded-xl border bg-[var(--primary-light)] border-[var(--primary)]/30">
                    <div className="flex items-center gap-3 mb-2">
                      <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--primary)]">
                        <Icon name="warehouse" size="lg" className="text-white" />
                      </div>
                      <div>
                        <h4 className="font-semibold">Kho đang sử dụng</h4>
                        <p className="text-sm text-[var(--text-2)]">
                          Chọn kho để làm việc
                        </p>
                      </div>
                    </div>
                    <CustomSelect
                      value={activeWarehouseId || ''}
                      onChange={handleSetActiveWarehouse}
                      disabled={!isManager}
                      options={warehouses.map((wh) => ({ value: wh.id, label: `${wh.code} - ${wh.name}` }))}
                      size="md"
                      className="w-full mt-2"
                    />
                  </div>
                )}

                {/* Add Warehouse Button */}
                {isAdmin && !showWarehouseForm && (
                  <button
                    onClick={() => setShowWarehouseForm(true)}
                    className="w-full py-3 rounded-xl border-2 border-dashed border-[var(--border)] text-[var(--text-2)] hover:border-[var(--primary)] hover:text-[var(--primary)] transition-colors"
                  >
                    <Icon name="plus" size="sm" className="inline mr-2" />
                    Thêm kho mới
                  </button>
                )}

                {/* Warehouse Form */}
                {showWarehouseForm && (
                  <div className="p-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                    <h4 className="font-semibold mb-4">
                      {editingWarehouseId ? 'Chỉnh sửa kho' : 'Thêm kho mới'}
                    </h4>
                    <div className="space-y-4">
                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="block text-sm font-medium mb-1">Mã kho *</label>
                          <input
                            type="text"
                            value={warehouseForm.code}
                            onChange={(e) => handleWarehouseFormChange('code', e.target.value)}
                            placeholder="KHO-HCM"
                            className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                          />
                        </div>
                        <div>
                          <label className="block text-sm font-medium mb-1">Tên kho *</label>
                          <input
                            type="text"
                            value={warehouseForm.name}
                            onChange={(e) => handleWarehouseFormChange('name', e.target.value)}
                            placeholder="Kho Hồ Chí Minh"
                            className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-sm font-medium mb-1">Địa chỉ</label>
                        <input
                          type="text"
                          value={warehouseForm.address}
                          onChange={(e) => handleWarehouseFormChange('address', e.target.value)}
                          placeholder="123 Đường ABC, Quận X"
                          className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium mb-1">Điện thoại</label>
                        <input
                          type="tel"
                          value={warehouseForm.phone}
                          onChange={(e) => handleWarehouseFormChange('phone', e.target.value)}
                          placeholder="028 1234 5678"
                          className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                        />
                      </div>
                      
                      {/* Managers Management */}
                      <div>
                        <label className="block text-sm font-medium mb-2">Người quản lý</label>
                        
                        {/* Manager Form */}
                        <div className="flex gap-2 mb-3">
                          <input
                            type="email"
                            value={managerForm.email}
                            onChange={(e) => setManagerForm((prev: any) => ({ ...prev, email: e.target.value }))}
                            placeholder="Email người quản lý"
                            className="flex-1 px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none text-sm"
                          />
                          <input
                            type="text"
                            value={managerForm.position}
                            onChange={(e) => setManagerForm((prev: any) => ({ ...prev, position: e.target.value }))}
                            placeholder="Chức vụ"
                            className="flex-1 px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none text-sm"
                          />
                          <button
                            onClick={handleAddManager}
                            className="px-4 py-2 rounded-lg bg-[var(--primary)] text-white hover:bg-[var(--primary-hover)] transition-colors text-sm whitespace-nowrap"
                          >
                            {editingManagerIndex !== null ? 'Cập nhật' : 'Thêm'}
                          </button>
                        </div>
                        
                        {/* Managers List */}
                        {warehouseForm.managers.length > 0 && (
                          <div className="space-y-2">
                            {warehouseForm.managers.map((mgr, idx) => (
                              <div key={idx} className="flex items-center gap-2 p-2 rounded-lg bg-[var(--surface-3)] border border-[var(--border)]">
                                <Icon name="user" size="sm" className="text-[var(--text-2)]" />
                                <div className="flex-1">
                                  <p className="text-sm font-medium">{mgr.email}</p>
                                  <p className="text-xs text-[var(--text-2)]">{mgr.position}</p>
                                </div>
                                <button
                                  onClick={() => handleEditManager(idx)}
                                  className="p-1.5 rounded hover:bg-[var(--surface-1)] transition-colors"
                                  title="Sửa"
                                >
                                  <Icon name="edit" size="sm" className="text-[var(--text-2)]" />
                                </button>
                                <button
                                  onClick={() => handleDeleteManager(idx)}
                                  className="p-1.5 rounded hover:bg-[var(--danger-light)] transition-colors"
                                  title="Xóa"
                                >
                                  <Icon name="trash" size="sm" className="text-[var(--danger)]" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                      
                      <div>
                        <label className="block text-sm font-medium mb-1">Ghi chú</label>
                        <textarea
                          value={warehouseForm.notes}
                          onChange={(e) => handleWarehouseFormChange('notes', e.target.value)}
                          placeholder="Ghi chú về kho..."
                          rows={2}
                          className="w-full px-3 py-2 rounded-lg border bg-[var(--surface-1)] border-[var(--border)] focus:border-[var(--primary)] outline-none resize-none"
                        />
                      </div>
                      <div className="flex gap-2">
                        <button
                          onClick={resetWarehouseForm}
                          className="flex-1 py-2 rounded-xl border bg-[var(--surface-1)] border-[var(--border)] hover:bg-[var(--surface-3)] transition-colors"
                        >
                          Hủy
                        </button>
                        <button
                          onClick={editingWarehouseId ? handleUpdateWarehouse : handleAddWarehouse}
                          className="flex-1 py-2 rounded-xl bg-[var(--primary)] text-white font-semibold hover:bg-[var(--primary-hover)] transition-colors"
                        >
                          {editingWarehouseId ? 'Cập nhật' : 'Thêm kho'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Warehouse List */}
                {warehouses.length > 0 && (
                  <div className="space-y-3">
                    <h4 className="font-semibold">Danh sách kho ({warehouses.length})</h4>
                    {warehouses.map((wh) => (
                      <div
                        key={wh.id}
                        className={`p-4 rounded-xl border transition-colors ${
                          wh.id === activeWarehouseId
                            ? 'bg-[var(--primary-light)] border-[var(--primary)]/30'
                            : 'bg-[var(--surface-2)] border-[var(--border)]'
                        }`}
                      >
                        <div className="flex items-start justify-between">
                          <div className="flex items-center gap-3">
                            <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${
                              wh.id === activeWarehouseId ? 'bg-[var(--primary)]' : 'bg-[var(--surface-3)]'
                            }`}>
                              <Icon name="warehouse" size="md" className={wh.id === activeWarehouseId ? 'text-white' : 'text-[var(--text-2)]'} />
                            </div>
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="font-semibold">{wh.name}</span>
                                <span className="text-xs px-2 py-0.5 rounded bg-[var(--surface-3)] text-[var(--text-2)]">
                                  {wh.code}
                                </span>
                                {wh.id === activeWarehouseId && (
                                  <span className="text-xs px-2 py-0.5 rounded bg-[var(--primary)] text-white">
                                    Đang dùng
                                  </span>
                                )}
                              </div>
                              {wh.address && (
                                <p className="text-sm text-[var(--text-2)]">{wh.address}</p>
                              )}
                              {wh.managers.length > 0 && (
                                <div className="mt-1">
                                  <p className="text-xs text-[var(--text-2)] font-medium">Quản lý:</p>
                                  {wh.managers.map((mgr, idx) => (
                                    <p key={idx} className="text-xs text-[var(--text-2)] ml-2">
                                      • {mgr.email} - {mgr.position}
                                    </p>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>
                          {isManager && (
                            <div className="flex gap-1">
                              <button
                                onClick={() => handleEditWarehouse(wh)}
                                className="p-2 rounded-lg hover:bg-[var(--surface-3)] transition-colors"
                                title="Chỉnh sửa"
                              >
                                <Icon name="edit" size="sm" className="text-[var(--text-2)]" />
                              </button>
                              {isAdmin && warehouses.length > 1 && (
                                <button
                                  onClick={() => handleDeleteWarehouse(wh.id)}
                                  className="p-2 rounded-lg hover:bg-[var(--danger-light)] transition-colors"
                                  title="Xóa"
                                >
                                  <Icon name="trash" size="sm" className="text-[var(--danger)]" />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Empty State */}
                {warehouses.length === 0 && !showWarehouseForm && (
                  <div className="text-center py-8 text-[var(--text-2)]">
                    <Icon name="warehouse" size="xl" className="mx-auto mb-3 opacity-50" />
                    <p>Chưa có kho hàng nào.</p>
                    <p className="text-sm">Thêm kho mới để bắt đầu quản lý.</p>
                  </div>
                )}
              </div>
            )}

            {/* ===== ADMIN ROLE MANAGEMENT TAB ===== */}
            {activeTab === 'roles' && isAdmin && (
              <div className="space-y-4">
                <div className="p-4 rounded-xl border bg-[var(--info-light)] border-[var(--info)]/30 text-sm text-[var(--text-2)]">
                  <Icon name="shield" size="sm" className="inline mr-2 text-[var(--info)]" />
                  Phân quyền 3 cấp: <strong>admin</strong> (toàn quyền), <strong>manager</strong> (danh mục, NCC, hủy phiếu, đổi kho), <strong>staff</strong> (xem dữ liệu, lập phiếu nhập/xuất). Thay đổi vai trò yêu cầu xác thực Passkey.
                </div>

                <div className="relative">
                  <Icon name="search" size="sm" className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
                  <input
                    type="text"
                    value={roleSearch}
                    onChange={(e) => setRoleSearch(e.target.value)}
                    placeholder="Tìm theo tên, username hoặc email..."
                    className="w-full h-10 pl-10 pr-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)] focus:border-[var(--primary)] outline-none text-sm"
                  />
                </div>

                {rolesLoading ? (
                  <div className="py-10 text-center text-[var(--text-3)] flex items-center justify-center gap-2">
                    <Icon name="spinner" size="md" spin />
                    <span>Đang tải danh sách tài khoản...</span>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {managedUsers
                      .filter((u) => {
                        if (!roleSearch.trim()) return true;
                        const q = roleSearch.trim().toLowerCase();
                        return (
                          u.username.toLowerCase().includes(q) ||
                          u.email.toLowerCase().includes(q) ||
                          (u.display_name || '').toLowerCase().includes(q)
                        );
                      })
                      .map((u) => {
                        const draftRole = roleDrafts[u.id] || u.role;
                        const changed = draftRole !== u.role;
                        return (
                          <div
                            key={u.id}
                            className="p-3.5 rounded-xl border bg-[var(--surface-2)] border-[var(--border)] flex items-center justify-between gap-3"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-sm truncate">
                                  {u.display_name || u.username}
                                </span>
                                {u.id === user?.id && (
                                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--primary-light)] text-[var(--primary)]">
                                    Bạn
                                  </span>
                                )}
                              </div>
                              <p className="text-xs text-[var(--text-3)] truncate">
                                @{u.username} • {u.email}
                              </p>
                            </div>
                            <div className="flex items-center gap-2 flex-shrink-0">
                              <CustomSelect
                                value={draftRole}
                                onChange={(val) =>
                                  setRoleDrafts((prev) => ({ ...prev, [u.id]: val as UserRole }))
                                }
                                size="sm"
                                className="w-32"
                                options={[
                                  { value: 'staff', label: 'Staff' },
                                  { value: 'manager', label: 'Manager' },
                                  { value: 'admin', label: 'Admin' },
                                ]}
                              />
                              <button
                                type="button"
                                disabled={!changed}
                                onClick={() => handleRequestRoleUpdate(u)}
                                className="h-9 px-3 rounded-lg bg-[var(--primary)] text-white text-xs font-semibold hover:bg-[var(--primary-hover)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                              >
                                Lưu
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    {managedUsers.length === 0 && (
                      <div className="py-8 text-center text-sm text-[var(--text-3)]">
                        Không có tài khoản nào đã xác thực.
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {activeTab === 'notifications' && (
              <div className="space-y-4">
                {/* Low Stock Alert */}
                <div className="p-4 rounded-xl border transition-colors duration-150 bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--warning-light)]">
                        <Icon name="bell" size="md" className="text-[var(--warning)]" />
                      </div>
                      <div>
                        <h4 className="font-semibold">Cảnh báo hàng sắp hết</h4>
                        <p className="text-sm text-[var(--text-2)]">
                          Nhận thông báo khi hàng hoá sắp hết
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={() => setNotifications({ ...notifications, lowStock: !notifications.lowStock })}
                      className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                        notifications.lowStock ? 'bg-[var(--primary)]' : 'bg-[var(--surface-3)]'
                      }`}
                    >
                      <span
                        className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                          notifications.lowStock ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {/* New Orders */}
                <div className="p-4 rounded-xl border transition-colors duration-150 bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--info-light)]">
                        <Icon name="bell" size="md" className="text-[var(--info)]" />
                      </div>
                      <div>
                        <h4 className="font-semibold">Đơn hàng mới</h4>
                        <p className="text-sm text-[var(--text-2)]">
                          Thông báo khi có đơn nhập/xuất mới
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={() => setNotifications({ ...notifications, newOrders: !notifications.newOrders })}
                      className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                        notifications.newOrders ? 'bg-[var(--primary)]' : 'bg-[var(--surface-3)]'
                      }`}
                    >
                      <span
                        className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                          notifications.newOrders ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {/* System Updates */}
                <div className="p-4 rounded-xl border transition-colors duration-150 bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--success-light)]">
                        <Icon name="bell" size="md" className="text-[var(--success)]" />
                      </div>
                      <div>
                        <h4 className="font-semibold">Cập nhật hệ thống</h4>
                        <p className="text-sm text-[var(--text-2)]">
                          Thông báo khi có phiên bản mới
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={() => setNotifications({ ...notifications, systemUpdates: !notifications.systemUpdates })}
                      className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                        notifications.systemUpdates ? 'bg-[var(--primary)]' : 'bg-[var(--surface-3)]'
                      }`}
                    >
                      <span
                        className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                          notifications.systemUpdates ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'about' && (
              <div className="space-y-6">
                {/* App Info */}
                <div className="p-4 rounded-xl border text-center bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="w-28 h-28 flex items-center justify-center mx-auto mb-4">
                    <img src="/logo.png" alt="N3T Logo" className="w-full h-full object-contain" />
                  </div>
                  <h3 className="text-xl font-bold mb-2">Quản Lý Kho N3T</h3>
                  <p className="text-sm mb-1 text-[var(--text-2)]">
                    Phiên bản: {APP_VERSION}
                  </p>
                  <p className="text-sm text-[var(--text-2)]">
                    Ngày build: {BUILD_DATE}
                  </p>
                </div>

                {/* Update Check */}
                <div className="p-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center gap-3 mb-3">
                    <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--primary-light)]">
                      <Icon name="sync" size="lg" className="text-[var(--primary)]" />
                    </div>
                    <div>
                      <h4 className="font-semibold">Kiểm tra cập nhật</h4>
                      <p className="text-sm text-[var(--text-2)]">
                        Tìm và cài đặt phiên bản mới nhất
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={handleCheckUpdate}
                    className="w-full px-4 py-2 bg-[var(--primary)] text-white rounded-xl transition-colors duration-150 hover:bg-[var(--primary-hover)]"
                  >
                    Kiểm tra ngay
                  </button>
                </div>

                {/* Info */}
                <div className="p-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center gap-3 mb-3">
                    <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--info-light)]">
                      <Icon name="info" size="lg" className="text-[var(--info)]" />
                    </div>
                    <h4 className="font-semibold">Thông tin</h4>
                  </div>
                  <div className="text-sm space-y-2 text-[var(--text-2)]">
                    <p>© 2025 N3T Team. All rights reserved.</p>
                    <p>Developed by: Nhóm 12 - NT106</p>
                    <p>Email: support@n3t.com</p>
                    <p className="mt-4 pt-4 border-t border-[var(--border)]">
                      Ứng dụng quản lý kho hàng hiện đại với giao diện thân thiện, 
                      hỗ trợ theo dõi tồn kho, nhập xuất và báo cáo chi tiết.
                    </p>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'account' && (
              <div className="space-y-6">
                {/* User Info */}
                <div className="p-6 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center gap-4 mb-6">
                    <div className="w-20 h-20 bg-gradient-to-br from-[var(--primary)] to-blue-600 rounded-full flex items-center justify-center text-white text-2xl font-bold overflow-hidden">
                      {userAvatarSrc ? (
                        <img 
                          src={userAvatarSrc} 
                          alt="Avatar" 
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        user?.display_name?.charAt(0).toUpperCase() || user?.username?.charAt(0).toUpperCase() || 'U'
                      )}
                    </div>
                    <div>
                      <h3 className="text-xl font-bold">{user?.display_name || user?.username || 'User'}</h3>
                      <p className="text-sm text-[var(--text-2)]">{user?.email || 'user@example.com'}</p>
                      {user?.role && (
                        <span className="inline-block mt-2 px-3 py-1 rounded-full text-xs font-medium bg-[var(--primary-light)] text-[var(--primary)]">
                          {user.role}
                        </span>
                      )}
                    </div>
                  </div>
                  <button 
                    onClick={() => setShowEditProfileModal(true)}
                    className="w-full px-4 py-2 rounded-xl border transition-colors duration-150 bg-[var(--surface-1)] border-[var(--border)] hover:bg-[var(--surface-3)]"
                  >
                    <Icon name="user" size="sm" className="inline mr-2" />
                    Chỉnh sửa hồ sơ
                  </button>
                </div>

                {/* Account Info */}
                <div className="p-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                  <h4 className="font-semibold mb-4">Thông tin tài khoản</h4>
                  <div className="space-y-3">
                    <div className="flex justify-between items-center py-2 border-b border-[var(--border)]">
                      <span className="text-sm text-[var(--text-2)]">Email</span>
                      <span className="text-sm font-medium">{user?.email || 'N/A'}</span>
                    </div>
                    <div className="flex justify-between items-center py-2 border-b border-[var(--border)]">
                      <span className="text-sm text-[var(--text-2)]">ID</span>
                      <span className="text-sm font-medium font-mono">{user?.id ? user.id.substring(0,8) + '...' : 'N/A'}</span>
                    </div>
                    <div className="flex justify-between items-center py-2">
                      <span className="text-sm text-[var(--text-2)]">Vai trò</span>
                      <span className="text-sm font-medium">{user?.role || 'User'}</span>
                    </div>
                  </div>
                </div>

                {/* Security Section */}
                <div className="p-4 rounded-xl border bg-[var(--surface-2)] border-[var(--border)]">
                  <div className="flex items-center gap-3 mb-4">
                    <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--success-light)]">
                      <Icon name="shield" size="lg" className="text-[var(--success)]" />
                    </div>
                    <div>
                      <h4 className="font-semibold">Bảo mật</h4>
                      <p className="text-sm text-[var(--text-2)]">Cài đặt bảo mật tài khoản</p>
                    </div>
                  </div>
                  
                  {/* Password */}
                  <div className="mb-4 pb-4 border-b border-[var(--border)]">
                    <div className="flex items-center gap-2 mb-2">
                      <Icon name="key" size="sm" className="text-[var(--warning)]" />
                      <span className="text-sm font-medium">Mật khẩu</span>
                    </div>
                    <p className="text-xs text-[var(--text-2)] mb-2">Thay đổi mật khẩu đăng nhập</p>
                    <button onClick={handleChangePassword} className="w-full px-4 py-2 rounded-xl border transition-colors duration-150 bg-[var(--surface-1)] border-[var(--border)] hover:bg-[var(--surface-3)] text-sm">
                      Đổi mật khẩu
                    </button>
                  </div>

                  {/* Passkey */}
                  <div>
                    <div className="flex items-center gap-2 mb-2">
                      <Icon name="lock" size="sm" className="text-[var(--primary)]" />
                      <span className="text-sm font-medium">Passkey (6 số)</span>
                      {user?.has_passkey && (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-[var(--success-light)] text-[var(--success)]">
                          Đã thiết lập
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-[var(--text-2)] mb-3">Mã bảo mật 6 chữ số để xác thực các thao tác quan trọng</p>
                    <div className="flex gap-2">
                      <button 
                        onClick={() => setShowChangePasskeyModal(true)}
                        className="flex-1 px-3 py-2 rounded-xl border transition-colors duration-150 bg-[var(--surface-1)] border-[var(--border)] hover:bg-[var(--surface-3)] text-sm"
                      >
                        {user?.has_passkey ? 'Đổi Passkey' : 'Đặt Passkey'}
                      </button>
                      {user?.has_passkey && (
                        <button 
                          type="button"
                          onClick={handleForgotPasskey}
                          className="flex-1 px-3 py-2 rounded-xl border transition-colors duration-150 border-[var(--warning)]/50 text-[var(--warning)] hover:bg-[var(--warning-light)] text-sm"
                        >
                          Quên Passkey
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Logout */}
                <div className="p-4 rounded-xl border-2 bg-[var(--danger-light)] border-[var(--danger)]/30">
                  <div className="flex items-center gap-3 mb-3">
                    <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--danger)]/20">
                      <Icon name="logout" size="lg" className="text-[var(--danger)]" />
                    </div>
                    <div>
                      <h4 className="font-semibold text-[var(--danger)]">Đăng xuất</h4>
                      <p className="text-sm text-[var(--text-2)]">Thoát khỏi tài khoản hiện tại</p>
                    </div>
                  </div>
                  <button onClick={handleLogout} className="w-full px-4 py-2 rounded-xl transition-colors duration-150 font-semibold bg-[var(--danger)] hover:opacity-90 text-white">
                    <Icon name="logout" size="sm" className="inline mr-2" />
                    Đăng xuất ngay
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Change Passkey Modal - Step-based flow */}
      {showChangePasskeyModal && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <div className="w-[450px] rounded-[24px] bg-[var(--surface-1)] border border-[var(--border)] p-6">
            {/* Header */}
            <div className="flex items-center justify-between mb-6">
              <div>
                <h3 className="text-lg font-semibold">
                  {user?.has_passkey ? 'Đổi Passkey' : 'Đặt Passkey'}
                </h3>
                <p className="text-xs text-[var(--text-2)] mt-1">
                  Bước {passkeyStep}/3: {
                    passkeyStep === 1 ? 'Xác thực mật khẩu' : 
                    passkeyStep === 2 ? 'Nhập mã OTP' : 
                    'Đặt passkey mới'
                  }
                </p>
              </div>
              <button
                onClick={resetPasskeyModal}
                className="p-2 rounded-full hover:bg-[var(--surface-2)] transition-colors"
              >
                <Icon name="close" size="sm" />
              </button>
            </div>
            
            {/* Step indicator */}
            <div className="flex items-center gap-2 mb-6">
              {[1, 2, 3].map((step) => (
                <div key={step} className="flex items-center flex-1">
                  <div className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium transition-colors ${
                    passkeyStep >= step 
                      ? 'bg-[var(--primary)] text-white' 
                      : 'bg-[var(--surface-2)] text-[var(--text-2)]'
                  }`}>
                    {passkeyStep > step ? <Icon name="check" size="xs" /> : step}
                  </div>
                  {step < 3 && (
                    <div className={`flex-1 h-1 mx-2 rounded ${
                      passkeyStep > step ? 'bg-[var(--primary)]' : 'bg-[var(--surface-2)]'
                    }`} />
                  )}
                </div>
              ))}
            </div>

            {/* Error message */}
            {passkeyError && (
              <div className="mb-4 p-3 rounded-lg bg-[var(--danger-light)] border border-[var(--danger)]/30 text-[var(--danger)] text-sm">
                <Icon name="warning" size="xs" className="inline mr-1" />
                {passkeyError}
              </div>
            )}

            <div className="space-y-4">
              {/* Step 1: Password verification */}
              {passkeyStep === 1 && (
                <>
                  <div>
                    <label className="block text-sm font-medium mb-2">Mật khẩu hiện tại *</label>
                    <input
                      type="password"
                      value={changePasskeyData.currentPassword}
                      onChange={(e) => {
                        setChangePasskeyData({ ...changePasskeyData, currentPassword: e.target.value });
                        setPasskeyError('');
                      }}
                      placeholder="Nhập mật khẩu để xác thực"
                      className="w-full px-4 py-3 rounded-xl border bg-[var(--surface-2)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                      autoFocus
                    />
                  </div>
                  <p className="text-xs text-[var(--text-2)] bg-[var(--info-light)] p-3 rounded-lg border border-[var(--info)]/30">
                    <Icon name="info" size="xs" className="inline mr-1" />
                    Sau khi xác thực, mã OTP 6 số sẽ được gửi đến email của bạn.
                  </p>
                </>
              )}

              {/* Step 2: OTP verification */}
              {passkeyStep === 2 && (
                <>
                  <div>
                    <label className="block text-sm font-medium mb-2">Mã OTP (6 chữ số) *</label>
                    <div className="flex gap-2 justify-center" onPaste={handleOtpPaste}>
                      {passkeyOtp.map((digit, index) => (
                        <input
                          key={index}
                          id={`otp-input-${index}`}
                          type="text"
                          inputMode="numeric"
                          maxLength={1}
                          value={digit}
                          onChange={(e) => handleOtpChange(index, e.target.value)}
                          onKeyDown={(e) => handleOtpKeyDown(index, e)}
                          className="w-12 h-14 text-center text-xl font-mono rounded-xl border bg-[var(--surface-2)] border-[var(--border)] focus:border-[var(--primary)] outline-none"
                          autoFocus={index === 0}
                        />
                      ))}
                    </div>
                  </div>
                  <div className="text-center">
                    <p className="text-sm text-[var(--text-2)] mb-2">
                      Mã OTP đã được gửi đến email của bạn
                    </p>
                    <button
                      onClick={handleResendOtp}
                      disabled={otpResendCountdown > 0 || passkeyLoading}
                      className={`text-sm ${
                        otpResendCountdown > 0 
                          ? 'text-[var(--text-2)] cursor-not-allowed' 
                          : 'text-[var(--primary)] hover:underline'
                      }`}
                    >
                      {otpResendCountdown > 0 
                        ? `Gửi lại sau ${otpResendCountdown}s` 
                        : 'Gửi lại mã OTP'
                      }
                    </button>
                  </div>
                </>
              )}

              {/* Step 3: Set new passkey */}
              {passkeyStep === 3 && (
                <>
                  <div>
                    <label className="block text-sm font-medium mb-2">Passkey mới (6 chữ số) *</label>
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={6}
                      value={changePasskeyData.newPasskey}
                      onChange={(e) => {
                        const val = e.target.value.replace(/\D/g, '');
                        setChangePasskeyData({ ...changePasskeyData, newPasskey: val });
                        setPasskeyError('');
                      }}
                      placeholder="• • • • • •"
                      className="w-full px-4 py-3 rounded-xl border bg-[var(--surface-2)] border-[var(--border)] focus:border-[var(--primary)] outline-none font-mono text-center text-2xl tracking-[0.5em]"
                      autoFocus
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-2">Xác nhận Passkey *</label>
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={6}
                      value={changePasskeyData.confirmPasskey}
                      onChange={(e) => {
                        const val = e.target.value.replace(/\D/g, '');
                        setChangePasskeyData({ ...changePasskeyData, confirmPasskey: val });
                        setPasskeyError('');
                      }}
                      placeholder="• • • • • •"
                      className="w-full px-4 py-3 rounded-xl border bg-[var(--surface-2)] border-[var(--border)] focus:border-[var(--primary)] outline-none font-mono text-center text-2xl tracking-[0.5em]"
                    />
                  </div>
                  <p className="text-xs text-[var(--text-2)] bg-[var(--success-light)] p-3 rounded-lg border border-[var(--success)]/30">
                    <Icon name="shield" size="xs" className="inline mr-1 text-[var(--success)]" />
                    Passkey sẽ được yêu cầu khi thực hiện các thao tác nhạy cảm như xóa dữ liệu.
                  </p>
                </>
              )}
            </div>

            {/* Actions */}
            <div className="flex gap-2 mt-6">
              <button
                onClick={() => {
                  if (passkeyStep === 1) {
                    resetPasskeyModal();
                  } else {
                    setPasskeyStep((passkeyStep - 1) as 1 | 2 | 3);
                    setPasskeyError('');
                  }
                }}
                disabled={passkeyLoading}
                className="flex-1 px-4 py-3 rounded-xl border bg-[var(--surface-2)] border-[var(--border)] hover:bg-[var(--surface-3)] transition-colors disabled:opacity-50"
              >
                {passkeyStep === 1 ? 'Hủy' : 'Quay lại'}
              </button>
              <button
                onClick={handleChangePasskey}
                disabled={passkeyLoading}
                className="flex-1 px-4 py-3 rounded-xl bg-[var(--primary)] text-white font-semibold hover:bg-[var(--primary-hover)] transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {passkeyLoading && (
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                )}
                {passkeyStep === 1 ? 'Tiếp tục' : passkeyStep === 2 ? 'Xác nhận OTP' : 'Hoàn tất'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Passkey Modal for Warehouse & Role Operations */}
      <PasskeyModal
        isOpen={showPasskeyModal}
        onClose={handlePasskeyCancel}
        onConfirm={handlePasskeyConfirm}
        loading={warehousePasskeyLoading}
        error={warehousePasskeyError}
        retryAfter={warehousePasskeyRetryAfter}
        title={
          passkeyAction === 'delete'
            ? 'Xác nhận xóa kho'
            : passkeyAction === 'role'
            ? 'Xác nhận thay đổi vai trò'
            : 'Xác nhận cập nhật kho'
        }
        message={
          passkeyAction === 'role' && pendingRoleChange
            ? `Nhập Passkey 6 chữ số để đổi vai trò của "${pendingRoleChange.username}" sang ${pendingRoleChange.role}`
            : 'Vui lòng nhập Passkey 6 chữ số để xác thực'
        }
      />

      {/* Edit Profile Modal */}
      <EditProfileModal
        isOpen={showEditProfileModal}
        onClose={() => setShowEditProfileModal(false)}
      />
    </div>
  );
}
