/**
 * Coordinate reference systems of OGC API Features Part 2 (D-088).
 *
 * CRS84 (longitude, latitude) is the default. EPSG geographic systems such as
 * EPSG:4326 are in their authority's axis order, latitude first: `latLon`.
 * Which EPSG codes are geographic is read from `spatial_ref_sys` once per SRID
 * for the life of the process, never per request.
 */
import { sql } from "drizzle-orm";
import { escapeLike } from "../catalogue/service.js";
import type { Db } from "../db/client.js";

export const CRS84 = "http://www.opengis.net/def/crs/OGC/1.3/CRS84";

const EPSG_PREFIX = "http://www.opengis.net/def/crs/EPSG/0/";

export function epsgUri(srid: number): string {
  return `${EPSG_PREFIX}${srid}`;
}

/** A CRS as the data service uses it: the SRID, and whether axes are latitude first. */
export interface ParsedCrs {
  srid: number;
  latLon: boolean;
}

/** Known SRIDs: true when geographic. Filled from spatial_ref_sys as SRIDs are met. */
const geographic = new Map<number, boolean>([
  [4326, true],
  [3857, false],
]);

const EPSG_CURIE = /^\[EPSG:(\d{1,9})\]$/;
const EPSG_URI = /^http:\/\/www\.opengis\.net\/def\/crs\/EPSG\/0\/(\d{1,9})$/;

/**
 * Parses a CRS URI, or the `[EPSG:<n>]` safe CURIE (`crs` and `bbox-crs`).
 * `latLon` is exact for SRIDs already met; the service resolves the others
 * (`resolveCrs`) before it builds SQL, so a route need not wait for it.
 */
export function parseCrs(uri: string): ParsedCrs | undefined {
  const text = uri.trim();
  if (text === CRS84 || text === "[OGC:CRS84]") return { srid: 4326, latLon: false };
  const match = EPSG_CURIE.exec(text) ?? EPSG_URI.exec(text);
  if (!match?.[1]) return undefined;
  const srid = Number(match[1]);
  if (!Number.isSafeInteger(srid) || srid <= 0) return undefined;
  return { srid, latLon: geographic.get(srid) ?? false };
}

/** The CRS list of a collection, in order, without duplicates (D-088). */
export function featureCrs(layer: { srid: number | null }, extra: readonly number[]): string[] {
  const list = [CRS84, epsgUri(4326), epsgUri(3857)];
  if (layer.srid) list.push(epsgUri(layer.srid));
  for (const srid of extra) list.push(epsgUri(srid));
  return [...new Set(list)];
}

/** Reads, and remembers, whether each SRID is geographic; SRIDs not in spatial_ref_sys are left out. */
async function loadGeographic(
  db: Db,
  srids: readonly number[],
): Promise<Map<number, { geographic: boolean; epsg: boolean }>> {
  const result = await db.execute<{ srid: number; geographic: boolean; epsg: boolean }>(sql`
    select srid,
      (srtext like 'GEOGCS%' or srtext like 'GEOGCRS%' or proj4text like '+proj=longlat%') as geographic,
      (upper(auth_name) = 'EPSG' and auth_srid = srid) as epsg
    from spatial_ref_sys
    where srid = any(${sql.param([...srids])}::integer[])
  `);
  const found = new Map<number, { geographic: boolean; epsg: boolean }>();
  for (const row of result.rows) {
    const srid = Number(row.srid);
    geographic.set(srid, row.geographic);
    found.set(srid, { geographic: row.geographic, epsg: row.epsg });
  }
  return found;
}

/** Whether an SRID is geographic; one lookup per SRID per process. Unknown SRIDs are not. */
export async function isGeographic(db: Db, srid: number): Promise<boolean> {
  const known = geographic.get(srid);
  if (known !== undefined) return known;
  const found = await loadGeographic(db, [srid]);
  return found.get(srid)?.geographic ?? false;
}

/**
 * The axis order of a parsed CRS, made exact. SRID 4326 is either CRS84 or
 * EPSG:4326, and the parse already says which; any other EPSG geographic CRS
 * is latitude first.
 */
export async function resolveCrs(db: Db, crs: ParsedCrs): Promise<ParsedCrs> {
  if (crs.srid === 4326) return crs;
  return { srid: crs.srid, latLon: await isGeographic(db, crs.srid) };
}

/**
 * Parses `KARTA_FEATURES_EXTRA_CRS`-style text: comma-separated EPSG codes,
 * bare or as `EPSG:<n>`. Throws on anything else.
 */
export function parseExtraCrsList(text: string): number[] {
  const codes: number[] = [];
  for (const part of text.split(",")) {
    const item = part.trim();
    if (item === "") continue;
    const match = /^(?:EPSG:)?(\d{1,9})$/i.exec(item);
    const code = match?.[1] ? Number(match[1]) : Number.NaN;
    if (!Number.isSafeInteger(code) || code <= 0) {
      throw new Error(`"${item}" is not an EPSG code`);
    }
    codes.push(code);
  }
  return [...new Set(codes)];
}

/**
 * Checks the extra CRS list against spatial_ref_sys at startup (D-088): an
 * unknown code stops the start with a clear message.
 */
export async function validateExtraCrs(db: Db, codes: readonly number[]): Promise<void> {
  if (codes.length === 0) return;
  const found = await loadGeographic(db, codes);
  const missing = codes.filter((c) => !found.get(c)?.epsg);
  if (missing.length > 0) {
    throw new Error(
      `KARTA_FEATURES_EXTRA_CRS: ${missing.map((c) => `EPSG:${c}`).join(", ")} ${
        missing.length === 1 ? "is" : "are"
      } not an EPSG system in spatial_ref_sys.`,
    );
  }
}

/** A coordinate system as people choose it. */
export interface CoordinateSystem {
  srid: number;
  code: string;
  name: string;
}

export type FindCoordinateSystems = (q: string, limit: number) => Promise<CoordinateSystem[]>;

/** Offered before anything is typed: WGS 84 and Web Mercator. */
const USUAL_SRIDS = [4326, 3857];

/**
 * The systems with every word of `q` in their name or code (D-281). "wgs84" and
 * "lambert93" are found too: each word is also looked for in the name without its
 * spaces, underscores and hyphens. Without a definition, or with geocentric
 * coordinates, a system can't be a file's.
 */
export async function findCoordinateSystems(
  db: Db,
  q: string,
  limit: number,
): Promise<CoordinateSystem[]> {
  const words = q.split(/[\s,]+/).filter(Boolean);
  const patterns = words.map((word) => `%${escapeLike(word)}%`);
  const numbers = words.flatMap((word) => /^(?:epsg:)?(\d{1,6})$/i.exec(word)?.[1] ?? []);
  const wanted = words.length
    ? sql`concat_ws(' ', name, code, translate(name, ' _-', '')) ilike all (${sql.param(patterns)}::text[])`
    : sql`srid = any (${sql.param(USUAL_SRIDS)}::integer[])`;
  const { rows } = await db.execute<{ srid: number; code: string; name: string }>(sql`
    select srid, code, name
    from (
      select srid, auth_name || ':' || auth_srid as code,
        -- The first quoted text is the system's own name, in a BOUNDCRS that of its source.
        -- Only the beginning is read: whole definitions are 7 MB, and take ten times as long.
        nullif(split_part(left(srtext, 200), '"', 2), '') as name
      from spatial_ref_sys
      where left(srtext, 7) not in ('GEOCCS[', 'GEODCRS')
    ) systems
    where name is not null and code is not null and ${wanted}
    order by srid = any (${sql.param(numbers.map(Number))}::integer[]) desc,
      code ilike 'EPSG:%' desc,
      name ilike '%(deprecated)%',
      -- What most files are in, before the many systems of one country.
      name like 'WGS 84%' desc,
      length(name),
      srid
    limit ${limit}
  `);
  return rows;
}
