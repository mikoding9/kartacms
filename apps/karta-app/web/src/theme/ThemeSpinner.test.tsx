import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { renderAt } from "../test/utils.tsx";
import { ThemeSpinner } from "./ThemeSpinner.tsx";
import { useTheme } from "./theme.ts";

afterEach(() => {
  act(() => useTheme.setState({ choice: "system" }));
});

const angle = () => screen.getByTestId("theme-wheel").style.transform;

describe("ThemeSpinner (D-198)", () => {
  it("turns to the next theme on each click, always the same way round", async () => {
    renderAt("/", <ThemeSpinner shape="corner" />, { toaster: false });
    const button = screen.getByRole("button", { name: "Theme: System. Switch to Light" });
    const seen: string[] = [];
    for (let click = 0; click < 4; click++) {
      await userEvent.click(button);
      seen.push(`${useTheme.getState().choice} ${angle()}`);
    }
    expect(seen).toEqual([
      "light rotate(-120deg)",
      "dark rotate(-240deg)",
      "system rotate(-360deg)",
      "light rotate(-480deg)",
    ]);
    expect(button).toHaveAccessibleName("Theme: Light. Switch to Dark");
  });

  it("follows a theme chosen elsewhere", () => {
    renderAt("/", <ThemeSpinner shape="corner" />, { toaster: false });
    act(() => useTheme.getState().setChoice("dark"));
    expect(angle()).toBe("rotate(-240deg)");
    act(() => useTheme.getState().setChoice("light"));
    expect(angle()).toBe("rotate(-480deg)");
  });
});
