/**
 * Roles (D-083): created, renamed, and deleted while no user has them. The
 * admin flag is fixed at creation. Permissions are set per layer (see the
 * layer routes); a role's list of them is read here.
 */
import { describeRowRule, type RowRule } from "@karta/job-types/row-rule";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { liveAttributesFor, ruleFits } from "../permissions/fit.js";
import { pgError } from "../registry/layers.js";

export const MAX_ROLE_NAME = 60;

export interface RoleJson {
  id: string;
  name: string;
  isAdmin: boolean;
  userCount: number;
  permissionCount: number;
  createdAt: Date;
}

export interface PermissionJson {
  id: string;
  roleId: string;
  roleName: string;
  layerId: string;
  layerSlug: string;
  layerTitle: string;
  /**
   * Always read: the export and write permissions show as `export` and
   * `write` on the read row (D-099, D-125).
   */
  action: "read" | "export" | "write";
  rowFilter: RowRule | null;
  /** The role may also export the layer, with the same row rule (D-099). */
  export: boolean;
  /** The role may also edit the layer's features, within the same row rule (D-125). */
  write: boolean;
  rowFilterText: string | null;
  /**
   * False when the row rule no longer validates against the layer's columns,
   * for example after a column was dropped (D-132). The tile path then denies
   * the role the layer (fail closed); a refresh can remove the rule.
   */
  ruleFits: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface RoleService {
  /** Admin roles first, then by name. */
  list(): Promise<RoleJson[]>;
  create(input: { name: string; isAdmin?: boolean | undefined }): Promise<RoleJson>;
  rename(id: string, name: string): Promise<RoleJson>;
  /** 409 role_in_use while any user has it; its permissions cascade. */
  remove(id: string): Promise<void>;
  /** The role's permissions, by layer title. */
  permissions(id: string): Promise<PermissionJson[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = (id: string) => new ApiError(404, "role_not_found", `No role with id ${id}.`);
const nameTaken = (name: string) =>
  new ApiError(409, "role_name_taken", `Another role is already called "${name}".`);

/** The rule in plain words; null for none, or for a stored rule that no longer reads. */
export function rowFilterText(rule: unknown): string | null {
  if (rule === null || rule === undefined) return null;
  try {
    return describeRowRule(rule as RowRule);
  } catch {
    return null;
  }
}

export function createRoleService(db: Db): RoleService {
  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

  async function select(tx: Db | Tx, id?: string): Promise<RoleJson[]> {
    const r = schema.roles;
    const rows = await tx
      .select({ id: r.id, name: r.name, isAdmin: r.isAdmin, createdAt: r.createdAt })
      .from(r)
      .where(id === undefined ? undefined : eq(r.id, id))
      .orderBy(desc(r.isAdmin), asc(sql`lower(${r.name})`), asc(r.id));
    const users = await tx
      .select({ roleId: schema.users.roleId, n: sql<number>`count(*)::int` })
      .from(schema.users)
      .groupBy(schema.users.roleId);
    const permissions = await tx
      .select({ roleId: schema.permissions.roleId, n: sql<number>`count(*)::int` })
      .from(schema.permissions)
      // Layers the role reads; export and write rows only add to a read row (D-099, D-125).
      .where(eq(schema.permissions.action, "read"))
      .groupBy(schema.permissions.roleId);
    const userCount = new Map(users.map((u) => [u.roleId, u.n]));
    const permissionCount = new Map(permissions.map((p) => [p.roleId, p.n]));
    return rows.map(({ createdAt, ...role }) => ({
      ...role,
      userCount: userCount.get(role.id) ?? 0,
      permissionCount: permissionCount.get(role.id) ?? 0,
      createdAt,
    }));
  }

  async function one(tx: Db | Tx, id: string): Promise<RoleJson> {
    const [role] = UUID.test(id) ? await select(tx, id) : [];
    if (!role) throw notFound(id);
    return role;
  }

  /** Names are unique regardless of case. */
  async function ensureNameFree(tx: Tx, name: string, except?: string): Promise<void> {
    const [other] = await tx
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(
        and(
          sql`lower(${schema.roles.name}) = lower(${name})`,
          except === undefined ? undefined : ne(schema.roles.id, except),
        ),
      )
      .limit(1);
    if (other) throw nameTaken(name);
  }

  const uniqueName = (e: unknown, name: string): never => {
    const err = pgError(e);
    if (err?.code === "23505" && err.constraint === "roles_name_key") throw nameTaken(name);
    throw e;
  };

  return {
    list: () => select(db),

    async create({ name, isAdmin = false }) {
      try {
        return await db.transaction(async (tx) => {
          await ensureNameFree(tx, name);
          const [row] = await tx
            .insert(schema.roles)
            .values({ name, isAdmin })
            .returning({ id: schema.roles.id });
          if (!row) throw new Error("Inserting the role returned no row.");
          return one(tx, row.id);
        });
      } catch (e) {
        return uniqueName(e, name);
      }
    },

    async rename(id, name) {
      if (!UUID.test(id)) throw notFound(id);
      try {
        return await db.transaction(async (tx) => {
          await ensureNameFree(tx, name, id);
          const [row] = await tx
            .update(schema.roles)
            .set({ name, updatedAt: new Date() })
            .where(eq(schema.roles.id, id))
            .returning({ id: schema.roles.id });
          if (!row) throw notFound(id);
          return one(tx, id);
        });
      } catch (e) {
        return uniqueName(e, name);
      }
    },

    async remove(id) {
      if (!UUID.test(id)) throw notFound(id);
      try {
        await db.transaction(async (tx) => {
          const [row] = await tx
            .delete(schema.roles)
            .where(eq(schema.roles.id, id))
            .returning({ id: schema.roles.id });
          if (!row) throw notFound(id);
          // Its permissions cascade; the catalog reloads them.
          await notifyCatalog(tx, { entity: "permission", id, action: "delete" });
        });
      } catch (e) {
        // users.role_id restricts the delete while any user has the role (23001).
        const code = pgError(e)?.code;
        if (code === "23001" || code === "23503") {
          throw new ApiError(409, "role_in_use", "Users still have this role.");
        }
        throw e;
      }
    },

    async permissions(id) {
      await one(db, id);
      const rows = await db
        .select({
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
        })
        .from(schema.permissions)
        .innerJoin(schema.roles, eq(schema.roles.id, schema.permissions.roleId))
        .innerJoin(schema.layers, eq(schema.layers.id, schema.permissions.layerId))
        .where(eq(schema.permissions.roleId, id))
        .orderBy(asc(schema.layers.title), asc(schema.layers.id));
      const exported = new Set(rows.filter((r) => r.action === "export").map((r) => r.layerId));
      const written = new Set(rows.filter((r) => r.action === "write").map((r) => r.layerId));
      const reads = rows.filter((r) => r.action === "read");
      const live = await liveAttributesFor(db, reads);
      return reads.map((r) => ({
        ...r,
        rowFilter: (r.rowFilter ?? null) as RowRule | null,
        export: exported.has(r.layerId),
        write: written.has(r.layerId),
        rowFilterText: rowFilterText(r.rowFilter),
        ruleFits: ruleFits(r.rowFilter, live.get(r.layerId)),
      }));
    },
  };
}
