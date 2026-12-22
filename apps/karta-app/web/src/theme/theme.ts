/**
 * The colour theme (D-115): System (the default, following the OS), Light or
 * Dark, kept per browser. index.html's inline script applies it before the
 * first paint from the same storage key; ThemeSync keeps <html> in step after.
 */
import { useEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type ThemeChoice = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

/** Also read by the inline script in index.html: keep the two in step. */
export const THEME_STORAGE_KEY = "karta.theme";

export const THEME_CHOICES: { value: ThemeChoice; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

interface ThemeState {
  choice: ThemeChoice;
  setChoice: (choice: ThemeChoice) => void;
  /** System → Light → Dark → System. */
  cycle: () => void;
}

const NEXT: Record<ThemeChoice, ThemeChoice> = { system: "light", light: "dark", dark: "system" };

export const useTheme = create<ThemeState>()(
  persist(
    (set) => ({
      choice: "system",
      setChoice: (choice) => set({ choice }),
      cycle: () => set((state) => ({ choice: NEXT[state.choice] })),
    }),
    {
      name: THEME_STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
      partialize: ({ choice }) => ({ choice }),
    },
  ),
);

const DARK_QUERY = "(prefers-color-scheme: dark)";

function subscribeSystem(onChange: () => void): () => void {
  const query = window.matchMedia?.(DARK_QUERY);
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
}

const systemPrefersDark = () => window.matchMedia?.(DARK_QUERY).matches ?? false;

export function resolveTheme(choice: ThemeChoice, prefersDark: boolean): ResolvedTheme {
  if (choice === "system") return prefersDark ? "dark" : "light";
  return choice;
}

/** The theme in effect: the choice, or the OS preference on System (live). */
export function useResolvedTheme(): ResolvedTheme {
  const choice = useTheme((state) => state.choice);
  const prefersDark = useSyncExternalStore(subscribeSystem, systemPrefersDark, () => false);
  return resolveTheme(choice, prefersDark);
}

/** Keeps the `dark` class on <html> in step with the theme. Mounted once, at the root. */
export function ThemeSync(): null {
  const theme = useResolvedTheme();
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);
  return null;
}
