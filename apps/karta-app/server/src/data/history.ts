/**
 * The edit log (D-128) and restoring one feature from it (D-181).
 *
 * A restore puts a feature back to its state before an edit, and is an edit
 * itself: the layer's lock, `write`, both row rules, the etag, the revision,
 * the log and the tiles go through the same steps as in write.ts. It has its
 * own path only for the values: they come from the log, not from a request, so
 * what a form asks of new input (D-180) is not asked of them.
 *
 * - The values go from the log to the table inside PostgreSQL; JavaScript
 *   would round a bigint or a numeric. The geometry is the log's EWKB, exactly
 *   as the table held it, not the GeoJSON made for people.
 * - An edit fits only the table it was made in. After a replace the same id is
 *   another feature, so older edits stay readable but can't be restored.
 * - In a registered table (D-193) others write as well, so only what Karta
 *   changed goes back, and a feature that is gone stays so.
 * - A caller under a row rule sees an edit only when every state it holds is
 *   within their read rule, judged by today's rule on the logged values. What
 *   they may not see is answered as if it did not exist.
 */
import { attributeKind, type RowRule } from "@karta/job-types/row-rule";
import { and, desc, eq, lt, or, type SQL, sql } from "drizzle-orm";
import { itemToken, showWithFeature } from "../attachments/data.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { compileRowRule } from "../permissions/compile.js";
import { ruleAttributes } from "../registry/columns.js";
import { featureEditBlock, isRegisteredTable } from "./editable.js";
import { featureIdInfo, keyParam, keyText, parseKey, propertiesSql, ROW_ETAG } from "./query.js";
import {
  conflict,
  type EditTools,
  type EditUser,
  editedTable,
  etagRequired,
  type Geometry,
  type Item,
  inScopeSql,
  itemNotFound,
  itemSql,
  keyOf,
  layerNotFound,
  mayEditSql,
  notEditable,
  outOfScope,
  parseItem,
  recordSql,
  ruleSql,
  storedGeometrySql,
  type Tx,
  UUID,
  type WriteTarget,
} from "./write.js";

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
  /** The API key it was made with, by its name and prefix then; null for a session. */
  key: { name: string; prefix: string } | null;
  createdAt: string;
  before: LoggedFeature | null;
  after: LoggedFeature | null;
  /** Why the edit can't be undone (D-181); null when it was made in the layer's present data. */
  restoreBlock: RestoreBlock | null;
}

/**
 * Why no restore fits an edit: it was logged before the log held what a
 * restore needs; its table was replaced; or features have other ids since.
 */
export type RestoreBlock = "edit_too_old" | "data_replaced" | "feature_id_changed";

/** An edit in a feature's own history: who and which key are names, without address or prefix. */
export type FeatureEditJson = Omit<EditJson, "user" | "key"> & {
  user: { id: string; name: string } | null;
  key: { name: string } | null;
};

export interface EditPage {
  limit: number;
  cursor?: string | undefined;
}

/** The feature as the caller last saw it: its etag, or that it was gone. */
export type SeenFeature = { etag: string } | "gone" | undefined;

/** What a restore would do now. */
export interface RestorePlan {
  featureId: string;
  /** What happens to the feature: changed, brought back, or removed. */
  action: "update" | "insert" | "delete";
  /** Later edits of the feature, undone with this one. */
  laterEdits: number;
  /** What doesn't come back: fields gone or of another type, and columns the log never held. */
  leftOut: string[];
  /**
   * In a registered table: what someone changed outside Karta since, which stays
   * as it is unless `Overwrite` names it. `field` null is the shape.
   */
  changedElsewhere: { field: string | null; now: unknown; restored: unknown }[];
  /** All that would go back was changed elsewhere: without `Overwrite` nothing is restored. */
  onlyElsewhere: boolean;
  /** The feature's etag now, for If-Match; null when it is gone. */
  etag: string | null;
}

/** What of `changedElsewhere` goes back all the same. */
export interface Overwrite {
  fields: readonly string[];
  shape: boolean;
}

export interface Restored {
  /** The feature as it is now; null when it was removed. */
  item: Item | null;
  featureId: string;
  revision: number;
  leftOut: string[];
  data?: string;
}

export interface EditHistory {
  /** The layer's edit log, newest first (D-128). For who manages the layer: the route checks. */
  edits(layerId: string, page: EditPage): Promise<{ edits: EditJson[]; next: string | null }>;
  /** One feature's edits, newest first, for whoever may edit it (D-181). */
  itemEdits(
    user: EditUser,
    layerId: string,
    fid: string,
    page: EditPage,
  ): Promise<{ edits: FeatureEditJson[]; next: string | null }>;
  restorePlan(user: EditUser, layerId: string, editId: string): Promise<RestorePlan>;
  /** Puts the feature back to its state before the edit. */
  restore(
    user: EditUser,
    layerId: string,
    editId: string,
    seen: SeenFeature,
    overwrite?: Overwrite,
  ): Promise<Restored>;
}

const editNotFound = (id: string) =>
  new ApiError(404, "edit_not_found", `No edit with id ${id} in this layer's history.`);

const BLOCK_MESSAGES: Record<RestoreBlock, string> = {
  edit_too_old: "This edit was made before edits could be restored.",
  data_replaced: "The layer's data was replaced after this edit, so it can't be restored.",
  feature_id_changed:
    "The layer's feature id was changed after this edit, so it can't be restored.",
};

const blocked = (block: RestoreBlock) => new ApiError(409, block, BLOCK_MESSAGES[block]);

const sridChanged = () =>
  new ApiError(
    409,
    "srid_changed",
    "The layer's coordinate system was changed after this edit, so it can't be restored.",
  );

const nothingToRestore = (leftOut: readonly string[] = []) =>
  new ApiError(
    409,
    "nothing_to_restore",
    leftOut.length > 0
      ? `Nothing to restore: the layer can't take back ${leftOut.join(", ")}, and the rest is already as it was before this edit.`
      : "The feature is already as it was before this edit.",
  );

const onlyElsewhere = () =>
  new ApiError(
    409,
    "nothing_to_restore",
    "Everything this edit changed was changed again outside Karta. Name what goes back all the same in `overwrite`.",
  );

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

const e = schema.featureEdits;

/** Whether an edit was made in this table, under this feature id column. */
function sameDataSql(sourceTable: string | null, idColumn: string): SQL<boolean> {
  return sql<boolean>`coalesce(${e.sourceTable} = ${sourceTable}::text
    and coalesce(${e.before}, ${e.after}) -> 'properties' ->> ${idColumn}::text = ${e.featureId}, false)`;
}

/** Why an edit can't be restored; null when `sameDataSql` holds. */
function restoreBlockSql(sourceTable: string | null, idColumn: string): SQL<RestoreBlock | null> {
  return sql<RestoreBlock | null>`case
    when ${sameDataSql(sourceTable, idColumn)} then null
    when ${e.sourceTable} is null then 'edit_too_old'
    when ${e.sourceTable} is distinct from ${sourceTable}::text then 'data_replaced'
    else 'feature_id_changed' end`;
}

/** These properties of a logged state as a row of the layer's table. */
function loggedRecord(t: WriteTarget, state: SQL, names: readonly string[]): SQL {
  return recordSql(
    t,
    sql`(select coalesce(jsonb_object_agg(p.key, p.value), '{}'::jsonb)
      from jsonb_each(${state} -> 'properties') as p
      where jsonb_exists(${JSON.stringify(names)}::jsonb, p.key))`,
    names,
  );
}

/**
 * Whether a state an edit holds is within a rule: judged on the logged values,
 * and for an area on the geometry as the table held it; the GeoJSON is rounded
 * and cut at the dateline. Without a geometry an area answers null, as for a
 * row, and null is outside. So does one in another SRID than the layer has now:
 * it isn't transformed, which could fail for one shape and with it the page.
 */
function withinSql(t: WriteTarget, rule: RowRule | null, which: "before" | "after"): SQL {
  if (!rule) return sql`true`;
  const state = which === "before" ? sql`${e.before}` : sql`${e.after}`;
  const names = [...ruleAttributes(rule)];
  const geometry = sql`${which === "before" ? e.beforeGeometry : e.afterGeometry}::geometry`;
  const row = sql.join(
    [
      ...names.map((name) => sql`r.${sql.identifier(name)}`),
      sql`case when ST_SRID(${geometry}) = ${t.src.srid}::integer then ${geometry} end
        as ${sql.identifier(t.src.geometryColumn)}`,
    ],
    sql`, `,
  );
  return sql`coalesce((select ${compileRowRule(rule, t.layer)}
    from (select ${row} from ${loggedRecord(t, state, names)} as r) as t), false)`;
}

/** Whether every state an edit holds is within the caller's read rule. */
function visibleSql(t: WriteTarget): SQL {
  const rule = t.readRule;
  if (!rule) return sql`true`;
  // A case, so an edit of other data is never read with this table's types.
  return sql`case when ${sameDataSql(editedTable(t.layer), t.id.column)}
    then (${e.before} is null or ${withinSql(t, rule, "before")})
      and (${e.after} is null or ${withinSql(t, rule, "after")}) else false end`;
}

/**
 * A logged value that a column no longer takes: a cast's data exception, or
 * what a domain refuses (its check, its not null).
 */
const misfit = (error: unknown) => /^(22...|23502|23514)$/.test(pgError(error)?.code ?? "");

/**
 * For a caller under a rule whose column has another type since: an edit that
 * can't be judged isn't shown.
 */
const unjudged = (editId: string) => (error: unknown) => {
  throw misfit(error) ? editNotFound(editId) : error;
};

export function createEditHistory(db: Db, tools: EditTools, dataSchema: string): EditHistory {
  /** One page of edits, newest first. */
  async function page(
    tx: Db | Tx,
    where: SQL | undefined,
    block: SQL<RestoreBlock | null>,
    p: EditPage,
  ) {
    let after: SQL | undefined;
    if (p.cursor !== undefined) {
      const cursor = decodeEditCursor(p.cursor);
      if (!cursor) throw new ApiError(400, "invalid_cursor", "The cursor is not valid.");
      const [at, id] = cursor;
      const atSql = sql`${at}::timestamptz`;
      after = or(lt(e.createdAt, atSql), and(eq(e.createdAt, atSql), lt(e.id, id)));
    }
    const rows = await tx
      .select({
        id: e.id,
        featureId: e.featureId,
        action: e.action,
        createdAt: e.createdAt,
        at: sql<string>`${e.createdAt}::text`,
        before: e.before,
        after: e.after,
        restoreBlock: block,
        userId: schema.users.id,
        userName: schema.users.name,
        userEmail: schema.users.email,
        keyName: e.keyName,
        keyPrefix: e.keyPrefix,
      })
      .from(e)
      .leftJoin(schema.users, eq(schema.users.id, e.userId))
      .where(and(where, after))
      .orderBy(desc(e.createdAt), desc(e.id))
      .limit(p.limit + 1);
    const shown = rows.slice(0, p.limit);
    const last = shown.at(-1);
    return {
      edits: shown.map(
        (r): EditJson => ({
          id: r.id,
          featureId: r.featureId,
          action: r.action,
          user:
            r.userId !== null && r.userName !== null && r.userEmail !== null
              ? { id: r.userId, name: r.userName, email: r.userEmail }
              : null,
          key: r.keyPrefix !== null ? { name: r.keyName ?? "", prefix: r.keyPrefix } : null,
          createdAt: r.createdAt.toISOString(),
          before: (r.before ?? null) as LoggedFeature | null,
          after: (r.after ?? null) as LoggedFeature | null,
          restoreBlock: r.restoreBlock,
        }),
      ),
      next: rows.length > p.limit && last ? encodeEditCursor(last.at, last.id) : null,
    };
  }

  /** The feature as it is now, or undefined when the caller reads no such row. */
  async function currentRow(tx: Tx, t: WriteTarget, key: string) {
    const result = await tx.execute<{ item: string; may_edit: boolean }>(sql`
      select ${itemSql(t, true)}::text as item, ${inScopeSql(t)} as may_edit from ${t.table} t
      where t.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}
        and ${ruleSql(t.readRule, t.layer)}
    `);
    const row = result.rows[0];
    return row && { item: parseItem(row.item), mayEdit: row.may_edit };
  }

  const ofFeature = (t: WriteTarget, featureId: string) =>
    and(eq(e.layerId, t.layer.id), eq(e.featureId, featureId));

  /**
   * What the caller may do about a feature they read no row of.
   * - `unknown`: they may not know that it is gone. Under a read rule that is
   *   all but one they deleted themselves: otherwise it may also have been moved
   *   out of their rows, and telling the two apart would say that it exists.
   * - `locked`: its last state was outside the rows they may edit, as for a row
   *   that is still there.
   */
  async function goneAccess(
    tx: Tx,
    t: WriteTarget,
    user: EditUser,
    featureId: string,
  ): Promise<"unknown" | "locked" | "open"> {
    if (!t.readRule && !t.writeRule) return "open";
    const [latest] = await tx
      .select({
        action: e.action,
        userId: e.userId,
        visible: sql<boolean>`${visibleSql(t)}`,
        editable: sql<boolean>`case when ${e.after} is null
          then ${withinSql(t, t.writeRule, "before")} else ${withinSql(t, t.writeRule, "after")} end`,
      })
      .from(e)
      .where(and(ofFeature(t, featureId), sameDataSql(editedTable(t.layer), t.id.column)))
      .orderBy(desc(e.createdAt), desc(e.id))
      .limit(1);
    if (!latest) return "unknown";
    const own = latest.action === "delete" && latest.userId === user.id && latest.visible;
    if (t.readRule && !own) return "unknown";
    return latest.editable ? "open" : "locked";
  }

  /** The refusals of `goneAccess` for a restore. */
  async function checkGone(tx: Tx, t: WriteTarget, user: EditUser, featureId: string) {
    const access = await goneAccess(tx, t, user, featureId);
    if (access === "unknown") throw conflict(null);
    if (access === "locked") throw notEditable();
  }

  /**
   * The edit and the feature as it is now, or the refusal. Everything the
   * caller may not see ends as an unknown edit, or as a feature that is gone.
   */
  async function find(tx: Tx, t: WriteTarget, editId: string) {
    const [edit] = UUID.test(editId)
      ? await tx
          .select({
            id: e.id,
            featureId: e.featureId,
            hasBefore: sql<boolean>`${e.before} is not null`,
            block: restoreBlockSql(editedTable(t.layer), t.id.column),
            srid: sql<number | null>`ST_SRID(${e.beforeGeometry}::geometry)`,
          })
          .from(e)
          .where(and(eq(e.id, editId), eq(e.layerId, t.layer.id)))
      : [];
    if (!edit) throw editNotFound(editId);
    if (edit.block) throw t.readRule ? editNotFound(editId) : blocked(edit.block);
    if (t.readRule) {
      const seen = await tx
        .select({ id: e.id })
        .from(e)
        .where(and(eq(e.id, edit.id), visibleSql(t)));
      if (seen.length === 0) throw editNotFound(editId);
    }
    const key = parseKey(t.id.kind, edit.featureId);
    if (key === undefined) throw blocked("feature_id_changed");
    const row = await currentRow(tx, t, key);
    return { edit, key, row };
  }

  /**
   * Which of these fields of a logged state their columns still take, exactly as
   * the log holds them.
   */
  async function fitting(tx: Tx, t: WriteTarget, state: SQL, names: readonly string[]) {
    const types = new Map(
      t.layer.attributes
        .filter((a) => a.name !== t.layer.geometryColumn)
        .map((a) => [a.name, a.type]),
    );
    const known = names.filter((name) => types.has(name));
    /** Per name: the column gives back the very value the log holds. */
    const same = async (tried: readonly string[]): Promise<boolean[]> => {
      const checks = tried.map((name) =>
        // A time with a zone is written in the session's zone: the text may differ.
        attributeKind(types.get(name) as string) === "timestamptz"
          ? sql`true`
          : sql`coalesce(to_jsonb(r.${sql.identifier(name)}), 'null'::jsonb)
              = s.state -> 'properties' -> ${name}::text`,
      );
      const result = await tx.transaction((sp) =>
        sp.execute<{ same: boolean[] }>(sql`
          select array[${sql.join(checks, sql`, `)}]::boolean[] as same
          from (select ${state} as state) as s, lateral ${loggedRecord(t, sql`s.state`, tried)} as r
        `),
      );
      return result.rows[0]?.same ?? tried.map(() => false);
    };
    let fits: boolean[] = [];
    if (known.length > 0) {
      try {
        fits = await same(known);
      } catch (error) {
        if (!misfit(error)) throw error;
        // PostgreSQL does not say which value it was: each is tried alone.
        for (const name of known) {
          try {
            fits.push((await same([name]))[0] === true);
          } catch (one) {
            if (!misfit(one)) throw one;
            fits.push(false);
          }
        }
      }
    }
    const kept = known.filter((_, i) => fits[i]);
    return { kept };
  }

  /**
   * What a restore of a registered table's edit puts back (D-193): only what
   * Karta changed, in this edit and in the later ones it undoes, each to the
   * value from before the first of them. Others write to the table too: a field
   * whose value isn't what the last of these edits left, or wasn't between two
   * of them, was changed elsewhere, and goes back only when the person says so.
   *
   * Edits that the caller may not see count as changes made elsewhere, so none
   * of their values is ever put back.
   */
  async function karta(tx: Tx, t: WriteTarget, editId: string, key: string) {
    const geom = sql`encode(ST_AsEWKB(t.${sql.identifier(t.src.geometryColumn)}), 'hex')`;
    const { rows } = await tx.execute<{
      fields: {
        name: string;
        restored: unknown;
        now: unknown;
        elsewhere: boolean;
        same: boolean;
      }[];
      state: string;
      shape: { restored: string | null; elsewhere: boolean; same: boolean } | null;
    }>(sql`
      with chain as (
        select row_number() over (order by ${e.createdAt}, ${e.id}) as n,
          ${e.before} -> 'properties' as b, ${e.after} -> 'properties' as a,
          encode(${e.beforeGeometry}, 'hex') as bg, encode(${e.afterGeometry}, 'hex') as ag
        from ${e}
        where ${e.layerId} = ${t.layer.id} and ${e.action} = 'update'
          and ${e.featureId} = (select o.feature_id from ${e} as o where o.id = ${editId})
          and (${e.createdAt}, ${e.id}) >= (select o.created_at, o.id from ${e} as o where o.id = ${editId})
          and ${sameDataSql(editedTable(t.layer), t.id.column)} and ${visibleSql(t)}
      ),
      now as (
        select ${propertiesSql(t.layer)}::jsonb as p, ${geom} as g from ${t.table} t
        where t.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}
      ),
      steps as (
        select k.name, n, b -> k.name as b, a -> k.name as a,
          lag(a -> k.name) over w as previous, row_number() over w as nth,
          row_number() over (partition by k.name order by n desc) as from_last
        from chain, jsonb_object_keys(b) as k(name)
        where jsonb_exists(a, k.name) and (b -> k.name) is distinct from (a -> k.name)
        window w as (partition by k.name order by n)
      ),
      fields as (
        select s.name,
          (array_agg(s.b order by s.n))[1] as restored,
          (select p -> s.name from now) as now,
          bool_or(s.nth > 1 and s.b is distinct from s.previous)
            or bool_or(s.from_last = 1 and s.a is distinct from (select p -> s.name from now)) as elsewhere
        from steps s group by s.name
      ),
      shapes as (
        select n, bg, ag, lag(ag) over (order by n) as previous,
          row_number() over (order by n) as nth, row_number() over (order by n desc) as from_last
        from chain where bg is distinct from ag
      )
      select
        coalesce((select json_agg(json_build_object('name', name, 'restored', restored, 'now', now,
          'elsewhere', elsewhere, 'same', restored is not distinct from now) order by name)
          from fields), '[]'::json) as fields,
        json_build_object('properties',
          coalesce((select jsonb_object_agg(name, restored) from fields), '{}'::jsonb))::text as state,
        (select json_build_object('restored', (array_agg(bg order by n))[1],
            'elsewhere', bool_or(nth > 1 and bg is distinct from previous)
              or bool_or(from_last = 1 and ag is distinct from (select g from now)),
            'same', (array_agg(bg order by n))[1] is not distinct from (select g from now))
          from shapes having count(*) > 0) as shape
    `);
    const found = rows[0];
    if (!found) throw new Error("The history gave no answer.");
    const reasons = new Map(t.check?.fields.map((f) => [f.name, f.reason]));
    // What PostgreSQL fills itself follows by itself, and is no loss to name.
    const own = found.fields.filter((f) => {
      const reason = reasons.get(f.name);
      return f.name !== t.id.column && reason !== "generated" && reason !== "identity";
    });
    const allowed = own.filter((f) => reasons.get(f.name) === null).map((f) => f.name);
    const state = sql`${found.state}::jsonb`;
    const { kept } = await fitting(tx, t, state, allowed);
    const leftOut = own.filter((f) => !f.same && !kept.includes(f.name)).map((f) => f.name);
    const shape = found.shape && !found.shape.same ? found.shape : null;
    const shapeAllowed = t.check?.shape === null;
    if (shape && !shapeAllowed) leftOut.push(t.src.geometryColumn);
    return {
      state,
      leftOut,
      fields: own.filter((f) => !f.same && kept.includes(f.name)),
      shape: shapeAllowed ? shape : null,
    };
  }

  /** Karta adds no rows to a registered table; under a read rule nobody learns that one is gone. */
  const goneForGood = (t: WriteTarget) =>
    t.readRule
      ? conflict(null)
      : new ApiError(
          409,
          "feature_gone",
          "The feature isn't in the table any more, and only its owner can add it again.",
        );

  /**
   * Which fields of the state before the edit can go back, and which are left
   * out: those the layer no longer has, and those whose column now takes the
   * value differently or not at all. For a feature that is brought back, also
   * the table's columns that the layer doesn't know (binary ones, and those
   * added since its last refresh): no log ever held them.
   *
   * Neither has the columns PostgreSQL fills itself: a generated one follows
   * from the others, and an identity one can't change on a row that is there.
   */
  async function fields(tx: Tx, t: WriteTarget, editId: string, back: boolean) {
    const { rows } = await tx.execute<{ name: string }>(sql`
      select jsonb_object_keys(${e.before} -> 'properties') as name from ${e} where ${e.id} = ${editId}
    `);
    const table = await tx.execute<{ name: string; filled: boolean; generated: boolean }>(sql`
      select a.attname as name, a.attgenerated <> '' as generated,
        a.attgenerated <> '' or (a.attidentity = 'a' and not ${back}::boolean) as filled
      from pg_attribute a
      where a.attrelid = to_regclass(format('%I.%I', ${t.layer.sourceSchema}::text, ${t.layer.sourceTable}::text))
        and a.attnum > 0 and not a.attisdropped
      order by a.attnum
    `);
    const filled = new Set(table.rows.filter((c) => c.filled).map((c) => c.name));
    const names = rows
      .map((r) => r.name)
      .filter((name) => name !== t.id.column && !filled.has(name));
    const logged = sql`(select o.before from ${e} as o where o.id = ${editId})`;
    const { kept } = await fitting(tx, t, logged, names);
    const leftOut = names.filter((name) => !kept.includes(name));
    if (back) {
      const held = new Set([...names, t.id.column, t.src.geometryColumn]);
      leftOut.push(...table.rows.filter((c) => !c.filled && !held.has(c.name)).map((c) => c.name));
    }
    const idGenerated = table.rows.some((c) => c.generated && c.name === t.id.column);
    return { kept, leftOut, idGenerated };
  }

  /** Whether the feature already holds these fields and the geometry of that state. */
  async function unchanged(
    tx: Tx,
    t: WriteTarget,
    editId: string,
    key: string,
    kept: readonly string[],
  ): Promise<boolean> {
    const geom = sql.identifier(t.src.geometryColumn);
    // As text, like the etag: not every type can be compared.
    const row = (from: SQL, geometry: SQL) =>
      sql`row(${sql.join([...kept.map((n) => sql`${from}.${sql.identifier(n)}`), geometry], sql`, `)})::text`;
    const { rows } = await tx.execute<{ same: boolean }>(sql`
      select ${row(sql`t`, sql`t.${geom}`)} = ${row(sql`r`, sql`${e.beforeGeometry}::geometry`)} as same
      from ${t.table} t, ${e}, lateral ${loggedRecord(t, sql`${e.before}`, kept)} as r
      where ${e.id} = ${editId} and t.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}
    `);
    return rows[0]?.same === true;
  }

  return {
    async edits(layerId, p) {
      const [layer] = UUID.test(layerId)
        ? await db.select().from(schema.layers).where(eq(schema.layers.id, layerId))
        : [];
      if (!layer) throw layerNotFound(layerId);
      // A locked table's history stays readable, and says which edits are of this table.
      const editable = isRegisteredTable(layer, dataSchema) || !featureEditBlock(layer, dataSchema);
      const id = editable ? featureIdInfo(layer) : undefined;
      const block = id
        ? restoreBlockSql(editedTable(layer), id.column)
        : sql<RestoreBlock>`'feature_id_changed'`;
      return page(db, eq(e.layerId, layer.id), block, p);
    },

    async itemEdits(user, layerId, fid, p) {
      return db.transaction(async (tx) => {
        const t = await tools.target(tx, user, layerId, "read", "change");
        const key = keyOf(t, fid);
        const featureId = keyText(t.id.kind, key);
        const row = await currentRow(tx, t, key);
        if (row && !row.mayEdit) throw notEditable();
        const same = sameDataSql(editedTable(t.layer), t.id.column);
        try {
          const result = await tx.transaction(async (sp) => {
            if (!row) {
              const access = await goneAccess(sp, t, user, featureId);
              if (access === "unknown") throw itemNotFound(fid);
              if (access === "locked") throw notEditable();
            }
            // Under an id used before a replace is another feature.
            return page(sp, and(ofFeature(t, featureId), same, visibleSql(t)), sql`null`, p);
          });
          if (!row && result.edits.length === 0 && p.cursor === undefined) throw itemNotFound(fid);
          // Only what the layer still shows: a field taken off it is not told here.
          const names = new Set(t.layer.attributes.map((a) => a.name));
          const shown = (f: LoggedFeature | null) =>
            f && {
              ...f,
              properties: Object.fromEntries(
                Object.entries(f.properties).filter(([name]) => names.has(name)),
              ),
            };
          return {
            next: result.next,
            edits: result.edits.map(({ user: by, key, ...edit }) => ({
              ...edit,
              user: by && { id: by.id, name: by.name },
              key: key && { name: key.name },
              before: shown(edit.before),
              after: shown(edit.after),
            })),
          };
        } catch (error) {
          if (!misfit(error)) throw error;
          if (!row) throw itemNotFound(fid);
          return { edits: [], next: null };
        }
      });
    },

    async restorePlan(user, layerId, editId) {
      const plan = db.transaction(async (tx): Promise<RestorePlan> => {
        const t = await tools.target(tx, user, layerId, "preview", "change");
        const { edit, key, row } = await find(tx, t, editId);
        if (row && !row.mayEdit) throw notEditable();
        if (!row && t.check) throw goneForGood(t);
        if (!row) await checkGone(tx, t, user, edit.featureId);
        if (!row && !edit.hasBefore) throw nothingToRestore();
        if (edit.srid !== null && edit.srid !== t.src.srid) throw sridChanged();
        const [later] = await tx
          .select({ n: sql<number>`count(*)::integer` })
          .from(e)
          .where(
            and(
              ofFeature(t, edit.featureId),
              sql`(${e.createdAt}, ${e.id}) > (select o.created_at, o.id from ${e} as o where o.id = ${edit.id})`,
              visibleSql(t),
            ),
          );
        if (row && t.check) {
          const { fields: ours, shape, leftOut } = await karta(tx, t, edit.id, key);
          if (ours.length === 0 && !shape) throw nothingToRestore(leftOut);
          return {
            featureId: edit.featureId,
            action: "update",
            laterEdits: later?.n ?? 0,
            leftOut,
            changedElsewhere: [
              ...ours
                .filter((f) => f.elsewhere)
                .map((f) => ({ field: f.name, now: f.now, restored: f.restored })),
              ...(shape?.elsewhere ? [{ field: null, now: null, restored: null }] : []),
            ],
            onlyElsewhere: ours.every((f) => f.elsewhere) && shape?.elsewhere !== false,
            etag: row.item.etag,
          };
        }
        let leftOut: string[] = [];
        if (edit.hasBefore) {
          const found = await fields(tx, t, edit.id, !row);
          leftOut = found.leftOut;
          if (row && (await unchanged(tx, t, edit.id, key, found.kept))) {
            throw nothingToRestore(leftOut);
          }
        }
        return {
          featureId: edit.featureId,
          action: !edit.hasBefore ? "delete" : row ? "update" : "insert",
          laterEdits: later?.n ?? 0,
          leftOut,
          changedElsewhere: [],
          onlyElsewhere: false,
          etag: row?.item.etag ?? null,
        };
      });
      return plan.catch(unjudged(editId));
    },

    async restore(user, layerId, editId, seen, overwrite) {
      const restored = tools.write(async (tx) => {
        const t = await tools.target(tx, user, layerId, "write", "change");
        if (seen === undefined) throw etagRequired();
        const { edit, key, row } = await find(tx, t, editId);
        if (row && !row.mayEdit) throw notEditable();
        // The caller decided on what they saw: anything else is a conflict.
        if (row && (seen === "gone" || seen.etag !== row.item.etag)) throw conflict(row.item);
        if (!row && seen !== "gone") throw conflict(null);
        if (!row && t.check) throw goneForGood(t);
        if (!row) await checkGone(tx, t, user, edit.featureId);
        if (edit.srid !== null && edit.srid !== t.src.srid) throw sridChanged();

        if (row && t.check) {
          const { state, fields: ours, shape, leftOut } = await karta(tx, t, edit.id, key);
          const names = ours
            .filter((f) => !f.elsewhere || overwrite?.fields.includes(f.name))
            .map((f) => f.name);
          const columns = names.map((name) => ({ name, value: sql`r.${sql.identifier(name)}` }));
          if (shape && (!shape.elsewhere || overwrite?.shape)) {
            columns.push({
              name: t.src.geometryColumn,
              value: sql`${shape.restored}::text::geometry`,
            });
          }
          if (columns.length === 0) {
            const elsewhere = ours.length > 0 || shape !== null;
            throw elsewhere ? onlyElsewhere() : nothingToRestore(leftOut);
          }
          const { before, after } = await tools.changeRegistered(
            tx,
            t,
            key,
            row.item.etag,
            { columns, from: sql`${loggedRecord(t, state, names)} as r` },
            {},
          );
          const done = await tools.finish(tx, t, user, { action: "update", before, after });
          return {
            item: parseItem(after.item),
            featureId: edit.featureId,
            leftOut,
            ...itemToken(t.layer),
            ...done,
          };
        }

        const id = sql.identifier(t.id.column);
        const where = sql`t.${id} = ${keyParam(t.id.kind, key)}
          and ${ROW_ETAG} = ${row?.item.etag ?? ""}::text and ${mayEditSql(t)}`;

        if (!edit.hasBefore) {
          if (!row) throw nothingToRestore();
          const result = await tx.execute<{ item: string; geometry: string | null }>(sql`
            delete from ${t.table} as t where ${where}
            returning ${itemSql(t, true)}::text as item, ${storedGeometrySql(t.src)} as geometry
          `);
          const before = result.rows[0];
          // Changed outside kartaCMS since it was read above.
          if (!before) throw conflict((await currentRow(tx, t, key))?.item ?? null);
          const done = await tools.finish(tx, t, user, { action: "delete", before, after: null });
          return {
            item: null,
            featureId: edit.featureId,
            leftOut: [],
            ...itemToken(t.layer),
            ...done,
          };
        }

        const { kept, leftOut, idGenerated } = await fields(tx, t, edit.id, !row);
        const columns = kept.map((name) => sql.identifier(name));
        const geom = sql.identifier(t.src.geometryColumn);
        const logged = loggedRecord(t, sql`${e.before}`, row ? kept : [...kept, t.id.column]);
        const inserted = idGenerated ? columns : [id, ...columns];
        const from = sql`${e}, lateral ${logged} as r`;
        type Written = {
          before: string | null;
          before_geometry: string | null;
          item: string;
          geometry: string | null;
          in_scope: boolean;
          same: boolean;
        };
        let written: Written | undefined;
        try {
          const result = await tx.transaction((sp) =>
            sp.execute<Written>(
              row
                ? sql`
              with prior as (
                select ${itemSql(t, true)}::text as before, ${storedGeometrySql(t.src)} as geometry,
                  ${ROW_ETAG} as etag
                from ${t.table} t where ${where}
              )
              update ${t.table} as t set ${sql.join(
                [
                  ...columns.map((c) => sql`${c} = r.${c}`),
                  sql`${geom} = ${e.beforeGeometry}::geometry`,
                ],
                sql`, `,
              )}
              from prior, ${from}
              where ${e.id} = ${edit.id} and ${where}
              returning prior.before, prior.geometry as before_geometry,
                ${itemSql(t, true)}::text as item, ${storedGeometrySql(t.src)} as geometry,
                ${inScopeSql(t)} as in_scope, ${ROW_ETAG} = prior.etag as same
            `
                : // The id is the one it had, also where the table makes them itself.
                  sql`
              insert into ${t.table} as t (${sql.join([...inserted, geom], sql`, `)})
              overriding system value
              select ${sql.join(
                [...inserted.map((c) => sql`r.${c}`), sql`${e.beforeGeometry}::geometry`],
                sql`, `,
              )}
              from ${from} where ${e.id} = ${edit.id}
              returning null::text as before, null::text as before_geometry,
                ${itemSql(t, true)}::text as item, ${storedGeometrySql(t.src)} as geometry,
                ${inScopeSql(t)} as in_scope, false as same
            `,
            ),
          );
          written = result.rows[0];
        } catch (error) {
          const err = pgError(error);
          // Someone put a row with this id there outside kartaCMS.
          if (!row && err?.code === "23505" && err.detail?.startsWith(`Key (${t.id.column})=`)) {
            throw conflict(null);
          }
          return tools.refusal(tx, error, t, {});
        }
        if (!written) throw conflict((await currentRow(tx, t, key))?.item ?? null);
        if (!written.in_scope) throw outOfScope();
        if (written.same) throw nothingToRestore(leftOut);
        const done = await tools.finish(tx, t, user, {
          action: row ? "update" : "insert",
          before:
            written.before === null
              ? null
              : { item: written.before, geometry: written.before_geometry },
          after: written,
        });
        // A feature that was deleted gets back what went with it (D-186).
        if (!row) await showWithFeature(tx, t.layer, edit.featureId);
        return {
          item: parseItem(written.item),
          featureId: edit.featureId,
          leftOut,
          ...itemToken(t.layer),
          ...done,
        };
      });
      return restored.catch(unjudged(editId));
    },
  };
}
