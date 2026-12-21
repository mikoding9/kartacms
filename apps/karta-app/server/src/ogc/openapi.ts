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
 */

const MVT = "application/vnd.mapbox-vector-tile";
const OPENAPI_JSON = "application/vnd.oai.openapi+json;version=3.0";

const ref = (kind: "schemas" | "parameters" | "responses", name: string) => ({
  $ref: `#/components/${kind}/${name}`,
});

const json = (schemaName: string) => ({
  "application/json": { schema: ref("schemas", schemaName) },
});

/** Anonymous access, or a tile token in either place. */
const optionalAuth = [{}, { bearerToken: [] }, { tokenQuery: [] }];

export function openApiDocument(ogcBaseUrl: string): Record<string, unknown> {
  return {
    openapi: "3.0.3",
    info: {
      title: "kartaCMS OGC API",
      version: "1.0.0",
      description:
        "OGC API - Tiles 1.0 (vector tiles in WebMercatorQuad) for the layers published by this kartaCMS instance. Private layers need a tile token, sent as `Authorization: Bearer <token>` or as the `token` query parameter.",
      license: { name: "AGPL-3.0", url: "https://www.gnu.org/licenses/agpl-3.0.html" },
    },
    servers: [{ url: ogcBaseUrl }],
    tags: [
      { name: "Capabilities", description: "Landing page, API definition and conformance." },
      { name: "Tile matrix sets", description: "The tiling schemes the API supports." },
      { name: "Collections", description: "The layers available from this API." },
      { name: "Vector tiles", description: "Tilesets and tiles of each collection." },
      { name: "Styles", description: "The styles of each collection (read-only)." },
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
            "The layers the caller may read: public layers, and with a tile token the layers it grants.",
          operationId: "getCollectionsList",
          security: optionalAuth,
          parameters: [ref("parameters", "f-metadata"), ref("parameters", "token")],
          responses: {
            "200": { description: "The collections.", content: json("collections") },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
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
            ref("parameters", "token"),
          ],
          responses: {
            "200": { description: "The collection.", content: json("collectionInfo") },
            "400": ref("responses", "BadRequest"),
            "401": ref("responses", "Unauthorized"),
            "404": ref("responses", "NotFound"),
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
                "Cache-Control": { schema: { type: "string" } },
              },
              content: { [MVT]: { schema: { type: "string", format: "binary" } } },
            },
            "204": { description: "The tile is within the limits but has no features." },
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
          parameters: [ref("parameters", "collectionId"), ref("parameters", "token")],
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
            dataType: { type: "string", enum: ["vector"] },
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
            dataType: { type: "string", enum: ["vector"] },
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
            dataType: { type: "string", enum: ["vector"] },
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
