import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemePicker } from "./ThemeControls.tsx";
import { resolveTheme, THEME_STORAGE_KEY, ThemeSync, useTheme } from "./theme.ts";

/** A controllable prefers-color-scheme: dark. */
function stubSystemDark(initial: boolean) {
  let matches = initial;
  const listeners = new Set<() => void>();
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      get matches() {
        return matches;
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    })),
  );
  return (next: boolean) => {
    matches = next;
    for (const listener of listeners) listener();
  };
}

beforeEach(() => {
  localStorage.clear();
  act(() => useTheme.setState({ choice: "system" }));
  document.documentElement.classList.remove("dark");
});
afterEach(() => vi.unstubAllGlobals());

describe("theme", () => {
  it("resolves System to the OS preference, and Light or Dark to themselves", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  it("cycles System, Light, Dark and back, and keeps the choice under its storage key", () => {
    const { cycle } = useTheme.getState();
    act(() => cycle());
    expect(useTheme.getState().choice).toBe("light");
    act(() => cycle());
    expect(useTheme.getState().choice).toBe("dark");
    expect(JSON.parse(localStorage.getItem(THEME_STORAGE_KEY) ?? "{}").state.choice).toBe("dark");
    act(() => cycle());
    expect(useTheme.getState().choice).toBe("system");
  });

  it("sets the dark class on <html>, following the OS while on System", () => {
    const setSystemDark = stubSystemDark(false);
    render(<ThemeSync />);
    const html = document.documentElement;
    expect(html).not.toHaveClass("dark");
    act(() => setSystemDark(true));
    expect(html).toHaveClass("dark");
    act(() => useTheme.getState().setChoice("light"));
    expect(html).not.toHaveClass("dark");
    act(() => useTheme.getState().setChoice("dark"));
    act(() => setSystemDark(false));
    expect(html).toHaveClass("dark");
  });

  it("picks the theme with radio buttons", async () => {
    render(<ThemePicker />);
    expect(screen.getByRole("radio", { name: "System" })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: "Dark" }));
    expect(useTheme.getState().choice).toBe("dark");
    expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
  });
});
