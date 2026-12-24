/**
 * Letting the features of a registered table be changed (D-192): an admin sees
 * what the table allows and which triggers would run, and unlocks it. The other
 * lock is the database owner's `GRANT UPDATE`, which kartaCMS never gives
 * itself. Every save checks both again (data/write.ts).
 */
import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import { notifyCatalog } from "../catalog/notify.js";
import { isRegisteredTable } from "../data/editable.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import {
  type ColumnReason,
  checkTables,
  PROBLEM_MESSAGES,
  type ShapeReason,
  type TableCheck,
  type TableProblem,
  tableEditBlock,
} from "./table-check.js";

type Layer = typeof schema.layers.$inferSelect;

/** `GET /api/layers/:id/editing`: what an admin decides on. */
export interface TableEditingJson {
  state: "locked" | "unlocked" | "paused";
  problems: { code: TableProblem; message: string }[];
  /** It was unlocked, but another table is under its name now. */
  tableReplaced: boolean;
  fields: { name: string; type: string; editable: boolean; reason: ColumnReason | null }[];
  shape: { editable: boolean; reason: ShapeReason | null };
  triggers: {
    name: string;
    table: string;
    function: string;
    definition: string;
    /** It came, or changed, after the unlock. */
    isNew: boolean;
  }[];
  sharedLogin: boolean;
  grants: { table: string; columns: string };
  teams: { id: string; name: string; rows: boolean }[];
  unlockedAt: string | null;
  unlockedBy: { id: string; name: string } | null;
  fingerprint: string;
}

export type SetEditing = { unlocked: true; fingerprint: string } | { unlocked: false };

export interface TableEditingService {
  get(layerId: string): Promise<TableEditingJson>;
  /** `changed` is false when the layer already was as asked. */
  set(
    layerId: string,
    input: SetEditing,
    user: Pick<CurrentUser, "id">,
  ): Promise<{ editing: TableEditingJson; title: string; changed: boolean }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What the admin was shown, the teams that could edit straight away included:
 * the unlock is refused when it is something else by then.
 */
const fingerprintOf = (
  { oid, problems, fields, shape, triggers, owns }: TableCheck,
  teams: TableEditingJson["teams"],
): string =>
  createHash("sha256")
    .update(JSON.stringify([oid, problems, fields, shape, triggers.map((t) => t.key), owns, teams]))
    .digest("base64url");

export function createTableEditingService(
  db: Db,
  { dataSchema }: { dataSchema: string },
): TableEditingService {
  async function layerOf(tx: DbOrTx, id: string, lock = false): Promise<Layer> {
    const query = tx.select().from(schema.layers).where(eq(schema.layers.id, id));
    const [layer] = UUID.test(id) ? await (lock ? query.for("no key update") : query) : [];
    if (!layer) throw new ApiError(404, "layer_not_found", `No layer with id ${id}.`);
    if (!isRegisteredTable(layer, dataSchema)) {
      throw new ApiError(400, "not_registered", "This layer isn't a registered table.");
    }
    return layer;
  }

  async function checkOf(tx: DbOrTx, layer: Layer): Promise<TableCheck> {
    const check = (await checkTables(tx, [layer])).get(layer.id);
    if (!check) throw new Error("The check gave no answer for the layer.");
    return check;
  }

  async function describe(tx: DbOrTx, layer: Layer, check: TableCheck): Promise<TableEditingJson> {
    const unlock = layer.editing;
    const block = unlock ? tableEditBlock(unlock, check) : "locked";
    const seen = new Set(unlock?.triggers);
    const [by] = unlock?.by
      ? await tx
          .select({ id: schema.users.id, name: schema.users.name })
          .from(schema.users)
          .where(eq(schema.users.id, unlock.by))
      : [];
    const read = schema.permissions;
    const teams = await tx
      .select({
        id: schema.teams.id,
        name: schema.teams.name,
        rows: sql<boolean>`exists (select 1 from ${read} as r where r.layer_id = ${layer.id}
          and r.team_id = ${schema.teams.id} and r.action = 'read' and r.row_filter is not null)`,
      })
      .from(schema.permissions)
      .innerJoin(schema.teams, eq(schema.teams.id, schema.permissions.teamId))
      .where(and(eq(schema.permissions.layerId, layer.id), eq(schema.permissions.action, "write")))
      .orderBy(asc(sql`lower(${schema.teams.name})`), asc(schema.teams.id));
    // Only what a grant would open: the rest stays as it is with any grant.
    const open = [
      ...check.fields
        .filter((f) => f.reason === null || f.reason === "no_grant")
        .map((f) => f.name),
      ...(check.shape === null || check.shape === "no_grant" ? [layer.geometryColumn] : []),
    ];
    const { rows } = await tx.execute<{ on_table: string; on_columns: string }>(sql`
      select format('GRANT UPDATE ON %I.%I TO %I;', s, t, current_user) as on_table,
        format('GRANT UPDATE (%s) ON %I.%I TO %I;', (
          select string_agg(quote_ident(c), ', ' order by n)
          from jsonb_array_elements_text(${JSON.stringify(open)}::jsonb) with ordinality as x(c, n)
        ), s, t, current_user) as on_columns
      from (select ${layer.sourceSchema}::text as s, ${layer.sourceTable}::text as t) as names
    `);
    const relocked = unlock?.unlocked === true && block === "locked";
    return {
      state: !unlock?.unlocked || relocked ? "locked" : block === null ? "unlocked" : "paused",
      problems: check.problems.map((code) => ({ code, message: PROBLEM_MESSAGES[code] })),
      tableReplaced: relocked,
      fields: check.fields.map((f) => ({ ...f, editable: f.reason === null })),
      shape: { editable: check.shape === null, reason: check.shape },
      triggers: check.triggers.map(({ key, ...t }) => ({
        ...t,
        isNew: unlock?.unlocked === true && !relocked && !seen.has(key),
      })),
      sharedLogin: check.owns,
      grants: { table: rows[0]?.on_table ?? "", columns: rows[0]?.on_columns ?? "" },
      teams,
      unlockedAt: unlock?.unlocked && !relocked ? unlock.at : null,
      unlockedBy: unlock?.unlocked && !relocked ? (by ?? null) : null,
      fingerprint: fingerprintOf(check, teams),
    };
  }

  return {
    async get(layerId) {
      const layer = await layerOf(db, layerId);
      return describe(db, layer, await checkOf(db, layer));
    },

    async set(layerId, input, user) {
      return transact(db, async (tx) => {
        // Waits for a save under way, and the next one sees this.
        const layer = await layerOf(tx, layerId, true);
        const check = await checkOf(tx, layer);
        let editing: schema.TableUnlock | null = layer.editing;
        if (!input.unlocked) {
          if (editing?.unlocked) editing = { ...editing, unlocked: false };
        } else {
          if (check.problems.length > 0 || check.oid === null) {
            throw new ApiError(409, "cannot_unlock", "The table doesn't allow changes.", {
              problems: check.problems.map((code) => ({ code, message: PROBLEM_MESSAGES[code] })),
            });
          }
          if (input.fingerprint !== (await describe(tx, layer, check)).fingerprint) {
            throw new ApiError(
              409,
              "findings_changed",
              "The table, or who could edit it, changed since you looked. Read it again, then decide.",
            );
          }
          editing = {
            unlocked: true,
            at: new Date().toISOString(),
            by: user.id,
            tableOid: check.oid,
            triggers: check.triggers.map((t) => t.key),
          };
        }
        const changed = editing !== layer.editing;
        if (changed) {
          await tx.update(schema.layers).set({ editing }).where(eq(schema.layers.id, layer.id));
          await notifyCatalog(tx, { entity: "layer", id: layer.id, action: "update" });
        }
        return {
          editing: await describe(tx, { ...layer, editing }, check),
          title: layer.title,
          changed,
        };
      });
    },
  };
}
