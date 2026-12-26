import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { adminOnly } from "../auth/guard.js";
import {
  catalogueImageKey,
  catalogueImageTooLarge,
  IMAGE_NAME,
  IMAGE_USES,
  MAX_IMAGE_BYTES,
  openCatalogueImage,
  storeCatalogueImage,
} from "../catalogue/images.js";
import type { CatalogueService } from "../catalogue/service.js";
import {
  ACCENT,
  FeaturedSchema,
  HERO_SHADE,
  HEROES,
  LinkSchema,
  MAX_ABOUT,
  MAX_CATALOGUE_INTRO,
  MAX_CATALOGUE_NAME,
  MAX_CATALOGUE_TITLE,
  MAX_FEATURED,
  MAX_LINKS,
  type SettingsService,
} from "../catalogue/settings.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import type { Storage } from "../storage/types.js";
import { CatalogueItemSchema, CatalogueResultSchema } from "./catalogue.js";
import { imageAnswer, imageResponse } from "./thumbnails.js";

export interface SettingsRouteDeps {
  settings?: SettingsService | undefined;
  catalogue?: Pick<CatalogueService, "publicCounts" | "search" | "featured"> | undefined;
  /** For the catalogue's pictures (D-199); without it, none can be sent. */
  storage?: Pick<Storage, "get" | "head" | "put"> | undefined;
}

/** Text that may be cleared: empty (after trimming) is null. */
const clearableText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((v) => v.trim() || null)
    .nullable()
    .optional();

const imageName = (what: string) =>
  z
    .string()
    .regex(IMAGE_NAME)
    .nullable()
    .optional()
    .meta({ description: `${what}, as \`POST /settings/catalogue/images/{use}\` named it.` });

const CatalogueBody = z.strictObject({
  enabled: z.boolean().optional(),
  listAll: z.boolean().optional().meta({
    description:
      "List everything public, also what publishers made public and no admin listed (D-208). Off by default: then only what is `listed`.",
  }),
  title: clearableText(MAX_CATALOGUE_TITLE).meta({
    description: `At most ${MAX_CATALOGUE_TITLE} characters; empty or null: "Explore".`,
  }),
  intro: clearableText(MAX_CATALOGUE_INTRO).meta({
    description: `A short text under the title, at most ${MAX_CATALOGUE_INTRO} characters; empty or null: none.`,
  }),
  name: clearableText(MAX_CATALOGUE_NAME).meta({
    description: `Whose catalogue it is, at most ${MAX_CATALOGUE_NAME} characters: in the header, unless there is a logo, and in page titles.`,
  }),
  logo: imageName("The logo; null: the name, or Karta's logo without one"),
  logoDark: imageName("The logo for the dark theme; null: the same"),
  hero: z.enum(HEROES).optional().meta({
    description: "What is behind the heading: Karta's painting, `heroImage`, or the plain colour.",
  }),
  heroImage: imageName("The picture behind the heading, also for link previews"),
  heroShade: z.int().min(HERO_SHADE.min).max(HERO_SHADE.max).optional().meta({
    description: "How dark the picture is made, in percent, so that the title can be read.",
  }),
  accent: z
    .string()
    .toLowerCase()
    .regex(ACCENT, "Use a colour such as #3f4a2a.")
    .nullable()
    .optional()
    .meta({ description: "The colour of buttons and links, `#rrggbb`; null: Karta's green." }),
  about: clearableText(MAX_ABOUT).meta({
    description: `Markdown under the list (D-200), at most ${MAX_ABOUT} characters. HTML in it is shown as text.`,
  }),
  featured: z
    .array(FeaturedSchema)
    .max(MAX_FEATURED)
    .refine((refs) => new Set(refs.map((ref) => ref.id)).size === refs.length, "Name each once.")
    .optional()
    .meta({
      description:
        "Maps and layers above the list, in this order. One that isn't public isn't shown, and this never makes it public.",
    }),
  headerLinks: z.array(LinkSchema).max(MAX_LINKS.header).optional(),
  footerLinks: z.array(LinkSchema).max(MAX_LINKS.footer).optional(),
  signIn: z.boolean().optional().meta({
    description: 'Whether the header has "Sign in". `/login` works either way.',
  }),
});

const ItemsQuery = z.strictObject({
  q: z
    .string()
    .max(200)
    .refine((text) => !text.includes("\0"), "This text holds a NUL character.")
    .optional()
    .meta({ description: "Words to find in the title, description or keywords." }),
});

/** Two rows of cards. */
const PREVIEW_ITEMS = 8;

const unavailable = () =>
  new ApiError(503, "unavailable", "Instance settings are not served here.");

/** Instance settings (D-122), under /api: admins only, reads included. */
export function settingsRoutes(deps: SettingsRouteDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.use("/settings/*", adminOnly);

  const storage = () => {
    if (!deps.storage) throw unavailable();
    return deps.storage;
  };

  async function answer(catalogue: Awaited<ReturnType<SettingsService["catalogue"]>>) {
    if (!deps.catalogue) throw unavailable();
    const [publicCounts, featured] = await Promise.all([
      deps.catalogue.publicCounts(),
      deps.catalogue.featured(catalogue.featured),
    ]);
    return { catalogue, publicCounts, featured };
  }

  routes.get("/settings/catalogue", async (c) => {
    if (!deps.settings) throw unavailable();
    return c.json(await answer(await deps.settings.catalogue()));
  });

  routes.patch("/settings/catalogue", async (c) => {
    if (!deps.settings) throw unavailable();
    const body = CatalogueBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(errorJson("invalid_body", z.prettifyError(body.error)), 400);
    for (const name of [body.data.logo, body.data.logoDark, body.data.heroImage]) {
      if (name && !(await storage().head(catalogueImageKey(name)))) {
        return c.json(errorJson("image_not_found", `No picture ${name}. Send it again.`), 400);
      }
    }
    return c.json(await answer(await deps.settings.updateCatalogue(body.data)));
  });

  // What the catalogue lists, on or off: for the preview beside the form, and to choose
  // what to feature.
  routes.get("/settings/catalogue/items", async (c) => {
    if (!deps.catalogue) throw unavailable();
    const query = ItemsQuery.safeParse(c.req.query());
    if (!query.success) {
      return c.json(errorJson("invalid_query", z.prettifyError(query.error)), 400);
    }
    return c.json(await deps.catalogue.search({ ...query.data, limit: PREVIEW_ITEMS }));
  });

  // The pictures (D-199). One that is sent shows nowhere until the setting names it.
  for (const use of IMAGE_USES) {
    routes.post(
      `/settings/catalogue/images/${use}`,
      bodyLimit({
        maxSize: MAX_IMAGE_BYTES[use],
        onError: (c) => {
          const e = catalogueImageTooLarge(use);
          return c.json(errorJson(e.code, e.message), 413);
        },
      }),
      async (c) => {
        const bytes = new Uint8Array(await c.req.arrayBuffer());
        const type = c.req.header("content-type");
        return c.json({ image: await storeCatalogueImage(storage(), use, type, bytes) }, 201);
      },
    );
  }

  routes.get("/settings/catalogue/images/:name", async (c) => {
    const name = c.req.param("name");
    const image = await openCatalogueImage(storage(), name);
    if (!image) return c.json(errorJson("image_not_found", `No picture ${name}.`), 404);
    return imageResponse(image);
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const ItemWithId = z.strictObject({ id: z.uuid(), ...CatalogueItemSchema.shape });

const CatalogueSettingsSchema = z.strictObject({
  catalogue: z.strictObject({
    enabled: z.boolean().meta({
      description: "Public maps and layers are listed at /explore (D-122). Off by default.",
    }),
    listAll: z.boolean(),
    title: z.string().nullable(),
    intro: z.string().nullable(),
    name: z.string().nullable(),
    logo: z.string().nullable(),
    logoDark: z.string().nullable(),
    hero: z.enum(HEROES),
    heroImage: z.string().nullable(),
    heroShade: z.number().int(),
    accent: z.string().nullable(),
    about: z.string().nullable(),
    featured: z.array(FeaturedSchema),
    headerLinks: z.array(LinkSchema),
    footerLinks: z.array(LinkSchema),
    signIn: z.boolean(),
  }),
  publicCounts: z
    .strictObject({ maps: z.number().int(), layers: z.number().int() })
    .meta({ description: "How many public maps and layers the catalogue lists while on." }),
  featured: z.array(ItemWithId).meta({
    description: "Those of `catalogue.featured` that are public, as the catalogue shows them.",
  }),
});

const ItemsAnswer = z.strictObject({
  ...CatalogueResultSchema.shape,
  items: z.array(ItemWithId),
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
    stability: "internal",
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
    stability: "internal",
    body: CatalogueBody,
    bodyExamples: { on: { enabled: true, title: "Open data", intro: "" } },
    responses: { 200: { description: "The setting.", schema: CatalogueSettingsSchema } },
    errors: [
      { status: 400, code: "image_not_found", when: "A picture was never sent, or is gone." },
    ],
  },
  {
    method: "get",
    path: "/settings/catalogue/items",
    operationId: "previewCatalogueItems",
    tag: "Settings",
    summary: "What the catalogue would list first",
    description:
      "The latest public maps and layers, or those that match `q`, also while the catalogue is off.",
    query: ItemsQuery,
    auth: "admin",
    stability: "internal",
    responses: { 200: { description: "The items.", schema: ItemsAnswer } },
  },
  ...IMAGE_USES.map(
    (use): RouteDoc => ({
      method: "post",
      path: `/settings/catalogue/images/${use}`,
      operationId: use === "logo" ? "addCatalogueLogo" : "addCatalogueHero",
      tag: "Settings",
      summary: use === "logo" ? "Send a logo" : "Send a picture for the heading",
      description:
        "Stores the picture under a new name (D-199). It shows nowhere until `PATCH /settings/catalogue` names it; one that is never named is deleted after a day.",
      auth: "admin",
      stability: "internal",
      rawBody: {
        contentType: "image/webp",
        description: `The image itself, at most ${MAX_IMAGE_BYTES[use] / 1024} KiB: PNG, JPEG or WebP, with the matching \`Content-Type\`.`,
      },
      responses: {
        201: {
          description: "Stored.",
          schema: z.strictObject({ image: z.string().meta({ description: "Its name." }) }),
        },
      },
      errors: [
        { status: 400, code: "invalid_image", when: "It is not a PNG, JPEG or WebP image." },
        { status: 413, code: "image_too_large", when: "The image is too large." },
      ],
    }),
  ),
  {
    method: "get",
    path: "/settings/catalogue/images/:name",
    operationId: "getCatalogueSettingsImage",
    tag: "Settings",
    summary: "A picture of the catalogue, for its settings",
    description: "Also while the catalogue is off, or the picture isn't in use.",
    auth: "admin",
    stability: "internal",
    params: { name: "The picture's name." },
    responses: imageAnswer,
    errors: [{ status: 404, code: "image_not_found", when: "No such picture." }],
  },
];
