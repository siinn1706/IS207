import { useEffect } from 'react';
import { useAuthStore, getSessionGeneration } from '../state/auth_store';
import { authService, resetUserSession } from '../app/auth_service';

/**
 * Hook to sync user data from backend on mount.
 * Resets the entire user session immediately if the token is rejected with 401.
 */
export function useAuthSync() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id);
  const refreshUser = useAuthStore((s) => s.refreshUser);

  useEffect(() => {
    if (!isAuthenticated || !token) return;

    const gen = getSessionGeneration();

    const syncUserData = async () => {
      try {
        const user = await authService.getCurrentUser();
        if (gen !== getSessionGeneration()) return;
        refreshUser(user);
      } catch (error: any) {
        if (gen !== getSessionGeneration()) return;
        if (error?.status === 401 || error?.message === 'Session expired') {
          resetUserSession();
          return;
        }
        console.error('[AuthSync] Failed to sync user data:', error);
      }
    };

    syncUserData();
  }, [isAuthenticated, token, userId, refreshUser]);
}
