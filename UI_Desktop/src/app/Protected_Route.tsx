// src/app/Protected_Route.tsx
// Bảo vệ các route cần đăng nhập và kiểm tra quyền RBAC

import { ReactElement, useEffect } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from '../state/auth_store';
import { hasMinRole, type UserRole } from './api_client';
import { resetUserSession } from './auth_service';

interface ProtectedRouteProps {
  children: ReactElement;
  requiredRole?: UserRole;
}

export default function Protected_Route({ children, requiredRole }: ProtectedRouteProps) {
  const { isAuthenticated, token, user } = useAuthStore();
  const location = useLocation();
  const hasSession = Boolean(isAuthenticated && token && user);
  const hasValidBaseRole = Boolean(hasSession && hasMinRole(user?.role, 'staff'));

  useEffect(() => {
    if (hasSession && !hasValidBaseRole) {
      resetUserSession();
    }
  }, [hasSession, hasValidBaseRole]);

  if (!hasValidBaseRole) {
    // Chưa đăng nhập hoặc vai trò phiên không hợp lệ -> đá về /login, tránh vòng lặp /dashboard
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  // Kiểm tra quyền theo thứ bậc admin > manager > staff
  if (requiredRole && !hasMinRole(user?.role, requiredRole)) {
    return <Navigate to="/dashboard" replace />;
  }

  // Đã đăng nhập và có đủ quyền -> render page bên trong
  return children;
}
