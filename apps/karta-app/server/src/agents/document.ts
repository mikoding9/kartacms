/**
 * The short description of the API for AI agents (D-244): the calls that make a map and
 * nothing else, from the same route descriptions as the full documents. Small enough for
 * an agent to read whole: the full one is over a megabyte.
 */
import { APP_NAME } from "../brand.js";
import { buildDocument } from "../openapi/document.js";
import { API_GROUP, PUB_GROUP } from "../openapi/groups.js";
import { VERSION } from "../version.js";

type Json = Record<string, unknown>;

/** By operationId. All are stable (D-220) and take an API key; the test checks both. */
export const AGENT_OPERATIONS: ReadonlySet<string> = new Set([
  "getMe",
  "listLayers",
  "getLayer",
  "listLayerItems",
  "countLayerItems",
  "listStyles",
  "createStyle",
  "updateStyle",
  "listBasemaps",
  "listFonts",
  "listMaps",
  "createMap",
  "getMap",
  "saveMap",
  "deleteMap",
  "addMapImage",
  "setMapThumbnail",
  "getMapBlockData",
]);

const DESCRIPTION = [
  `The calls that make a map in ${APP_NAME}, for AI agents and small scripts. Read \`/api/agents/guide.md\` first: it says how they fit together.`,
  "",
  "- Send the API key as `Authorization: Bearer karta_…`. Never put it in an address.",
  "- Errors are JSON: `{error, message}`. `message` says what to change. Any call can also answer 401 (the key is wrong or has ended), 413 (too large), 500 or 503 (try again later).",
  "- A field that isn't in the schema of what you send is refused, or ignored where the description says so.",
  "- All of these calls are stable: from version 1.0.0 on they keep working until the next major version.",
  "- Everything else the server can do is in `/api/openapi.json`. What is marked experimental there may change in any version.",
].join("\n");

const cache = new Map<string, Json>();

/** The document for this deployment's public URL, built once. */
export function agentDocument(publicAppUrl: string): Json {
  let doc = cache.get(publicAppUrl);
  if (!doc) {
    doc = build(publicAppUrl);
    cache.set(publicAppUrl, doc);
  }
  return doc;
}

function build(publicAppUrl: string): Json {
  const parts = [API_GROUP, PUB_GROUP].map((group) => {
    const routes = group.routes.filter((r) => AGENT_OPERATIONS.has(r.operationId));
    const { paths, components } = buildDocument(
      { ...group, routes },
      { version: VERSION, publicAppUrl: "" },
    ) as { paths: Record<string, Json>; components: { schemas: Json; securitySchemes: Json } };
    const full = Object.entries(paths).map(([path, operations]) => [
      `${group.prefix}${path}`,
      Object.fromEntries(
        Object.entries(operations).map(([method, operation]) => [method, brief(operation as Json)]),
      ),
    ]);
    return { paths: Object.fromEntries(full), ...components };
  });
  const found = {
    paths: Object.assign({}, ...parts.map((part) => part.paths)),
    schemas: Object.assign({}, ...parts.map((part) => part.schemas)),
    key: parts[0]?.securitySchemes.apiKeyBearer,
  };
  const { key, ...plain } = JSON.parse(JSON.stringify(found, withoutNoise)) as typeof found;
  const shared = withSharedParts(plain);
  return {
    openapi: "3.1.0",
    info: { title: `${APP_NAME}: making maps`, version: VERSION, description: DESCRIPTION },
    servers: [{ url: publicAppUrl.replace(/\/+$/, "") }],
    security: [{ apiKeyBearer: [] }],
    paths: shared.paths,
    components: {
      schemas: shared.schemas,
      securitySchemes: { apiKeyBearer: key },
    },
  };
}

/** The key is the one way in, and any call can fail in these ways: said once, for all. */
const SAID_ONCE = new Set(["401", "413", "500", "503"]);
const brief = ({ security: _, responses, ...operation }: Json): Json => ({
  ...operation,
  responses: Object.fromEntries(
    Object.entries(responses as Record<string, Json>)
      .filter(([status]) => !SAID_ONCE.has(status))
      .map(([status, answer]) => [
        status,
        Number(status) < 400 ? answer : { description: answer.description },
      ]),
  ),
});

/** Shorter than this, a reference saves nothing worth a jump. */
const WORTH_SHARING = 200;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isSchema = (node: Json) =>
  typeof node.type === "string" || Array.isArray(node.anyOf) || Array.isArray(node.oneOf);

/**
 * What says nothing to a reader of this document alone: the numbers of our decisions, that
 * an operation is stable (all are), and that a whole number is no larger than JavaScript's.
 * What is sent and what is answered also differ only in refusing unknown fields, so with
 * that said in the description, one schema serves both.
 */
function withoutNoise(key: string, value: unknown): unknown {
  if (key === "additionalProperties" && value === false) return undefined;
  if (key === "x-stability-level" || Math.abs(value as number) === Number.MAX_SAFE_INTEGER) {
    return undefined;
  }
  if (key !== "description" || typeof value !== "string") return value;
  return value
    .replace(/ \(D-\d+(?:(?:,| to| and) D-\d+)*\)|, D-\d+(?=\))/g, "")
    .replace(/\*\*Stable:\*\* [^\n]*/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Names each schema that is there more than once and refers to it: a map's design has the
 * same settings in every block, and is sent as it is answered.
 */
function withSharedParts(plain: { paths: Json; schemas: Json }): { paths: Json; schemas: Json } {
  const seen = new Map<string, { name: string; times: number }>();
  const count = (node: unknown, name: string): void => {
    if (Array.isArray(node)) for (const item of node) count(item, name);
    if (!isObject(node)) return;
    if (isSchema(node)) {
      const text = JSON.stringify(node);
      const known = seen.get(text);
      // What is inside goes with it, and needs no name of its own for being there twice.
      if (known) {
        known.times++;
        return;
      }
      if (text.length >= WORTH_SHARING) seen.set(text, { name, times: 1 });
    }
    for (const [key, value] of Object.entries(node)) {
      count(
        value,
        /^(items|schema|anyOf|oneOf|properties|application\/json)$/.test(key) ? name : key,
      );
    }
  };
  count(plain, "Part");

  const schemas: Json = {};
  const refs = new Map<string, string>();
  for (const [text, { name, times }] of seen) {
    if (times < 2) continue;
    const base = `${name.charAt(0).toUpperCase()}${name.slice(1).replace(/\W/g, "")}`;
    let id = base;
    for (let n = 2; id in schemas || id in plain.schemas; n++) id = `${base}${n}`;
    schemas[id] = JSON.parse(text);
    refs.set(text, `#/components/schemas/${id}`);
  }
  /** `itself`: the named schema, which may hold others but doesn't become a reference. */
  const refer = (node: unknown, itself = false): unknown => {
    if (Array.isArray(node)) return node.map((item) => refer(item));
    if (!isObject(node)) return node;
    const ref = !itself && isSchema(node) ? refs.get(JSON.stringify(node)) : undefined;
    if (ref) return { $ref: ref };
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, refer(value)]));
  };
  const named = Object.entries({ ...plain.schemas, ...schemas });
  return {
    paths: refer(plain.paths) as Json,
    schemas: Object.fromEntries(
      named
        .map(([name, schema]) => [name, refer(schema, true)] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}
