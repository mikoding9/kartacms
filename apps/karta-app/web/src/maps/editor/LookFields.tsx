/** The settings of a look (D-204): of the page, a panel or a block. */
import type { PageLook } from "@karta/job-types/map-page";
import { LuRotateCcw } from "react-icons/lu";
import useSWR from "swr";
import type { Font } from "../../api/types.ts";
import { BUNDLED_FONTS } from "../../page/fonts.ts";
import { contrast, insideLook, lookColors } from "../../page/look.ts";
import { ColorField, IconButton, NumberField, SelectField } from "../../ui/index.tsx";
import { Labelled } from "./PanelSettings.tsx";

type Kind = "page" | "panel" | "block";
type LookChange = { [K in keyof PageLook]?: PageLook[K] | undefined };

/** A look without what was taken off; undefined when nothing is left. */
export function changeLook(look: PageLook | undefined, change: LookChange): PageLook | undefined {
  const entries = Object.entries({ ...look, ...change }).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as PageLook) : undefined;
}

const NUMBERS = [
  ["borderWidth", "Border, in pixels", 0, 8, 1],
  ["radius", "Round corners", 0, 40, 2],
  ["padding", "Space inside", 0, 60, 2],
  ["gap", "Space between blocks", 0, 60, 2],
  ["opacity", "Background, in %", 0, 100, 5],
  ["blur", "Blur behind it", 0, 40, 2],
  ["fontSize", "Text size", 10, 28, 1],
] as const;

export function LookFields({
  look = {},
  outer = {},
  kind,
  onChange,
}: {
  look: PageLook | undefined;
  /** What the looks around it say. */
  outer?: PageLook | undefined;
  kind: Kind;
  /** `what` names the setting, to join quick changes into one undo step. */
  onChange: (look: PageLook | undefined, what: string) => void;
}) {
  const { data } = useSWR<{ fonts: Font[] }>("/api/fonts");
  const set = (change: LookChange) =>
    onChange(changeLook(look, change), `look:${Object.keys(change)}`);
  const all = insideLook(outer, look);
  const used = lookColors(all);
  const colors = [
    ["background", "Background", used.background],
    ["text", "Text colour", used.text],
    ["accent", "Accent", used.accent],
    ["border", "Border", all.border ?? "#e3d8c6"],
  ] as const;
  const usual = kind === "page" ? "Karta's own" : kind === "panel" ? "As the page" : "As the panel";
  const fonts = [
    { value: "", label: usual },
    ...Object.entries(BUNDLED_FONTS).map(([value, { label }]) => ({ value, label })),
    ...(data?.fonts ?? []).flatMap(({ id, name, status, builtIn }) =>
      !builtIn && id && name && status === "ready"
        ? [{ value: `upload:${id}`, label: `${name} (uploaded)` }]
        : [],
    ),
  ];
  const font = (key: "font" | "headingFont", label: string) => {
    const value = look[key] ?? "";
    const known = fonts.some((item) => item.value === value);
    return (
      <SelectField
        label={label}
        value={value}
        options={known ? fonts : [...fonts, { value, label: "A font that is gone" }]}
        onValueChange={(next) => set({ [key]: next || undefined })}
      />
    );
  };
  const weak = contrast(used.text, used.background) < 4.5;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3">
        {colors.map(([key, label, value]) => (
          <div key={key} className="flex items-end gap-1">
            <ColorField
              className={`flex-1 ${look[key] === undefined ? "opacity-70" : ""}`}
              label={look[key] === undefined ? `${label} (${usual.toLowerCase()})` : label}
              value={value}
              onChange={(color) => set({ [key]: color })}
            />
            {look[key] !== undefined && (
              <IconButton
                label={`${label}: ${usual.toLowerCase()}`}
                onClick={() => set({ [key]: undefined })}
              >
                <LuRotateCcw className="size-4" aria-hidden />
              </IconButton>
            )}
          </div>
        ))}
      </div>
      {weak && (look.text || look.background) && (
        <p role="status" className="text-xs text-amber-900">
          The text is hard to read on this background: their contrast is{" "}
          {contrast(used.text, used.background).toFixed(1)}, and 4.5 is the least for most people.
        </p>
      )}
      {font("font", "Font")}
      {font("headingFont", "Font of headings")}
      <SelectField
        label="Shadow"
        value={look.shadow ?? ""}
        options={[
          { value: "", label: usual },
          { value: "none", label: "None" },
          { value: "s", label: "Small" },
          { value: "m", label: "Medium" },
          { value: "l", label: "Large" },
        ]}
        onValueChange={(shadow) =>
          set({ shadow: (shadow || undefined) as PageLook["shadow"] | undefined })
        }
      />
      <div className="grid grid-cols-2 gap-2">
        {NUMBERS.filter(([key]) => key !== "gap" || kind !== "block").map(
          ([key, label, min, max, step]) => (
            <Labelled key={key} label={label}>
              {(id) => (
                <NumberField
                  aria-labelledby={id}
                  value={look[key] ?? null}
                  placeholder="As usual"
                  min={min}
                  max={max}
                  step={step}
                  onValueChange={(value) =>
                    set({ [key]: value === null ? undefined : Math.round(value) })
                  }
                />
              )}
            </Labelled>
          ),
        )}
      </div>
    </div>
  );
}
