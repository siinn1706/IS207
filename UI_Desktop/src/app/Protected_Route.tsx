// src/app/Protected_Route.tsx
// Bảo vệ các route cần đăng nhập và kiểm tra quyền RBAC

import { ReactElement } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from '../state/auth_store';
import { hasMinRole, type UserRole } from './api_client';

interface ProtectedRouteProps {
  children: ReactElement;
  requiredRole?: UserRole;
}

export default function Protected_Route({ children, requiredRole }: ProtectedRouteProps) {
  const { isAuthenticated, token, user } = useAuthStore();
  const location = useLocation();

  if (!Boolean(isAuthenticated && token && user)) {
    // Chưa đăng nhập -> đá về /login, nhớ vị trí cũ
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  // Kiểm tra quyền theo thứ bậc admin > manager > staff
  if (requiredRole && !hasMinRole(user?.role, requiredRole)) {
    return <Navigate to="/dashboard" replace />;
  }

  // Đã đăng nhập và có đủ quyền -> render page bên trong
  return children;
}
