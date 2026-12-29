/**
 * Builds the OpenAPI 3.1 document of a route group from its descriptions
 * (D-108, D-109). JSON Schema comes from zod 4; schemas registered in
 * `components` are hoisted into components.schemas and referenced.
 */
import { z } from "zod";
import { requirementFor } from "../auth/requirements.js";
import type { KeyAccess } from "../keys/use.js";
import { components, ErrorBody, SECURITY_SCHEMES } from "./schemas.js";
import type { DocGroup, ErrorDoc, ResponseDoc, RouteAuth, RouteDoc } from "./types.js";

export interface DocumentOptions {
  /** The release version (D-110). */
  version: string;
  /** The public app URL (rule 10); the group's prefix is added. */
  publicAppUrl: string;
}

type Json = Record<string, unknown>;

/** Hono's `:name` to OpenAPI's `{name}`. */
export const openApiPath = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

/** The `:name` parameters of a Hono path. */
export const pathParams = (path: string) =>
  [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]);

/** Formats whose zod pattern only repeats the format, at great length. */
const PATTERNED_FORMATS = new Set(["date-time", "date", "time", "uuid", "email"]);

/**
 * Strips what only adds noise in a reference: `$schema`, `$id`, zod's long
 * patterns for well-known formats. In a response (`output`), an object never
 * says `additionalProperties: false`: adding a field is not a breaking change.
 */
function tidy(node: unknown, io: "input" | "output"): unknown {
  if (Array.isArray(node)) return node.map((n) => tidy(n, io));
  if (node === null || typeof node !== "object") return node;
  const out: Json = {};
  const self = node as Json;
  for (const [key, value] of Object.entries(self)) {
    if (key === "$schema" || key === "$id") continue;
    if (key === "pattern" && PATTERNED_FORMATS.has(self.format as string)) continue;
    if (key === "additionalProperties" && value === false && io === "output") continue;
    if (key === "$ref" && typeof value === "string") {
      out[key] = value.replace(/^#\/\$defs\//, "#/components/schemas/");
      continue;
    }
    out[key] = tidy(value, io);
  }
  return out;
}

class SchemaWriter {
  readonly schemas: Json = {};

  /** The JSON Schema of `schema`, with named parts moved to components. */
  write(schema: z.ZodType, io: "input" | "output"): Json {
    const raw = z.toJSONSchema(schema, {
      metadata: components,
      target: "draft-2020-12",
      unrepresentable: "any",
      io,
      // A named schema at the top is itself a reference.
      cycles: "ref",
      reused: "inline",
    }) as Json;
    const defs = (raw.$defs ?? {}) as Json;
    delete raw.$defs;
    for (const [id, def] of Object.entries(defs)) this.hoist(id, tidy(def, io) as Json);
    // A named schema at the top comes back as a $ref to its own $defs entry.
    const id = components.get(schema)?.id;
    if (typeof id === "string" && raw.$ref === undefined) {
      this.hoist(id, tidy(raw, io) as Json);
      return { $ref: `#/components/schemas/${id}` };
    }
    return tidy(raw, io) as Json;
  }

  private hoist(id: string, def: Json) {
    const existing = this.schemas[id];
    if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(def)) {
      // The input and output shapes of one schema can differ (defaults,
      // transforms); the first one written wins, and a test reports clashes.
      clashes.add(id);
      return;
    }
    this.schemas[id] = def;
  }
}

/** Named schemas written twice with different shapes; the tests expect none. */
export const clashes = new Set<string>();

const AUTH_SECURITY: Record<RouteAuth, Json[]> = {
  public: [],
  user: [{ sessionCookie: [] }],
  publisher: [{ sessionCookie: [] }],
  manage: [{ sessionCookie: [] }],
  admin: [{ sessionCookie: [] }],
  tile: [{}, { tileToken: [] }, { tileTokenQuery: [] }, { apiKeyQuery: [] }],
};

/**
 * Which API key an /api route takes (D-172), from the guard's own table; null
 * for none. Undefined where a session means nothing: public routes, /pub.
 */
function keyOf(route: RouteDoc): KeyAccess | null | undefined {
  if (route.auth === "public" || route.auth === "tile") return undefined;
  const path = `/api${route.path.replace(/:([A-Za-z0-9_]+)/g, "x")}`;
  return requirementFor(route.method.toUpperCase(), path)?.key ?? null;
}

const KEY_NOTES = {
  read: "**API key:** any personal key.",
  write: "**API key:** a key with write access.",
  none: "**API key:** none; sign in.",
} as const;

const STABILITY_NOTES = {
  stable: "**Stable:** part of the API promise.",
  experimental:
    "**Experimental:** new, for you to try. It may change in any version, so don't build on it yet.",
  internal: "**Internal:** used by the admin panel; may change without notice.",
} as const;

const securityOf = (route: RouteDoc): Json[] => [
  ...AUTH_SECURITY[route.auth],
  ...(keyOf(route) ? [{ apiKeyBearer: [] }] : []),
];

/** The errors every route of this auth can answer, besides its own. */
function commonErrors(route: RouteDoc): ErrorDoc[] {
  const errors: ErrorDoc[] = [];
  // /pub handlers read their query leniently and never answer invalid_query.
  if (route.body || (route.query && route.auth !== "tile" && !route.lenientQuery)) {
    errors.push({
      status: 400,
      code: route.body ? "invalid_body" : "invalid_query",
      when: "The request does not match the schema; `message` says what is wrong.",
    });
  }
  if (route.body) {
    errors.push({ status: 413, code: "body_too_large", when: "The body is too large." });
  }
  errors.push({
    status: 500,
    code: "internal_error",
    when: "Something went wrong on the server; its log says what.",
  });
  if (route.auth !== "public" && route.auth !== "tile") {
    errors.push({ status: 401, code: "unauthenticated", when: "No valid session." });
    if (route.method !== "get") {
      errors.push({
        status: 403,
        code: "cross_origin_request_refused",
        when: "A change sent from another origin.",
      });
    }
    // `403 password_change_required` (D-259) is said once, in the document's description.
  }
  const key = keyOf(route);
  if (key) {
    errors.push({
      status: 401,
      code: "invalid_api_key",
      when: "The API key is unknown, revoked or expired, or its user is disabled or gone.",
    });
  }
  if (key === "write") {
    errors.push({ status: 403, code: "key_read_only", when: "The API key only reads." });
  }
  if (key === null || route.keyRefused) {
    errors.push({
      status: 403,
      code: "key_not_allowed",
      when: route.keyRefused ?? "Sent with an API key.",
    });
  }
  if (route.auth === "admin") {
    errors.push({ status: 403, code: "admin_required", when: "The user is not an admin." });
  }
  if (route.auth === "publisher") {
    errors.push({
      status: 403,
      code: "ability_required",
      when: "The user's role does not let them publish: only publishers and admins can.",
    });
  }
  if (route.auth === "manage") {
    errors.push(
      {
        status: 403,
        code: "manage_required",
        when: "The user reads the layer, but is not a publisher in a team that manages it, nor an admin.",
      },
      { status: 404, code: "layer_not_found", when: "No such layer, or one the user cannot read." },
    );
  }
  if (route.auth === "tile") {
    errors.push({
      status: 401,
      code: "invalid_token",
      when: "A token or key was sent and is not valid; send none for public data.",
    });
  }
  return errors;
}

function responseObject(doc: ResponseDoc, writer: SchemaWriter): Json {
  const out: Json = { description: doc.description };
  if (doc.schema) {
    out.content = { "application/json": { schema: writer.write(doc.schema, "output") } };
  } else if (doc.contentType) {
    out.content = { [doc.contentType]: { schema: { type: "string", format: "binary" } } };
  }
  if (doc.headers) {
    out.headers = Object.fromEntries(
      Object.entries(doc.headers).map(([name, description]) => [
        name,
        { description, schema: { type: "string" } },
      ]),
    );
  }
  return out;
}

function operation(route: RouteDoc, writer: SchemaWriter): Json {
  const parameters: Json[] = [];
  for (const name of pathParams(route.path)) {
    parameters.push({
      name,
      in: "path",
      required: true,
      description: route.params?.[name ?? ""] ?? "",
      schema: { type: "string" },
    });
  }
  if (route.query) {
    const query = writer.write(route.query, "input");
    const properties = (query.properties ?? {}) as Record<string, Json>;
    const required = new Set((query.required ?? []) as string[]);
    for (const [name, schema] of Object.entries(properties)) {
      const { description, ...rest } = schema;
      parameters.push({
        name,
        in: "query",
        required: required.has(name),
        ...(typeof description === "string" ? { description } : {}),
        schema: rest,
      });
    }
  }

  const op: Json = {
    operationId: route.operationId,
    tags: [route.tag],
    summary: route.summary,
  };
  const notes: string[] = [];
  if (route.description) notes.push(route.description);
  notes.push(STABILITY_NOTES[route.stability]);
  if (route.auth === "admin") notes.push("Admins only.");
  if (route.auth === "publisher") notes.push("Publishers and admins only.");
  if (route.auth === "manage")
    notes.push("For admins, and publishers in a team that manages the layer (D-169).");
  const key = keyOf(route);
  if (key !== undefined) notes.push(KEY_NOTES[key ?? "none"]);
  if (notes.length > 0) op.description = notes.join("\n\n");
  op["x-stability-level"] = route.stability;
  if (parameters.length > 0) op.parameters = parameters;

  if (route.body) {
    const media: Json = { schema: writer.write(route.body, "input") };
    if (route.bodyExamples) {
      media.examples = Object.fromEntries(
        Object.entries(route.bodyExamples).map(([name, value]) => [name, { value }]),
      );
    }
    op.requestBody = { required: !route.bodyOptional, content: { "application/json": media } };
  } else if (route.rawBody) {
    op.requestBody = {
      required: true,
      description: route.rawBody.description,
      content: { [route.rawBody.contentType]: { schema: { type: "string", format: "binary" } } },
    };
  }

  const responses: Json = {};
  for (const [status, doc] of Object.entries(route.responses)) {
    if (doc) responses[status] = responseObject(doc, writer);
  }
  // Errors grouped by status, each code listed in the description.
  const byStatus = new Map<number, ErrorDoc[]>();
  const own = route.errorBody === undefined ? commonErrors(route) : [];
  for (const error of [...own, ...(route.errors ?? [])]) {
    const list = byStatus.get(error.status) ?? [];
    const same = list.findIndex((e) => e.code === error.code);
    // A route's own note on a common code is added to it, not listed twice.
    if (same >= 0) {
      const first = list[same] as ErrorDoc;
      list[same] = { ...first, when: `${first.when} ${error.when}` };
    } else list.push(error);
    byStatus.set(error.status, list);
  }
  for (const [status, errors] of [...byStatus].sort(([a], [b]) => a - b)) {
    responses[String(status)] = {
      description: errors.map((e) => `\`${e.code}\`: ${e.when}`).join("\n\n"),
      content: {
        "application/json": { schema: writer.write(route.errorBody ?? ErrorBody, "output") },
      },
    };
  }
  op.responses = responses;
  op.security = securityOf(route);
  return op;
}

/** The OpenAPI 3.1 document of a group. */
export function buildDocument(group: DocGroup, options: DocumentOptions): Json {
  const writer = new SchemaWriter();
  const paths: Record<string, Json> = {};
  for (const route of group.routes) {
    const path = openApiPath(route.path);
    paths[path] ??= {};
    (paths[path] as Json)[route.method] = operation(route, writer);
  }
  const usedSchemes = new Set(
    group.routes.flatMap((r) => securityOf(r).flatMap((s) => Object.keys(s))),
  );
  return {
    openapi: "3.1.0",
    info: {
      title: group.title,
      version: options.version,
      description: group.description,
      license: { name: "AGPL-3.0-only", identifier: "AGPL-3.0-only" },
    },
    servers: [{ url: `${options.publicAppUrl.replace(/\/+$/, "")}${group.prefix}` }],
    tags: group.tags,
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
    components: {
      schemas: Object.fromEntries(
        Object.entries(writer.schemas).sort(([a], [b]) => a.localeCompare(b)),
      ),
      securitySchemes: Object.fromEntries(
        Object.entries(SECURITY_SCHEMES).filter(([name]) => usedSchemes.has(name)),
      ),
    },
  };
}
