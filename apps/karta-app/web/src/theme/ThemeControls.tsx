/** Choosing the colour theme (D-115): the Account page's picker. ThemeSpinner sets the same choice. */
import { Radio, RadioGroup, SEGMENTS } from "../ui/controls.tsx";
import { THEME_ICONS } from "./ThemeSpinner.tsx";
import { THEME_CHOICES, useTheme } from "./theme.ts";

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
