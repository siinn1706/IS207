/** useKeyboardShortcuts.ts - Keyboard shortcuts hook */

import { useEffect } from 'react';

export interface Shortcut {
  key: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  action: () => void;
  description?: string;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName;
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') {
    return true;
  }
  return Boolean(target.isContentEditable || target.closest('[contenteditable="true"]'));
}

export function useKeyboardShortcuts(shortcuts: Shortcut[]) {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;

      shortcuts.forEach(shortcut => {
        if (!shortcut.key || !e.key) return;
        const keyMatch = e.key.toLowerCase() === shortcut.key.toLowerCase();
        const ctrlMatch = shortcut.ctrl ? (e.ctrlKey || e.metaKey) : !(e.ctrlKey || e.metaKey);
        const shiftMatch = shortcut.shift ? e.shiftKey : !e.shiftKey;
        const altMatch = shortcut.alt ? e.altKey : !e.altKey;

        if (keyMatch && ctrlMatch && shiftMatch && altMatch) {
          e.preventDefault();
          shortcut.action();
        }
      });
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [shortcuts]);
}

// Common shortcuts
export const commonShortcuts: Shortcut[] = [
  {
    key: 'k',
    ctrl: true,
    action: () => {
      const searchInput = document.querySelector('input[placeholder*="Tìm kiếm"]') as HTMLInputElement | null;
      if (searchInput) {
        searchInput.focus();
      }
    },
    description: 'Mở tìm kiếm',
  },
  {
    key: 'n',
    ctrl: true,
    action: () => {
      const addButton = document.querySelector('[data-shortcut="add"]') as HTMLButtonElement | null;
      if (addButton && !addButton.disabled) {
        addButton.click();
      }
    },
    description: 'Thêm mới',
  },
];

