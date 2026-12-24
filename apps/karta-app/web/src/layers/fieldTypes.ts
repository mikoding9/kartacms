/** The types and names a field of an uploaded layer can have (D-178), for its forms. */
import type { FieldType, Layer } from "../api/types.ts";

export const FIELD_TYPE_OPTIONS: { value: FieldType; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "integer", label: "Whole number" },
  { value: "decimal", label: "Decimal number" },
  { value: "boolean", label: "Yes or no" },
  { value: "date", label: "Date" },
  { value: "datetime", label: "Date and time" },
];

export const MAX_FIELDS = 200;
/** PostgreSQL's limit, in bytes: fewer characters where they are not ASCII. */
const MAX_NAME_BYTES = 63;

/** Every name in the layer's table, the key's and the geometry's included. */
export function takenNames(
  layer: Pick<Layer, "attributes" | "geometryColumn" | "primaryKey">,
): string[] {
  return [
    ...layer.attributes.map((attribute) => attribute.name),
    ...(layer.geometryColumn ? [layer.geometryColumn] : []),
    ...(layer.primaryKey ? [layer.primaryKey] : []),
  ];
}

/** PostgreSQL's own columns, and names that mean something else in a style or a query. */
const RESERVED = new Set(["ctid", "xmin", "xmax", "cmin", "cmax", "tableoid", "$type", "$id"]);

/** The key and the geometry of every table the worker makes. */
export const OWN_COLUMNS = ["karta_fid", "geom"];

/** What is wrong with a field's name, or undefined. The server checks it again. */
export function fieldNameProblem(name: string, taken: readonly string[]): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a name.";
  if (new TextEncoder().encode(trimmed).length > MAX_NAME_BYTES) {
    return "This name is too long. Use at most 63 letters, or fewer with accents or other scripts.";
  }
  // Control characters too, as on the server.
  if (/[\p{Cc}\p{Cs}{}]/u.test(trimmed)) return "A name can't hold { or }, tabs or line breaks.";
  const lower = trimmed.toLowerCase();
  if (RESERVED.has(trimmed) || trimmed.startsWith("__karta_")) {
    return `“${trimmed}” is a reserved name. Choose another one.`;
  }
  const same = taken.find((other) => other.toLowerCase() === lower);
  return same === undefined ? undefined : `There is already a column called “${same}”.`;
}
