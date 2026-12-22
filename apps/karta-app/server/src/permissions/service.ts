/**
 * Permissions (D-083): one read permission per role and layer, for the whole
 * layer or narrowed by a row rule (D-084), and optionally export and write
 * permissions beside it, which need the read one and use its rule (D-099,
 * D-125). Write is given only on layers that can be edited.
 * Admin roles read and export everything and carry none. A rule is accepted only while the layer is a live, private
 * vector layer with no build queued or running (D-086), checked after the
 * layer row is locked, so it cannot race a switch to cached or a publish.
 */
import { type RowRule, validateRowRule } from "@karta/job-types/row-rule";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import { type CachedLayer, type CatalogSnapshot, permissionsByRole } from "../catalog/cache.js";
import { notifyCatalog } from "../catalog/notify.js";
import { EDIT_BLOCK_MESSAGES, structuralEditBlock } from "../data/editable.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { canExport } from "../exports/access.js";
import type { DbOrTx } from "../jobs/service.js";
import { type PermissionJson, rowFilterText } from "../roles/service.js";
import { type LayerAccess, layerAccess, roleAccess } from "../tiles/access.js";
import { liveAttributesFor, ruleFits } from "./fit.js";

/** Why a row rule cannot be added to the layer now; null when it can. */
export type RowRuleBlock = "not_live" | "public" | "build_active" | "not_vector";

export interface LayerPermissions {
  /** By role name. */
  permissions: PermissionJson[];
  rowRules: { allowed: boolean; reason: RowRuleBlock | null };
}

/** How much of a layer a user reads, as `GET /api/layers` shows it (D-085). */
export type LayerReadAccess = "whole" | "rows";

/** How much of a layer a user reads, and whether they may export (D-099) and edit it (D-125). */
export interface LayerUserAccess {
  read: LayerReadAccess;
  export: boolean;
  /**
   * The role has write on the layer (admins always), within its read rule.
   * Whether the layer can be edited now is the layer's `editBlock`.
   */
  write: boolean;
}

export interface PermissionService {
  forLayer(layerId: string): Promise<LayerPermissions>;
  /**
   * Upserts the role's read permission; `rowFilter` is checked against the
   * layer. `exportAllowed` and `writeAllowed` add or remove the export
   * (D-099) and write (D-125) permissions beside it; undefined leaves each
   * as it is. Write on a layer that cannot be edited is 400 not_editable.
   */
  put(
    layerId: string,
    roleId: string,
    rowFilter: unknown,
    exportAllowed?: boolean | undefined,
    writeAllowed?: boolean | undefined,
  ): Promise<PermissionJson>;
  /** Removes the role's read permission, and with it the export and write ones. */
  remove(layerId: string, roleId: string): Promise<void>;
  /** The role, for the "View as" tile token (D-084); undefined if unknown. */
  role(id: string): Promise<{ id: string; isAdmin: boolean } | undefined>;
  /**
   * What a non-admin user reads of each layer, judged exactly as the tile path
   * judges a token for their role (`layerAccess`), from the database rather
   * than the catalog cache. Unreadable layers are left out. Admins read all.
   */
  readAccess(
    user: Pick<CurrentUser, "id" | "roleId" | "isAdmin">,
    layers: readonly CachedLayer[],
  ): Promise<Map<string, LayerReadAccess>>;
  /** `readAccess` with whether the user may export (`canExport`) and edit each layer. */
  access(
    user: Pick<CurrentUser, "id" | "roleId" | "isAdmin">,
    layers: readonly CachedLayer[],
  ): Promise<Map<string, LayerUserAccess>>;
  /**
   * The user's role's permissions on these layers, from the database, shaped
   * as the catalog's (`permissionsByRole`): for checks that must see a change
   * at once, such as an export's download (D-100). Empty for admins.
   */
  rolePermissions(
    user: Pick<CurrentUser, "roleId" | "isAdmin">,
    layers: readonly CachedLayer[],
  ): Promise<Pick<CatalogSnapshot, "permissionsByRole">>;
}

const EMPTY: Pick<CatalogSnapshot, "permissionsByRole"> = { permissionsByRole: new Map() };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const layerNotFound = (id: string) =>
  new ApiError(404, "layer_not_found", `No layer with id ${id}.`);
const roleNotFound = (id: string) => new ApiError(404, "role_not_found", `No role with id ${id}.`);

const REASONS: Record<RowRuleBlock, string> = {
  not_vector: "Row rules apply to vector layers from a table or an upload only.",
  public: "A public layer is read whole by everyone. Make it private first.",
  not_live: "Row rules apply in live mode only. Switch the layer to live first.",
  build_active: "A build of this layer is queued or running. Wait until it ends.",
};

/** Why a row rule cannot be added now (D-043, D-083, D-086); null if it can. */
async function rowRuleBlock(
  tx: DbOrTx,
  layer: Pick<
    typeof schema.layers.$inferSelect,
    "id" | "kind" | "sourceType" | "visibility" | "mode"
  >,
): Promise<RowRuleBlock | null> {
  if (layer.kind !== "vector" || layer.sourceType === "remote") return "not_vector";
  if (layer.visibility === "public") return "public";
  if (layer.mode !== "live") return "not_live";
  const [build] = await tx
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.type, "vector_tile_build"),
        eq(schema.jobs.layerId, layer.id),
        inArray(schema.jobs.status, ["queued", "running"]),
      ),
    )
    .limit(1);
  return build ? "build_active" : null;
}

const permissionColumns = {
  id: schema.permissions.id,
  roleId: schema.permissions.roleId,
  roleName: schema.roles.name,
  layerId: schema.permissions.layerId,
  layerSlug: schema.layers.slug,
  layerTitle: schema.layers.title,
  action: schema.permissions.action,
  rowFilter: schema.permissions.rowFilter,
  createdAt: schema.permissions.createdAt,
  updatedAt: schema.permissions.updatedAt,
};

export function createPermissionService(
  db: Db,
  options: { dataSchema?: string | undefined } = {},
): PermissionService {
  const dataSchema = options.dataSchema ?? "karta_data";

  async function permissions(tx: DbOrTx, where: ReturnType<typeof and>): Promise<PermissionJson[]> {
    const rows = await tx
      .select(permissionColumns)
      .from(schema.permissions)
      .innerJoin(schema.roles, eq(schema.roles.id, schema.permissions.roleId))
      .innerJoin(schema.layers, eq(schema.layers.id, schema.permissions.layerId))
      .where(where)
      .orderBy(asc(schema.roles.name), asc(schema.roles.id));
    const marked = (action: "export" | "write") =>
      new Set(rows.filter((r) => r.action === action).map((r) => `${r.roleId}/${r.layerId}`));
    const exported = marked("export");
    const written = marked("write");
    const reads = rows.filter((r) => r.action === "read");
    const live = await liveAttributesFor(tx, reads);
    return reads.map((r) => ({
      ...r,
      rowFilter: (r.rowFilter ?? null) as RowRule | null,
      export: exported.has(`${r.roleId}/${r.layerId}`),
      write: written.has(`${r.roleId}/${r.layerId}`),
      rowFilterText: rowFilterText(r.rowFilter),
      ruleFits: ruleFits(r.rowFilter, live.get(r.layerId)),
    }));
  }

  async function lockedLayer(tx: DbOrTx, id: string) {
    const [layer] = UUID.test(id)
      ? await tx
          .select({
            id: schema.layers.id,
            kind: schema.layers.kind,
            sourceType: schema.layers.sourceType,
            visibility: schema.layers.visibility,
            mode: schema.layers.mode,
            attributes: schema.layers.attributes,
            sourceSchema: schema.layers.sourceSchema,
            sourceTable: schema.layers.sourceTable,
            geometryColumn: schema.layers.geometryColumn,
            srid: schema.layers.srid,
            featureIdColumn: schema.layers.featureIdColumn,
            primaryKey: schema.layers.primaryKey,
          })
          .from(schema.layers)
          .where(eq(schema.layers.id, id))
          .for("update")
      : [];
    if (!layer) throw layerNotFound(id);
    return layer;
  }

  async function role(tx: DbOrTx, id: string) {
    const [found] = UUID.test(id)
      ? await tx
          .select({ id: schema.roles.id, isAdmin: schema.roles.isAdmin })
          .from(schema.roles)
          .where(eq(schema.roles.id, id))
      : [];
    return found;
  }

  /** The role's permissions on these layers, as the catalog holds them; none for admins. */
  async function rolePermissions(
    user: Pick<CurrentUser, "roleId" | "isAdmin">,
    layers: readonly CachedLayer[],
  ) {
    const rows =
      !user.isAdmin && UUID.test(user.roleId) && layers.length > 0
        ? await db
            .select({
              id: schema.permissions.id,
              roleId: schema.permissions.roleId,
              layerId: schema.permissions.layerId,
              rowFilter: schema.permissions.rowFilter,
              action: schema.permissions.action,
            })
            .from(schema.permissions)
            .where(eq(schema.permissions.roleId, user.roleId))
        : [];
    const layersById = new Map(layers.map((l) => [l.id, l]));
    // A rule that no longer fits denies here too; the catalog load logs it.
    return permissionsByRole(rows, layersById, () => {});
  }

  async function access(
    user: Pick<CurrentUser, "id" | "roleId" | "isAdmin">,
    layers: readonly CachedLayer[],
  ): Promise<Map<string, LayerUserAccess>> {
    const result = new Map<string, LayerUserAccess>();
    if (user.isAdmin) {
      for (const l of layers) {
        result.set(l.id, { read: "whole", export: canExport(user, l, EMPTY).ok, write: true });
      }
      return result;
    }
    const catalog = {
      mapsById: new Map(),
      permissionsByRole: await rolePermissions(user, layers),
    };
    // The token the session would exchange for (D-044); its expiry is not read.
    const caller = {
      kind: "token" as const,
      claims: { sub: user.id, role: user.roleId, admin: false },
      expiresAt: new Date(8.64e15),
    };
    for (const layer of layers) {
      const read: LayerAccess = layerAccess(caller, layer, undefined, catalog);
      if (!read.read) continue;
      // Write is the role's own permission, within what the role reads (D-125).
      const permission = catalog.permissionsByRole.get(user.roleId)?.get(layer.id);
      result.set(layer.id, {
        read: read.rowFilter === null ? "whole" : "rows",
        export: canExport(user, layer, catalog).ok,
        write: permission?.write === true && roleAccess(user.roleId, layer, catalog).read,
      });
    }
    return result;
  }

  return {
    async forLayer(layerId) {
      const [layer] = UUID.test(layerId)
        ? await db.select().from(schema.layers).where(eq(schema.layers.id, layerId))
        : [];
      if (!layer) throw layerNotFound(layerId);
      const reason = await rowRuleBlock(db, layer);
      return {
        permissions: await permissions(db, and(eq(schema.permissions.layerId, layerId))),
        rowRules: { allowed: reason === null, reason },
      };
    },

    async put(layerId, roleId, rowFilter, exportAllowed, writeAllowed) {
      const id = await db.transaction(async (tx) => {
        // Locked first: a switch to cached, a publish or a change to public
        // waits for this, or this sees its result (D-086).
        const layer = await lockedLayer(tx, layerId);
        const found = await role(tx, roleId);
        if (!found) throw roleNotFound(roleId);
        if (found.isAdmin) {
          throw new ApiError(
            409,
            "admin_role",
            "Admin roles read every layer; they need no permission.",
          );
        }
        let rule: RowRule | null = null;
        if (rowFilter !== null && rowFilter !== undefined) {
          const reason = await rowRuleBlock(tx, layer);
          if (reason) {
            throw new ApiError(409, "row_rule_not_allowed", REASONS[reason], { reason });
          }
          const check = validateRowRule(rowFilter, layer.attributes);
          if (!check.ok) {
            throw new ApiError(400, "invalid_row_rule", "The row rule does not fit this layer.", {
              errors: check.errors,
            });
          }
          rule = check.rule;
        }
        // A JSON null would read as a rule; store SQL null for the whole layer.
        const value = rule === null ? sql`null` : sql`${JSON.stringify(rule)}::jsonb`;
        const [row] = await tx
          .insert(schema.permissions)
          .values({ roleId: found.id, layerId: layer.id, action: "read", rowFilter: value })
          .onConflictDoUpdate({
            target: [
              schema.permissions.roleId,
              schema.permissions.layerId,
              schema.permissions.action,
            ],
            set: { rowFilter: value, updatedAt: sql`now()` },
          })
          .returning({ id: schema.permissions.id });
        if (!row) throw new Error("The permission was not stored.");
        if (writeAllowed === true) {
          const block = structuralEditBlock(layer, dataSchema);
          if (block) throw new ApiError(400, "not_editable", EDIT_BLOCK_MESSAGES.not_upload);
        }
        // No rule of their own: the read rule applies to exports and edits (D-099, D-125).
        const besideRead = async (action: "export" | "write", allowed: boolean | undefined) => {
          if (allowed === true) {
            await tx
              .insert(schema.permissions)
              .values({ roleId: found.id, layerId: layer.id, action, rowFilter: sql`null` })
              .onConflictDoNothing();
          } else if (allowed === false) {
            await tx
              .delete(schema.permissions)
              .where(
                and(
                  eq(schema.permissions.layerId, layer.id),
                  eq(schema.permissions.roleId, found.id),
                  eq(schema.permissions.action, action),
                ),
              );
          }
        };
        await besideRead("export", exportAllowed);
        await besideRead("write", writeAllowed);
        await notifyCatalog(tx, { entity: "permission", id: row.id, action: "update" });
        return { roleId: found.id, layerId: layer.id };
      });
      const [json] = await permissions(
        db,
        and(eq(schema.permissions.layerId, id.layerId), eq(schema.permissions.roleId, id.roleId)),
      );
      if (!json) throw layerNotFound(layerId);
      return json;
    },

    async remove(layerId, roleId) {
      await db.transaction(async (tx) => {
        await lockedLayer(tx, layerId);
        if (!UUID.test(roleId)) throw roleNotFound(roleId);
        const removed = await tx
          .delete(schema.permissions)
          .where(
            // Export and write need read: all go (D-099, D-125).
            and(eq(schema.permissions.layerId, layerId), eq(schema.permissions.roleId, roleId)),
          )
          .returning({ id: schema.permissions.id });
        for (const r of removed) {
          await notifyCatalog(tx, { entity: "permission", id: r.id, action: "delete" });
        }
      });
    },

    role: (id) => role(db, id),

    async readAccess(user, layers) {
      const all = await access(user, layers);
      return new Map([...all].map(([id, a]) => [id, a.read]));
    },

    async rolePermissions(user, layers) {
      return { permissionsByRole: await rolePermissions(user, layers) };
    },

    access,
  };
}
