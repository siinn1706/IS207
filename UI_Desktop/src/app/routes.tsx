// src/app/routes.tsx
// Định nghĩa toàn bộ route của app

import { Routes, Route, Navigate } from 'react-router-dom';

import Layout from '../components/Layout';

// Auth pages (UI giữ nguyên của bạn)
import Login_Page from '../features/auth/Login_Page';
import Register_Page from '../features/auth/Register_Page';
import Forgot_Password_Page from '../features/auth/Forgot_Password_Page';
import Change_Password_Page from '../features/auth/Change_Password_Page';
import Change_Passkey_Page from '../features/auth/Change_Passkey_Page';

// Main pages
import Dashboard_Page from '../features/dashboard/Dashboard_Page';
// Nếu sau này bạn có thêm:
import Items_List_Page from '../features/items/Items_List_Page';
import Items_Tracking_Page from '../features/items/Items_Tracking_Page';
import Items_Alerts_Page from '../features/items/Items_Alerts_Page';
import Stock_InOut_Page from '../features/stock/Stock_InOut_Page';
import Stock_In_Page from '../features/stock/Stock_In_Page';
import Stock_Out_Page from '../features/stock/Stock_Out_Page';
import Suppliers_Page from '../features/suppliers/Suppliers_Page';
import Warehouse_Page from '../features/warehouses/Warehouse_Page';
import Reports_Page from '../features/reports/Reports_Page';
import ComponentDemo from '../features/demo/ComponentDemo';
import LiquidGlassDemo from '../features/demo/LiquidGlassDemo';

import Protected_Route from './Protected_Route';

export default function AppRoutes() {
  return (
    <Routes>
      {/* Auth */}
      <Route path="/login" element={<Login_Page />} />
      {import.meta.env.DEV && (
        <>
          <Route path="/demo" element={<ComponentDemo />} />
          <Route path="/liquid-glass" element={<LiquidGlassDemo />} />
        </>
      )}
      <Route path="/register" element={<Register_Page />} />
      <Route path="/forgot-password" element={<Forgot_Password_Page />} />
      <Route path="/change-password" element={
        <Protected_Route>
          <Change_Password_Page />
        </Protected_Route>
      } />
      <Route path="/change-passkey" element={
        <Protected_Route>
          <Change_Passkey_Page />
        </Protected_Route>
      } />

      {/* Default: chuyển / -> /dashboard */}
      <Route path="/" element={<Navigate to="/dashboard" replace />} />

      {/* Dashboard */}
      <Route
        path="/dashboard"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Dashboard_Page />
            </Layout>
          </Protected_Route>
        }
      />

      {/* Hàng hoá */}
      <Route
        path="/items"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Items_List_Page />
            </Layout>
          </Protected_Route>
        }
      />
      
      <Route
        path="/items/tracking"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Items_Tracking_Page />
            </Layout>
          </Protected_Route>
        }
      />

      <Route
        path="/items/alerts"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Items_Alerts_Page />
            </Layout>
          </Protected_Route>
        }
      />

      {/* Nhập / Xuất kho */}
      <Route
        path="/stock"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Stock_InOut_Page />
            </Layout>
          </Protected_Route>
        }
      />

      <Route
        path="/stock/in"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Stock_In_Page />
            </Layout>
          </Protected_Route>
        }
      />

      <Route
        path="/stock/out"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Stock_Out_Page />
            </Layout>
          </Protected_Route>
        }
      />

      {/* Nhà cung cấp */}
      <Route
        path="/suppliers"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Suppliers_Page />
            </Layout>
          </Protected_Route>
        }
      />

      {/* Kho hàng */}
      <Route
        path="/warehouses"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Warehouse_Page />
            </Layout>
          </Protected_Route>
        }
      />

      {/* Báo cáo */}
      <Route
        path="/reports"
        element={
          <Protected_Route requiredRole="staff">
            <Layout>
              <Reports_Page />
            </Layout>
          </Protected_Route>
        }
      />

      {/* Route lạ -> về dashboard */}
      <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Routes>
  );
}
