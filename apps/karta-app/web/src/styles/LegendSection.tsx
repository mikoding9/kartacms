/**
 * The style editors' Legend section (D-161): whether the style has a legend, its
 * title and a label per row, with the legend as readers will see it. The rows
 * come from the draft's style layers (D-160), so they follow every edit.
 */
import { useMemo, useState } from "react";
import type { StyleLayer } from "../api/types.ts";
import type { FieldView } from "../fields/format.ts";
import { deriveLegend } from "../legend/derive.ts";
import type { GetImage } from "../legend/icon.ts";
import { LegendView, Swatch } from "../legend/Legend.tsx";
import type { LegendRow, LegendSettings } from "../legend/types.ts";
import { Input, Switch, TextField } from "../ui/index.tsx";
import { changeLegend, type LegendChange } from "./legendSettings.ts";

/** The server's limits (D-161). */
const MAX_TEXT = 100;
const MAX_KEY = 300;

export function LegendSection({
  layers,
  settings,
  fields,
  valueStep,
  getImage,
  disabled,
  note,
  onChange,
}: {
  /** The draft's style layers; the last ones that parsed while the JSON is broken. */
  layers: readonly StyleLayer[];
  settings: LegendSettings | null;
  fields?: readonly FieldView[] | undefined;
  /** A data raster's encoding step, to tell classes from a ramp. */
  valueStep?: number | undefined;
  getImage: GetImage;
  disabled: boolean;
  /** Why it is disabled, when the reader can do something about it. */
  note?: string | undefined;
  onChange: (settings: LegendSettings | null) => void;
}) {
  // Without the style's own texts: which rows there are, and what they say by default.
  const plain = useMemo(
    () => deriveLegend({ layers, valueStep, ...(fields && { fields }) }),
    [layers, fields, valueStep],
  );
  const legend = deriveLegend({ layers, settings, valueStep, ...(fields && { fields }) });
  const hidden = settings?.hidden === true;

  // The rows that can be renamed: not a lone swatch, which the layer's title
  // names, nor one whose value is too long for the server to keep a label for.
  const rows = new Map<string, LegendRow>();
  for (const block of plain?.blocks ?? []) {
    if (block.kind !== "rows") continue;
    for (const row of block.rows) {
      if (row.key === "single" || row.defaultLabel === null) continue;
      // A graded size says its value; the server keeps no label for it.
      if (row.key.startsWith("size:")) continue;
      if (row.key.length <= MAX_KEY && !rows.has(row.key)) rows.set(row.key, row);
    }
  }
  const change = (next: LegendChange) => onChange(changeLegend(settings, next, [...rows.keys()]));

  return (
    <section
      aria-labelledby="style-legend-heading"
      className="min-w-0 space-y-4 rounded-lg border border-neutral-200 bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="style-legend-heading" className="text-sm font-semibold text-neutral-900">
          Legend
        </h3>
        {plain && (
          <Switch
            label="Show in the legend"
            checked={!hidden}
            disabled={disabled}
            onCheckedChange={(shown) => change({ hidden: !shown })}
          />
        )}
      </div>
      {note && <p className="text-xs text-neutral-500">{note}</p>}
      {!plain ? (
        <p className="text-sm text-neutral-600">Nothing in this style needs a legend.</p>
      ) : hidden ? (
        <p className="text-sm text-neutral-600">
          Maps show this layer without a legend. Its title and labels are kept.
        </p>
      ) : (
        <>
          {legend && (
            <section
              aria-label="Legend preview"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a long legend is scrolled with the arrow keys.
              tabIndex={0}
              className="max-h-80 focus-visible:outline-2 focus-visible:outline-primary-600 overflow-y-auto rounded-md border border-neutral-200 bg-neutral-50 p-3"
            >
              <LegendView legend={legend} getImage={getImage} />
            </section>
          )}
          <DraftText value={settings?.title ?? ""} onChange={(title) => change({ title })}>
            {(input) => (
              <TextField
                label="Title"
                placeholder={plain.blocks[0]?.heading ?? undefined}
                maxLength={MAX_TEXT}
                disabled={disabled}
                {...input}
              />
            )}
          </DraftText>
          {rows.size > 0 && (
            <div className="space-y-2">
              <p className="text-sm font-medium text-neutral-800">Labels</p>
              <ul aria-label="Legend labels" className="max-h-96 space-y-2 overflow-y-auto p-0.5">
                {[...rows].map(([key, row]) => (
                  <li key={key} className="flex items-center gap-2">
                    <Swatch symbols={row.symbols} getImage={getImage} />
                    <DraftText
                      value={settings?.labels?.[key] ?? ""}
                      onChange={(text) => change({ label: { key, text } })}
                    >
                      {(input) => (
                        <Input
                          aria-label={`Label for ${row.defaultLabel}`}
                          placeholder={row.defaultLabel ?? undefined}
                          maxLength={MAX_TEXT}
                          disabled={disabled}
                          className="min-w-0 flex-1"
                          {...input}
                        />
                      )}
                    </DraftText>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-neutral-500">
                Leave a label empty to use the text shown in grey.
              </p>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * A text the draft holds trimmed: spaces at its ends stay while typing (else a
 * space between two words could never be typed) and go on leaving the field.
 */
function DraftText({
  value,
  onChange,
  children,
}: {
  value: string;
  onChange: (value: string) => void;
  children: (input: {
    value: string;
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
    onBlur: () => void;
  }) => React.ReactNode;
}) {
  const [typed, setTyped] = useState(value);
  return children({
    value: typed.trim() === value ? typed : value,
    onChange: (event) => {
      setTyped(event.target.value);
      onChange(event.target.value);
    },
    onBlur: () => setTyped(value),
  });
}
