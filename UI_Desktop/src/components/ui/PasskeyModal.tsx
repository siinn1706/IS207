import { useState, useEffect, useRef } from 'react';
import Icon from './Icon';

interface PasskeyModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (passkey: string) => void;
  title?: string;
  message?: string;
  description?: string;
  loading?: boolean;
  error?: string | null;
  retryAfter?: number | null;
}

export default function PasskeyModal({
  isOpen,
  onClose,
  onConfirm,
  title = 'Xác thực Passkey',
  message,
  description,
  loading = false,
  error: externalError = null,
  retryAfter = null,
}: PasskeyModalProps) {
  const displayMessage = message || description || 'Vui lòng nhập mã Passkey 6 chữ số để tiếp tục';
  const [passkey, setPasskey] = useState(['', '', '', '', '', '']);
  const [localError, setLocalError] = useState('');
  const [lockoutSeconds, setLockoutSeconds] = useState(0);
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);

  // Reset state when opening or closing
  useEffect(() => {
    if (isOpen) {
      setPasskey(['', '', '', '', '', '']);
      setLocalError('');
      setTimeout(() => inputRefs.current[0]?.focus(), 100);
    } else {
      setPasskey(['', '', '', '', '', '']);
      setLocalError('');
      setLockoutSeconds(0);
    }
  }, [isOpen]);

  // Clear digits whenever an external error arrives
  useEffect(() => {
    if (externalError) {
      setPasskey(['', '', '', '', '', '']);
      if (!retryAfter || retryAfter <= 0) {
        setTimeout(() => inputRefs.current[0]?.focus(), 50);
      }
    }
  }, [externalError, retryAfter]);

  // Sync external retryAfter into countdown timer
  useEffect(() => {
    if (retryAfter && retryAfter > 0) {
      setLockoutSeconds(Math.ceil(retryAfter));
    }
  }, [retryAfter]);

  useEffect(() => {
    if (lockoutSeconds <= 0) return;
    const timer = setTimeout(() => {
      setLockoutSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [lockoutSeconds]);

  // Escape key to close when not submitting
  useEffect(() => {
    if (!isOpen) return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loading) {
        e.preventDefault();
        setPasskey(['', '', '', '', '', '']);
        setLocalError('');
        onClose();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isOpen, loading, onClose]);

  if (!isOpen) return null;

  const isLockedOut = lockoutSeconds > 0;
  const isDisabled = Boolean(loading || isLockedOut);
  const effectiveError = isLockedOut
    ? `Quá nhiều lần nhập sai Passkey. Vui lòng thử lại sau ${lockoutSeconds} giây.`
    : localError || externalError || '';

  const handleInputChange = (index: number, value: string) => {
    if (isDisabled) return;
    const digit = value.slice(-1);
    if (digit && !/^\d$/.test(digit)) return;

    const newPasskey = [...passkey];
    newPasskey[index] = digit;
    setPasskey(newPasskey);
    setLocalError('');

    if (digit && index < 5) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isDisabled) return;
    if (e.key === 'Backspace' && !passkey[index] && index > 0) {
      inputRefs.current[index - 1]?.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      handleSubmit();
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    e.preventDefault();
    if (isDisabled) return;
    const pasteData = e.clipboardData.getData('text').trim();

    if (!/^\d{6}$/.test(pasteData)) {
      setLocalError('Passkey phải là 6 chữ số');
      return;
    }

    const digits = pasteData.split('');
    setPasskey(digits);
    setLocalError('');
    inputRefs.current[5]?.focus();
  };

  const handleSubmit = () => {
    if (isDisabled) return;
    const passkeyValue = passkey.join('');

    if (passkeyValue.length !== 6) {
      setLocalError('Vui lòng nhập đầy đủ 6 chữ số');
      return;
    }

    onConfirm(passkeyValue);
  };

  const handleCancel = () => {
    if (loading) return;
    setPasskey(['', '', '', '', '', '']);
    setLocalError('');
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm"
    >
      <div className="w-[420px] rounded-[24px] overflow-hidden border bg-[var(--surface-1)] border-[var(--border)] text-[var(--text-1)] shadow-2xl">
        {/* Header */}
        <div className="px-6 py-4 border-b border-[var(--border)] bg-[var(--surface-2)]">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-[var(--primary-light)]">
              <Icon name="lock" size="lg" className="text-[var(--primary)]" />
            </div>
            <div>
              <h3 className="font-bold text-lg">{title}</h3>
              <p className="text-sm text-[var(--text-2)]">{displayMessage}</p>
            </div>
          </div>
        </div>

        {/* Body */}
        <div className="p-6">
          <div className="flex gap-3 justify-center mb-4">
            {passkey.map((digit, index) => (
              <input
                key={index}
                ref={(el) => (inputRefs.current[index] = el)}
                type="password"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={1}
                value={digit}
                disabled={isDisabled}
                aria-label={`Chữ số Passkey ${index + 1}`}
                onChange={(e) => handleInputChange(index, e.target.value)}
                onKeyDown={(e) => handleKeyDown(index, e)}
                onPaste={handlePaste}
                className="w-12 h-14 text-center text-2xl font-bold rounded-xl border-2 bg-[var(--surface-2)] border-[var(--border)] focus:border-[var(--primary)] outline-none transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              />
            ))}
          </div>

          {effectiveError && (
            <div
              role="alert"
              className="flex items-center gap-2 p-3 rounded-lg bg-[var(--danger-light)] border border-[var(--danger)]/30 mb-4"
            >
              <Icon name="warning" size="sm" className="text-[var(--danger)] flex-shrink-0" />
              <p className="text-sm text-[var(--danger)]">{effectiveError}</p>
            </div>
          )}

          <p className="text-xs text-center text-[var(--text-2)] mb-4">
            Nhập mã Passkey 6 chữ số của bạn để xác nhận thao tác này
          </p>
        </div>

        {/* Footer */}
        <div className="px-6 pb-6 flex gap-3">
          <button
            type="button"
            onClick={handleCancel}
            disabled={loading}
            className="flex-1 px-4 py-2.5 rounded-xl border bg-[var(--surface-2)] border-[var(--border)] hover:bg-[var(--surface-3)] transition-colors font-medium disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Hủy
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={isDisabled || passkey.some((d) => !d)}
            className="flex-1 px-4 py-2.5 rounded-xl bg-[var(--primary)] text-white font-semibold hover:bg-[var(--primary-hover)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
          >
            {loading ? (
              <>
                <Icon name="spinner" size="sm" className="animate-spin" />
                Đang xác thực...
              </>
            ) : isLockedOut ? (
              `Thử lại sau ${lockoutSeconds}s`
            ) : (
              'Xác nhận'
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
