/**
 * Feature editing (D-125 to D-128): insert, update and delete one feature of
 * an upload layer, and the edit log.
 *
 * One transaction per request:
 * 1. Lock the layer row (`FOR NO KEY UPDATE`: it blocks a re-ingest's swap and
 *    serialises edits of the layer, whose revision each one bumps), and check
 *    access, editability and `replace_active` under that lock.
 * 2. Prepare the geometry in its own statement (GeoJSON in WGS84 → the
 *    column's SRID, family and dimensions; `ST_IsValid`), so PostGIS's
 *    refusals are told apart from the values'.
 * 3. One DML statement on the table: identifiers quoted, values bound and
 *    coerced by PostgreSQL through `jsonb_populate_record`, the etag and both
 *    row rules in its WHERE, the write rule on the new row in its RETURNING.
 * 4. The edit log row, the revision bump and the catalog NOTIFY.
 *
 * Two rules, each the union of the teams' (D-166): the read rule says which
 * rows exist for the caller, the write rule which of those they may edit. A
 * row outside the read rule is answered exactly as one that is gone.
 *
 * After commit, a cached layer's purge or a published layer's rebuild is
 * enqueued (D-126).
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { and, desc, eq, inArray, lt, or, type SQL, sql } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import { can } from "../auth/roles.js";
import { type CachedLayer, type CatalogSnapshot, permissionsByTeam } from "../catalog/cache.js";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { JobRow, JobService } from "../jobs/service.js";
import { compileRowRule, type RuleLayer } from "../permissions/compile.js";
import {
  buildZoomLimits,
  layersBeingReplaced,
  recordBuild,
  recordPurge,
} from "../registry/layers.js";
import { teamsAccess } from "../tiles/access.js";
import {
  checkGeoJson,
  checkProperties,
  fitGeometry,
  type GeometryColumn,
  invalidGeometry,
  invalidValue,
} from "./edit-input.js";
import { EDIT_BLOCK_MESSAGES, structuralEditBlock } from "./editable.js";
import {
  type EditScope,
  editableSql,
  type FeatureIdKind,
  featureIdInfo,
  geometrySql,
  keyParam,
  parseKey,
  propertiesSql,
  ROW_ETAG,
  type Source,
  source,
} from "./query.js";

/** GeoJSON geometry, as the API takes and gives it. */
export type Geometry = Record<string, unknown>;

/** One feature as the item API gives it for editing (D-125). */
export interface Item {
  id: string | number;
  properties: Record<string, unknown>;
  geometry: Geometry | null;
  etag: string;
  /** The caller may edit it (D-166). */
  editable: boolean;
}

/** A GeoJSON Feature in WGS84, as the edit log keeps it (D-128). */
export interface LoggedFeature {
  type: "Feature";
  id: string | number;
  properties: Record<string, unknown>;
  geometry: Geometry | null;
}

export interface EditJson {
  id: string;
  featureId: string;
  action: "insert" | "update" | "delete";
  user: { id: string; name: string; email: string } | null;
  createdAt: string;
  before: LoggedFeature | null;
  after: LoggedFeature | null;
}

export interface EditInput {
  /** Only these attributes change on an update. */
  properties?: Record<string, unknown> | undefined;
  /** Absent: unchanged (update only). Null: no geometry. */
  geometry?: unknown;
}

export type EditUser = Pick<CurrentUser, "id" | "role" | "isAdmin" | "teams">;

export interface FeatureEditService {
  /**
   * One item under the read rule, `editable` as `scope` says; undefined when
   * absent, outside the rule, or the id cannot be one.
   */
  item(
    layer: CachedLayer,
    rowFilter: RowRule | null,
    fid: string,
    scope: EditScope,
  ): Promise<Item | undefined>;
  /**
   * Which of the layer's rows the caller may edit, from the catalog: for
   * `editable` on what they read. Each write checks again, from the database.
   */
  scope(
    user: EditUser,
    layer: CachedLayer,
    catalog: Pick<CatalogSnapshot, "permissionsByTeam">,
  ): EditScope;
  insert(
    user: EditUser,
    layerId: string,
    input: EditInput,
  ): Promise<{ item: Item; revision: number }>;
  update(
    user: EditUser,
    layerId: string,
    fid: string,
    etag: string | undefined,
    input: EditInput,
  ): Promise<{ item: Item; revision: number }>;
  remove(
    user: EditUser,
    layerId: string,
    fid: string,
    etag: string | undefined,
  ): Promise<{ revision: number }>;
  /** The layer's edit log, newest first (D-128). Admins only: the route checks. */
  edits(
    layerId: string,
    page: { limit: number; cursor?: string | undefined },
  ): Promise<{ edits: EditJson[]; next: string | null }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const layerNotFound = (id: string) =>
  new ApiError(404, "layer_not_found", `No layer with id ${id}.`);
export const itemNotFound = (fid: string) =>
  new ApiError(404, "item_not_found", `No feature with id ${fid} in this layer.`);

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type LayerRow = typeof schema.layers.$inferSelect;

/** What a write needs to know, settled under the layer's lock. */
interface WriteTarget {
  layer: LayerRow;
  src: Source;
  table: SQL;
  id: { column: string; kind: FeatureIdKind };
  /** Which rows the caller reads; null for the whole layer (admins). */
  readRule: RowRule | null;
  /** Which rows the caller may edit; null for all they read. */
  writeRule: RowRule | null;
}

/** The item JSON of the row `t`: id, properties, WGS84 geometry, etag, editable. */
function itemSql(
  target: { layer: RuleLayer; src: Source; id: { column: string } },
  scope: EditScope,
): SQL {
  return sql`json_build_object(
    'id', t.${sql.identifier(target.id.column)},
    'properties', ${propertiesSql(target.layer)},
    'geometry', ${geometrySql(target.src, { srid: 4326, latLon: false })},
    'etag', ${ROW_ETAG},
    'editable', ${editableSql(scope, target.layer)})`;
}

/** A rule as a condition on `t`; `true` without one. */
function ruleSql(rule: RowRule | null, layer: RuleLayer): SQL {
  return rule ? sql`(${compileRowRule(rule, layer)})` : sql`true`;
}

/** Whether the caller may edit the row `t`: within both rules. */
function mayEditSql(t: Pick<WriteTarget, "layer" | "readRule" | "writeRule">): SQL {
  return sql`(${ruleSql(t.readRule, t.layer)} and ${ruleSql(t.writeRule, t.layer)})`;
}

/** The same for the new row, in RETURNING: null counts as outside. */
function inScopeSql(t: Pick<WriteTarget, "layer" | "readRule" | "writeRule">): SQL {
  return sql`coalesce(${mayEditSql(t)}, false)`;
}

function feature(item: Item): LoggedFeature {
  return { type: "Feature", id: item.id, properties: item.properties, geometry: item.geometry };
}

/** The JSON of a returned item: the driver may give json as text or as an object. */
function parseItem(value: unknown): Item {
  return (typeof value === "string" ? JSON.parse(value) : value) as Item;
}

/** The edit log cursor: the newest row's (created_at as text, id). */
function encodeEditCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify([createdAt, id])).toString("base64url");
}

function decodeEditCursor(text: string): [string, string] | undefined {
  try {
    const value = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as unknown;
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/.test(
        value[0],
      ) &&
      typeof value[1] === "string" &&
      UUID.test(value[1])
    ) {
      return [value[0], value[1]];
    }
  } catch {
    // Not a cursor.
  }
  return undefined;
}

export function createFeatureEditService(
  db: Db,
  options: {
    dataSchema: string;
    jobs: Pick<JobService, "record" | "enqueue">;
    log?: ((message: string) => void) | undefined;
  },
): FeatureEditService {
  const log = options.log ?? ((m: string) => console.warn(`[karta-app] ${m}`));

  /** Locks the layer and settles who may write what (D-125); throws the refusals. */
  async function target(tx: Tx, user: EditUser, layerId: string): Promise<WriteTarget> {
    const [layer] = UUID.test(layerId)
      ? await tx
          .select()
          .from(schema.layers)
          .where(eq(schema.layers.id, layerId))
          .for("no key update")
      : [];
    if (!layer) throw layerNotFound(layerId);
    let readRule: RowRule | null = null;
    let writeRule: RowRule | null = null;
    if (!user.isAdmin) {
      // From the database, not the catalog cache: a change applies at once.
      const teamIds = user.teams.map((t) => t.id);
      const rows =
        teamIds.length > 0
          ? await tx
              .select({
                id: schema.permissions.id,
                teamId: schema.permissions.teamId,
                layerId: schema.permissions.layerId,
                rowFilter: schema.permissions.rowFilter,
                action: schema.permissions.action,
              })
              .from(schema.permissions)
              .where(
                and(
                  inArray(schema.permissions.teamId, teamIds),
                  eq(schema.permissions.layerId, layer.id),
                ),
              )
          : [];
      const catalog = {
        permissionsByTeam: permissionsByTeam(rows, new Map([[layer.id, layer]]), log),
      };
      const read = teamsAccess(teamIds, layer, catalog, "read");
      // Unknown and unreadable look the same (D-085).
      if (!read.read && layer.visibility !== "public") throw layerNotFound(layerId);
      const write = teamsAccess(teamIds, layer, catalog, "write");
      if (!can(user, "edit_features") || !write.read) {
        throw new ApiError(403, "write_required", "You do not have permission to edit this layer.");
      }
      // A public layer is read whole by everyone (D-083).
      readRule = read.read && layer.visibility !== "public" ? read.rowFilter : null;
      writeRule = write.rowFilter;
    }
    const block = structuralEditBlock(layer, options.dataSchema);
    if (block) throw new ApiError(409, "not_editable", EDIT_BLOCK_MESSAGES[block]);
    if ((await layersBeingReplaced(tx, [layer.id])).size > 0) {
      throw new ApiError(409, "replace_active", EDIT_BLOCK_MESSAGES.replace_active);
    }
    const id = featureIdInfo(layer);
    if (!id) throw new ApiError(409, "not_editable", EDIT_BLOCK_MESSAGES.no_feature_id);
    const src = source(layer);
    return { layer, src, table: src.table, id, readRule, writeRule };
  }

  /** The geometry as bound SQL for the column: hex EWKB, or null. Throws invalid_geometry. */
  async function geometryValue(tx: Tx, t: WriteTarget, value: unknown): Promise<SQL> {
    if (value === null) return sql`null`;
    const geojson = checkGeoJson(value);
    const { sourceSchema, sourceTable, geometryColumn } = t.layer;
    const columns = await tx.execute<{ type: string; dims: number; srid: number }>(sql`
      select type, coord_dimension as dims, srid from geometry_columns
      where f_table_schema = ${sourceSchema} and f_table_name = ${sourceTable}
        and f_geometry_column = ${geometryColumn}
    `);
    const column: GeometryColumn = columns.rows[0]
      ? { type: columns.rows[0].type, dims: Number(columns.rows[0].dims) }
      : { type: "GEOMETRY", dims: 2 };
    const fit = fitGeometry(geojson, column);
    let g = sql`ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(geojson)}::text), 4326)`;
    if (fit.single) g = sql`ST_GeometryN(${g}, 1)`;
    if (t.src.srid !== 4326) g = sql`ST_Transform(${g}, ${t.src.srid}::integer)`;
    g = {
      "2d": sql`ST_Force2D(${g})`,
      "3dz": sql`ST_Force3DZ(${g})`,
      "3dm": sql`ST_Force3DM(${g})`,
      "4d": sql`ST_Force4D(${g})`,
    }[fit.dims];
    if (fit.multi) g = sql`ST_Multi(${g})`;
    let row: { valid: boolean; reason: string | null; ewkb: string } | undefined;
    try {
      // A savepoint: a refusal here leaves the transaction usable for the message.
      row = await tx.transaction(async (sp) => {
        const result = await sp.execute<{ valid: boolean; reason: string | null; ewkb: string }>(
          sql`select ST_IsValid(g) as valid, ST_IsValidReason(g) as reason,
                encode(ST_AsEWKB(g), 'hex') as ewkb
              from (select ${g} as g) as s`,
        );
        return result.rows[0];
      });
    } catch (e) {
      const err = pgError(e);
      if (err) throw invalidGeometry(err.message.replace(/^[a-z_]+: /i, ""));
      throw e;
    }
    if (!row) throw invalidGeometry("PostGIS returned no geometry.");
    if (!row.valid) throw invalidGeometry(row.reason ?? "PostGIS finds it invalid.");
    return sql`${row.ewkb}::geometry`;
  }

  /** The record of the properties, coerced by PostgreSQL to the table's column types. */
  function record(t: WriteTarget, properties: Record<string, unknown>): SQL {
    return sql`jsonb_populate_record(null::${t.table}, ${JSON.stringify(properties)}::jsonb)`;
  }

  /**
   * Turns PostgreSQL's refusal of the DML into a 400 naming the attribute. A
   * data exception does not say which column; each property is tried alone.
   */
  async function refusal(
    e: unknown,
    t: WriteTarget,
    properties: Record<string, unknown>,
  ): Promise<never> {
    const err = pgError(e);
    if (!err?.code) throw e;
    const attribute = (name: string | undefined) =>
      name ? t.layer.attributes.find((a) => a.name === name) : undefined;
    if (err.code === "23502") {
      if (err.column === t.layer.geometryColumn) {
        throw invalidGeometry("This layer needs a geometry: it cannot be empty.");
      }
      const attr = attribute(err.column);
      throw new ApiError(400, "invalid_value", `${err.column ?? "A value"} cannot be empty.`, {
        attribute: attr?.name ?? err.column ?? "",
      });
    }
    if (err.code === "23505") {
      const name = /^Key \(([^)]+)\)=/.exec(err.detail ?? "")?.[1];
      throw new ApiError(
        400,
        "invalid_value",
        `${name ?? "A value"} must be unique: another feature has this value.`,
        { attribute: name ?? "" },
      );
    }
    if (err.code === "23514") {
      throw new ApiError(
        400,
        "invalid_value",
        `The values break the table's check ${err.constraint ?? ""}.`.replace(" .", "."),
        { attribute: err.column ?? "" },
      );
    }
    if (err.code === "42501") {
      throw new ApiError(
        409,
        "not_editable",
        "The app may not write to this layer's table yet. The worker grants it when it starts.",
      );
    }
    if (err.code.startsWith("22")) {
      for (const [name, value] of Object.entries(properties)) {
        const attr = attribute(name);
        if (!attr) continue;
        try {
          await db.execute(
            sql`select (${record(t, { [name]: value })}).${sql.identifier(name)} as v`,
          );
        } catch (probe) {
          const code = pgError(probe)?.code;
          if (code?.startsWith("22")) throw invalidValue(attr, code);
          throw probe;
        }
      }
      throw new ApiError(400, "invalid_value", err.message, { attribute: "" });
    }
    throw e;
  }

  /**
   * Why a change found no row to make. A row the caller doesn't read is
   * answered as one that is gone, so the two can't be told apart; one they
   * read but may not edit is 403; any other changed since its etag was read.
   */
  async function noMatch(tx: Tx, t: WriteTarget, key: string): Promise<ApiError> {
    const result = await tx.execute<{ item: unknown; in_scope: boolean }>(sql`
      select ${itemSql(t, true)} as item, ${inScopeSql(t)} as in_scope from ${t.table} t
      where t.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}
        and ${ruleSql(t.readRule, t.layer)}
    `);
    const row = result.rows[0];
    if (!row) return conflict(null);
    return row.in_scope ? conflict(parseItem(row.item)) : notEditable();
  }

  const conflict = (item: Item | null) =>
    new ApiError(412, "edit_conflict", "Someone changed this feature since you opened it.", {
      current: item,
    });

  const outOfScope = () =>
    new ApiError(403, "out_of_scope", "The new values are outside the rows you may edit.");

  const notEditable = () =>
    new ApiError(403, "row_not_editable", "You can read this feature but not edit it.");

  /**
   * Logs the edit, bumps the revision with the NOTIFY (D-126, D-128), and
   * records what keeps the layer's tiles fresh. Returns the revision and the
   * job to enqueue after commit.
   */
  async function finish(
    tx: Tx,
    t: WriteTarget,
    user: EditUser,
    edit: {
      featureId: string | number;
      action: "insert" | "update" | "delete";
      before: Item | null;
      after: Item | null;
    },
  ): Promise<{ revision: number; job?: JobRow | undefined }> {
    await tx.insert(schema.featureEdits).values({
      layerId: t.layer.id,
      featureId: String(edit.featureId),
      action: edit.action,
      userId: user.id,
      before: edit.before ? feature(edit.before) : null,
      after: edit.after ? feature(edit.after) : null,
    });
    const [bumped] = await tx
      .update(schema.layers)
      .set({ revision: sql`${schema.layers.revision} + 1` })
      .where(eq(schema.layers.id, t.layer.id))
      .returning({ revision: schema.layers.revision });
    if (!bumped) throw layerNotFound(t.layer.id);
    await notifyCatalog(tx, { entity: "layer", id: t.layer.id, action: "update" });
    let recorded: { job: JobRow; created: boolean } | undefined;
    if (t.layer.mode === "cached") {
      // Old tiles are unreachable at the new revision; the purge reclaims them (D-076).
      recorded = await recordPurge(tx, options.jobs, t.layer.id, "stale", user.id);
    } else if (t.layer.mode === "published") {
      // At the current build's maximum zoom, unless one is already queued (D-126).
      const [build] = t.layer.currentBuildId
        ? await tx
            .select({ maxZoom: schema.builds.maxZoom })
            .from(schema.builds)
            .where(eq(schema.builds.id, t.layer.currentBuildId))
        : [];
      const maxZoom = build?.maxZoom ?? buildZoomLimits(t.layer).default;
      recorded = await recordBuild(tx, options.jobs, t.layer.id, maxZoom, user.id);
    }
    return { revision: bumped.revision, job: recorded?.created ? recorded.job : undefined };
  }

  /** Runs the write in one transaction; enqueues its job after commit. */
  async function write<T extends { revision: number; job?: JobRow | undefined }>(
    work: (tx: Tx) => Promise<T>,
  ): Promise<Omit<T, "job">> {
    const { job, ...result } = await db.transaction(work);
    // After commit (D-061). A failure is recorded on the job, which can be retried.
    if (job) await options.jobs.enqueue(job);
    return result;
  }

  function keyOf(t: WriteTarget, fid: string): string {
    const key = parseKey(t.id.kind, fid);
    if (key === undefined) throw itemNotFound(fid);
    return key;
  }

  const etagRequired = () =>
    new ApiError(428, "etag_required", "Send the feature's etag in If-Match.");

  return {
    scope(user, layer, catalog) {
      if (structuralEditBlock(layer, options.dataSchema) || !featureIdInfo(layer)) return false;
      if (user.isAdmin) return true;
      if (!can(user, "edit_features")) return false;
      const write = teamsAccess(
        user.teams.map((t) => t.id),
        layer,
        catalog,
        "write",
      );
      return write.read && (write.rowFilter ?? true);
    },

    async item(layer, rowFilter, fid, scope) {
      const id = featureIdInfo(layer);
      if (!id) return undefined;
      const key = parseKey(id.kind, fid);
      if (key === undefined) return undefined;
      const src = source(layer);
      const result = await db.execute<{ item: unknown }>(sql`
        select ${itemSql({ layer, src, id }, scope)} as item from ${src.table} t
        where t.${sql.identifier(id.column)} = ${keyParam(id.kind, key)}
          and ${ruleSql(rowFilter, layer)}
        limit 1
      `);
      const row = result.rows[0];
      return row ? parseItem(row.item) : undefined;
    },

    async insert(user, layerId, input) {
      const properties = input.properties ?? {};
      return write(async (tx) => {
        const t = await target(tx, user, layerId);
        checkProperties(properties, t.layer, t.id.column);
        const geometry = await geometryValue(tx, t, input.geometry ?? null);
        const names = Object.keys(properties);
        const geom = t.layer.geometryColumn as string;
        const columns = [...names.map((n) => sql.identifier(n)), sql.identifier(geom)];
        const values = [...names.map((n) => sql`r.${sql.identifier(n)}`), geometry];
        let row: { item: unknown; in_scope: boolean } | undefined;
        try {
          // The id column is left to its default (karta_fid's sequence).
          const result = await tx.transaction((sp) =>
            sp.execute<{ item: unknown; in_scope: boolean }>(sql`
              insert into ${t.table} as t (${sql.join(columns, sql`, `)})
              select ${sql.join(values, sql`, `)} from ${record(t, properties)} as r
              returning ${itemSql(t, true)} as item, ${inScopeSql(t)} as in_scope
            `),
          );
          row = result.rows[0];
        } catch (e) {
          return refusal(e, t, properties);
        }
        if (!row) throw new Error("The insert returned no row.");
        if (!row.in_scope) throw outOfScope();
        const item = parseItem(row.item);
        const done = await finish(tx, t, user, {
          featureId: item.id,
          action: "insert",
          before: null,
          after: item,
        });
        return { item, ...done };
      });
    },

    async update(user, layerId, fid, etag, input) {
      const properties = input.properties ?? {};
      return write(async (tx) => {
        const t = await target(tx, user, layerId);
        if (etag === undefined) throw etagRequired();
        checkProperties(properties, t.layer, t.id.column);
        const key = keyOf(t, fid);
        const sets = Object.keys(properties).map(
          (n) => sql`${sql.identifier(n)} = r.${sql.identifier(n)}`,
        );
        if ("geometry" in input) {
          const geometry = await geometryValue(tx, t, input.geometry);
          sets.push(sql`${sql.identifier(t.layer.geometryColumn as string)} = ${geometry}`);
        }
        if (sets.length === 0) {
          throw new ApiError(400, "invalid_body", "Send properties, a geometry, or both.");
        }
        const where = sql`t.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}
          and ${ROW_ETAG} = ${etag}::text and ${mayEditSql(t)}`;
        let row: { before: unknown; item: unknown; in_scope: boolean } | undefined;
        try {
          const result = await tx.transaction((sp) =>
            sp.execute<{ before: unknown; item: unknown; in_scope: boolean }>(sql`
              with prior as (select ${itemSql(t, true)} as before from ${t.table} t where ${where})
              update ${t.table} as t set ${sql.join(sets, sql`, `)}
              from prior, ${record(t, properties)} as r
              where ${where}
              returning prior.before as before, ${itemSql(t, true)} as item, ${inScopeSql(t)} as in_scope
            `),
          );
          row = result.rows[0];
        } catch (e) {
          return refusal(e, t, properties);
        }
        if (!row) throw await noMatch(tx, t, key);
        if (!row.in_scope) throw outOfScope();
        const item = parseItem(row.item);
        const done = await finish(tx, t, user, {
          featureId: item.id,
          action: "update",
          before: parseItem(row.before),
          after: item,
        });
        return { item, ...done };
      });
    },

    async remove(user, layerId, fid, etag) {
      return write(async (tx) => {
        const t = await target(tx, user, layerId);
        if (etag === undefined) throw etagRequired();
        const key = keyOf(t, fid);
        const result = await tx.execute<{ item: unknown }>(sql`
          delete from ${t.table} as t
          where t.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}
            and ${ROW_ETAG} = ${etag}::text and ${mayEditSql(t)}
          returning ${itemSql(t, true)} as item
        `);
        const row = result.rows[0];
        if (!row) throw await noMatch(tx, t, key);
        const before = parseItem(row.item);
        return finish(tx, t, user, {
          featureId: before.id,
          action: "delete",
          before,
          after: null,
        });
      });
    },

    async edits(layerId, page) {
      const [layer] = UUID.test(layerId)
        ? await db
            .select({ id: schema.layers.id })
            .from(schema.layers)
            .where(eq(schema.layers.id, layerId))
        : [];
      if (!layer) throw layerNotFound(layerId);
      const e = schema.featureEdits;
      let after: SQL | undefined;
      if (page.cursor !== undefined) {
        const cursor = decodeEditCursor(page.cursor);
        if (!cursor) throw new ApiError(400, "invalid_cursor", "The cursor is not valid.");
        const [at, id] = cursor;
        const atSql = sql`${at}::timestamptz`;
        after = or(lt(e.createdAt, atSql), and(eq(e.createdAt, atSql), lt(e.id, id)));
      }
      const rows = await db
        .select({
          id: e.id,
          featureId: e.featureId,
          action: e.action,
          createdAt: e.createdAt,
          at: sql<string>`${e.createdAt}::text`,
          before: e.before,
          after: e.after,
          userId: schema.users.id,
          userName: schema.users.name,
          userEmail: schema.users.email,
        })
        .from(e)
        .leftJoin(schema.users, eq(schema.users.id, e.userId))
        .where(and(eq(e.layerId, layer.id), after))
        .orderBy(desc(e.createdAt), desc(e.id))
        .limit(page.limit + 1);
      const more = rows.length > page.limit;
      const shown = rows.slice(0, page.limit);
      const last = shown[shown.length - 1];
      return {
        edits: shown.map((r) => ({
          id: r.id,
          featureId: r.featureId,
          action: r.action,
          user:
            r.userId !== null && r.userName !== null && r.userEmail !== null
              ? { id: r.userId, name: r.userName, email: r.userEmail }
              : null,
          createdAt: r.createdAt.toISOString(),
          before: (r.before ?? null) as LoggedFeature | null,
          after: (r.after ?? null) as LoggedFeature | null,
        })),
        next: more && last ? encodeEditCursor(last.at, last.id) : null,
      };
    },
  };
}
