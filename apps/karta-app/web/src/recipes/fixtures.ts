/** For the tests of recipes: three layers, a recipe over them, and what the server says of it. */
import { checkRecipe, geometryFamily, type Recipe } from "@karta/job-types/recipe";
import type { Layer, LayerSchedule } from "../api/types.ts";
import { makeLayer, type StubHandler } from "../test/utils.tsx";
import type { LayerRecipe } from "./api.ts";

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
export const LAYERS: Layer[] = [SCHOOLS, FLOODS, DISTRICTS];
export const BY_ID = new Map(LAYERS.map((layer) => [layer.id, layer]));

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
      LAYERS.map((layer) => [
        layer.id,
        { geometryFamily: geometryFamily(layer.geometryType), fields: layer.attributes },
      ]),
    ),
  );
  return { body: { steps, problems, sources: [] } };
};
