/**
 * OpenAPI 3.0 description of `/ogc` (the landing page's `service-desc` link,
 * served as `application/vnd.oai.openapi+json;version=3.0`).
 *
 * Shaped for OGC API - Tiles 1.0 conformance class "OpenAPI Specification 3.0":
 * - /req/oas30/completeness: every path the API serves is described here, and
 *   the OGC Executable Test Suite parses it with a validating OpenAPI 3.0 parser.
 * - /req/oas30/operation-id: the suite requires at least one GET whose
 *   operationId contains `.getTile` (Table 11 of OGC 20-057), so the tile
 *   operation is `collection.vector.getTile`.
 *
 * OGC API - Features (D-088): items, one item and queryables per collection,
 * with the Part 1 parameters, `crs` and `bbox-crs` (Part 2) and `cursor`.
 * `filter`, `filter-lang` and `filter-crs` are Part 3's (D-162). Attribute
 * filters (Part 3, `?name=value`) depend on the collection, so they are listed
 * by each collection's queryables, not here.
 */

import { APP_NAME } from "../brand.js";
import { VERSION } from "../version.js";
import { DEFAULT_LIMIT, DEFAULT_MAX_LIMIT, FILTER_LANGS } from "./items-query.js";

const BUILT_CACHE =
  "`no-cache` (public or private): revalidate with `If-None-Match`. A tile address in a style may name the layer's build (`build`); such a tile never changes, and a public one may be kept.";
const MVT = "application/vnd.mapbox-vector-tile";
const GEOJSON = "application/geo+json";
const SCHEMA_JSON = "application/schema+json";
const OPENAPI_JSON = "application/vnd.oai.openapi+json;version=3.0";

const ref = (kind: "schemas" | "parameters" | "responses" | "headers", name: string) => ({
  $ref: `#/components/${kind}/${name}`,
});

const json = (schemaName: string) => ({
  "application/json": { schema: ref("schemas", schemaName) },
});

/** Anonymous access, or a tile token in either place. */
const optionalAuth = [{}, { bearerToken: [] }, { tokenQuery: [] }, { apiKeyQuery: [] }];

export function openApiDocument(
  ogcBaseUrl: string,
  options: { maxLimit?: number | undefined } = {},
): Record<string, unknown> {
  const maxLimit = options.maxLimit ?? DEFAULT_MAX_LIMIT;
  return {
    openapi: "3.0.3",
    info: {
      title: `${APP_NAME} OGC API`,
      version: VERSION,
      description: `OGC API - Tiles 1.0 (vector tiles, and map tiles of imagery rasters, in WebMercatorQuad) and OGC API - Features 1.0 for the layers published by this ${APP_NAME} instance. Private layers need a tile token or an API key, sent as \`Authorization: Bearer <token>\` or as the \`token\` or \`api_key\` query parameter. A layer that is not public itself, but is on a public map, needs neither: add \`?map=<the map's slug>\` to its addresses.`,
      license: { name: "AGPL-3.0", url: "https://www.gnu.org/licenses/agpl-3.0.html" },
    },
    servers: [{ url: ogcBaseUrl }],
    tags: [
      { name: "Capabilities", description: "Landing page, API definition and conformance." },
      { name: "Tile matrix sets", description: "The tiling schemes the API supports." },
      { name: "Collections", description: "The layers available from this API." },
      { name: "Vector tiles", description: "Tilesets and tiles of each collection." },
      {
        name: "Map tiles",
        description: "Map tilesets and WebP tiles of each imagery raster collection.",
      },
      { name: "Styles", description: "The styles of each collection (read-only)." },
      {
        name: "Features",
        description:
          "The features of each vector collection from a table (OGC API - Features). They always come from the source table, so they can be newer than a cached or published layer's tiles.",
      },
    ],
    paths: {
      "/": {
        get: {
          tags: ["Capabilities"],
          summary: "Landing page",
          operationId: "getLandingPage",
          parameters: [ref("parameters", "f-metadata")],
          responses: {
            "200": {
              description: "Links to the API definition, conformance and collections.",
              content: json("landingPage"),
            },
            "400": ref("responses", "BadRequest"),
          },
        },
      },
      "/api": {
        get: {
          tags: ["Capabilities"],
          summary: "This API definition",
          operationId: "getAPIDefinition",
          responses: {
            "200": {
              description: "The OpenAPI 3.0 document.",
              content: { [OPENAPI_JSON]: { schema: { type: "object" } } },
            },
          },
        },
      },
      "/conformance": {
        get: {
          tags: ["Capabilities"],
          summary: "Conformance declaration",
          operationId: "getConformanceDeclaration",
          parameters: [ref("parameters", "f-metadata")],
          responses: {
            "200": {
              description: "The conformance classes this API implements.",
              content: json("confClasses"),
            },
            "400": ref("responses", "BadRequest"),
          },
        },
      },
      "/tileMatrixSets": {
        get: {
          tags: ["Tile matrix sets"],
          summary: "Tile matrix sets",
          operationId: "getTileMatrixSetsList",
          parameters: [ref("parameters", "f-metadata")],
          responses: {
            "200": {
              description: "The tile matrix sets this API supports.",
              content: json("tileMatrixSets"),
            },
            "400": ref("responses", "BadRequest"),
          },
        },
      },
      "/tileMatrixSets/{tileMatrixSetId}": {
        get: {
          tags: ["Tile matrix sets"],
          summary: "Tile matrix set definition",
          operationId: "getTileMatrixSet",
          parameters: [ref("parameters", "tileMatrixSetId"), ref("parameters", "f-metadata")],
          responses: {
            "200": {
              description: "The definition of the tile matrix set (OGC 17-083r4 JSON encoding).",
              content: json("tileMatrixSet"),
            },
            "400": ref("responses", "BadRequest"),
            "404": ref("responses", "NotFound"),
          },
        },
      },
      "/collections": {
        get: {
          tags: ["Collections"],
          summary: "Collections",
          description:
            "The layers the caller may read: listed public layers, and with a tile token or an API key the layers it grants. A public layer that is not listed answers at its own address.",
          operationId: "getCollectionsList",
          security: optionalAuth,
          parameters: [ref("parameters", "f-metadata"), ref("parameters", "token")],
          responses: {
            "200": { description: "The collections.", content: json("collections") },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "503": ref("responses", "Busy"),
          },
        },
      },
      "/collections/{collectionId}": {
        get: {
          tags: ["Collections"],
          summary: "Collection",
          operationId: "describeCollection",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "f-metadata"),
            ref("parameters", "map"),
            ref("parameters", "token"),
          ],
          responses: {
            "200": { description: "The collection.", content: json("collectionInfo") },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
            "503": ref("responses", "Busy"),
          },
        },
      },
      "/collections/{collectionId}/tiles": {
        get: {
          tags: ["Vector tiles"],
          summary: "Vector tilesets of a collection",
          operationId: "collection.vector.getTileSetsList",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "f-metadata"),
            ref("parameters", "map"),
            ref("parameters", "token"),
          ],
          responses: {
            "200": {
              description: "The tilesets of the collection.",
              content: json("tileSetsList"),
            },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
          },
        },
      },
      "/collections/{collectionId}/tiles/{tileMatrixSetId}": {
        get: {
          tags: ["Vector tiles"],
          summary: "Vector tileset of a collection",
          description:
            "The tileset metadata (OGC 2D Tile Matrix Set and Tileset Metadata), or TileJSON 3.0.0 with `f=tilejson`.",
          operationId: "collection.vector.getTileSet",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "tileMatrixSetId"),
            ref("parameters", "f-tileset"),
            ref("parameters", "map"),
            ref("parameters", "token"),
          ],
          responses: {
            "200": {
              description: "The tileset.",
              content: {
                "application/json": {
                  schema: { oneOf: [ref("schemas", "tileSet"), ref("schemas", "tileJson")] },
                },
              },
            },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
          },
        },
      },
      "/collections/{collectionId}/tiles/{tileMatrixSetId}/{tileMatrix}/{tileRow}/{tileCol}": {
        get: {
          tags: ["Vector tiles"],
          summary: "Vector tile",
          description:
            "One Mapbox Vector Tile. An empty tile within the tile matrix set limits is a 204. Tiles outside the limits are a 404.",
          operationId: "collection.vector.getTile",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "tileMatrixSetId"),
            ref("parameters", "tileMatrix"),
            ref("parameters", "tileRow"),
            ref("parameters", "tileCol"),
            ref("parameters", "map"),
            ref("parameters", "token"),
          ],
          responses: {
            "200": {
              description: "The tile.",
              headers: {
                ETag: {
                  description: "A hash of the tile bytes.",
                  schema: { type: "string" },
                },
                "Cache-Control": {
                  description: BUILT_CACHE,
                  schema: { type: "string" },
                },
              },
              content: { [MVT]: { schema: { type: "string", format: "binary" } } },
            },
            "204": { description: "The tile is within the limits but has no features." },
            "304": { description: "The tile has not changed since the ETag in `If-None-Match`." },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
            "503": ref("responses", "Busy"),
          },
        },
      },
      "/collections/{collectionId}/map/tiles": {
        get: {
          tags: ["Map tiles"],
          summary: "Map tilesets of an imagery collection",
          operationId: "collection.map.getTileSetsList",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "f-metadata"),
            ref("parameters", "map"),
            ref("parameters", "token"),
          ],
          responses: {
            "200": {
              description: "The map tilesets of the collection.",
              content: json("tileSetsList"),
            },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
          },
        },
      },
      "/collections/{collectionId}/map/tiles/{tileMatrixSetId}": {
        get: {
          tags: ["Map tiles"],
          summary: "Map tileset of an imagery collection",
          description:
            "The tileset metadata (OGC 2D Tile Matrix Set and Tileset Metadata), or TileJSON 3.0.0 with `f=tilejson`.",
          operationId: "collection.map.getTileSet",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "tileMatrixSetId"),
            ref("parameters", "f-tileset"),
            ref("parameters", "map"),
            ref("parameters", "token"),
          ],
          responses: {
            "200": {
              description: "The tileset.",
              content: {
                "application/json": {
                  schema: { oneOf: [ref("schemas", "tileSet"), ref("schemas", "tileJson")] },
                },
              },
            },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
          },
        },
      },
      "/collections/{collectionId}/map/tiles/{tileMatrixSetId}/{tileMatrix}/{tileRow}/{tileCol}": {
        get: {
          tags: ["Map tiles"],
          summary: "Map tile",
          description:
            "One WebP map tile, read from the raster's build. A tile the build does not hold, or one outside the limits, is a 404.",
          operationId: "collection.map.getTile",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "tileMatrixSetId"),
            ref("parameters", "tileMatrix"),
            ref("parameters", "tileRow"),
            ref("parameters", "tileCol"),
            ref("parameters", "map"),
            ref("parameters", "token"),
          ],
          responses: {
            "200": {
              description: "The tile.",
              headers: {
                ETag: {
                  description: "A weak tag of the build and the tile.",
                  schema: { type: "string" },
                },
                "Cache-Control": {
                  description: BUILT_CACHE,
                  schema: { type: "string" },
                },
              },
              // WebP for photographic imagery, PNG for palette imagery (D-102).
              content: {
                "image/webp": { schema: { type: "string", format: "binary" } },
                "image/png": { schema: { type: "string", format: "binary" } },
              },
            },
            "304": { description: "The tile has not changed since the ETag in `If-None-Match`." },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
          },
        },
      },
      "/collections/{collectionId}/styles": {
        get: {
          tags: ["Styles"],
          summary: "Styles of a collection",
          description:
            "The layer's styles, shaped like the OGC API - Styles draft, with the default.",
          operationId: "collection.getStyles",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "map"),
            ref("parameters", "token"),
          ],
          responses: {
            "200": {
              description: "The styles.",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
          },
        },
      },
      "/collections/{collectionId}/styles/{styleId}": {
        get: {
          tags: ["Styles"],
          summary: "A style of a collection",
          description: "The layer drawn with this style, as a MapLibre style with no basemap.",
          operationId: "collection.getStyle",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "styleId"),
            ref("parameters", "f-style"),
            ref("parameters", "map"),
            ref("parameters", "token"),
          ],
          responses: {
            "200": {
              description: "The style.",
              content: { "application/vnd.mapbox.style+json": { schema: { type: "object" } } },
            },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
          },
        },
      },
      "/collections/{collectionId}/items": {
        get: {
          tags: ["Features"],
          summary: "Features of a collection",
          description:
            "A page of features as GeoJSON. Follow the `next` link for the following page. Attributes listed by the collection's queryables can be used as equality filters, `?name=value`, and in `filter`, a CQL2 expression. All filters must hold. Any other parameter is refused.",
          operationId: "getFeatures",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "limit"),
            ref("parameters", "bbox"),
            ref("parameters", "bbox-crs"),
            ref("parameters", "datetime"),
            ref("parameters", "filter"),
            ref("parameters", "filter-lang"),
            ref("parameters", "filter-crs"),
            ref("parameters", "crs"),
            ref("parameters", "cursor"),
            ref("parameters", "f-features"),
            ref("parameters", "map"),
            ref("parameters", "token"),
            ref("parameters", "api_key"),
          ],
          responses: {
            "200": {
              description: "The features.",
              headers: {
                "Content-Crs": ref("headers", "Content-Crs"),
                ETag: { description: "A hash of the response.", schema: { type: "string" } },
              },
              content: { [GEOJSON]: { schema: ref("schemas", "featureCollectionGeoJSON") } },
            },
            "304": { description: "Not changed since the ETag in `If-None-Match`." },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
            "503": ref("responses", "Busy"),
          },
        },
      },
      "/collections/{collectionId}/items/{featureId}": {
        get: {
          tags: ["Features"],
          summary: "A feature",
          description: "One feature by its id. A collection without a feature id has none.",
          operationId: "getFeature",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "featureId"),
            ref("parameters", "crs"),
            ref("parameters", "f-features"),
            ref("parameters", "map"),
            ref("parameters", "token"),
            ref("parameters", "api_key"),
          ],
          responses: {
            "200": {
              description: "The feature.",
              headers: {
                "Content-Crs": ref("headers", "Content-Crs"),
                ETag: { description: "A hash of the response.", schema: { type: "string" } },
              },
              content: { [GEOJSON]: { schema: ref("schemas", "featureGeoJSON") } },
            },
            "304": { description: "Not changed since the ETag in `If-None-Match`." },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
            "503": ref("responses", "Busy"),
          },
        },
      },
      "/collections/{collectionId}/queryables": {
        get: {
          tags: ["Features"],
          summary: "Queryables of a collection",
          description:
            "The attributes that can be used as equality filters on the items and in `filter`, as a JSON Schema.",
          operationId: "getQueryables",
          security: optionalAuth,
          parameters: [
            ref("parameters", "collectionId"),
            ref("parameters", "f-metadata"),
            ref("parameters", "map"),
            ref("parameters", "token"),
            ref("parameters", "api_key"),
          ],
          responses: {
            "200": {
              description: "The queryables.",
              content: { [SCHEMA_JSON]: { schema: { type: "object" } } },
            },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerToken: {
          type: "http",
          scheme: "bearer",
          description: "A tile token from `POST /api/tile-tokens`.",
        },
        tokenQuery: {
          type: "apiKey",
          in: "query",
          name: "token",
          description:
            "A tile token from `POST /api/tile-tokens`, for clients that cannot set headers.",
        },
        apiKeyQuery: {
          type: "apiKey",
          in: "query",
          name: "api_key",
          description: "An API key, for clients that cannot set headers.",
        },
      },
      headers: {
        "Content-Crs": {
          description: "The CRS of the geometries in the response, as `<URI>`.",
          schema: { type: "string" },
        },
      },
      parameters: {
        collectionId: {
          name: "collectionId",
          in: "path",
          required: true,
          description: "The collection (layer) identifier.",
          schema: { type: "string" },
        },
        styleId: {
          name: "styleId",
          in: "path",
          required: true,
          description: "The style identifier.",
          schema: { type: "string" },
        },
        "f-style": {
          name: "f",
          in: "query",
          required: false,
          description: "The style encoding. Only `mapbox` (a MapLibre style) is offered.",
          schema: { type: "string", enum: ["mapbox"] },
        },
        tileMatrixSetId: {
          name: "tileMatrixSetId",
          in: "path",
          required: true,
          description: "The tile matrix set identifier.",
          schema: { type: "string", enum: ["WebMercatorQuad"] },
        },
        tileMatrix: {
          name: "tileMatrix",
          in: "path",
          required: true,
          description: "The zoom level (tile matrix identifier) in WebMercatorQuad.",
          schema: { type: "string", pattern: "^[0-9]+$" },
          example: "5",
        },
        tileRow: {
          name: "tileRow",
          in: "path",
          required: true,
          description: "The row index of the tile, from the top (y).",
          schema: { type: "integer", minimum: 0 },
          example: 10,
        },
        tileCol: {
          name: "tileCol",
          in: "path",
          required: true,
          description: "The column index of the tile, from the left (x).",
          schema: { type: "integer", minimum: 0 },
          example: 15,
        },
        "f-metadata": {
          name: "f",
          in: "query",
          required: false,
          description: "The format of the response. Only JSON is offered.",
          schema: { type: "string", enum: ["json"] },
        },
        "f-tileset": {
          name: "f",
          in: "query",
          required: false,
          description:
            "`json` (the default) for OGC tileset metadata, `tilejson` for TileJSON 3.0.0.",
          schema: { type: "string", enum: ["json", "tilejson"] },
        },
        token: {
          name: "token",
          in: "query",
          required: false,
          description: "A tile token, as an alternative to `Authorization: Bearer`.",
          schema: { type: "string" },
        },
        api_key: {
          name: "api_key",
          in: "query",
          required: false,
          description: "An API key, as an alternative to `Authorization: Bearer`.",
          schema: { type: "string" },
        },
        map: {
          name: "map",
          in: "query",
          required: false,
          description:
            "The slug of a map the collection is read through. A public map opens its layers to everyone this way, also those that are not public themselves; without it they answer 404. The links and tile addresses in the answer carry it on.",
          schema: { type: "string" },
        },
        featureId: {
          name: "featureId",
          in: "path",
          required: true,
          description: "The feature id.",
          schema: { type: "string" },
        },
        limit: {
          name: "limit",
          in: "query",
          required: false,
          style: "form",
          explode: false,
          description:
            "The most features in the response. Larger values are cut to the server's maximum. A page of large features may end earlier: go on with its `next` link.",
          // The configured maximum (KARTA_FEATURES_MAX_LIMIT, D-088).
          schema: {
            type: "integer",
            minimum: 1,
            maximum: maxLimit,
            default: Math.min(DEFAULT_LIMIT, maxLimit),
          },
        },
        bbox: {
          name: "bbox",
          in: "query",
          required: false,
          style: "form",
          explode: false,
          description:
            "Only features that intersect the box: west, south, east, north (or 6 numbers with heights), in `bbox-crs`, CRS84 by default. West greater than east crosses the antimeridian.",
          // As Part 1 defines it (/req/core/fc-bbox-definition), which the
          // conformance suite checks: 4 to 6 items, not a oneOf of 4 or 6.
          schema: { type: "array", minItems: 4, maxItems: 6, items: { type: "number" } },
        },
        "bbox-crs": {
          name: "bbox-crs",
          in: "query",
          required: false,
          style: "form",
          explode: false,
          description: "The CRS of `bbox`, one of the collection's `crs`.",
          schema: { type: "string", format: "uri" },
        },
        datetime: {
          name: "datetime",
          in: "query",
          required: false,
          style: "form",
          explode: false,
          description:
            "An instant or an interval (RFC 3339, `..` for open ends) on the collection's time attribute. Without one, every feature matches.",
          schema: { type: "string" },
        },
        filter: {
          name: "filter",
          in: "query",
          required: false,
          style: "form",
          explode: false,
          description:
            "Only features for which this CQL2 expression is true, e.g. `population > 1000 AND name LIKE 'A%'` or `S_INTERSECTS(geom, BBOX(5, 50, 8, 53))`. Supported: comparisons of an attribute with a constant, AND, OR, NOT, IS NULL, LIKE, BETWEEN, IN and S_INTERSECTS. The names are the collection's queryables.",
          schema: { type: "string" },
        },
        "filter-lang": {
          name: "filter-lang",
          in: "query",
          required: false,
          style: "form",
          explode: false,
          description: "The encoding of `filter`.",
          schema: { type: "string", enum: [...FILTER_LANGS], default: FILTER_LANGS[0] },
        },
        "filter-crs": {
          name: "filter-crs",
          in: "query",
          required: false,
          style: "form",
          explode: false,
          description:
            "The CRS of the geometries in `filter`, one of the collection's `crs`; CRS84 by default.",
          schema: { type: "string", format: "uri" },
        },
        crs: {
          name: "crs",
          in: "query",
          required: false,
          style: "form",
          explode: false,
          description: "The CRS of the geometries in the response, one of the collection's `crs`.",
          schema: { type: "string", format: "uri" },
        },
        cursor: {
          name: "cursor",
          in: "query",
          required: false,
          description: "Where the page starts; taken from a `next` or `prev` link.",
          schema: { type: "string" },
        },
        "f-features": {
          name: "f",
          in: "query",
          required: false,
          description: "The format of the response. Only GeoJSON is offered.",
          schema: { type: "string", enum: ["json", "geojson"] },
        },
      },
      responses: {
        BadRequest: { description: "A parameter is invalid.", content: json("exception") },
        Unauthorized: {
          description: "The token presented is invalid or expired.",
          content: json("exception"),
        },
        NotFound: {
          description: "No such resource, or it is outside the tile matrix set limits.",
          content: json("exception"),
        },
        Busy: {
          description: "Too much is asked for just now, or the query took too long.",
          headers: {
            "Retry-After": {
              description: "Seconds until it is worth asking again.",
              schema: { type: "integer" },
            },
          },
          content: json("exception"),
        },
      },
      schemas: {
        exception: {
          type: "object",
          required: ["code"],
          properties: {
            code: { type: "string" },
            description: { type: "string" },
          },
        },
        link: {
          type: "object",
          required: ["href", "rel"],
          properties: {
            href: { type: "string" },
            rel: { type: "string" },
            type: { type: "string" },
            templated: { type: "boolean" },
            title: { type: "string" },
            hreflang: { type: "string" },
          },
        },
        links: { type: "array", items: ref("schemas", "link") },
        geometryGeoJSON: {
          type: "object",
          nullable: true,
          required: ["type"],
          properties: {
            type: {
              type: "string",
              enum: [
                "Point",
                "MultiPoint",
                "LineString",
                "MultiLineString",
                "Polygon",
                "MultiPolygon",
                "GeometryCollection",
              ],
            },
            coordinates: { type: "array", items: {} },
            geometries: { type: "array", items: { type: "object" } },
          },
        },
        featureGeoJSON: {
          type: "object",
          required: ["type", "geometry", "properties"],
          properties: {
            type: { type: "string", enum: ["Feature"] },
            id: { oneOf: [{ type: "string" }, { type: "number" }] },
            geometry: ref("schemas", "geometryGeoJSON"),
            properties: { type: "object", nullable: true },
            links: ref("schemas", "links"),
          },
        },
        featureCollectionGeoJSON: {
          type: "object",
          required: ["type", "features"],
          properties: {
            type: { type: "string", enum: ["FeatureCollection"] },
            features: { type: "array", items: ref("schemas", "featureGeoJSON") },
            links: ref("schemas", "links"),
            timeStamp: { type: "string", format: "date-time" },
            numberReturned: { type: "integer", minimum: 0 },
          },
        },
        landingPage: {
          type: "object",
          required: ["links"],
          properties: {
            title: { type: "string" },
            description: { type: "string" },
            links: ref("schemas", "links"),
          },
        },
        confClasses: {
          type: "object",
          required: ["conformsTo"],
          properties: { conformsTo: { type: "array", items: { type: "string" } } },
        },
        tileMatrixSetRef: {
          type: "object",
          required: ["id", "links"],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            uri: { type: "string" },
            crs: { type: "string" },
            links: ref("schemas", "links"),
          },
        },
        tileMatrixSets: {
          type: "object",
          required: ["tileMatrixSets"],
          properties: {
            tileMatrixSets: { type: "array", items: ref("schemas", "tileMatrixSetRef") },
            links: ref("schemas", "links"),
          },
        },
        tileMatrix: {
          type: "object",
          required: [
            "id",
            "scaleDenominator",
            "cellSize",
            "pointOfOrigin",
            "tileWidth",
            "tileHeight",
            "matrixWidth",
            "matrixHeight",
          ],
          properties: {
            id: { type: "string" },
            scaleDenominator: { type: "number" },
            cellSize: { type: "number" },
            cornerOfOrigin: { type: "string", enum: ["topLeft", "bottomLeft"] },
            pointOfOrigin: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
            tileWidth: { type: "integer" },
            tileHeight: { type: "integer" },
            matrixWidth: { type: "integer" },
            matrixHeight: { type: "integer" },
          },
        },
        tileMatrixSet: {
          type: "object",
          required: ["crs", "tileMatrices"],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            uri: { type: "string" },
            crs: { type: "string" },
            orderedAxes: { type: "array", items: { type: "string" } },
            wellKnownScaleSet: { type: "string" },
            tileMatrices: { type: "array", items: ref("schemas", "tileMatrix") },
            links: ref("schemas", "links"),
          },
        },
        extent: {
          type: "object",
          description:
            "Left out for a caller whose access to the collection is narrowed by a row rule: it is computed over every row.",
          properties: {
            spatial: {
              type: "object",
              properties: {
                bbox: {
                  type: "array",
                  items: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4 },
                },
                crs: { type: "string" },
              },
            },
            temporal: {
              type: "object",
              properties: {
                interval: {
                  type: "array",
                  items: {
                    type: "array",
                    items: { type: "string", format: "date-time", nullable: true },
                    minItems: 2,
                    maxItems: 2,
                  },
                },
                trs: { type: "string" },
              },
            },
          },
        },
        collectionInfo: {
          type: "object",
          required: ["id", "links"],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            description: { type: "string" },
            extent: ref("schemas", "extent"),
            dataType: { type: "string", enum: ["vector", "map"] },
            itemType: { type: "string", enum: ["feature"] },
            crs: { type: "array", items: { type: "string" } },
            storageCrs: { type: "string" },
            links: ref("schemas", "links"),
          },
        },
        collections: {
          type: "object",
          required: ["collections", "links"],
          properties: {
            collections: { type: "array", items: ref("schemas", "collectionInfo") },
            links: ref("schemas", "links"),
          },
        },
        tileMatrixLimits: {
          type: "object",
          required: ["tileMatrix", "minTileRow", "maxTileRow", "minTileCol", "maxTileCol"],
          properties: {
            tileMatrix: { type: "string" },
            minTileRow: { type: "integer", minimum: 0 },
            maxTileRow: { type: "integer", minimum: 0 },
            minTileCol: { type: "integer", minimum: 0 },
            maxTileCol: { type: "integer", minimum: 0 },
          },
        },
        tileSetItem: {
          type: "object",
          required: ["dataType", "links", "crs"],
          properties: {
            title: { type: "string" },
            dataType: { type: "string", enum: ["vector", "map"] },
            crs: { type: "string" },
            tileMatrixSetURI: { type: "string" },
            links: ref("schemas", "links"),
          },
        },
        tileSetsList: {
          type: "object",
          required: ["tilesets"],
          properties: {
            tilesets: { type: "array", items: ref("schemas", "tileSetItem") },
            links: ref("schemas", "links"),
          },
        },
        tileSet: {
          type: "object",
          required: ["dataType", "crs", "links"],
          properties: {
            title: { type: "string" },
            description: { type: "string" },
            dataType: { type: "string", enum: ["vector", "map"] },
            crs: { type: "string" },
            tileMatrixSetId: { type: "string" },
            tileMatrixSetURI: { type: "string" },
            tileMatrixSetLimits: { type: "array", items: ref("schemas", "tileMatrixLimits") },
            boundingBox: { type: "object" },
            minzoom: { type: "integer" },
            maxzoom: { type: "integer" },
            layers: { type: "array", items: { type: "object" } },
            links: ref("schemas", "links"),
          },
        },
        tileJson: {
          type: "object",
          required: ["tilejson", "tiles"],
          properties: {
            tilejson: { type: "string" },
            name: { type: "string" },
            tiles: { type: "array", items: { type: "string" } },
            minzoom: { type: "integer" },
            maxzoom: { type: "integer" },
            bounds: { type: "array", items: { type: "number" } },
            vector_layers: { type: "array", items: { type: "object" } },
          },
        },
      },
    },
  };
}
