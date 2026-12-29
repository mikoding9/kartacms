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
 *    row rules in its WHERE, the write rule on the new row in its RETURNING,
 *    and beside it which of the fields' rules the new row breaks (D-180).
 * 4. The edit log row, the revision bump and the catalog NOTIFY.
 *
 * Two rules, each the union of the teams' (D-166): the read rule says which
 * rows exist for the caller, the write rule which of those they may edit. A
 * row outside the read rule is answered exactly as one that is gone.
 *
 * A registered table that an admin unlocked (D-192, D-193) takes the same steps,
 * for changes only, but another way through step 3: its triggers have a say and
 * other programs write to it, so the row is locked, changed and read again.
 *
 * After commit, a cached layer's purge or a published layer's rebuild is
 * enqueued (D-126). The edit log and restoring from it are in history.ts.
 */

import type { RowRule } from "@karta/job-types/row-rule";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { DatabaseError } from "pg";
import { hideWithFeature, itemToken } from "../attachments/data.js";
import type { CurrentUser } from "../auth/guard.js";
import { can } from "../auth/roles.js";
import { type CachedLayer, type CatalogSnapshot, permissionsByTeam } from "../catalog/cache.js";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import type { DbOrTx, JobRow, JobService } from "../jobs/service.js";
import { compileRowRule, type RuleLayer } from "../permissions/compile.js";
import { refuseRecipe } from "../recipes/made.js";
import {
  buildZoomLimits,
  layersBeingReplaced,
  recordBuild,
  recordPurge,
} from "../registry/layers.js";
import { checkTables, type TableCheck, tableEditBlock } from "../registry/table-check.js";
import { type LayerAccess, teamsAccess } from "../tiles/access.js";
import {
  checkGeoJson,
  checkProperties,
  fitGeometry,
  type GeometryColumn,
  invalidGeometry,
  invalidValue,
} from "./edit-input.js";
import { EDIT_BLOCK_MESSAGES, featureEditBlock, isRegisteredTable } from "./editable.js";
import {
  brokenTestsSql,
  changedSql,
  type RuleTest,
  ruledFields,
  rulesBroken,
  ruleTests,
  withDefaults,
} from "./form-rules.js";
import { createEditHistory, type EditHistory } from "./history.js";
import { hasPlainTable, NOT_PLAIN_MESSAGE } from "./plain-tables.js";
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

/** [west, south, east, north] of a GeoJSON geometry; null for one without coordinates. */
export function boundsOf(geometry: Geometry | null): [number, number, number, number] | null {
  let bounds: [number, number, number, number] | null = null;
  const walk = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    const [x, y] = value;
    if (typeof x === "number" && typeof y === "number") {
      bounds = bounds
        ? [
            Math.min(bounds[0], x),
            Math.min(bounds[1], y),
            Math.max(bounds[2], x),
            Math.max(bounds[3], y),
          ]
        : [x, y, x, y];
    } else value.forEach(walk);
  };
  const visit = (g: Geometry): void => {
    if (Array.isArray(g.geometries)) for (const part of g.geometries) visit(part as Geometry);
    else walk(g.coordinates);
  };
  if (geometry) visit(geometry);
  return bounds;
}

/**
 * The layer's extent with these bounds in it, so that a layer that started empty
 * (D-179) can be zoomed to. It only grows: a delete would mean reading the whole
 * table, which a replace does.
 */
function grownExtent([west, south, east, north]: [number, number, number, number]): SQL {
  const e = schema.layers.extent;
  // least and greatest pass over null, which an empty layer's extent is.
  return sql`array[
    least(${e}[1], ${west}::float8), least(${e}[2], ${south}::float8),
    greatest(${e}[3], ${east}::float8), greatest(${e}[4], ${north}::float8)
  ]::float8[]`;
}

export interface EditInput {
  /** Only these attributes change on an update. */
  properties?: Record<string, unknown> | undefined;
  /** Absent: unchanged (update only). Null: no geometry. */
  geometry?: unknown;
}

/** A feature as it was saved. */
export interface SavedItem {
  item: Item;
  revision: number;
  /** Which data the item is of, for its attachments; only where they are on (D-186). */
  data?: string;
}

export type EditUser = Pick<CurrentUser, "id" | "role" | "isAdmin" | "teams" | "key">;

export interface FeatureEditService extends EditHistory {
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
  insert(user: EditUser, layerId: string, input: EditInput): Promise<SavedItem>;
  update(
    user: EditUser,
    layerId: string,
    fid: string,
    etag: string | undefined,
    input: EditInput,
  ): Promise<SavedItem>;
  remove(
    user: EditUser,
    layerId: string,
    fid: string,
    etag: string | undefined,
  ): Promise<{ revision: number }>;
  /**
   * Settles in the caller's transaction what the person may do, or refuses, as
   * for an edit: for what hangs off a feature, such as its attachments (D-186).
   */
  target: EditTools["target"];
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const layerNotFound = (id: string) => notThere("layer", id);
export const itemNotFound = (fid: string) =>
  new ApiError(
    404,
    "item_not_found",
    "This feature doesn't exist, or you may not open it. Someone may have deleted it. Reload the page.",
    { id: fid },
  );

export const conflict = (item: Item | null) =>
  new ApiError(412, "edit_conflict", "Someone changed this feature since you opened it.", {
    current: item,
  });

export const outOfScope = () =>
  new ApiError(403, "out_of_scope", "The new values are outside the rows you may edit.");

export const notEditable = () =>
  new ApiError(
    403,
    "row_not_editable",
    "You can read this feature but not edit it. Ask an admin for the right to edit it.",
  );

/** A CHECK of the table refused the values. */
const checkBroken = (rule: string | undefined) =>
  `The table doesn't accept these values: they break ${rule ? `its rule “${rule}”` : "one of its rules"}. Change them, or ask whoever manages the table.`;

/** The refusals of a new row: outside the caller's rows first, so its rules say nothing of it. */
function assertAllowed(row: { in_scope: boolean; broken: number[] }, tests: RuleTest[]): void {
  if (!row.in_scope) throw outOfScope();
  if (row.broken.length > 0) throw rulesBroken(tests.filter((_, i) => row.broken.includes(i)));
}

/**
 * How long a change waits for a row or table of the user's that another program
 * holds (D-193), and for the layer, which another save may hold while it waits so.
 */
const LOCK_WAIT = "2s";

const rowBusy = () =>
  new ApiError(
    409,
    "row_busy",
    "Another program is changing this feature right now. Try again in a moment.",
  );

const layerBusy = () =>
  new ApiError(
    409,
    "row_busy",
    "Someone else's change to this layer is still being saved. Try again in a moment.",
  );

/** The table's own logic said no (D-193): a trigger, a constraint elsewhere, a missing right. */
const changeRefused = (reason: string) =>
  new ApiError(409, "change_refused", `The table refused the change: ${reason}`, { reason });

const readOnlyField = (name: string | null) =>
  new ApiError(
    400,
    "read_only_field",
    name === null
      ? "The shape can't be changed in this table."
      : `${name} can't be changed in this table.`,
    { attribute: name ?? "" },
  );

/**
 * The table an edit was made in, as the log names it. A registered table that is
 * dropped and made again keeps its name, not its number, and its rows are others.
 */
export function editedTable(layer: Pick<LayerRow, "sourceTable" | "sourceType" | "editing">) {
  return layer.sourceType === "postgis_table" && layer.editing
    ? `${layer.sourceTable}@${layer.editing.tableOid}`
    : layer.sourceTable;
}

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type LayerRow = typeof schema.layers.$inferSelect;

/** What a write needs to know, settled under the layer's lock. */
export interface WriteTarget {
  layer: LayerRow;
  src: Source;
  table: SQL;
  id: { column: string; kind: FeatureIdKind };
  /** Which rows the caller reads; null for the whole layer (admins). */
  readRule: RowRule | null;
  /** Which rows the caller may edit; null for all they read. */
  writeRule: RowRule | null;
  /** What a registered table allows (D-192); null for a table of kartaCMS's own. */
  check: TableCheck | null;
}

/** A row of the user's before and after a change, with whether it is still within the rules. */
export interface ChangedRow {
  before: LoggedRow;
  after: LoggedRow & { in_scope: boolean };
}

/** A row as the edit log takes it, straight from PostgreSQL: JavaScript would round big numbers. */
export type LoggedRow = {
  /** The item's JSON text. */
  item: string;
  /** The geometry as the table holds it, hex EWKB (D-181). */
  geometry: string | null;
};

/** An edit to log: a null `before` is an insert, a null `after` a delete. */
export interface LoggedEdit {
  action: "insert" | "update" | "delete";
  before: LoggedRow | null;
  after: LoggedRow | null;
}

/** What history.ts uses of this service. */
export interface EditTools {
  target(
    tx: Tx,
    user: EditUser,
    layerId: string,
    use?: TargetUse,
    registered?: RegisteredUse,
  ): Promise<WriteTarget>;
  /** Changes one row of a registered table; see `changeRegistered`. */
  changeRegistered(
    tx: Tx,
    t: WriteTarget,
    key: string,
    etag: string,
    values: { columns: readonly { name: string; value: SQL }[]; from: SQL },
    properties: Record<string, unknown>,
  ): Promise<ChangedRow>;
  write<T extends { revision: number; job?: JobRow | undefined }>(
    work: (tx: Tx) => Promise<T>,
  ): Promise<Omit<T, "job">>;
  finish(
    tx: Tx,
    t: WriteTarget,
    user: EditUser,
    edit: LoggedEdit,
  ): Promise<{ revision: number; job?: JobRow | undefined }>;
  refusal(tx: Tx, e: unknown, t: WriteTarget, properties: Record<string, unknown>): Promise<never>;
}

/**
 * What the caller's rights are settled for: a `write`, which locks the layer;
 * a `preview` of one, refused for the same reasons without the lock; or to
 * `read` the history, also while the data is being replaced.
 */
export type TargetUse = "write" | "preview" | "read";

/**
 * What the caller would do to a registered table (D-192). Only a `change` of a
 * row is ever let in; what doesn't say so is refused, as for a layer that can't
 * be edited, so nothing that hangs off a feature opens with the unlock.
 */
export type RegisteredUse = "change" | "add_or_delete" | "none";

/** The item JSON of the row `t`: id, properties, WGS84 geometry, etag, editable. */
export function itemSql(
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

/**
 * These properties of a JSON object as a row of the table: read only the columns
 * named. In a registered table the others are those of any row it has, since an
 * empty one would be refused by a domain that takes no null. The columns' types
 * aren't written out: PostgreSQL would ask for a right on their schemas.
 *
 * With `key`, that row is the one being edited. A save needs it: of a value made
 * of several parts, PostgreSQL takes the parts the object lacks from there, and
 * they must not be another feature's.
 */
export function recordSql(t: WriteTarget, json: SQL, names: readonly string[], key?: string): SQL {
  if (!t.check) return sql`jsonb_populate_record(null::${t.table}, ${json})`;
  // A name that the object lacks is null, never what that other row has.
  const nulls = JSON.stringify(Object.fromEntries(names.map((name) => [name, null])));
  const base =
    key === undefined
      ? sql`limit 1`
      : sql`where any_row.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}`;
  return sql`jsonb_populate_record(
    (select (any_row.*)::${t.table} from ${t.table} as any_row ${base}),
    ${nulls}::jsonb || ${json})`;
}

/** A rule as a condition on `t`; `true` without one. */
export function ruleSql(rule: RowRule | null, layer: RuleLayer): SQL {
  return rule ? sql`(${compileRowRule(rule, layer)})` : sql`true`;
}

/** Whether the caller may edit the row `t`: within both rules. */
export function mayEditSql(t: Pick<WriteTarget, "layer" | "readRule" | "writeRule">): SQL {
  return sql`(${ruleSql(t.readRule, t.layer)} and ${ruleSql(t.writeRule, t.layer)})`;
}

/** The same for the new row, in RETURNING: null counts as outside. */
export function inScopeSql(t: Pick<WriteTarget, "layer" | "readRule" | "writeRule">): SQL {
  return sql`coalesce(${mayEditSql(t)}, false)`;
}

/** The geometry of the row `t` as the table holds it, hex EWKB. */
export function storedGeometrySql(src: Source): SQL {
  return sql`encode(ST_AsEWKB(${src.geom}), 'hex')`;
}

/** An item's JSON text as the log's GeoJSON Feature, with the numbers exactly as they are. */
function featureJsonb(item: string | null): SQL | null {
  if (item === null) return null;
  return sql`(select jsonb_build_object('type', 'Feature', 'id', i -> 'id',
    'properties', i -> 'properties', 'geometry', i -> 'geometry')
    from (select ${item}::jsonb as i) as s)`;
}

/** The JSON of a returned item: the driver may give json as text or as an object. */
export function parseItem(value: unknown): Item {
  return (typeof value === "string" ? JSON.parse(value) : value) as Item;
}

/** The id as the layer's key; 404 when it cannot be one. */
export function keyOf(t: WriteTarget, fid: string): string {
  const key = parseKey(t.id.kind, fid);
  if (key === undefined) throw itemNotFound(fid);
  return key;
}

export const etagRequired = () =>
  new ApiError(428, "etag_required", "Send the feature's etag in If-Match.");

/**
 * What the person's teams let them read and edit of the layer. From the
 * database, not the catalog cache: a change applies at once.
 */
export async function layerRights(
  tx: DbOrTx,
  user: EditUser,
  layer: LayerRow,
  log: (message: string) => void,
): Promise<{ read: LayerAccess; write: LayerAccess }> {
  const whole: LayerAccess = { read: true, rowFilter: null };
  if (user.isAdmin) return { read: whole, write: whole };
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
  return {
    // A public layer is read whole by everyone (D-083).
    read: layer.visibility === "public" ? whole : teamsAccess(teamIds, layer, catalog, "read"),
    write: can(user, "edit_features")
      ? teamsAccess(teamIds, layer, catalog, "write")
      : { read: false },
  };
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

  /**
   * Checks at every use that a registered table is the one an admin unlocked
   * and still allows changes (D-193). Reading it first takes the lock that every
   * reader has: until this transaction ends nobody drops it, or turns on
   * row-level security, which would drop changes without a word.
   */
  async function checkRegistered(tx: Tx, layer: LayerRow, src: Source): Promise<TableCheck> {
    const paused = () => new ApiError(409, "not_editable", EDIT_BLOCK_MESSAGES.paused);
    await tx.execute(sql`select set_config('lock_timeout', ${LOCK_WAIT}, true)`);
    try {
      await tx.transaction((sp) => sp.execute(sql`select from ${src.table} limit 0`));
    } catch (e) {
      const code = pgError(e)?.code;
      if (code === "55P03") throw rowBusy();
      // No such table or schema any more, or no right to read it.
      if (code === "42P01" || code === "3F000" || code === "42501") throw paused();
      throw e;
    }
    const check = (await checkTables(tx, [layer])).get(layer.id);
    const block = layer.editing ? tableEditBlock(layer.editing, check) : "locked";
    if (block === "paused" || !check) throw paused();
    if (block) throw new ApiError(409, "not_editable", EDIT_BLOCK_MESSAGES[block]);
    return check;
  }

  /**
   * Changes one row of a registered table (D-193), where triggers have their say
   * and others write too. The row is locked and compared first, and read again
   * at the end: what the triggers made of it is what the caller gets, what is
   * logged and what the rules are held against.
   */
  async function changeRegistered(
    tx: Tx,
    t: WriteTarget,
    key: string,
    etag: string,
    { columns, from }: { columns: readonly { name: string; value: SQL }[]; from: SQL },
    properties: Record<string, unknown>,
  ): Promise<ChangedRow> {
    const byId = sql`t.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}`;
    const now = sql`${itemSql(t, true)}::text as item, ${storedGeometrySql(t.src)} as geometry,
      ${ROW_ETAG} as etag, ${inScopeSql(t)} as in_scope`;
    type Now = LoggedRow & { etag: string; in_scope: boolean };
    const row = (values: SQL[]) => sql`row(${sql.join(values, sql`, `)})::text`;
    let changed: { prior: Now; after: Now } | undefined;
    try {
      changed = await tx.transaction(async (sp) => {
        // As text, like the etag: not every type can be compared.
        const locked = await sp.execute<Now & { differs: boolean }>(sql`
          select ${now},
            ${row(columns.map((c) => sql`t.${sql.identifier(c.name)}`))}
              <> ${row(columns.map((c) => c.value))} as differs
          from ${t.table} t, ${from}
          -- Only a row they may change is waited for: how long would tell of any other.
          where ${byId} and ${ROW_ETAG} = ${etag}::text and ${mayEditSql(t)}
          for no key update of t
        `);
        const prior = locked.rows[0];
        if (!prior || prior.etag !== etag || !prior.in_scope) return undefined;
        const written = await sp.execute(sql`
          update ${t.table} as t
          set ${sql.join(
            columns.map((c) => sql`${sql.identifier(c.name)} = ${c.value}`),
            sql`, `,
          )}
          from ${from} where ${byId}
        `);
        if (written.rowCount === 0) {
          // suppress_redundant_updates_trigger() and the like: there was nothing to change.
          if (!prior.differs) return { prior, after: prior };
          throw changeRefused("a trigger dropped it.");
        }
        // What waits for the commit speaks now, while its refusal can still be told.
        await sp.execute(sql`set constraints all immediate`);
        const again = await sp.execute<Now>(sql`select ${now} from ${t.table} t where ${byId}`);
        const after = again.rows[0];
        if (!after) throw changeRefused("a trigger removed the feature.");
        if (prior.differs && after.etag === prior.etag) {
          throw changeRefused("a trigger put the old values back.");
        }
        return { prior, after };
      });
    } catch (e) {
      return refusal(tx, e, t, properties, key);
    }
    if (!changed) throw await noMatch(tx, t, key);
    if (!changed.after.in_scope) throw outOfScope();
    // The rest waits for kartaCMS's own rows, as any other edit.
    await tx.execute(sql`set local lock_timeout to default`);
    return { before: changed.prior, after: changed.after };
  }

  /** Locks the layer and settles who may write what (D-125); throws the refusals. */
  async function target(
    tx: Tx,
    user: EditUser,
    layerId: string,
    use: TargetUse = "write",
    registered: RegisteredUse = "none",
  ): Promise<WriteTarget> {
    const found = tx.select().from(schema.layers).where(eq(schema.layers.id, layerId));
    const lock = async () => {
      // A save of a registered table may wait for another program, and those behind it
      // for the layer: not for long, as each holds a connection.
      await tx.execute(sql`select set_config('lock_timeout', ${LOCK_WAIT}, true)
        from ${schema.layers} where id = ${layerId} and source_type = 'postgis_table'`);
      try {
        return await tx.transaction((sp) =>
          sp.select().from(schema.layers).where(eq(schema.layers.id, layerId)).for("no key update"),
        );
      } catch (e) {
        if (pgError(e)?.code !== "55P03") throw e;
        // Only who reads the layer is told that it is there.
        const [seen] = await found;
        const reads = seen && (await layerRights(tx, user, seen, log)).read.read;
        throw reads ? layerBusy() : layerNotFound(layerId);
      }
    };
    const [layer] = UUID.test(layerId) ? await (use === "write" ? lock() : found) : [];
    if (!layer) throw layerNotFound(layerId);
    const { read, write } = await layerRights(tx, user, layer, log);
    // Unknown and unreadable look the same (D-085).
    if (!read.read) throw layerNotFound(layerId);
    if (!write.read) {
      throw new ApiError(403, "write_required", "You do not have permission to edit this layer.");
    }
    const isRegistered = isRegisteredTable(layer, options.dataSchema);
    if (isRegistered && registered === "add_or_delete") {
      throw new ApiError(
        409,
        "change_only",
        "Features of a registered table can be changed, not added or deleted.",
      );
    }
    if (isRegistered && registered === "none") {
      throw new ApiError(409, "not_editable", EDIT_BLOCK_MESSAGES.not_upload);
    }
    const block = featureEditBlock(layer, options.dataSchema);
    if (block) throw new ApiError(409, "not_editable", EDIT_BLOCK_MESSAGES[block]);
    // The next run would undo it, and put other features under these ids (D-253).
    if (use !== "read") await refuseRecipe(tx, layer.id);
    if (use !== "read" && (await layersBeingReplaced(tx, [layer.id])).size > 0) {
      throw new ApiError(409, "replace_active", EDIT_BLOCK_MESSAGES.replace_active);
    }
    const id = featureIdInfo(layer);
    if (!id) throw new ApiError(409, "not_editable", EDIT_BLOCK_MESSAGES.no_feature_id);
    if (!(await hasPlainTable(tx, layer, options.dataSchema, { lock: use === "write", log }))) {
      throw new ApiError(409, "not_editable", NOT_PLAIN_MESSAGE);
    }
    const src = source(layer);
    const check = isRegistered ? await checkRegistered(tx, layer, src) : null;
    return {
      check,
      layer,
      src,
      table: src.table,
      id,
      readRule: read.rowFilter,
      writeRule: write.rowFilter,
    };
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
  function record(t: WriteTarget, properties: Record<string, unknown>, key?: string): SQL {
    return recordSql(t, sql`${JSON.stringify(properties)}::jsonb`, Object.keys(properties), key);
  }

  /**
   * Turns PostgreSQL's refusal of the DML into a 400 naming the attribute. A
   * data exception does not say which column; each property is tried alone.
   */
  async function refusal(
    tx: Tx,
    e: unknown,
    t: WriteTarget,
    properties: Record<string, unknown>,
    key?: string,
  ): Promise<never> {
    const err = pgError(e);
    if (!err?.code) throw e;
    if (t.check) throw (await registeredRefusal(tx, err, t, properties, key)) ?? e;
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
      throw new ApiError(400, "invalid_value", checkBroken(err.constraint), {
        attribute: err.column ?? "",
      });
    }
    if (err.code === "42501") {
      throw new ApiError(
        409,
        "not_editable",
        "This layer can't be edited yet. Ask whoever runs this server to restart the worker, which gives the right to.",
      );
    }
    if (err.code.startsWith("22")) {
      throw (
        (await misfit(tx, t, properties)) ??
        new ApiError(400, "invalid_value", err.message, { attribute: "" })
      );
    }
    throw e;
  }

  /**
   * The same for a registered table, whose triggers may raise anything, about
   * any table: only what is said of a value the caller sent is an invalid value.
   */
  async function registeredRefusal(
    tx: Tx,
    err: DatabaseError,
    t: WriteTarget,
    properties: Record<string, unknown>,
    key?: string,
  ): Promise<ApiError | undefined> {
    const code = err.code ?? "";
    if (code === "55P03") return rowBusy();
    if (code === "57014") return changeRefused("it took too long.");
    // Not the table's word: a lost connection, a deadlock (tried again), no space, a bug.
    if (/^(08|40|53|57|58|XX)/.test(code)) return undefined;
    const reason = [err.message, err.hint].filter(Boolean).join(" ").slice(0, 500);
    if (code === "42501")
      return changeRefused(`it needs a right that Karta doesn't have (${reason}).`);
    // What a partition says is said of the table.
    const own = t.check?.tables.has(`${err.schema}.${err.table}`) === true;
    const sent = (name: string | undefined) =>
      name !== undefined && Object.hasOwn(properties, name);
    const invalid = (name: string, message: string) =>
      new ApiError(400, "invalid_value", message, { attribute: name });
    if (code === "23502" && own && err.column === t.src.geometryColumn) {
      return invalidGeometry("This layer needs a geometry: it cannot be empty.");
    }
    if (code === "23502" && sent(err.column)) {
      return invalid(err.column as string, `${err.column} cannot be empty.`);
    }
    // Key (owner_id)=(9) is not present in table "owners".
    const keys = /^Key \((.+?)\)=/.exec(err.detail ?? "")?.[1]?.split(", ") ?? [];
    const linked = keys.map((k) => k.replace(/^"(.*)"$/, "$1")).find(sent);
    if (linked !== undefined && code === "23503") {
      return invalid(linked, `${linked} must be a value that the linked table has.`);
    }
    if (linked !== undefined && code === "23505") {
      return invalid(linked, `${linked} must be unique: another feature has this value.`);
    }
    if (linked !== undefined && code === "23P01") {
      return invalid(linked, `${linked} conflicts with another feature (${err.constraint}).`);
    }
    if (code === "23514" && own) {
      return invalid("", checkBroken(err.constraint));
    }
    // 23502 and 23514 without a table: a domain's.
    if (code.startsWith("22") || code === "23502" || code === "23514") {
      const bad = await misfit(tx, t, properties, key);
      if (bad) return bad;
    }
    return changeRefused(reason);
  }

  /** The first of these values that its column doesn't take: PostgreSQL doesn't say which. */
  async function misfit(
    tx: Tx,
    t: WriteTarget,
    properties: Record<string, unknown>,
    key?: string,
  ): Promise<ApiError | undefined> {
    for (const [name, value] of Object.entries(properties)) {
      const attr = t.layer.attributes.find((a) => a.name === name);
      if (!attr) continue;
      try {
        // Not on a connection of its own: this one holds the layer's lock, and those
        // who wait for it could hold all the others.
        await tx.transaction((sp) =>
          sp.execute(
            sql`select r.${sql.identifier(name)} as v from ${record(t, { [name]: value }, key)} as r`,
          ),
        );
      } catch (probe) {
        const code = pgError(probe)?.code;
        // The check of a domain, or its not null.
        if (code?.startsWith("22") || code === "23514" || code === "23502")
          return invalidValue(attr, code);
        throw probe;
      }
    }
    return undefined;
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

  /**
   * Logs the edit, bumps the revision with the NOTIFY (D-126, D-128), and
   * records what keeps the layer's tiles fresh. Returns the revision and the
   * job to enqueue after commit.
   */
  async function finish(
    tx: Tx,
    t: WriteTarget,
    user: EditUser,
    edit: LoggedEdit,
  ): Promise<{ revision: number; job?: JobRow | undefined }> {
    const stored = (row: LoggedRow | null) =>
      row?.geometry ? sql`decode(${row.geometry}::text, 'hex')` : null;
    await tx.insert(schema.featureEdits).values({
      layerId: t.layer.id,
      featureId: sql`${(edit.after ?? edit.before)?.item}::jsonb ->> 'id'`,
      action: edit.action,
      userId: user.id,
      keyName: user.key?.name ?? null,
      keyPrefix: user.key?.prefix ?? null,
      before: featureJsonb(edit.before?.item ?? null),
      after: featureJsonb(edit.after?.item ?? null),
      beforeGeometry: stored(edit.before),
      afterGeometry: stored(edit.after),
      sourceTable: editedTable(t.layer),
      // Under the layer's lock, so the log's order is the order of the edits; now()
      // is when the transaction began, perhaps before it waited for another edit.
      createdAt: sql`clock_timestamp()`,
    });
    if (edit.action === "delete" && edit.before) {
      // Its attachments go with it, and come back if it is restored (D-186).
      const gone = sql`${edit.before.item}::jsonb ->> 'id'`;
      await hideWithFeature(tx, t.layer, gone, user.id);
    }
    const now = edit.after && parseItem(edit.after.item);
    let bounds = boundsOf(now?.geometry ?? null);
    if (now && bounds && t.layer.extent === null) {
      // Null is also said of a big table whose extent took too long to find (0004):
      // one feature's bounds would then be wrong, so it stays unknown.
      const geom = sql.identifier(t.layer.geometryColumn as string);
      const others = await tx.execute<{ found: boolean }>(sql`
        select exists (select 1 from ${t.table} t where t.${geom} is not null
          and t.${sql.identifier(t.id.column)} <> ${keyParam(t.id.kind, String(now.id))}
        ) as found`);
      if (others.rows[0]?.found !== false) bounds = null;
    }
    const [bumped] = await tx
      .update(schema.layers)
      .set({
        revision: sql`${schema.layers.revision} + 1`,
        ...(bounds ? { extent: grownExtent(bounds) } : {}),
      })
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

  /** Runs the write in one transaction, again after a deadlock; enqueues its job after commit. */
  async function write<T extends { revision: number; job?: JobRow | undefined }>(
    work: (tx: Tx) => Promise<T>,
  ): Promise<Omit<T, "job">> {
    const { job, ...result } = await transact(db, work);
    // After commit (D-061). A failure is recorded on the job, which can be retried.
    if (job) await options.jobs.enqueue(job);
    return result;
  }

  /** An update of a registered table's row (D-192): only columns that it lets Karta change. */
  async function updateRegistered(
    tx: Tx,
    t: WriteTarget,
    check: TableCheck,
    user: EditUser,
    key: string,
    etag: string,
    input: EditInput,
  ) {
    const properties = input.properties ?? {};
    for (const name of Object.keys(properties)) {
      if (check.fields.find((f) => f.name === name)?.reason !== null) throw readOnlyField(name);
    }
    const columns = Object.keys(properties).map((name) => ({
      name,
      value: sql`r.${sql.identifier(name)}`,
    }));
    if ("geometry" in input) {
      if (check.shape !== null) throw readOnlyField(null);
      const value = await geometryValue(tx, t, input.geometry);
      columns.push({ name: t.src.geometryColumn, value: sql`${value}` });
    }
    if (columns.length === 0) {
      throw new ApiError(400, "invalid_body", "Send properties, a geometry, or both.");
    }
    const from = sql`${record(t, properties, key)} as r`;
    const { before, after } = await changeRegistered(
      tx,
      t,
      key,
      etag,
      { columns, from },
      properties,
    );
    const done = await finish(tx, t, user, { action: "update", before, after });
    return { item: parseItem(after.item), ...itemToken(t.layer), ...done };
  }

  return {
    target,

    scope(user, layer, catalog) {
      if (layer.hasRecipe || featureEditBlock(layer, options.dataSchema)) return false;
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
      const sent = input.properties ?? {};
      return write(async (tx) => {
        const t = await target(tx, user, layerId, "write", "add_or_delete");
        checkProperties(sent, t.layer, t.id.column);
        const ruled = ruledFields(t.layer, t.id.column);
        const tests = ruleTests(t.layer, ruled);
        const properties = withDefaults(ruled, sent);
        const geometry = await geometryValue(tx, t, input.geometry ?? null);
        const names = Object.keys(properties);
        const geom = t.layer.geometryColumn as string;
        const columns = [...names.map((n) => sql.identifier(n)), sql.identifier(geom)];
        const values = [...names.map((n) => sql`r.${sql.identifier(n)}`), geometry];
        let row: (LoggedRow & { in_scope: boolean; broken: number[] }) | undefined;
        try {
          // The id column is left to its default (karta_fid's sequence).
          const result = await tx.transaction((sp) =>
            sp.execute<NonNullable<typeof row>>(sql`
              insert into ${t.table} as t (${sql.join(columns, sql`, `)})
              select ${sql.join(values, sql`, `)} from ${record(t, properties)} as r
              returning ${itemSql(t, true)}::text as item, ${storedGeometrySql(t.src)} as geometry,
                ${inScopeSql(t)} as in_scope, ${brokenTestsSql(tests)} as broken
            `),
          );
          row = result.rows[0];
        } catch (e) {
          return refusal(tx, e, t, properties);
        }
        if (!row) throw new Error("The insert returned no row.");
        assertAllowed(row, tests);
        const item = parseItem(row.item);
        const done = await finish(tx, t, user, {
          action: "insert",
          before: null,
          after: row,
        });
        return { item, ...itemToken(t.layer), ...done };
      });
    },

    async update(user, layerId, fid, etag, input) {
      const properties = input.properties ?? {};
      return write(async (tx) => {
        const t = await target(tx, user, layerId, "write", "change");
        if (etag === undefined) throw etagRequired();
        checkProperties(properties, t.layer, t.id.column);
        const key = keyOf(t, fid);
        if (t.check) return updateRegistered(tx, t, t.check, user, key, etag, input);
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
        // Only what changes is asked: an old value that breaks a newer rule stays (D-180).
        const ruled = ruledFields(t.layer, t.id.column).filter((field) =>
          Object.hasOwn(properties, field.attribute.name),
        );
        const tests = ruleTests(t.layer, ruled);
        const old = (i: number) => sql.identifier(`old_${i}`);
        const olds = ruled.map(
          (field, i) => sql`, t.${sql.identifier(field.attribute.name)} as ${old(i)}`,
        );
        const changed = ({ field }: RuleTest) =>
          changedSql(field.attribute, sql`prior.${old(ruled.indexOf(field))}`);
        let row:
          | (LoggedRow & {
              before: string;
              before_geometry: string | null;
              in_scope: boolean;
              broken: number[];
            })
          | undefined;
        try {
          const result = await tx.transaction((sp) =>
            sp.execute<NonNullable<typeof row>>(sql`
              with prior as (
                select ${itemSql(t, true)}::text as before, ${storedGeometrySql(t.src)} as geometry
                  ${sql.join(olds)}
                from ${t.table} t where ${where}
              )
              update ${t.table} as t set ${sql.join(sets, sql`, `)}
              from prior, ${record(t, properties)} as r
              where ${where}
              returning prior.before, prior.geometry as before_geometry,
                ${itemSql(t, true)}::text as item, ${storedGeometrySql(t.src)} as geometry,
                ${inScopeSql(t)} as in_scope, ${brokenTestsSql(tests, changed)} as broken
            `),
          );
          row = result.rows[0];
        } catch (e) {
          return refusal(tx, e, t, properties);
        }
        if (!row) throw await noMatch(tx, t, key);
        assertAllowed(row, tests);
        const item = parseItem(row.item);
        const done = await finish(tx, t, user, {
          action: "update",
          before: { item: row.before, geometry: row.before_geometry },
          after: row,
        });
        return { item, ...itemToken(t.layer), ...done };
      });
    },

    async remove(user, layerId, fid, etag) {
      return write(async (tx) => {
        const t = await target(tx, user, layerId, "write", "add_or_delete");
        if (etag === undefined) throw etagRequired();
        const key = keyOf(t, fid);
        const result = await tx.execute<{ item: string; geometry: string | null }>(sql`
          delete from ${t.table} as t
          where t.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}
            and ${ROW_ETAG} = ${etag}::text and ${mayEditSql(t)}
          returning ${itemSql(t, true)}::text as item, ${storedGeometrySql(t.src)} as geometry
        `);
        const row = result.rows[0];
        if (!row) throw await noMatch(tx, t, key);
        return finish(tx, t, user, { action: "delete", before: row, after: null });
      });
    },

    ...createEditHistory(
      db,
      { target, write, finish, refusal, changeRegistered },
      options.dataSchema,
    ),
  };
}
