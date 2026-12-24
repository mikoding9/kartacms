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
 * - A caller under a row rule sees an edit only when every state it holds is
 *   within their read rule, judged by today's rule on the logged values. What
 *   they may not see is answered as if it did not exist.
 */
import { attributeKind } from "@karta/job-types/row-rule";
import { and, desc, eq, lt, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { compileRowRule } from "../permissions/compile.js";
import { ruleAttributes } from "../registry/columns.js";
import { structuralEditBlock } from "./editable.js";
import { featureIdInfo, keyParam, parseKey, ROW_ETAG } from "./query.js";
import {
  conflict,
  type EditTools,
  type EditUser,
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
  createdAt: string;
  before: LoggedFeature | null;
  after: LoggedFeature | null;
  /** The edit was made in the layer's present data, so it can be undone (D-181). */
  restorable: boolean;
}

/** An edit in a feature's own history: who made it is a name, without the address. */
export type FeatureEditJson = Omit<EditJson, "user"> & {
  user: { id: string; name: string } | null;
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
  /** Fields of that state that the layer no longer has, or whose type changed. */
  leftOut: string[];
  /** The feature's etag now, for If-Match; null when it is gone. */
  etag: string | null;
}

export interface Restored {
  /** The feature as it is now; null when it was removed. */
  item: Item | null;
  featureId: string;
  revision: number;
  leftOut: string[];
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
  restore(user: EditUser, layerId: string, editId: string, seen: SeenFeature): Promise<Restored>;
}

const editNotFound = (id: string) =>
  new ApiError(404, "edit_not_found", `No edit with id ${id} in this layer's history.`);

const dataReplaced = () =>
  new ApiError(
    409,
    "data_replaced",
    "The layer's data was replaced after this edit, so it can't be restored.",
  );

const nothingToRestore = () =>
  new ApiError(409, "nothing_to_restore", "The feature is already as it was before this edit.");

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

/** An id as the log writes it: PostgreSQL's own text of the key. */
function loggedId(t: WriteTarget, key: string): string {
  if (t.id.kind === "integer") return BigInt(key).toString();
  return t.id.kind === "uuid" ? key.toLowerCase() : key;
}

/** Whether an edit was made in this table, under this feature id column. */
function sameDataSql(sourceTable: string | null, idColumn: string): SQL<boolean> {
  return sql<boolean>`coalesce(${e.sourceTable} = ${sourceTable}::text
    and coalesce(${e.before}, ${e.after}) -> 'properties' ->> ${idColumn}::text = ${e.featureId}, false)`;
}

/** These properties of a logged state as a row of the layer's table. */
function loggedRecord(t: WriteTarget, state: SQL, names: readonly string[]): SQL {
  return sql`jsonb_populate_record(null::${t.table}, (
    select coalesce(jsonb_object_agg(p.key, p.value), '{}'::jsonb)
    from jsonb_each(${state} -> 'properties') as p
    where jsonb_exists(${JSON.stringify(names)}::jsonb, p.key)))`;
}

/** Whether every state an edit holds is within the caller's read rule. */
function visibleSql(t: WriteTarget): SQL {
  const rule = t.readRule;
  if (!rule) return sql`true`;
  const names = [...ruleAttributes(rule)];
  const readable = (state: SQL) => sql`(${state} is null or coalesce((
    select ${compileRowRule(rule, t.layer)} from ${loggedRecord(t, state, names)} as t), false))`;
  // A case, so an edit of other data is never read with this table's types.
  return sql`case when ${sameDataSql(t.layer.sourceTable, t.id.column)}
    then ${readable(sql`${e.before}`)} and ${readable(sql`${e.after}`)} else false end`;
}

/** A data exception: a logged value that a column no longer takes. */
const misfit = (error: unknown) => /^2[23]/.test(pgError(error)?.code ?? "");

/**
 * For a caller under a rule whose column has another type since: an edit that
 * can't be judged isn't shown.
 */
const unjudged = (editId: string) => (error: unknown) => {
  throw misfit(error) ? editNotFound(editId) : error;
};

export function createEditHistory(db: Db, tools: EditTools, dataSchema: string): EditHistory {
  /** One page of edits, newest first. */
  async function page(tx: Db | Tx, where: SQL | undefined, restorable: SQL<boolean>, p: EditPage) {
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
        restorable,
        userId: schema.users.id,
        userName: schema.users.name,
        userEmail: schema.users.email,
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
          createdAt: r.createdAt.toISOString(),
          before: (r.before ?? null) as LoggedFeature | null,
          after: (r.after ?? null) as LoggedFeature | null,
          restorable: r.restorable,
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
   * Whether the caller may know that a feature they read no row of is gone.
   * Under a row rule only for one they deleted themselves: otherwise it may
   * also have been moved out of their rows, and telling the two apart would
   * say that it still exists.
   */
  async function mayKnowGone(tx: Tx, t: WriteTarget, user: EditUser, featureId: string) {
    if (!t.readRule) return true;
    const [latest] = await tx
      .select({ action: e.action, userId: e.userId, visible: sql<boolean>`${visibleSql(t)}` })
      .from(e)
      .where(ofFeature(t, featureId))
      .orderBy(desc(e.createdAt), desc(e.id))
      .limit(1);
    return latest?.action === "delete" && latest.userId === user.id && latest.visible;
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
            sameData: sameDataSql(t.layer.sourceTable, t.id.column),
          })
          .from(e)
          .where(and(eq(e.id, editId), eq(e.layerId, t.layer.id)))
      : [];
    if (!edit) throw editNotFound(editId);
    if (!edit.sameData) throw t.readRule ? editNotFound(editId) : dataReplaced();
    if (t.readRule) {
      const seen = await tx
        .select({ id: e.id })
        .from(e)
        .where(and(eq(e.id, edit.id), visibleSql(t)));
      if (seen.length === 0) throw editNotFound(editId);
    }
    const key = parseKey(t.id.kind, edit.featureId);
    if (key === undefined) throw dataReplaced();
    const row = await currentRow(tx, t, key);
    return { edit, key, row };
  }

  /**
   * Which fields of the state before the edit can go back, and which are left
   * out: those the layer no longer has, and those whose column now takes the
   * value differently or not at all. For a feature that is brought back, also
   * the binary columns, which no attribute list and no log ever holds.
   */
  async function fields(tx: Tx, t: WriteTarget, editId: string, back: boolean) {
    const { rows } = await tx.execute<{ name: string }>(sql`
      select jsonb_object_keys(${e.before} -> 'properties') as name from ${e} where ${e.id} = ${editId}
    `);
    const names = rows.map((r) => r.name).filter((name) => name !== t.id.column);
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
              = ${e.before} -> 'properties' -> ${name}::text`,
      );
      const result = await tx.transaction((sp) =>
        sp.execute<{ same: boolean[] }>(sql`
          select array[${sql.join(checks, sql`, `)}]::boolean[] as same
          from ${e}, lateral ${loggedRecord(t, sql`${e.before}`, tried)} as r
          where ${e.id} = ${editId}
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
    const leftOut = names.filter((name) => !kept.includes(name));
    if (back) {
      const unlogged = await tx.execute<{ name: string }>(sql`
        select a.attname as name from pg_attribute a join pg_type y on y.oid = a.atttypid
        where a.attrelid = to_regclass(format('%I.%I', ${t.layer.sourceSchema}::text, ${t.layer.sourceTable}::text))
          and a.attnum > 0 and not a.attisdropped and a.attname <> ${t.src.geometryColumn}
          and y.typname in ('bytea', 'geometry', 'geography', 'raster')
        order by a.attnum
      `);
      leftOut.push(...unlogged.rows.map((r) => r.name));
    }
    return { kept, leftOut };
  }

  return {
    async edits(layerId, p) {
      const [layer] = UUID.test(layerId)
        ? await db.select().from(schema.layers).where(eq(schema.layers.id, layerId))
        : [];
      if (!layer) throw layerNotFound(layerId);
      const id = structuralEditBlock(layer, dataSchema) ? undefined : featureIdInfo(layer);
      const restorable = id ? sameDataSql(layer.sourceTable, id.column) : sql<boolean>`false`;
      return page(db, eq(e.layerId, layer.id), restorable, p);
    },

    async itemEdits(user, layerId, fid, p) {
      return db.transaction(async (tx) => {
        const t = await tools.target(tx, user, layerId, "read");
        const key = keyOf(t, fid);
        const featureId = loggedId(t, key);
        const row = await currentRow(tx, t, key);
        if (row && !row.mayEdit) throw notEditable();
        const same = sameDataSql(t.layer.sourceTable, t.id.column);
        try {
          const result = await tx.transaction(async (sp) => {
            if (!row && !(await mayKnowGone(sp, t, user, featureId))) throw itemNotFound(fid);
            // Under an id used before a replace is another feature.
            return page(sp, and(ofFeature(t, featureId), same, visibleSql(t)), same, p);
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
            edits: result.edits.map(({ user: by, ...edit }) => ({
              ...edit,
              user: by && { id: by.id, name: by.name },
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
        const t = await tools.target(tx, user, layerId, "preview");
        const { edit, row } = await find(tx, t, editId);
        if (row && !row.mayEdit) throw notEditable();
        if (!row && !(await mayKnowGone(tx, t, user, edit.featureId))) throw conflict(null);
        if (!row && !edit.hasBefore) throw nothingToRestore();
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
        const leftOut = edit.hasBefore ? (await fields(tx, t, edit.id, !row)).leftOut : [];
        return {
          featureId: edit.featureId,
          action: !edit.hasBefore ? "delete" : row ? "update" : "insert",
          laterEdits: later?.n ?? 0,
          leftOut,
          etag: row?.item.etag ?? null,
        };
      });
      return plan.catch(unjudged(editId));
    },

    async restore(user, layerId, editId, seen) {
      const restored = tools.write(async (tx) => {
        const t = await tools.target(tx, user, layerId);
        if (seen === undefined) throw etagRequired();
        const { edit, key, row } = await find(tx, t, editId);
        if (row && !row.mayEdit) throw notEditable();
        // The caller decided on what they saw: anything else is a conflict.
        if (row && (seen === "gone" || seen.etag !== row.item.etag)) throw conflict(row.item);
        if (!row && seen !== "gone") throw conflict(null);
        if (!row && !(await mayKnowGone(tx, t, user, edit.featureId))) throw conflict(null);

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
          return { item: null, featureId: edit.featureId, leftOut: [], ...done };
        }

        const { kept, leftOut } = await fields(tx, t, edit.id, !row);
        const columns = kept.map((name) => sql.identifier(name));
        const geom = sql.identifier(t.src.geometryColumn);
        const logged = loggedRecord(t, sql`${e.before}`, row ? kept : [...kept, t.id.column]);
        const from = sql`${e}, lateral ${logged} as r`;
        type Written = {
          before: string | null;
          geometry: string | null;
          item: string;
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
              returning prior.before, prior.geometry, ${itemSql(t, true)}::text as item,
                ${inScopeSql(t)} as in_scope, ${ROW_ETAG} = prior.etag as same
            `
                : // The id is the one it had, also where the table makes them itself.
                  sql`
              insert into ${t.table} as t (${sql.join([id, ...columns, geom], sql`, `)})
              overriding system value
              select ${sql.join(
                [
                  sql`r.${id}`,
                  ...columns.map((c) => sql`r.${c}`),
                  sql`${e.beforeGeometry}::geometry`,
                ],
                sql`, `,
              )}
              from ${from} where ${e.id} = ${edit.id}
              returning null::text as before, null::text as geometry, ${itemSql(t, true)}::text as item,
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
          return tools.refusal(error, t, {});
        }
        if (!written) throw conflict((await currentRow(tx, t, key))?.item ?? null);
        if (!written.in_scope) throw outOfScope();
        if (written.same) throw nothingToRestore();
        const done = await tools.finish(tx, t, user, {
          action: row ? "update" : "insert",
          before:
            written.before === null ? null : { item: written.before, geometry: written.geometry },
          after: written.item,
        });
        return { item: parseItem(written.item), featureId: edit.featureId, leftOut, ...done };
      });
      return restored.catch(unjudged(editId));
    },
  };
}
