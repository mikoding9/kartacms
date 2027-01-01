/** For the tests of recipes: three layers, a recipe over them, and what the server says of it. */
import { checkRecipe, geometryFamily, type Recipe, rasterShape } from "@karta/job-types/recipe";
import type { ToolManifest } from "@karta/job-types/tool";
import type { Layer, LayerSchedule } from "../api/types.ts";
import { makeLayer, type StubHandler } from "../test/utils.tsx";
import type { InstalledTool, LayerRecipe } from "./api.ts";

const uuid = (digit: number) => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`;

const uploaded = (digit: number, title: string, geometryType: string, fields: [string, string][]) =>
  makeLayer({
    id: uuid(digit),
    slug: title.toLowerCase().replaceAll(" ", "-"),
    title,
    geometryType,
    sourceType: "upload",
    sourceSchema: "karta_data",
    primaryKey: "karta_fid",
    attributes: [["karta_fid", "bigint"], ...fields].map(([name = "", type = ""]) => ({
      name,
      type,
    })),
    canExport: true,
  });

export const SCHOOLS = uploaded(2, "Schools", "Point", [
  ["name", "text"],
  ["level", "text"],
  ["pupils", "integer"],
]);
export const FLOODS = uploaded(3, "Flood zones", "MultiPolygon", [
  ["risk", "text"],
  ["depth", "double precision"],
]);
export const DISTRICTS = uploaded(4, "Districts", "MultiPolygon", [
  ["name", "text"],
  ["population", "integer"],
]);
const raster = (digit: number, title: string, categorical: boolean): Layer => {
  const settings = { kind: "data" as const, band: 1, ...(categorical && { categorical }) };
  return makeLayer({
    id: uuid(digit),
    slug: title.toLowerCase().replaceAll(" ", "-"),
    title,
    kind: "raster",
    sourceType: "upload",
    geometryColumn: null,
    geometryType: null,
    attributes: [],
    uploadId: uuid(digit),
    canExport: true,
    raster: {
      inspection: {
        driver: "GTiff",
        width: 4000,
        height: 3000,
        bands: [],
        crs: "EPSG:32748",
        resolution: [30, -30],
        extent4326: [106.5, -7, 107.5, -6],
      },
      settings,
      proposed: settings,
      statistics: categorical ? { min: 0, max: 200 } : { min: 2, max: 2958 },
    },
  });
};
export const ELEVATION = raster(5, "Elevation", false);
export const LANDCOVER = raster(6, "Land cover", true);
export const RASTERS: Layer[] = [ELEVATION, LANDCOVER];

/** Cut down from tools/available-land. */
export const LAND_TOOL: ToolManifest = {
  contract: 1,
  name: "available-land",
  version: "0.1.0",
  title: "Available land for wind or solar",
  description:
    "How much land in each region could hold wind or solar parks, and how many megawatts at most.",
  inputs: [
    { name: "regions", kind: "vector", geometry: "polygon", title: "Regions" },
    {
      name: "landcover",
      kind: "raster",
      title: "Land cover",
      description: "One band of whole numbers, each a class of land.",
    },
    {
      name: "excluded_areas",
      kind: "vector",
      geometry: "polygon",
      title: "Excluded areas",
      required: false,
      whenAbsent: "Protected areas count as available, so the result will be too high.",
    },
  ],
  params: {
    type: "object",
    additionalProperties: false,
    required: ["technology", "region_field"],
    properties: {
      technology: { type: "string", enum: ["onshore_wind", "solar"], title: "Technology" },
      region_field: {
        type: "string",
        title: "Field that names a region",
        "x-karta-field": { input: "regions", types: ["text", "integer"] },
      },
      excluded_name: {
        type: "string",
        title: "Field that names an excluded area",
        "x-karta-field": { input: "excluded_areas" },
      },
      mw_per_km2: {
        type: "number",
        exclusiveMinimum: 0,
        maximum: 1000,
        title: "Megawatts per km²",
        description: "Empty: 3 for wind, 4.6 for solar (PyPSA-Earth).",
      },
      settlement_classes: {
        type: "array",
        items: { type: "integer", minimum: 0, maximum: 255 },
        maxItems: 100,
        uniqueItems: true,
        default: [50],
        title: "Settlement classes",
        description: "What the distance is measured from. 50 is built-up in Copernicus.",
      },
      cell_m: {
        type: "number",
        minimum: 10,
        maximum: 1000,
        default: 100,
        title: "Cell size, in metres",
      },
    },
  },
  output: {
    geometry: "polygon",
    keepsFieldsOf: "regions",
    fields: [
      { name: "available_km2", type: "number", title: "Available land (km²)" },
      { name: "p_nom_max_mw", type: "number", title: "Installable at most (MW)" },
    ],
  },
};
export const installed = (overrides: Partial<InstalledTool> = {}): InstalledTool => ({
  name: LAND_TOOL.name,
  title: LAND_TOOL.title,
  description: LAND_TOOL.description ?? null,
  version: LAND_TOOL.version,
  image: "ghcr.io/example/available-land:0.1.0",
  state: "ok",
  message: null,
  seenAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  manifest: LAND_TOOL,
  ...overrides,
});

export const LAYERS: Layer[] = [SCHOOLS, FLOODS, DISTRICTS];
export const BY_ID = new Map([...LAYERS, ...RASTERS].map((layer) => [layer.id, layer]));

/** A layer made from the three by RECIPE. */
export const MADE: Layer = {
  ...uploaded(9, "Schools near floods", "Point", [
    ["name", "text"],
    ["level", "text"],
    ["pupils", "integer"],
    ["district", "text"],
  ]),
  hasRecipe: true,
  canEdit: false,
  editBlock: "has_recipe",
  editing: null,
};

export const RECIPE: Recipe = {
  version: 1,
  source: SCHOOLS.id,
  steps: [
    { tool: "select", layer: FLOODS.id, relation: "near", distance: 2000, keep: "matching" },
    {
      tool: "join",
      layer: DISTRICTS.id,
      relation: "within",
      take: [{ field: "name", as: "district" }],
    },
  ],
};

const source = (layer: Layer) => ({
  id: layer.id,
  title: layer.title,
  readable: true,
  current: true,
});

export const layerRecipe = (overrides: Partial<LayerRecipe> = {}): LayerRecipe => ({
  recipe: RECIPE,
  sources: [source(SCHOOLS), source(FLOODS), source(DISTRICTS)],
  current: true,
  follow: true,
  stopped: null,
  madeAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  stepCounts: [1284, 97, 97],
  usedTools: [],
  owner: null,
  bytes: 0,
  lastRun: null,
  ...overrides,
});

/** A made layer's schedule: always there, without an address. */
export const madeSchedule = (overrides: Partial<LayerSchedule> = {}): LayerSchedule => ({
  url: null,
  headerName: null,
  hasHeader: false,
  every: null,
  atMinute: 0,
  atHour: 3,
  onWeekday: 1,
  enabled: true,
  stopped: false,
  nextRunAt: null,
  lastRunAt: null,
  endedAt: null,
  lastStatus: null,
  lastError: null,
  failures: 0,
  jobId: null,
  setBy: null,
  ...overrides,
});

/** POST /api/recipes/check, as the server does it for someone who can use the three layers. */
export const checkRoute: StubHandler = ({ body }) => {
  const { steps, problems } = checkRecipe(
    (body as { recipe: unknown }).recipe,
    new Map(
      [...LAYERS, ...RASTERS].map((layer) => [
        layer.id,
        layer.kind === "raster"
          ? rasterShape(layer.raster)
          : {
              kind: "vector",
              geometryFamily: geometryFamily(layer.geometryType),
              fields: layer.attributes,
            },
      ]),
    ),
    new Map([[LAND_TOOL.name, LAND_TOOL]]),
  );
  return { body: { steps, problems, sources: [] } };
};
