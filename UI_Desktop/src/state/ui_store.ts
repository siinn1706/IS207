/** UI Store - Zustand
 *  - Quản lý state UI toàn cục: sidebar collapse, chat widget state
 *  - KHÔNG chứa logic nghiệp vụ BE
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface UIStore {
  // Sidebar
  isSidebarCollapsed: boolean;
  toggleSidebar: () => void;

  // Chatbot
  isChatOpen: boolean;
  toggleChat: () => void;
}

export const useUIStore = create<UIStore>()(
  persist(
    (set) => ({
      // Sidebar
      isSidebarCollapsed: false,
      toggleSidebar: () => set((state) => ({
        isSidebarCollapsed: !state.isSidebarCollapsed,
      })),

      // Chatbot
      isChatOpen: false,
      toggleChat: () => set((state) => ({
        isChatOpen: !state.isChatOpen,
      })),
    }),
    {
      name: 'n3t-ui-storage',
    }
  )
);
