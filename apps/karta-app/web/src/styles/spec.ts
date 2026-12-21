/** Reading and comparing style documents in the editor. */
import type { StyleLayer, StyleSpec } from "../api/types.ts";

/** JSON with object keys sorted, so two specs compare equal whatever their key order (jsonb reorders). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      );
    }
    return item;
  });
}

export const prettyJson = (spec: StyleSpec) => JSON.stringify(spec, null, 2);

export type ParsedSpec = { ok: true; spec: StyleSpec } | { ok: false; error: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Parses the JSON editor's text and checks the outline the server needs:
 * `{ layers: [{ id, type, … }], metadata? }`, ids unique, no source. The full
 * MapLibre validation happens on save, on the server.
 */
export function parseSpec(text: string): ParsedSpec {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `Not valid JSON: ${(error as Error).message}` };
  }
  if (!isObject(value)) return { ok: false, error: "The style must be a JSON object." };
  if (!Array.isArray(value.layers))
    return { ok: false, error: "The style needs a “layers” array." };
  if (value.layers.length === 0) return { ok: false, error: "The style needs at least one layer." };
  if (value.metadata !== undefined && !isObject(value.metadata))
    return { ok: false, error: "“metadata” must be an object." };
  const ids = new Set<string>();
  for (const [index, layer] of value.layers.entries()) {
    if (!isObject(layer)) return { ok: false, error: `layers[${index}] must be an object.` };
    if (typeof layer.id !== "string" || layer.id === "")
      return { ok: false, error: `layers[${index}] needs an “id”.` };
    if (typeof layer.type !== "string")
      return { ok: false, error: `layers[${index}] needs a “type”.` };
    if ("source" in layer || "source-layer" in layer)
      return {
        ok: false,
        error: `layers[${index}]: leave out “source” and “source-layer”; kartaCMS adds them.`,
      };
    if (ids.has(layer.id))
      return { ok: false, error: `layers[${index}]: the id “${layer.id}” is used twice.` };
    ids.add(layer.id);
  }
  const extra = Object.keys(value).filter((key) => key !== "layers" && key !== "metadata");
  if (extra.length > 0)
    return {
      ok: false,
      error: `Only “layers” and “metadata” belong in a layer style, not ${extra.map((key) => `“${key}”`).join(", ")}.`,
    };
  const spec: StyleSpec = { layers: value.layers as StyleLayer[] };
  if (value.metadata !== undefined) spec.metadata = value.metadata as Record<string, unknown>;
  return { ok: true, spec };
}
