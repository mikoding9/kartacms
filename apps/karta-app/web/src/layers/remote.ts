/**
 * Remote layers in the admin panel (D-091 to D-096): labels, the proxy's rule
 * rows, and reading the server's errors onto form fields. Pure helpers.
 */
import { ApiError } from "../api/client.ts";
import type { Layer, RemoteProtocol, RemoteRule, WmsLayer } from "../api/types.ts";

export const PROTOCOLS: { value: RemoteProtocol; label: string; help: string }[] = [
  { value: "xyz", label: "Raster tiles (XYZ)", help: "A URL template with {z}, {x} and {y}." },
  { value: "wms", label: "WMS", help: "A WMS service address; you pick its layers." },
  {
    value: "vector_xyz",
    label: "Vector tiles (URL template)",
    help: "Mapbox vector tiles at a URL template.",
  },
  { value: "tilejson", label: "TileJSON", help: "A TileJSON document describing tiles." },
  { value: "pmtiles", label: "PMTiles file", help: "A .pmtiles file at an http(s) address." },
];

export const protocolLabel = (protocol: RemoteProtocol | undefined) =>
  PROTOCOLS.find((item) => item.value === protocol)?.label ?? "Remote";

export const ADDRESS_HELP: Record<RemoteProtocol, { label: string; placeholder: string }> = {
  xyz: { label: "URL template", placeholder: "https://tiles.example.org/{z}/{x}/{y}.png" },
  wms: { label: "Service address", placeholder: "https://maps.example.org/wms" },
  vector_xyz: {
    label: "URL template",
    placeholder: "https://tiles.example.org/{z}/{x}/{y}.pbf",
  },
  tilejson: { label: "TileJSON address", placeholder: "https://tiles.example.org/tiles.json" },
  pmtiles: { label: "File address", placeholder: "https://data.example.org/map.pmtiles" },
};

export const isRemote = (layer: Pick<Layer, "sourceType">) => layer.sourceType === "remote";

/** One editable rule row. `remove` (query rules only) drops the parameter instead of setting it. */
export interface RuleRow {
  key: number;
  name: string;
  value: string;
  remove: boolean;
}

let nextKey = 1;
export const newRuleRow = (rule?: RemoteRule): RuleRow => ({
  key: nextKey++,
  name: rule?.name ?? "",
  value: rule?.value ?? "",
  remove: rule !== undefined && rule.value === undefined,
});

export const MAX_RULES = 10;

/** Rows as sent to the API; blank rows are left out. */
export function rulesFromRows(rows: RuleRow[]): RemoteRule[] {
  return rows
    .filter((row) => row.name.trim() !== "")
    .map((row) =>
      row.remove ? { name: row.name.trim() } : { name: row.name.trim(), value: row.value },
    );
}

/** A rule problem the panel can see before sending; the server checks again. */
export function ruleProblem(rows: RuleRow[], kind: "header" | "query"): string | null {
  const rules = rows.filter((row) => row.name.trim() !== "");
  if (rules.length > MAX_RULES) return `At most ${MAX_RULES} ${kind} rules.`;
  for (const row of rules) {
    if (kind === "header" && !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(row.name.trim()))
      return `“${row.name.trim()}” is not a valid header name.`;
    if (row.name.includes("{secret}")) return "Use {secret} in values only, not in names.";
  }
  return null;
}

/** The styles of a WMS layer as `{name, title}`. */
export function wmsStyles(layer: WmsLayer): { name: string; title: string }[] {
  return (layer.styles ?? []).map((style) =>
    typeof style === "string"
      ? { name: style, title: style }
      : { name: style.name, title: style.title || style.name },
  );
}

/** "a, b , c" → ["a", "b", "c"]. */
export const splitList = (text: string) =>
  text
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter((item) => item !== "");

/** A title from an address: the last path part without extension, else the host. */
export function titleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    // The URL parser escapes the template's braces.
    const parts = decodeURI(parsed.pathname)
      .split("/")
      .filter((part) => part !== "" && !part.includes("{"));
    const last = parts[parts.length - 1]?.replace(/\.[a-z0-9]+$/i, "");
    if (!last || /^(wms|ows|tiles?)$/i.test(last)) return parsed.hostname;
    const words = last.replace(/[_\-.]+/g, " ").trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : parsed.hostname;
  } catch {
    return "";
  }
}

/** The server of an address, as `https://tiles.example.com`; null when it can't be told. */
export function serverOf(url: string | undefined): string | null {
  return url !== undefined && URL.canParse(url) ? new URL(url).origin : null;
}

export type RemoteField =
  "title" | "url" | "options" | "proxy" | "headerRules" | "queryRules" | "secret";

const FIELDS = new Set<RemoteField>([
  "title",
  "url",
  "options",
  "proxy",
  "headerRules",
  "queryRules",
  "secret",
]);

/** The form field a server error belongs to, or null for the form as a whole. */
export function errorField(error: ApiError): RemoteField | null {
  const field = error.details.field;
  if (typeof field === "string" && FIELDS.has(field as RemoteField)) return field as RemoteField;
  switch (error.code) {
    case "invalid_title":
      return "title";
    case "probe_failed":
    case "secret_host_unconfirmed":
    case "secret_over_http":
    case "invalid_url":
    case "invalid_template":
      return "url";
    case "proxy_required":
    case "invalid_rules":
      return "proxy";
    case "secret_needed":
    case "secrets_key_missing":
    case "invalid_secret":
      return "secret";
    default:
      return null;
  }
}

export const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
