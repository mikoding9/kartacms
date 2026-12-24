/** The theme menu: one icon that opens System, Light and Dark. */
import { Menu } from "@base-ui/react/menu";
import type { IconType } from "react-icons";
import { LuCheck, LuMonitor, LuMoon, LuSun } from "react-icons/lu";
import { THEME_CHOICES, type ThemeChoice, useResolvedTheme, useTheme } from "./theme.ts";

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

export const THEME_ICONS: Record<ThemeChoice, IconType> = {
  system: LuMonitor,
  light: LuSun,
  dark: LuMoon,
};

const TRIGGER = {
  plain: "text-neutral-600 hover:bg-neutral-100 data-popup-open:bg-neutral-100",
  /** Beside other buttons, as the ⋯ menu looks. */
  bordered: "border border-neutral-300 bg-surface text-neutral-700 hover:bg-neutral-50",
};

/**
 * System, Light or Dark behind one icon (D-115, D-198), kept per browser: in the
 * admin panel's page headers, and in its top bar on narrow screens.
 */
export function ThemeMenu({
  variant = "plain",
  className,
}: {
  variant?: keyof typeof TRIGGER;
  className?: string;
}) {
  const choice = useTheme((state) => state.choice);
  const setChoice = useTheme((state) => state.setChoice);
  const resolved = useResolvedTheme();
  const Shown = resolved === "dark" ? LuMoon : LuSun;
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label="Theme"
        title="Theme"
        className={cx(
          "inline-flex size-9 shrink-0 items-center justify-center rounded-md hover:text-neutral-900",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600",
          TRIGGER[variant],
          className,
        )}
      >
        <Shown aria-hidden className={variant === "plain" ? "size-4.5" : "size-4"} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50 outline-none">
          <Menu.Popup className="min-w-36 rounded-md border border-neutral-200 bg-surface py-1 text-neutral-900 shadow-lg outline-none">
            <Menu.RadioGroup
              value={choice}
              onValueChange={(value) => setChoice(value as ThemeChoice)}
            >
              {THEME_CHOICES.map(({ value, label }) => {
                const Icon = THEME_ICONS[value];
                return (
                  <Menu.RadioItem
                    key={value}
                    value={value}
                    closeOnClick
                    className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm outline-none select-none data-highlighted:bg-neutral-100"
                  >
                    <Icon aria-hidden className="size-4 text-neutral-500" />
                    <span className="flex-1">{label}</span>
                    <Menu.RadioItemIndicator>
                      <LuCheck aria-hidden className="size-4 text-primary-600" />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                );
              })}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
