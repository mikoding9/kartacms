/** Choosing the colour theme (D-115): the Account page's picker and the sidebar's cycle button. */
import type { IconType } from "react-icons";
import { LuMonitor, LuMoon, LuSun } from "react-icons/lu";
import { THEME_CHOICES, type ThemeChoice, useTheme } from "./theme.ts";

export const THEME_ICONS: Record<ThemeChoice, IconType> = {
  system: LuMonitor,
  light: LuSun,
  dark: LuMoon,
};

export const themeLabel = (choice: ThemeChoice) =>
  THEME_CHOICES.find((option) => option.value === choice)?.label ?? choice;

/** System, Light or Dark as a segmented radio group. */
export function ThemePicker() {
  const choice = useTheme((state) => state.choice);
  const setChoice = useTheme((state) => state.setChoice);
  return (
    <fieldset>
      <legend className="sr-only">Theme</legend>
      <div className="inline-flex rounded-md border border-neutral-300 bg-neutral-50 p-0.5">
        {THEME_CHOICES.map(({ value, label }) => {
          const Icon = THEME_ICONS[value];
          return (
            <label
              key={value}
              className={
                "flex cursor-pointer items-center gap-1.5 rounded-[0.5rem] px-3 py-1 text-sm font-medium " +
                "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary-600 " +
                (choice === value
                  ? "bg-surface text-neutral-900 shadow-sm"
                  : "text-neutral-600 hover:text-neutral-900")
              }
            >
              <input
                type="radio"
                name="theme"
                value={value}
                checked={choice === value}
                onChange={() => setChoice(value)}
                className="sr-only"
              />
              <Icon className="size-4" aria-hidden />
              {label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
