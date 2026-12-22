/**
 * What a CSV upload needs (D-119): a hint about its columns and the coordinate
 * system of its x/y values. Empty means longitude and latitude (EPSG:4326).
 * Used by the upload panel and the Replace data dialog. The SRID is a code, not
 * a quantity, so it is a text field (no steppers); parseSrid checks it.
 */
import { TextField } from "../ui/index.tsx";

export const CSV_HINT = "A CSV needs a lat and lon column (or x and y), or a WKT column.";

export const SRID_INVALID = "Enter an SRID from 1 to 999999, e.g. 3857.";

/** The SRID typed: undefined when empty, null when it is not a valid one. */
export function parseSrid(text: string): number | undefined | null {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (!/^\d+$/.test(trimmed)) return null;
  const srid = Number(trimmed);
  return srid >= 1 && srid <= 999999 ? srid : null;
}

export function CsvOptions({
  value,
  onChange,
  error,
}: {
  value: string;
  onChange: (value: string) => void;
  error: string | null;
}) {
  return (
    <div className="space-y-3">
      <p className="rounded-md bg-neutral-50 p-2 text-sm text-neutral-700">{CSV_HINT}</p>
      <TextField
        label="Coordinate system"
        description="Leave empty for longitude and latitude."
        placeholder="WGS84 (EPSG:4326)"
        inputMode="numeric"
        spellCheck={false}
        value={value}
        error={error ?? undefined}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}
