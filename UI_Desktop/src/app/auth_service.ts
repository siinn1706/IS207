/**
 * auth_service.ts - Authentication service using JWT backend
 * Single source of truth for JWT and user state is useAuthStore.
 */

import { useAuthStore, bumpSessionGeneration, type User as StoreUser } from '../state/auth_store';
import { useRTChatStore, cancelRTChatLoadTimer } from '../state/rt_chat_store';
import { rtWSClient } from '../services/rt_ws_client';
import { useNotificationsStore } from '../state/notifications_store';
import { clearNotificationCache } from '../services/notification_engine';
import { useChatStore } from '../state/chat_store';
import { useThemeStore } from '../theme/themeStore';
import { useCompanyStore } from '../state/company_store';
import { clearProductCache } from './product_lookup';
import { clearSearchCache } from '../hooks/useGlobalSearch';
import { apiFetch, ApiError, BASE_URL, throwApiError } from './api_client';

export interface User {
  id: string;
  username: string;
  email: string;
  display_name: string;
  avatar_url?: string;
  role: string;
  is_verified?: boolean;
  has_passkey?: boolean;
}

export interface AuthResponse {
  access_token: string;
  token_type: string;
  user: User;
}

/**
 * Atomically tear down the active user session and clear all persisted/in-memory stores
 * in strict dependency order so no stale timers, sockets, in-flight fetches, or storage
 * entries can leak across accounts.
 */
export function resetUserSession(): void {
  // 1. Cancel any pending login/load timers
  cancelRTChatLoadTimer();

  // 2. Disconnect realtime WebSocket & stop background polling
  rtWSClient.disconnect();
  useNotificationsStore.getState().stopPolling();

  // 3. Clear auth store & legacy localStorage keys FIRST
  useAuthStore.getState().logout();
  useAuthStore.persist.clearStorage();

  // 4. Advance generation fence & reset all in-memory stores/caches
  bumpSessionGeneration();
  useRTChatStore.getState().reset();
  useChatStore.getState().clearAll();
  useThemeStore.getState().resetToDefault();
  useNotificationsStore.getState().clearForUser();
  useCompanyStore.getState().reset();
  clearNotificationCache();
  clearProductCache();
  clearSearchCache();

  // 5. Clear persisted storage LAST for all 4 persisted user stores
  // (after in-memory set() calls so Zustand persist does not rewrite cleared keys)
  useRTChatStore.persist.clearStorage();
  useChatStore.persist.clearStorage();
  useThemeStore.persist.clearStorage();
  useNotificationsStore.persist.clearStorage();
}

class AuthService {
  // Read token exclusively from Zustand auth store
  getToken(): string | null {
    return useAuthStore.getState().token;
  }

  // Read user exclusively from Zustand auth store
  getUser(): StoreUser | null {
    return useAuthStore.getState().user;
  }

  // Clear auth data via full session reset
  clearAuth() {
    resetUserSession();
  }

  // Check if authenticated
  isAuthenticated(): boolean {
    const state = useAuthStore.getState();
    return Boolean(state.isAuthenticated && state.token && state.user);
  }

  // ==================================
  // REGISTER WITH OTP
  // ==================================

  async registerRequestOTP(
    username: string,
    email: string,
    display_name: string,
    password: string,
    avatar_url?: string
  ): Promise<{ message: string }> {
    const response = await apiFetch(`${BASE_URL}/auth/register/request-otp`, {
      method: 'POST',
      body: JSON.stringify({
        username,
        email,
        display_name,
        password,
        avatar_url,
      }),
    });

    if (!response.ok) {
      await throwApiError(response, 'Không thể gửi mã OTP đăng ký');
    }

    return response.json();
  }

  async registerConfirm(
    email: string,
    otp: string
  ): Promise<AuthResponse> {
    const response = await apiFetch(`${BASE_URL}/auth/register/confirm`, {
      method: 'POST',
      body: JSON.stringify({ email, otp }),
    });

    if (!response.ok) {
      await throwApiError(response, 'Không thể xác nhận đăng ký');
    }

    const result: AuthResponse = await response.json();
    const prevUser = useAuthStore.getState().user;
    if (prevUser && prevUser.id !== result.user.id) {
      resetUserSession();
    }
    return result;
  }

  // ==================================
  // LOGIN
  // ==================================

  async login(username_or_email: string, password: string): Promise<AuthResponse> {
    const response = await apiFetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ username_or_email, password }),
    });

    if (!response.ok) {
      await throwApiError(response, 'Thông tin đăng nhập không đúng');
    }

    const result: AuthResponse = await response.json();
    const prevUser = useAuthStore.getState().user;
    if (prevUser && prevUser.id !== result.user.id) {
      resetUserSession();
    }
    return result;
  }

  // ==================================
  // LOGOUT
  // ==================================

  logout() {
    resetUserSession();
  }

  // ==================================
  // GET CURRENT USER
  // ==================================

  async getCurrentUser(): Promise<User> {
    const token = this.getToken();
    if (!token) throw new ApiError('Chưa đăng nhập', 401);

    const response = await apiFetch(`${BASE_URL}/auth/me`);

    if (!response.ok) {
      if (response.status === 401) {
        throw new ApiError('Session expired', 401);
      }
      await throwApiError(response, 'Không thể lấy thông tin người dùng');
    }

    return await response.json();
  }

  // ==================================
  // PASSWORD RESET
  // ==================================

  async passwordResetRequestOTP(username_or_email: string): Promise<{ message: string; email?: string }> {
    const response = await apiFetch(`${BASE_URL}/auth/password/request-otp`, {
      method: 'POST',
      body: JSON.stringify({ username_or_email }),
    });

    if (!response.ok) {
      await throwApiError(response, 'Không thể gửi mã OTP khôi phục mật khẩu');
    }

    return response.json();
  }

  async passwordResetConfirm(
    username_or_email: string,
    otp: string,
    new_password: string
  ): Promise<{ message: string }> {
    const response = await apiFetch(`${BASE_URL}/auth/password/confirm`, {
      method: 'POST',
      body: JSON.stringify({ username_or_email, otp, new_password }),
    });

    if (!response.ok) {
      await throwApiError(response, 'Không thể đặt lại mật khẩu');
    }

    return response.json();
  }

  // ==================================
  // PASSKEY MANAGEMENT
  // ==================================

  async passkeyRequestOTP(password: string): Promise<{ message: string }> {
    const token = this.getToken();
    if (!token) throw new ApiError('Chưa đăng nhập', 401);

    const response = await apiFetch(`${BASE_URL}/auth/passkey/request-otp`, {
      method: 'POST',
      body: JSON.stringify({ password }),
    });

    if (!response.ok) {
      await throwApiError(response, 'Không thể gửi mã OTP đổi passkey');
    }

    return response.json();
  }

  async passkeyConfirm(
    otp: string,
    new_passkey: string
  ): Promise<{ message: string }> {
    const token = this.getToken();
    if (!token) throw new ApiError('Chưa đăng nhập', 401);

    const response = await apiFetch(`${BASE_URL}/auth/passkey/confirm`, {
      method: 'POST',
      body: JSON.stringify({ otp, new_passkey }),
    });

    if (!response.ok) {
      await throwApiError(response, 'Không thể cập nhật passkey');
    }

    return response.json();
  }

  // ==================================
  // PROFILE MANAGEMENT
  // ==================================

  async updateProfile(data: {
    display_name?: string;
    avatar_url?: string;
  }): Promise<{ message: string; user: User }> {
    const token = this.getToken();
    if (!token) throw new ApiError('Chưa đăng nhập', 401);

    const response = await apiFetch(`${BASE_URL}/users/me`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });

    if (!response.ok) {
      await throwApiError(response, 'Không thể cập nhật hồ sơ');
    }

    const result = await response.json();
    useAuthStore.getState().refreshUser(result.user);
    return result;
  }

  async uploadAvatar(file: File): Promise<{ message: string; avatar_url: string }> {
    const token = this.getToken();
    if (!token) throw new ApiError('Chưa đăng nhập', 401);

    const formData = new FormData();
    formData.append('file', file);

    const response = await apiFetch(`${BASE_URL}/users/me/avatar`, {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      await throwApiError(response, 'Không thể tải ảnh đại diện lên');
    }

    const result = await response.json();
    const currentUser = useAuthStore.getState().user;
    if (currentUser) {
      useAuthStore.getState().refreshUser({ ...currentUser, avatar_url: result.avatar_url });
    }
    return result;
  }

  async deleteAvatar(): Promise<{ message: string }> {
    const token = this.getToken();
    if (!token) throw new ApiError('Chưa đăng nhập', 401);

    const response = await apiFetch(`${BASE_URL}/users/me/avatar`, {
      method: 'DELETE',
    });

    if (!response.ok) {
      await throwApiError(response, 'Không thể xóa ảnh đại diện');
    }

    const currentUser = useAuthStore.getState().user;
    if (currentUser) {
      useAuthStore.getState().refreshUser({ ...currentUser, avatar_url: undefined });
    }
    return response.json();
  }
}

export const authService = new AuthService();
export default authService;
