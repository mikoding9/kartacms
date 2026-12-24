/**
 * Teams (D-165): groups of people that permissions on layers and map shares
 * belong to. Admins make them and choose their members. Permissions are set
 * per layer (see the layer routes); a team's list of them is read here.
 */
import { describeRowRule, type RowRule } from "@karta/job-types/row-rule";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { MAX_TEAMS_PER_USER, type UserRole } from "../auth/roles.js";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { liveAttributesFor, ruleFits } from "../permissions/fit.js";
import { lockUser } from "../users/lock.js";
import { addTo, removeFrom, teamIdsOf, tooManyTeams, UUID } from "./members.js";

export const MAX_TEAM_NAME = 60;
export const MAX_TEAM_DESCRIPTION = 500;

export interface TeamJson {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  /** Layers the team may read. */
  layerCount: number;
  /** Maps shared with the team. */
  mapCount: number;
  /** Its publishers may make public the layers the team manages (D-170). */
  canMakePublic: boolean;
  /** Whose own team it is (D-195); null for any other. */
  personal: boolean;
  personalUserId: string | null;
  createdAt: Date;
}

export interface TeamMemberJson {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: "active" | "disabled";
}

export interface TeamDetailJson extends TeamJson {
  /** By name. */
  members: TeamMemberJson[];
  /** By title. `grants`: an admin shared it (D-133). */
  maps: { id: string; slug: string; title: string; grants: boolean }[];
}

export interface PermissionJson {
  id: string;
  teamId: string;
  teamName: string;
  layerId: string;
  layerSlug: string;
  layerTitle: string;
  /**
   * Always read: the other permissions show as `export`, `write` and `manage`
   * on the read row (D-099, D-125, D-169).
   */
  action: "read" | "export" | "write" | "manage";
  rowFilter: RowRule | null;
  /** The team may also export the layer, with the same row rule (D-099). */
  export: boolean;
  /** The team may also edit the layer's features, within the same row rule (D-125). */
  write: boolean;
  /** The team's publishers manage the layer (D-169); never with a row rule. */
  manage: boolean;
  rowFilterText: string | null;
  /**
   * False when the row rule no longer validates against the layer's columns,
   * for example after a column was dropped (D-132). The tile path then denies
   * the team the layer (fail closed); a refresh can remove the rule.
   */
  ruleFits: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface TeamService {
  /** By name. */
  list(): Promise<TeamJson[]>;
  get(id: string): Promise<TeamDetailJson>;
  create(input: {
    name: string;
    description?: string | null | undefined;
    canMakePublic?: boolean | undefined;
  }): Promise<TeamJson>;
  update(
    id: string,
    changes: {
      name?: string | undefined;
      description?: string | null | undefined;
      canMakePublic?: boolean | undefined;
    },
  ): Promise<TeamJson>;
  /**
   * With members too: its memberships, permissions and shares go, never a layer
   * or a map. Returns who was in it, for the audit log. `within` runs in the
   * transaction, with the team locked, and may refuse.
   */
  remove(
    id: string,
    options?: { within?: ((tx: DbOrTx) => Promise<void>) | undefined },
  ): Promise<{ members: { id: string; name: string; email: string }[] }>;
  /** The team's permissions, by layer title. */
  permissions(id: string): Promise<PermissionJson[]>;
  /** Adds someone; `changed` is false when they were in the team already. */
  addMember(
    id: string,
    userId: string,
    actorId: string,
  ): Promise<{ team: string; member: TeamMemberJson; changed: boolean }>;
  /** Takes someone out; `changed` is false when they were not in the team. */
  removeMember(
    id: string,
    userId: string,
  ): Promise<{ team: string; member: TeamMemberJson; changed: boolean }>;
}

const notFound = (id: string) => new ApiError(404, "team_not_found", `No team with id ${id}.`);
const userNotFound = (id: string) => new ApiError(404, "user_not_found", `No user with id ${id}.`);
const nameTaken = (name: string) =>
  new ApiError(409, "team_name_taken", `Another team is already called "${name}".`);

/** The rule in plain words; null for none, or for a stored rule that no longer reads. */
export function rowFilterText(rule: unknown): string | null {
  if (rule === null || rule === undefined) return null;
  try {
    return describeRowRule(rule as RowRule);
  } catch {
    return null;
  }
}

const memberColumns = {
  id: schema.users.id,
  name: schema.users.name,
  email: schema.users.email,
  role: schema.users.role,
  status: schema.users.status,
};

export function createTeamService(db: Db): TeamService {
  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

  async function select(tx: Db | Tx, id?: string): Promise<TeamJson[]> {
    const t = schema.teams;
    const rows = await tx
      .select({
        id: t.id,
        name: t.name,
        description: t.description,
        canMakePublic: t.canMakePublic,
        personal: t.personal,
        personalUserId: t.personalUserId,
        createdAt: t.createdAt,
      })
      .from(t)
      .where(id === undefined ? undefined : eq(t.id, id))
      .orderBy(asc(sql`lower(${t.name})`), asc(t.id));
    const n = sql<number>`count(*)::int`;
    const { teamMembers, permissions, mapTeams } = schema;
    const members = await tx
      .select({ id: teamMembers.teamId, n })
      .from(teamMembers)
      .where(id === undefined ? undefined : eq(teamMembers.teamId, id))
      .groupBy(teamMembers.teamId);
    const layers = await tx
      .select({ id: permissions.teamId, n })
      .from(permissions)
      // Layers the team reads; export and write rows only add to a read row (D-099, D-125).
      .where(
        and(
          eq(permissions.action, "read"),
          id === undefined ? undefined : eq(permissions.teamId, id),
        ),
      )
      .groupBy(permissions.teamId);
    const maps = await tx
      .select({ id: mapTeams.teamId, n })
      .from(mapTeams)
      .where(id === undefined ? undefined : eq(mapTeams.teamId, id))
      .groupBy(mapTeams.teamId);
    const counts = (list: { id: string; n: number }[]) => new Map(list.map((c) => [c.id, c.n]));
    const [memberCount, layerCount, mapCount] = [counts(members), counts(layers), counts(maps)];
    return rows.map(({ createdAt, ...team }) => ({
      ...team,
      memberCount: memberCount.get(team.id) ?? 0,
      layerCount: layerCount.get(team.id) ?? 0,
      mapCount: mapCount.get(team.id) ?? 0,
      createdAt,
    }));
  }

  async function one(tx: Db | Tx, id: string): Promise<TeamJson> {
    const [team] = UUID.test(id) ? await select(tx, id) : [];
    if (!team) throw notFound(id);
    return team;
  }

  /** Names are unique regardless of case. */
  async function ensureNameFree(tx: Tx, name: string, except?: string): Promise<void> {
    const [other] = await tx
      .select({ id: schema.teams.id })
      .from(schema.teams)
      .where(
        and(
          sql`lower(${schema.teams.name}) = lower(${name})`,
          except === undefined ? undefined : ne(schema.teams.id, except),
        ),
      )
      .limit(1);
    if (other) throw nameTaken(name);
  }

  const uniqueName = (e: unknown, name: string | undefined): never => {
    const err = pgError(e);
    if (name !== undefined && err?.code === "23505" && err.constraint === "teams_name_key") {
      throw nameTaken(name);
    }
    throw e;
  };

  /**
   * The team's name and the person, both locked until the membership is stored.
   * The admins are locked first, as in every change of a user (`lockUser`): the
   * new row names the admin who added it, so two changes could otherwise wait
   * for each other.
   */
  async function teamAndUser(tx: Tx, id: string, userId: string) {
    const member = UUID.test(userId) ? (await lockUser(tx, userId))?.target : undefined;
    const [team] = UUID.test(id)
      ? await tx
          .select({ name: schema.teams.name })
          .from(schema.teams)
          .where(eq(schema.teams.id, id))
          .for("key share")
      : [];
    if (!team) throw notFound(id);
    if (!member) throw userNotFound(userId);
    return { team: team.name, member };
  }

  return {
    list: () => select(db),

    async get(id) {
      const team = await one(db, id);
      const members = await db
        .select(memberColumns)
        .from(schema.teamMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.teamMembers.userId))
        .where(eq(schema.teamMembers.teamId, id))
        .orderBy(asc(sql`lower(${schema.users.name})`), asc(schema.users.id));
      const maps = await db
        .select({
          id: schema.maps.id,
          slug: schema.maps.slug,
          title: schema.maps.title,
          grants: schema.mapTeams.grants,
        })
        .from(schema.mapTeams)
        .innerJoin(schema.maps, eq(schema.maps.id, schema.mapTeams.mapId))
        .where(eq(schema.mapTeams.teamId, id))
        .orderBy(asc(schema.maps.title), asc(schema.maps.id));
      return { ...team, members, maps };
    },

    async create({ name, description, canMakePublic = false }) {
      try {
        return await transact(db, async (tx) => {
          await ensureNameFree(tx, name);
          const [row] = await tx
            .insert(schema.teams)
            .values({ name, description: description || null, canMakePublic })
            .returning({ id: schema.teams.id });
          if (!row) throw new Error("Inserting the team returned no row.");
          return one(tx, row.id);
        });
      } catch (e) {
        return uniqueName(e, name);
      }
    },

    async update(id, { name, description, canMakePublic }) {
      if (!UUID.test(id)) throw notFound(id);
      try {
        return await transact(db, async (tx) => {
          const [current] = await tx
            .select({ name: schema.teams.name })
            .from(schema.teams)
            .where(eq(schema.teams.id, id))
            .for("update");
          if (!current) throw notFound(id);
          if (name !== undefined && name !== current.name) await ensureNameFree(tx, name, id);
          const [row] = await tx
            .update(schema.teams)
            .set({
              ...(name === undefined ? {} : { name }),
              ...(description === undefined ? {} : { description: description || null }),
              // Locked above: a layer or map being made public waits, or sees it (D-170).
              ...(canMakePublic === undefined ? {} : { canMakePublic }),
              updatedAt: new Date(),
            })
            .where(eq(schema.teams.id, id))
            .returning({ id: schema.teams.id });
          if (!row) throw notFound(id);
          return one(tx, id);
        });
      } catch (e) {
        return uniqueName(e, name);
      }
    },

    async remove(id, { within } = {}) {
      if (!UUID.test(id)) throw notFound(id);
      return transact(db, async (tx) => {
        // Locked, so nobody joins between the list of members and the delete.
        await tx
          .select({ id: schema.teams.id })
          .from(schema.teams)
          .where(eq(schema.teams.id, id))
          .for("update");
        await within?.(tx);
        const members = await tx
          .select({ id: schema.users.id, name: schema.users.name, email: schema.users.email })
          .from(schema.teamMembers)
          .innerJoin(schema.users, eq(schema.users.id, schema.teamMembers.userId))
          .where(eq(schema.teamMembers.teamId, id))
          .orderBy(asc(sql`lower(${schema.users.name})`), asc(schema.users.id));
        const [row] = await tx
          .delete(schema.teams)
          .where(eq(schema.teams.id, id))
          .returning({ id: schema.teams.id });
        if (!row) throw notFound(id);
        // Members, permissions and shares cascade; the catalog reloads them.
        await notifyCatalog(tx, { entity: "team", id, action: "delete" });
        return { members };
      });
    },

    addMember(id, userId, actorId) {
      return transact(db, async (tx) => {
        const found = await teamAndUser(tx, id, userId);
        const current = await teamIdsOf(tx, userId);
        if (current.has(id.toLowerCase())) return { ...found, changed: false };
        if (current.size >= MAX_TEAMS_PER_USER) throw tooManyTeams();
        await addTo(tx, userId, [id], actorId);
        await notifyCatalog(tx, { entity: "user", id: userId, action: "update" });
        return { ...found, changed: true };
      });
    },

    removeMember(id, userId) {
      return transact(db, async (tx) => {
        const found = await teamAndUser(tx, id, userId);
        const current = await teamIdsOf(tx, userId);
        if (!current.has(id.toLowerCase())) return { ...found, changed: false };
        await removeFrom(tx, userId, [id]);
        await notifyCatalog(tx, { entity: "user", id: userId, action: "update" });
        return { ...found, changed: true };
      });
    },

    async permissions(id) {
      await one(db, id);
      const rows = await db
        .select({
          id: schema.permissions.id,
          teamId: schema.permissions.teamId,
          teamName: schema.teams.name,
          layerId: schema.permissions.layerId,
          layerSlug: schema.layers.slug,
          layerTitle: schema.layers.title,
          action: schema.permissions.action,
          rowFilter: schema.permissions.rowFilter,
          createdAt: schema.permissions.createdAt,
          updatedAt: schema.permissions.updatedAt,
        })
        .from(schema.permissions)
        .innerJoin(schema.teams, eq(schema.teams.id, schema.permissions.teamId))
        .innerJoin(schema.layers, eq(schema.layers.id, schema.permissions.layerId))
        .where(eq(schema.permissions.teamId, id))
        .orderBy(asc(schema.layers.title), asc(schema.layers.id));
      const exported = new Set(rows.filter((r) => r.action === "export").map((r) => r.layerId));
      const written = new Set(rows.filter((r) => r.action === "write").map((r) => r.layerId));
      const managed = new Set(rows.filter((r) => r.action === "manage").map((r) => r.layerId));
      const reads = rows.filter((r) => r.action === "read");
      const live = await liveAttributesFor(db, reads);
      return reads.map((r) => ({
        ...r,
        rowFilter: (r.rowFilter ?? null) as RowRule | null,
        export: exported.has(r.layerId),
        write: written.has(r.layerId),
        manage: managed.has(r.layerId),
        rowFilterText: rowFilterText(r.rowFilter),
        ruleFits: ruleFits(r.rowFilter, live.get(r.layerId)),
      }));
    },
  };
}
