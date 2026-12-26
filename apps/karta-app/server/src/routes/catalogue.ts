import { type Context, Hono } from "hono";
import { z } from "zod";
import { APP_NAME } from "../brand.js";
import { type CatalogueImage, openCatalogueImage } from "../catalogue/images.js";
import { DEFAULT_CATALOGUE_TITLE } from "../catalogue/pages.js";
import {
  type CatalogueItem,
  type CatalogueLayerRow,
  type CatalogueService,
  DEFAULT_CATALOGUE_LIMIT,
  MAX_CATALOGUE_LIMIT,
  TOP_KEYWORDS,
  thumbnailUrl,
} from "../catalogue/service.js";
import {
  catalogueLook,
  HEROES,
  MAX_FEATURED,
  type SettingsService,
  showsImage,
} from "../catalogue/settings.js";
import { thumbnailKey } from "../catalogue/thumbnails.js";
import { errorJson } from "../errors.js";
import { overloadErrors } from "../net/overload.js";
import { named, Timestamp } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import type { Storage } from "../storage/types.js";

/** PostgreSQL has no NUL in text, and answers one with an error. */
const searchText = z
  .string()
  .max(200)
  .refine((text) => !text.includes("\0"), "This text holds a NUL character.");

export interface CatalogueRouteDeps {
  catalogue?: Pick<CatalogueService, "search" | "featured" | "layer" | "thumbnailType"> | undefined;
  settings?: Pick<SettingsService, "catalogue"> | undefined;
  storage: Pick<Storage, "get">;
  /** Public URL of /ogc, for the developer links. */
  ogcBaseUrl: string;
  /** Public URL of /pub, without a trailing slash. */
  pubBaseUrl: string;
}

const MAX_OFFSET = 100_000;

const CatalogueQuery = z.strictObject({
  q: searchText.optional().meta({
    description: "Words to find in the title, description or keywords, ignoring case.",
  }),
  type: z.enum(["map", "layer"]).optional().meta({ description: "Only maps, or only layers." }),
  keyword: searchText.optional().meta({
    description: "Only items with this keyword, ignoring case.",
  }),
  sort: z.enum(["updated", "title"]).optional().meta({
    description: "`updated` (the default): most recently changed first; `title`: A to Z.",
  }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_CATALOGUE_LIMIT)
    .optional()
    .meta({
      description: `Items per page, 1 to ${MAX_CATALOGUE_LIMIT}; ${DEFAULT_CATALOGUE_LIMIT} by default.`,
    }),
  offset: z.coerce.number().int().min(0).max(MAX_OFFSET).optional().meta({
    description: "Items to skip; 0 by default.",
  }),
});

const catalogueOff = () =>
  errorJson("catalogue_off", "The catalogue is not available: an admin has not turned it on.");
const thumbnailNotFound = (id: string) =>
  errorJson("thumbnail_not_found", `No thumbnail with id ${id} on a public map or layer.`);

/** The developer links of a listed layer: only those it has (D-122). */
export function layerLinks(
  layer: Pick<CatalogueLayerRow, "slug" | "kind" | "sourceType" | "hasFeatures" | "tileEncoding">,
  urls: { ogcBaseUrl: string; pubBaseUrl: string },
): { rel: LinkRel; href: string; title: string }[] {
  const slug = encodeURIComponent(layer.slug);
  const ogc = urls.ogcBaseUrl.replace(/\/+$/, "");
  const pub = urls.pubBaseUrl.replace(/\/+$/, "");
  const collection = `${ogc}/collections/${slug}`;
  const links: { rel: LinkRel; href: string; title: string }[] = [
    { rel: "style", href: `${pub}/layers/${slug}/style.json`, title: "MapLibre style" },
  ];
  // Remote layers are not OGC collections (D-091): the style is all they have here.
  if (layer.sourceType === "remote") return links;
  if (layer.kind === "vector") {
    const tileset = `${collection}/tiles/WebMercatorQuad`;
    links.push(
      { rel: "tilejson", href: `${tileset}?f=tilejson`, title: "TileJSON" },
      { rel: "ogc-collection", href: collection, title: "OGC API collection" },
      { rel: "ogc-tiles", href: `${tileset}/{z}/{y}/{x}`, title: "Vector tiles (OGC API Tiles)" },
    );
    if (layer.hasFeatures) {
      links.push({
        rel: "ogc-items",
        href: `${collection}/items`,
        title: "Features (OGC API Features)",
      });
    }
    return links;
  }
  if (layer.tileEncoding === "dem") {
    // A data raster's tiles are on /pub (D-105).
    links.push({ rel: "tilejson", href: `${pub}/layers/${slug}/tilejson.json`, title: "TileJSON" });
    return links;
  }
  const tileset = `${collection}/map/tiles/WebMercatorQuad`;
  links.push(
    { rel: "tilejson", href: `${tileset}?f=tilejson`, title: "TileJSON" },
    { rel: "ogc-collection", href: collection, title: "OGC API collection" },
    { rel: "ogc-tiles", href: `${tileset}/{z}/{y}/{x}`, title: "Map tiles (OGC API Tiles)" },
  );
  return links;
}

const LINK_RELS = ["style", "tilejson", "ogc-collection", "ogc-tiles", "ogc-items"] as const;
type LinkRel = (typeof LINK_RELS)[number];

/**
 * The public catalogue on /pub (D-122, D-123): the list and a layer's page
 * while the catalogue is on, and thumbnails of public items whatever the
 * setting. No credentials are read: only public items are ever answered.
 */
export function catalogueRoutes(deps: CatalogueRouteDeps): Hono {
  const routes = new Hono();
  const urls = { ogcBaseUrl: deps.ogcBaseUrl, pubBaseUrl: deps.pubBaseUrl };

  /** The setting, or the 404 to send while the catalogue is off. */
  async function setting(c: Context) {
    const value = deps.catalogue && deps.settings ? await deps.settings.catalogue() : undefined;
    if (!value?.enabled || !deps.catalogue) return c.json(catalogueOff(), 404);
    return { value, catalogue: deps.catalogue };
  }

  routes.get("/catalogue", async (c) => {
    const on = await setting(c);
    if (on instanceof Response) return on;
    // Empty parameters (`?q=`) count as absent.
    const query = Object.fromEntries(Object.entries(c.req.query()).filter(([, v]) => v !== ""));
    const parsed = CatalogueQuery.safeParse(query);
    if (!parsed.success) {
      return c.json(errorJson("invalid_query", z.prettifyError(parsed.error)), 400);
    }
    const { q, type, keyword, offset } = parsed.data;
    // What an admin put on the front page (D-200) isn't sent again with each search.
    const front = !q?.trim() && !type && !keyword?.trim() && !offset;
    const [{ items, ...result }, featured] = await Promise.all([
      on.catalogue.search(parsed.data),
      front ? on.catalogue.featured(on.value.featured) : [],
    ]);
    // The setting and the items change without notice; caches revalidate.
    c.header("Cache-Control", "public, no-cache");
    return c.json({
      title: on.value.title ?? DEFAULT_CATALOGUE_TITLE,
      intro: on.value.intro,
      look: catalogueLook(on.value),
      about: front ? on.value.about : null,
      featured: featured.map(publicItem),
      ...result,
      items: items.map(publicItem),
    });
  });

  routes.get("/catalogue/layers/:slug", async (c) => {
    const on = await setting(c);
    if (on instanceof Response) return on;
    const slug = c.req.param("slug");
    const layer = await on.catalogue.layer(slug);
    if (!layer) {
      return c.json(
        errorJson("layer_not_found", `No public layer with slug ${slug} in the catalogue.`),
        404,
      );
    }
    const { thumbnailId, hasFeatures: _, tileEncoding: __, maps, ...fields } = layer;
    c.header("Cache-Control", "public, no-cache");
    return c.json({
      layer: { ...fields, thumbnailUrl: thumbnailUrl(thumbnailId) },
      links: layerLinks(layer, urls),
      maps: maps.map((m) => ({ ...m, url: `/m/${encodeURIComponent(m.slug)}` })),
    });
  });

  // The logos and the hero's picture (D-199): only those the pages show now.
  routes.get("/catalogue/images/:name", async (c) => {
    const on = await setting(c);
    if (on instanceof Response) return on;
    const name = c.req.param("name");
    const image = showsImage(on.value, name) ? await openCatalogueImage(deps.storage, name) : null;
    if (!image) {
      return c.json(errorJson("image_not_found", `The catalogue has no picture ${name}.`), 404);
    }
    return publicImage(image);
  });

  // A thumbnail of a public map or layer (D-123), whatever the catalogue setting.
  routes.get("/thumbnails/:id", async (c) => {
    const id = c.req.param("id");
    const type = deps.catalogue ? await deps.catalogue.thumbnailType(id) : undefined;
    if (!type) return c.json(thumbnailNotFound(id), 404);
    const object = await deps.storage.get(thumbnailKey(id));
    if (!object) return c.json(thumbnailNotFound(id), 404);
    return publicImage({ body: object.body, type, length: object.contentLength });
  });

  return routes;
}

/** Ids are for the admin panel. */
const publicItem = ({ id: _, ...item }: CatalogueItem) => item;

/** A picture anyone may keep: its id or name never names other bytes. */
function publicImage(image: CatalogueImage): Response {
  const headers: Record<string, string> = {
    "Content-Type": image.type,
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
  };
  if (image.length !== undefined) headers["Content-Length"] = String(image.length);
  return new Response(image.body, { status: 200, headers });
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

export const CatalogueItemSchema = named(
  "CatalogueItem",
  "A public map or layer, as the catalogue lists it.",
  z.strictObject({
    type: z.enum(["map", "layer"]),
    slug: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    keywords: z.array(z.string()),
    updatedAt: Timestamp,
    thumbnailUrl: z.string().nullable().meta({
      description: "`/pub/thumbnails/<id>`, relative to the app's URL; null when there is none.",
    }),
    url: z.string().meta({
      description:
        "The item's page, relative to the app's URL: `/m/<slug>` for a map, `/explore/layers/<slug>` for a layer.",
    }),
    layer: z
      .strictObject({
        kind: z.enum(["vector", "raster"]),
        geometryType: z.string().nullable(),
        sourceType: z.enum(["postgis_table", "upload", "remote"]),
      })
      .optional()
      .meta({ description: "Layers only." }),
  }),
);

export const CatalogueResultSchema = z.strictObject({
  total: z.number().int().meta({ description: "Items that match, before paging." }),
  items: z.array(CatalogueItemSchema),
  keywords: z.array(z.strictObject({ keyword: z.string(), count: z.number().int() })).meta({
    description: `The ${TOP_KEYWORDS} most used keywords over every listed item (not only the matches), for filters.`,
  }),
  counts: z.strictObject({ maps: z.number().int(), layers: z.number().int() }).meta({
    description: "Every listed map and layer, before any filter (D-150).",
  }),
});

const LinkAnswer = z.strictObject({ label: z.string(), url: z.string() });

const CatalogueSchema = z.strictObject({
  title: z.string().meta({
    description: `The catalogue's title; "${DEFAULT_CATALOGUE_TITLE}" unless an admin set one.`,
  }),
  intro: z.string().nullable(),
  look: z
    .strictObject({
      name: z.string().nullable(),
      logoUrl: z.string().nullable(),
      logoDarkUrl: z.string().nullable(),
      hero: z.enum(HEROES),
      heroUrl: z.string().nullable(),
      heroShade: z.number().int(),
      accent: z.string().nullable(),
      headerLinks: z.array(LinkAnswer),
      footerLinks: z.array(LinkAnswer),
      signIn: z.boolean(),
    })
    .meta({
      description:
        "The owner's name, logo, picture, colour and links (D-199, D-200), for `/explore`. Addresses of pictures are relative to the app's URL.",
    }),
  about: z.string().nullable().meta({
    description:
      "What the owner says about the catalogue, in Markdown (D-200). Only on the first page without `q`, `type` or `keyword`; null otherwise.",
  }),
  featured: z.array(CatalogueItemSchema).meta({
    description: `Up to ${MAX_FEATURED} public maps and layers that the owner chose, in order (D-200); empty where \`about\` is null for a search. They are in \`items\` too.`,
  }),
  ...CatalogueResultSchema.shape,
});

const CatalogueLayerSchema = z.strictObject({
  layer: z.strictObject({
    slug: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    keywords: z.array(z.string()),
    contact: z.string().nullable(),
    attribution: z.string().nullable(),
    licence: z.string().nullable(),
    kind: z.enum(["vector", "raster"]),
    geometryType: z.string().nullable(),
    sourceType: z.enum(["postgis_table", "upload", "remote"]),
    extent: z
      .tuple([z.number(), z.number(), z.number(), z.number()])
      .nullable()
      .meta({ description: "[west, south, east, north] in WGS84." }),
    minZoom: z.number().int(),
    maxZoom: z.number().int(),
    updatedAt: Timestamp,
    thumbnailUrl: z.string().nullable(),
    attributes: z
      .array(
        z.strictObject({
          name: z.string(),
          type: z.string(),
          label: z.string().nullable(),
          description: z.string().nullable(),
        }),
      )
      .meta({
        description:
          "A vector layer's attributes, in display order, with the label and description an admin gave them (D-158); empty for others.",
      }),
  }),
  links: z
    .array(
      z.strictObject({
        rel: z.enum(LINK_RELS),
        href: z.string(),
        title: z.string(),
      }),
    )
    .meta({
      description:
        "Absolute URLs for developers, only those the layer has: `style` always; `tilejson`, `ogc-collection` and `ogc-tiles` (a URL template) for layers on /ogc; `ogc-items` for a vector layer from a table; a data raster's `tilejson` is on /pub.",
    }),
  maps: z
    .array(z.strictObject({ slug: z.string(), title: z.string(), url: z.string() }))
    .meta({ description: "Public maps that use the layer, by title; `url` is `/m/<slug>`." }),
});

const offDoc: ErrorDoc = {
  status: 404,
  code: "catalogue_off",
  when: "The catalogue is off (D-122).",
};

/** OpenAPI descriptions of this file's routes, in the /pub document (D-109). */
export const catalogueDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/catalogue/images/:name",
    operationId: "getCatalogueImage",
    tag: "Catalogue",
    summary: "A picture of the catalogue's look",
    description:
      "The logo or the picture behind the heading (D-199), only while the catalogue is on and shows it.",
    auth: "public",
    stability: "stable",
    params: { name: "The picture's name, from `look`." },
    responses: {
      200: {
        description: "The image.",
        contentType: "image/webp",
        headers: {
          "Content-Type": "`image/png`, `image/jpeg` or `image/webp`.",
          "Cache-Control": "`public, max-age=31536000, immutable`.",
        },
      },
    },
    errors: [
      offDoc,
      { status: 404, code: "image_not_found", when: "The catalogue doesn't show such a picture." },
    ],
  },
  {
    method: "get",
    path: "/catalogue",
    operationId: "searchCatalogue",
    tag: "Catalogue",
    summary: "Search the public catalogue",
    description: [
      "Public maps and public layers (D-122), never private ones, whoever asks. Only while an admin has turned the catalogue on.",
      "",
      "`q` matches the title, description and keywords; `keyword` keeps items with that keyword; both ignore case. The answer also has the most used keywords, for filters.",
    ].join("\n"),
    auth: "public",
    stability: "stable",
    query: CatalogueQuery,
    responses: {
      200: {
        description: "A page of matches.",
        schema: CatalogueSchema,
        headers: { "Cache-Control": "`public, no-cache`." },
      },
    },
    errors: [offDoc, ...overloadErrors],
  },
  {
    method: "get",
    path: "/catalogue/layers/:slug",
    operationId: "getCatalogueLayer",
    tag: "Catalogue",
    summary: "A public layer's catalogue page",
    description:
      "A listed layer's metadata, its links for developers (style, TileJSON, OGC API) and the public maps that use it. Only while the catalogue is on.",
    auth: "public",
    stability: "stable",
    params: { slug: "The layer's slug." },
    responses: {
      200: { description: "The layer.", schema: CatalogueLayerSchema },
    },
    errors: [
      offDoc,
      ...overloadErrors,
      { status: 404, code: "layer_not_found", when: "No such layer, or it is not public." },
    ],
  },
  {
    method: "get",
    path: "/thumbnails/:id",
    operationId: "getThumbnail",
    tag: "Catalogue",
    summary: "A thumbnail",
    description: `The picture of a public map or layer, captured in the browser (D-123). Served while a public map or layer points at it, whatever the catalogue setting; ${APP_NAME} renders nothing itself. A new picture gets a new id, so this one never changes.`,
    auth: "public",
    stability: "stable",
    params: { id: "The thumbnail's id, from `thumbnailUrl`." },
    responses: {
      200: {
        description: "The image.",
        contentType: "image/webp",
        headers: {
          "Content-Type": "`image/png`, `image/jpeg` or `image/webp`.",
          "Cache-Control": "`public, max-age=31536000, immutable`.",
        },
      },
    },
    errors: [
      ...overloadErrors,
      {
        status: 404,
        code: "thumbnail_not_found",
        when: "No public map or layer points at this id.",
      },
    ],
  },
];
