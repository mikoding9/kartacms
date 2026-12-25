import { MapDesignSchema } from "@karta/job-types/map-design";
import type { RowRule } from "@karta/job-types/row-rule";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import type { CatalogSnapshot } from "../catalog/cache.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import type { DraftEvent, DraftEventSource } from "../maps/draft-events.js";
import { drawnDraft, type MapDraftDoc, type MapDraftService } from "../maps/drafts.js";
import { mapActor, type UnreadableLayers } from "../maps/readable.js";
import { Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { basemapOf, type MapStyles } from "../styles/map-style.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";
import { MapView, ReplaceBody } from "./maps.js";

/**
 * As a save takes the map (`ReplaceBody`), but texts may still be empty or too
 * long: a draft is kept while its author is typing.
 */
const text = z.string().max(20_000);
const DraftDoc = z.strictObject({
  slug: text,
  title: text,
  description: text.nullable(),
  keywords: z.array(text).max(200),
  basemapId: ReplaceBody.shape.basemapId,
  noBasemap: ReplaceBody.shape.noBasemap,
  view: ReplaceBody.shape.view,
  layers: ReplaceBody.shape.layers,
  // Its addresses may still be half typed: the save checks them.
  design: MapDesignSchema.nullable().optional(),
  groups: z
    .array(z.strictObject({ id: z.uuid().toLowerCase(), title: text, folded: z.boolean() }))
    .max(200),
});

const DraftBody = z.strictObject({
  version: z.number().int().min(1).nullable().meta({
    description: "The version this one follows; null when there was no draft yet.",
  }),
  baseRevision: z.number().int().min(1).meta({
    description: "The map's `revision` that the changes started from.",
  }),
  doc: DraftDoc.nullable().meta({
    description: "The map as the editor has it; null when nothing is unsaved any more.",
  }),
});

const CameraBody = z.strictObject({ view: MapView });

export interface MapDraftRouteDeps {
  drafts?: MapDraftService | undefined;
  events?: DraftEventSource | undefined;
  mapStyles?: MapStyles | undefined;
  catalog?: { current(): Promise<CatalogSnapshot> } | undefined;
  unreadable: UnreadableLayers;
  /** The person as they are now, or null once they may not be here (as for `/events`). */
  personNow?: ((headers: Headers) => Promise<CurrentUser | null>) | undefined;
  now?: (() => Date) | undefined;
  pingMs?: number | undefined;
  maxDurationMs?: number | undefined;
}

/** Drafts of maps and what their preview reads (D-207), under /api. */
export function mapDraftRoutes(deps: MapDraftRouteDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const now = deps.now ?? (() => new Date());
  const pingMs = deps.pingMs ?? 25_000;
  const maxDurationMs = deps.maxDurationMs ?? 15 * 60_000;
  const actorOf = (user: CurrentUser) => mapActor(user, deps.unreadable);
  const drafts = () => {
    if (!deps.drafts) throw new ApiError(503, "drafts_unavailable", "Drafts are not available.");
    return deps.drafts;
  };

  routes.use(
    "/maps/:id/draft",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json(errorJson("body_too_large", "The map is larger than 1 MB."), 413),
    }),
  );

  routes.get("/maps/:id/draft", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ draft: await drafts().mine(c.req.param("id"), actorOf(c.var.user)) });
  });

  routes.put("/maps/:id/draft", async (c) => {
    const body = DraftBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(errorJson("invalid_body", z.prettifyError(body.error)), 400);
    const { doc, ...rest } = body.data;
    const { id, version, updatedAt } = await drafts().put(
      c.req.param("id"),
      {
        ...rest,
        doc: doc && {
          ...doc,
          layers: doc.layers.map((l) => ({ ...l, filter: l.filter as RowRule | null | undefined })),
        },
      },
      actorOf(c.var.user),
    );
    return c.json({ id, version, updatedAt });
  });

  /** The visitor's page of the draft: tiles and layers with the reader's own rights. */
  routes.get("/map-drafts/:id/style.json", async (c) => {
    const user = c.var.user;
    const draft = await drafts().get(c.req.param("id"), actorOf(user));
    const { catalog, mapStyles } = deps;
    const snapshot = await catalog?.current();
    const saved = snapshot?.mapsById.get(draft.mapId);
    if (!snapshot || !saved || !mapStyles) {
      throw new ApiError(503, "drafts_unavailable", "The preview is not ready yet; try again.");
    }
    const who: TileCaller = {
      kind: "token",
      claims: { sub: user.id, teams: user.teams.map((t) => t.id), admin: user.isAdmin },
      expiresAt: new Date(now().getTime() + 60_000),
    };
    const map = draft.doc ? drawnDraft(draft.doc as MapDraftDoc, saved, snapshot) : saved;
    // What the visitor chose in the page's basemap switch (D-203).
    const chosen = c.req.query("basemap");
    const { style, layers } = await mapStyles.map({
      who,
      map,
      saved,
      snapshot,
      basemap: snapshot.basemaps.find((b) => b.id === chosen) ?? basemapOf(map, snapshot),
      images: `/api/maps/${saved.id}/images/`,
      query: `?map=${encodeURIComponent(saved.slug)}`,
    });
    // Those of a public map that visitors don't get: a layer closed to them (D-170).
    const closed =
      saved.visibility === "public"
        ? saved.layers.flatMap(({ layerId }) => {
            const layer = layers.find((l) => l.id === layerId);
            return layer && !layerAccess({ kind: "anonymous" }, layer, saved, snapshot).read
              ? [layer.title]
              : [];
          })
        : [];
    style.metadata = {
      ...(style.metadata as Record<string, unknown>),
      "karta:draft": {
        version: draft.version,
        unsaved: draft.doc !== null,
        closed,
        /** On the map, but not for this reader. */
        hidden: map.layers.length - layers.length,
      },
    };
    c.header("Cache-Control", "no-store");
    return c.json(style);
  });

  routes.post("/map-drafts/:id/camera", async (c) => {
    const body = CameraBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(errorJson("invalid_body", z.prettifyError(body.error)), 400);
    await drafts().camera(c.req.param("id"), body.data.view, actorOf(c.var.user));
    return c.body(null, 204);
  });

  /**
   * Says when the draft has a new version. The version is read from the database
   * each time, with the reader's right to it: so nothing is missed after a break,
   * and the stream ends with the right.
   */
  routes.get("/map-drafts/:id/events", async (c) => {
    const id = c.req.param("id").toLowerCase();
    const service = drafts();
    let user = c.var.user;
    const headers = c.req.raw.headers;
    // Before the stream opens, so that a refusal is an answer with its status.
    await service.get(id, actorOf(user));
    c.header("X-Accel-Buffering", "no");
    c.header("Cache-Control", "no-cache, no-transform");
    return streamSSE(c, async (stream) => {
      let look = true;
      let pingDue = false;
      let camera: Extract<DraftEvent, { camera: unknown }>["camera"] | undefined;
      let closed = false;
      let wake: (() => void) | undefined;
      const nudge = () => {
        wake?.();
        wake = undefined;
      };
      const close = () => {
        closed = true;
        nudge();
      };
      const unsubscribe =
        deps.events?.subscribe(id, (event) => {
          if (event && "camera" in event) camera = event.camera;
          else look = true;
          nudge();
        }) ?? (() => {});
      const ping = setInterval(() => {
        pingDue = true;
        nudge();
      }, pingMs);
      const end = setTimeout(close, maxDurationMs);
      stream.onAbort(close);
      const stopping = deps.events?.stopping;
      stopping?.addEventListener("abort", close, { once: true });
      if (stopping?.aborted) close();
      let sent: number | undefined;
      try {
        await stream.writeSSE({ event: "ping", data: "{}", retry: 3000 });
        while (!closed) {
          if (!look && !pingDue && !camera) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            continue;
          }
          const looked = camera;
          const pinged = pingDue;
          look = false;
          pingDue = false;
          camera = undefined;
          if (deps.personNow) {
            const person = await deps.personNow(headers);
            if (!person || person.id !== user.id) break;
            user = person;
          }
          let version: number;
          try {
            version = (await service.get(id, actorOf(user))).version;
          } catch (e) {
            if (!(e instanceof ApiError)) throw e;
            await stream.writeSSE({ event: "gone", data: "{}" });
            break;
          }
          if (version !== sent) {
            sent = version;
            await stream.writeSSE({ event: "draft", data: JSON.stringify({ version }) });
          }
          if (looked) await stream.writeSSE({ event: "camera", data: JSON.stringify(looked) });
          else if (pinged) await stream.writeSSE({ event: "ping", data: "{}" });
        }
      } finally {
        unsubscribe();
        stopping?.removeEventListener("abort", close);
        clearInterval(ping);
        clearTimeout(end);
      }
    });
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const mapNotFound: ErrorDoc = {
  status: 404,
  code: "map_not_found",
  when: "No such map, or one the caller cannot read.",
};
const notEditable: ErrorDoc = {
  status: 403,
  code: "map_not_editable",
  when: "The caller reads the map but may not change it.",
};
const draftNotFound: ErrorDoc = {
  status: 404,
  code: "draft_not_found",
  when: "No such draft, or the caller may not edit its map.",
};
const invalidBody: ErrorDoc = { status: 400, code: "invalid_body", when: "The body is not valid." };

export const mapDraftDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/maps/:id/draft",
    params: { id: "The map's id." },
    operationId: "getMapDraft",
    tag: "Maps",
    summary: "Get one's own draft of a map",
    description:
      "What the caller changed in the editor and has not saved (D-207). For whoever may edit the map; not for API keys.",
    auth: "user",
    internal: true,
    responses: {
      200: {
        description: "The draft, or null when there is none.",
        schema: z.strictObject({
          draft: z
            .strictObject({
              id: Uuid,
              mapId: Uuid,
              baseRevision: z.number().int(),
              version: z.number().int(),
              doc: DraftDoc.nullable(),
              updatedAt: Timestamp,
            })
            .nullable(),
        }),
      },
    },
    errors: [mapNotFound, notEditable],
  },
  {
    method: "put",
    path: "/maps/:id/draft",
    params: { id: "The map's id." },
    operationId: "putMapDraft",
    tag: "Maps",
    summary: "Keep one's own draft of a map",
    description:
      "Replaces the caller's draft (D-207) and tells open previews. Visitors see nothing of it until the map is saved with `PUT /maps/{id}`. Drafts nobody touched for 30 days are deleted.",
    auth: "user",
    internal: true,
    body: DraftBody,
    responses: {
      200: {
        description: "Kept.",
        schema: z.strictObject({ id: Uuid, version: z.number().int(), updatedAt: Timestamp }),
      },
    },
    errors: [
      invalidBody,
      mapNotFound,
      notEditable,
      {
        status: 409,
        code: "draft_changed",
        when: "`version` is not the draft's: it was changed in another tab or browser.",
      },
      { status: 413, code: "body_too_large", when: "The body is over 1 MB." },
    ],
  },
  {
    method: "get",
    path: "/map-drafts/:id/style.json",
    params: { id: "The draft's id." },
    operationId: "getMapDraftStyle",
    tag: "Maps",
    summary: "Get the style of a draft",
    description:
      "The style document of the map as its draft has it, as `/pub/maps/{slug}/style.json` gives the saved one (D-207), with the layers the caller may read. `karta:draft` in its metadata says which version it is, whether it is unsaved, the layers of a public map that visitors don't get (`closed`) and how many the caller doesn't get (`hidden`).",
    auth: "user",
    internal: true,
    responses: { 200: { description: "A MapLibre style.", schema: z.looseObject({}) } },
    errors: [draftNotFound],
  },
  {
    method: "get",
    path: "/map-drafts/:id/events",
    params: { id: "The draft's id." },
    operationId: "streamMapDraft",
    tag: "Maps",
    summary: "Stream a draft's versions",
    description:
      "Server-sent events (`text/event-stream`, D-207). `event: draft` has the draft's `version`, at the start and after every change; read the style again then. `event: camera` is where its editor looks, while they share it. `event: gone`: the draft was deleted or the caller may no longer edit its map. `event: ping` comes every 25 seconds. The server ends a stream after 15 minutes; browsers connect again.",
    auth: "user",
    internal: true,
    responses: {
      200: {
        description: "The event stream; it stays open.",
        contentType: "text/event-stream",
      },
    },
    errors: [draftNotFound],
  },
  {
    method: "post",
    path: "/map-drafts/:id/camera",
    params: { id: "The draft's id." },
    operationId: "sendMapDraftCamera",
    tag: "Maps",
    summary: "Show previews where the editor looks",
    description: "Passed on to open previews of the caller's own draft (D-207); it is not kept.",
    auth: "user",
    internal: true,
    body: CameraBody,
    responses: { 204: { description: "Passed on." } },
    errors: [invalidBody, draftNotFound],
  },
];
