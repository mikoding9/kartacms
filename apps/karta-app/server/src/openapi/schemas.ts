/**
 * Shared pieces of the /api and /pub documents (D-109): the registry of named
 * schemas (components.schemas), the error body, and the security schemes.
 */
import { z } from "zod";

/**
 * zod's global registry: `.meta({ description })` on any field lands in the
 * documents, and a schema given an `id` (through `named`) becomes
 * `components.schemas.<id>`, referenced wherever it appears.
 */
export const components = z.globalRegistry;

/**
 * A named component: use the returned schema, not the one passed in (`.meta`
 * returns a copy). Name response objects that appear in more than one place
 * (Layer, Map, Job, …); ids are unique across both documents.
 */
export function named<T extends z.ZodType>(id: string, description: string, schema: T): T {
  return schema.meta({ id, description }) as T;
}

/** A timestamp as the API writes it: ISO 8601 in UTC, e.g. "2026-12-21T10:00:00.000Z". */
export const Timestamp = z.iso.datetime();

/** A UUID. */
export const Uuid = z.uuid();

/** A person in an answer (`PersonRef`, D-220). */
export const Person = named(
  "Person",
  "Someone who did something. `name` is null when the caller may not see it. Null instead of the object: the system did it, or the person was deleted since.",
  z.strictObject({ id: Uuid, name: z.string().nullable() }),
);

/**
 * A reference to a layer where the whole layer is not needed (D-111): an upload's
 * layers, a job's. Here, since the routes of layers and of jobs need each other's schemas.
 */
export const LayerRefSchema = named(
  "LayerRef",
  "A reference to a layer: its id, slug and title. `GET /api/layers/{id}` has the rest.",
  z.strictObject({ id: Uuid, slug: z.string(), title: z.string() }),
);

/** Every 4xx and 5xx answer of /api and /pub: a code, a message, sometimes details (D-111). */
export const ErrorBody = named(
  "Error",
  "An error. `error` is a stable code to branch on; `message` is for people and may change. Some errors add fields, such as the layers or teams concerned.",
  z
    .object({
      error: z.string().meta({ description: "A stable code, e.g. `layer_not_found`." }),
      message: z.string().meta({ description: "A plain sentence for people." }),
    })
    .catchall(z.unknown()),
);

/** The security schemes of both documents (D-108). */
export const SECURITY_SCHEMES = {
  sessionCookie: {
    type: "apiKey",
    in: "cookie",
    name: "better-auth.session_token",
    description:
      "The session of a signed-in user, set by `POST /api/auth/sign-in/email`. Over HTTPS the cookie is named `__Host-karta.session_token` and is bound to the exact host (D-257); over plain HTTP it keeps the name given here. A client should keep the cookies it is sent, not build the name. In the browser it is sent by itself. Changes from another origin are refused.",
  },
  tileToken: {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
    description:
      "A short-lived tile token from `POST /api/tile-tokens`, exchanged for a session or an API key (`Authorization: Bearer karta_…`). Public layers and maps need none.",
  },
  tileTokenQuery: {
    type: "apiKey",
    in: "query",
    name: "token",
    description: "The tile token as `?token=`, for clients that cannot send headers.",
  },
  apiKeyBearer: {
    type: "http",
    scheme: "bearer",
    bearerFormat: "karta_…",
    description:
      "A personal API key as `Authorization: Bearer karta_…` (D-172). It acts as its user, as they are at the moment of the request, within its `access`: a read key reads, a write key also changes. Each operation says which key it takes; one that doesn't list this scheme takes none. The key alone counts: a session cookie sent with it is ignored. A map key only works on `POST /api/tile-tokens`.",
  },
  apiKeyQuery: {
    type: "apiKey",
    in: "query",
    name: "api_key",
    description:
      "An API key as `?api_key=karta_…`, for clients that can set neither headers nor a token, such as QGIS. Prefer exchanging the key for a tile token.",
  },
} as const;
