import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { adminOnly } from "../auth/guard.js";
import type { CatalogueService } from "../catalogue/service.js";
import {
  MAX_CATALOGUE_INTRO,
  MAX_CATALOGUE_TITLE,
  type SettingsService,
} from "../catalogue/settings.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";

export interface SettingsRouteDeps {
  settings?: SettingsService | undefined;
  catalogue?: Pick<CatalogueService, "publicCounts"> | undefined;
}

/** Text that may be cleared: empty (after trimming) is null. */
const clearableText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((v) => v.trim() || null)
    .nullable()
    .optional();

const CatalogueBody = z.strictObject({
  enabled: z.boolean().optional(),
  title: clearableText(MAX_CATALOGUE_TITLE).meta({
    description: `At most ${MAX_CATALOGUE_TITLE} characters; empty or null: "Explore".`,
  }),
  intro: clearableText(MAX_CATALOGUE_INTRO).meta({
    description: `A short text under the title, at most ${MAX_CATALOGUE_INTRO} characters; empty or null: none.`,
  }),
});

const unavailable = () =>
  new ApiError(503, "unavailable", "Instance settings are not served here.");

/** Instance settings (D-122), under /api: admins only, reads included. */
export function settingsRoutes(deps: SettingsRouteDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.use("/settings/*", adminOnly);

  async function answer(catalogue: Awaited<ReturnType<SettingsService["catalogue"]>>) {
    if (!deps.catalogue) throw unavailable();
    return { catalogue, publicCounts: await deps.catalogue.publicCounts() };
  }

  routes.get("/settings/catalogue", async (c) => {
    if (!deps.settings) throw unavailable();
    return c.json(await answer(await deps.settings.catalogue()));
  });

  routes.patch("/settings/catalogue", async (c) => {
    if (!deps.settings) throw unavailable();
    const body = CatalogueBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(errorJson("invalid_body", z.prettifyError(body.error)), 400);
    return c.json(await answer(await deps.settings.updateCatalogue(body.data)));
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const CatalogueSettingsSchema = z.strictObject({
  catalogue: z.strictObject({
    enabled: z.boolean().meta({
      description: "Public maps and layers are listed at /explore (D-122). Off by default.",
    }),
    title: z.string().nullable(),
    intro: z.string().nullable(),
  }),
  publicCounts: z
    .strictObject({ maps: z.number().int(), layers: z.number().int() })
    .meta({ description: "How many public maps and layers the catalogue lists while on." }),
});

export const settingsDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/settings/catalogue",
    operationId: "getCatalogueSettings",
    tag: "Settings",
    summary: "The public catalogue's setting",
    description:
      "Whether public maps and layers are listed at /explore, with its title and intro, and how many would be listed (D-122).",
    auth: "admin",
    internal: true,
    responses: { 200: { description: "The setting.", schema: CatalogueSettingsSchema } },
  },
  {
    method: "patch",
    path: "/settings/catalogue",
    operationId: "updateCatalogueSettings",
    tag: "Settings",
    summary: "Change the public catalogue's setting",
    description:
      "Changes the given fields only. Off, the catalogue's pages and API answer 404 and the sitemap is empty; on, search engines are invited to /explore and public maps (D-124). Other replicas see a change within about 10 seconds.",
    auth: "admin",
    internal: true,
    body: CatalogueBody,
    bodyExamples: { on: { enabled: true, title: "Open data", intro: "" } },
    responses: { 200: { description: "The setting.", schema: CatalogueSettingsSchema } },
  },
];
