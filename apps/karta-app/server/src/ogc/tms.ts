/**
 * The WebMercatorQuad tile matrix set (OGC 17-083r4, Annex D.1), the only
 * tiling scheme kartaCMS serves (version 1: Web Mercator only).
 */

export const WEB_MERCATOR_QUAD_ID = "WebMercatorQuad";
export const WEB_MERCATOR_QUAD_URI =
  "http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad";
export const EPSG_3857 = "http://www.opengis.net/def/crs/EPSG/0/3857";
export const CRS84 = "http://www.opengis.net/def/crs/OGC/1.3/CRS84";
export const MAX_TILE_MATRIX = 24;

/** Web Mercator stops at this latitude: the square world of tile 0/0/0. */
export const MAX_LATITUDE = 85.0511287798066;

const ORIGIN = 20037508.3427892;

/**
 * Scale denominator and cell size for tile matrices 0–24, exactly as in the
 * official JSON (schemas.opengis.net/tms/2.0/json/examples/tilematrixset/
 * WebMercatorQuad.json, mirrored in github.com/opengeospatial/2D-Tile-Matrix-Set).
 * The published values carry 15 significant digits and are not all the
 * correctly rounded result of 2πR/256/2^z, so they are copied, not computed:
 * clients compare tile matrix sets by value.
 */
const MATRICES: readonly (readonly [scaleDenominator: number, cellSize: number])[] = [
  [559082264.028717, 156543.033928041],
  [279541132.014358, 78271.5169640204],
  [139770566.007179, 39135.7584820102],
  [69885283.0035897, 19567.8792410051],
  [34942641.5017948, 9783.93962050256],
  [17471320.7508974, 4891.96981025128],
  [8735660.37544871, 2445.98490512564],
  [4367830.18772435, 1222.99245256282],
  [2183915.09386217, 611.49622628141],
  [1091957.54693108, 305.748113140704],
  [545978.773465544, 152.874056570352],
  [272989.386732772, 76.4370282851762],
  [136494.693366386, 38.2185141425881],
  [68247.346683193, 19.109257071294],
  [34123.6733415964, 9.55462853564703],
  [17061.8366707982, 4.77731426782351],
  [8530.91833539913, 2.38865713391175],
  [4265.45916769956, 1.19432856695587],
  [2132.72958384978, 0.597164283477939],
  [1066.36479192489, 0.29858214173897],
  [533.182395962445, 0.149291070869485],
  [266.591197981222, 0.0746455354347424],
  [133.295598990611, 0.0373227677173712],
  [66.6477994953056, 0.0186613838586856],
  [33.3238997476528, 0.0093306919293428],
];

export interface TileMatrix {
  id: string;
  scaleDenominator: number;
  cellSize: number;
  pointOfOrigin: [number, number];
  tileWidth: number;
  tileHeight: number;
  matrixWidth: number;
  matrixHeight: number;
}

export interface TileMatrixSet {
  id: string;
  title: string;
  uri: string;
  crs: string;
  orderedAxes: [string, string];
  wellKnownScaleSet: string;
  tileMatrices: TileMatrix[];
}

/** The tile matrix set definition, in the TMS 2.0 JSON encoding. */
export function webMercatorQuad(): TileMatrixSet {
  return {
    id: WEB_MERCATOR_QUAD_ID,
    title: "Google Maps Compatible for the World",
    uri: WEB_MERCATOR_QUAD_URI,
    crs: EPSG_3857,
    orderedAxes: ["X", "Y"],
    wellKnownScaleSet: "http://www.opengis.net/def/wkss/OGC/1.0/GoogleMapsCompatible",
    tileMatrices: MATRICES.map(([scaleDenominator, cellSize], z) => ({
      id: String(z),
      scaleDenominator,
      cellSize,
      pointOfOrigin: [-ORIGIN, ORIGIN],
      tileWidth: 256,
      tileHeight: 256,
      matrixWidth: 2 ** z,
      matrixHeight: 2 ** z,
    })),
  };
}

export function scaleDenominator(z: number): number | undefined {
  return MATRICES[z]?.[0];
}

export function cellSize(z: number): number | undefined {
  return MATRICES[z]?.[1];
}

/** The tile column containing a longitude, clamped to the matrix. */
export function lonToCol(lon: number, z: number): number {
  const n = 2 ** z;
  return clamp(Math.floor(((lon + 180) / 360) * n), 0, n - 1);
}

/** The tile row containing a latitude (row 0 is the north edge), clamped to the matrix. */
export function latToRow(lat: number, z: number): number {
  const n = 2 ** z;
  const phi = (clamp(lat, -MAX_LATITUDE, MAX_LATITUDE) * Math.PI) / 180;
  const y = (1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2;
  return clamp(Math.floor(y * n), 0, n - 1);
}

export interface TileMatrixLimits {
  tileMatrix: string;
  minTileRow: number;
  maxTileRow: number;
  minTileCol: number;
  maxTileCol: number;
}

/**
 * Row and column limits per tile matrix, minZoom..maxZoom. A WGS84 extent
 * [west, south, east, north] narrows them; without one, each tile matrix is
 * whole. An extent crossing the antimeridian (west > east) keeps every column.
 */
export function tileMatrixSetLimits(
  extent: readonly number[] | null | undefined,
  minZoom: number,
  maxZoom: number,
): TileMatrixLimits[] {
  const bbox = validExtent(extent);
  const limits: TileMatrixLimits[] = [];
  for (let z = Math.max(0, minZoom); z <= Math.min(MAX_TILE_MATRIX, maxZoom); z++) {
    const last = 2 ** z - 1;
    if (!bbox) {
      limits.push({
        tileMatrix: String(z),
        minTileRow: 0,
        maxTileRow: last,
        minTileCol: 0,
        maxTileCol: last,
      });
      continue;
    }
    const [w, s, e, n] = bbox;
    const crosses = w > e;
    limits.push({
      tileMatrix: String(z),
      minTileRow: latToRow(n, z),
      maxTileRow: latToRow(s, z),
      minTileCol: crosses ? 0 : lonToCol(w, z),
      maxTileCol: crosses ? last : lonToCol(e, z),
    });
  }
  return limits;
}

/** The extent as four finite numbers in range, or undefined. */
export function validExtent(
  extent: readonly (number | null)[] | null | undefined,
): [number, number, number, number] | undefined {
  if (extent?.length !== 4) return undefined;
  const [w, s, e, n] = extent;
  if (![w, s, e, n].every((v) => typeof v === "number" && Number.isFinite(v))) return undefined;
  const box = [w, s, e, n] as [number, number, number, number];
  if (box[1] > box[3] || box[1] < -90 || box[3] > 90 || box[0] < -180 || box[2] > 180) {
    return undefined;
  }
  return box;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
