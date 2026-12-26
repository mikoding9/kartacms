/**
 * The settings of a remote layer (D-091): its options (`remote_sources.options`)
 * and its header and query rules (D-092, D-093), with the checks the API
 * applies before anything is stored or fetched.
 */
import { z } from "zod";
import type { RemoteRule } from "../db/schema.js";
import { isAllowedHeaderName, isAllowedHeaderValue } from "../net/safe-fetch.js";

export type RemoteProtocol = "xyz" | "wms" | "vector_xyz" | "tilejson" | "pmtiles";
export const REMOTE_PROTOCOLS: readonly RemoteProtocol[] = [
  "xyz",
  "wms",
  "vector_xyz",
  "tilejson",
  "pmtiles",
];

/** The highest zoom kartaCMS serves (as MAX_ZOOM in src/registry/layers.ts). */
const MAX_ZOOM = 24;
/** At most this many source layers: each gets three style layers, within the 200 a style allows. */
export const MAX_SOURCE_LAYERS = 50;
export const MAX_WMS_LAYERS = 50;
/** At most this many rules of each kind (header, query). */
export const MAX_RULES = 10;

const zoom = z.number().int().min(0).max(MAX_ZOOM);
const shortText = (max: number) => z.string().trim().min(1).max(max);

/** `remote_sources.options`, all optional (contract "Shared names"). */
export const RemoteOptions = z
  .strictObject({
    tileSize: z.union([z.literal(256), z.literal(512)]).optional(),
    minZoom: zoom.optional(),
    maxZoom: zoom.optional(),
    /** [west, south, east, north] in WGS84. */
    bounds: z
      .tuple([
        z.number().min(-180).max(180),
        z.number().min(-90).max(90),
        z.number().min(-180).max(180),
        z.number().min(-90).max(90),
      ])
      .optional(),
    attribution: z.string().max(1000).optional(),
    scheme: z.enum(["xyz", "tms"]).optional(),
    wmsVersion: z.enum(["1.3.0", "1.1.1"]).optional(),
    wmsLayers: z.array(shortText(200)).min(1).max(MAX_WMS_LAYERS).optional(),
    wmsStyles: z.array(z.string().trim().max(200)).max(MAX_WMS_LAYERS).optional(),
    wmsFormat: shortText(100).optional(),
    sourceLayers: z.array(shortText(200)).max(MAX_SOURCE_LAYERS).optional(),
    /** PMTiles only, set from the file's header. */
    tileType: z.enum(["mvt", "png", "jpeg", "webp"]).optional(),
    /** Kept only while the tiles are there and a rule uses the secret (D-223). */
    secretOrigin: z.string().max(300).optional().meta({
      description:
        "Another server that may get the secret, as `https://tiles.example.com`: needed when a TileJSON's tiles aren't on the server of its address.",
    }),
  })
  .refine((o) => o.minZoom === undefined || o.maxZoom === undefined || o.minZoom <= o.maxZoom, {
    message: "minZoom must not be above maxZoom",
  })
  .refine((o) => !o.bounds || o.bounds[1] <= o.bounds[3], {
    message: "bounds must be [west, south, east, north]",
  });
export type RemoteOptions = z.infer<typeof RemoteOptions>;

export const RemoteRuleSchema = z
  .strictObject({
    name: z.string().max(200),
    value: z.string().max(2000).optional(),
  })
  .transform(
    (r): RemoteRule =>
      r.value === undefined ? { name: r.name } : { name: r.name, value: r.value },
  );

/** Raster or vector, by protocol and what the source said (contract "Shared names"). */
export type RemoteKind = "raster" | "vector";

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused.
const CONTROL = /[\u0000-\u001f\u007f]/;

export const SECRET_PLACEHOLDER = "{secret}";

/** Problems with a set of rules, as plain sentences; empty when they are fine. */
export function ruleProblems(kind: "header" | "query", rules: readonly RemoteRule[]): string[] {
  const problems: string[] = [];
  const label = kind === "header" ? "Header rule" : "Query rule";
  if (rules.length > MAX_RULES) problems.push(`At most ${MAX_RULES} ${kind} rules.`);
  rules.forEach((rule, i) => {
    const at = `${label} ${i + 1}`;
    const name = rule.name.trim();
    if (name === "") problems.push(`${at}: the name is empty.`);
    if (name.includes(SECRET_PLACEHOLDER) || name.includes("{")) {
      problems.push(`${at}: ${SECRET_PLACEHOLDER} may be used only in values.`);
    }
    if (kind === "header") {
      // The guard's own checks (D-092): no framing, hop-by-hop or cookie headers.
      if (name !== "" && !isAllowedHeaderName(name)) {
        problems.push(`${at}: the header ${name.slice(0, 60)} cannot be set.`);
      }
      if (rule.value === undefined) problems.push(`${at}: a header rule needs a value.`);
      else if (!isAllowedHeaderValue(rule.value)) {
        problems.push(`${at}: the value has control characters.`);
      }
    } else if (CONTROL.test(name)) {
      problems.push(`${at}: the name has control characters.`);
    }
    if (rule.value !== undefined && CONTROL.test(rule.value)) {
      problems.push(`${at}: the value has control characters.`);
    }
  });
  return problems;
}

/** Whether any rule's value uses the secret. */
export function usesSecret(rules: readonly RemoteRule[]): boolean {
  return rules.some((r) => r.value?.includes(SECRET_PLACEHOLDER) === true);
}

/** Rules as stored: names trimmed. */
export function cleanRules(rules: readonly RemoteRule[]): RemoteRule[] {
  return rules.map((r) =>
    r.value === undefined ? { name: r.name.trim() } : { name: r.name.trim(), value: r.value },
  );
}

/**
 * Problems with an address: http(s), no user name or password. Placeholders
 * are allowed; they are masked before parsing.
 */
export function urlProblem(url: string): string | undefined {
  const masked = url.replace(/\{[^{}]*\}/g, "0");
  let parsed: URL;
  try {
    parsed = new URL(masked);
  } catch {
    return "The address is not a valid URL.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "The address must start with http:// or https://.";
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return "The address may not hold a user name or password; use a header rule with the proxy.";
  }
  if (url.includes(SECRET_PLACEHOLDER)) {
    return `${SECRET_PLACEHOLDER} may be used only in rule values (D-093).`;
  }
  return undefined;
}

/** A tile template needs {z}, {x} and {y} or {-y}. */
export function templateProblem(template: string): string | undefined {
  const ok =
    template.includes("{z}") &&
    template.includes("{x}") &&
    (template.includes("{y}") || template.includes("{-y}"));
  return ok ? undefined : "A tile URL template needs {z}, {x} and {y} (or {-y}).";
}
