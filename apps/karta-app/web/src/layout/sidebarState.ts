/**
 * Whether the sidebar is collapsed to icons, remembered in this browser.
 * The map editor keeps its own setting, collapsed by default to give the map
 * room; everywhere else starts expanded. Toggling changes only the setting of
 * the screen you are on.
 */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

interface SidebarState {
  collapsed: boolean;
  editorCollapsed: boolean;
  toggle: (inEditor: boolean) => void;
}

export const useSidebar = create<SidebarState>()(
  persist(
    (set) => ({
      collapsed: false,
      editorCollapsed: true,
      toggle: (inEditor) =>
        set((state) =>
          inEditor ? { editorCollapsed: !state.editorCollapsed } : { collapsed: !state.collapsed },
        ),
    }),
    {
      name: "karta.sidebar",
      storage: createJSONStorage(() => localStorage),
      partialize: ({ collapsed, editorCollapsed }) => ({ collapsed, editorCollapsed }),
    },
  ),
);

/** True when a key press is meant for a text field or editor, not for a shortcut. */
export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.closest("input, textarea, select, [contenteditable='true']") !== null;
}

/** "⌘B" on Apple platforms, "Ctrl+B" elsewhere. */
export const toggleShortcutLabel = () =>
  /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘B" : "Ctrl+B";
