/**
 * The fields people define on uploaded layers: their types and names (D-178,
 * D-179). The worker checks the same rules again under the layer's lock
 * (`karta_worker/fields.py`); there the last word is said.
 */
import { ApiError } from "../errors.js";

export const FIELD_TYPES = ["text", "integer", "decimal", "boolean", "date", "datetime"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export interface NewField {
  name: string;
  type: FieldType;
}

/** Without the key and the geometry. */
export const MAX_FIELDS = 200;
/** PostgreSQL cuts a longer identifier short without an error. */
export const MAX_NAME_BYTES = 63;

/** The columns the worker makes besides the fields of an empty layer. */
export const OWN_COLUMNS: readonly string[] = ["karta_fid", "geom"];

// PostgreSQL has these on every table; the older style filters read $type and
// $id as the feature's own; __karta_ is for columns the tile queries add.
const RESERVED = new Set(["ctid", "xmin", "xmax", "cmin", "cmax", "tableoid", "$type", "$id"]);
const RESERVED_PREFIX = "__karta_";
// Control characters, halves of a surrogate pair, and { and }, which mark a field
// in a label's text.
const FORBIDDEN = /[\p{Cc}\p{Cs}{}]/u;

const invalidName = (message: string) => new ApiError(422, "invalid_field_name", message);

/** The name, trimmed; 422 invalid_field_name for one no field may have. */
export function checkedName(given: string): string {
  const name = given.trim();
  if (!name) throw invalidName("A field needs a name.");
  if (new TextEncoder().encode(name).length > MAX_NAME_BYTES) {
    throw invalidName(`A field's name can have at most ${MAX_NAME_BYTES} bytes.`);
  }
  if (FORBIDDEN.test(name)) {
    throw invalidName(`"${name}" has a character that a field's name can't have.`);
  }
  if (RESERVED.has(name) || name.startsWith(RESERVED_PREFIX)) {
    throw invalidName(`"${name}" is a reserved name. Choose another.`);
  }
  return name;
}

export const nameTaken = (message: string) => new ApiError(422, "field_name_taken", message);

/** 422 field_name_taken when one of the names is the same but for its case. */
export function refuseTaken(name: string, names: Iterable<string>): void {
  const lower = name.toLowerCase();
  for (const other of names) {
    if (other.toLowerCase() === lower) {
      throw nameTaken(`There is already a field "${other}".`);
    }
  }
}

export const tooManyFields = () =>
  new ApiError(422, "too_many_fields", `A layer can have at most ${MAX_FIELDS} fields.`);

/** The fields of a new layer, with their names trimmed. */
export function checkedFields(fields: readonly NewField[]): NewField[] {
  if (fields.length > MAX_FIELDS) throw tooManyFields();
  const taken = [...OWN_COLUMNS];
  return fields.map(({ name: given, type }) => {
    const name = checkedName(given);
    refuseTaken(name, taken);
    taken.push(name);
    return { name, type };
  });
}
