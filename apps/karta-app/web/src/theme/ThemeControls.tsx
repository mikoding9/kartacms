/** Choosing the colour theme (D-115): the Account page's picker and the sidebar's cycle button. */
import type { IconType } from "react-icons";
import { LuMonitor, LuMoon, LuSun } from "react-icons/lu";
import { Radio, RadioGroup, SEGMENTS } from "../ui/controls.tsx";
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
    <RadioGroup aria-label="Theme" value={choice} onValueChange={setChoice} className={SEGMENTS}>
      {THEME_CHOICES.map(({ value, label }) => {
        const Icon = THEME_ICONS[value];
        return (
          <Radio
            key={value}
            value={value}
            variant="segment"
            label={label}
            icon={<Icon className="size-4" aria-hidden />}
          />
        );
      })}
    </RadioGroup>
  );
}
