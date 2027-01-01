/**
 * Permissions (D-083, D-165): one read permission per team and layer, for the
 * whole layer or narrowed by a row rule (D-084), and optionally export and
 * write permissions beside it, which need the read one and use its rule
 * (D-099, D-125). Write is given only on layers that can be edited. `manage`
 * (D-169) goes beside a read of the whole layer only. Someone in
 * several teams has the union of what each allows (D-166); admins read, export
 * and edit everything, and need no team. A rule is accepted only while the
 * layer is a live, private vector layer with no build queued or running
 * (D-086), checked after the layer row is locked, so it cannot race a switch
 * to cached or a publish. A rule doesn't close the public maps that show the
 * layer whole to everyone; the request can ask to make them private with it (D-225).
 */
import { type RowRule, validateRowRule } from "@karta/job-types/row-rule";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { AuditService } from "../audit/service.js";
import type { CurrentUser } from "../auth/guard.js";
import { can } from "../auth/roles.js";
import { type CachedLayer, type CatalogSnapshot, permissionsByTeam } from "../catalog/cache.js";
import { notifyCatalog } from "../catalog/notify.js";
import { EDIT_BLOCK_MESSAGES, featureEditBlock } from "../data/editable.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import { canExport } from "../exports/access.js";
import type { DbOrTx } from "../jobs/service.js";
import {
  type MakingPrivate,
  type MapRef,
  makePrivateMapsOpening,
  opensLayerSql,
} from "../maps/make-private.js";
import { hasRecipe, type MadeLayer, stopRecipesOf } from "../recipes/made.js";
import { type PermissionJson, rowFilterText } from "../teams/service.js";
import { layerAccess, teamsAccess } from "../tiles/access.js";
import { liveAttributesFor, ruleFits } from "./fit.js";
import { type ManagingTeam, managesLayer, managingTeams } from "./manage.js";
import { managesLayerSql, managesWholeUploadSql } from "./managed.js";

/** Why a row rule cannot be added to the layer now; null when it can. */
export type RowRuleBlock = "not_live" | "public" | "build_active" | "not_vector";

export interface LayerPermissions {
  /** By team name. */
  permissions: PermissionJson[];
  rowRules: { allowed: boolean; reason: RowRuleBlock | null };
}

/** How much of a layer a user reads, as `GET /api/layers` shows it (D-085). */
export type LayerReadAccess = "whole" | "rows";

/** What `access` needs of the caller. */
export type AccessUser = Pick<CurrentUser, "id" | "role" | "isAdmin" | "teams">;

/** How much of a layer a user reads, and whether they may export (D-099) and edit it (D-125). */
export interface LayerUserAccess {
  read: LayerReadAccess;
  export: boolean;
  /**
   * One of their teams has write on the layer and their role lets them edit
   * features (admins always), within that team's rule (D-166). Whether the layer can be edited now is the layer's `editBlock`.
   */
  write: boolean;
  /** They manage the layer (D-169): one of their teams has `manage`, and their role allows it. */
  manage: boolean;
  /** They may make it public, or private again (D-170): through a team that manages it. */
  makePublic: boolean;
  /** Their own teams that have `manage` on the layer, whatever their role, by name. */
  managedBy: { id: string; name: string }[];
}

export interface PermissionService {
  forLayer(layerId: string): Promise<LayerPermissions>;
  /**
   * Upserts the team's read permission; `rowFilter` is checked against the
   * layer. `exportAllowed` and `writeAllowed` add or remove the export
   * (D-099) and write (D-125) permissions beside it, `manageAllowed` the
   * manage one (D-169); undefined leaves each as it is. Write on a layer that
   * cannot be edited is 409 not_editable. Manage needs the whole layer: with a
   * row rule it is 409 manage_needs_whole_read, and a new rule takes it away.
   *
   * With `makePrivate` and a row rule, the public maps that show the layer whole
   * to everyone are made private in the same transaction, in that admin's name
   * (D-225), and named in `madePrivate`. Without it they stay public.
   *
   * A row rule also stops the recipes that use the layer (D-253): `madeLayers` are the
   * layers made from it, which still hold every row.
   */
  put(
    layerId: string,
    teamId: string,
    rowFilter: unknown,
    exportAllowed?: boolean | undefined,
    writeAllowed?: boolean | undefined,
    manageAllowed?: boolean | undefined,
    makePrivate?: MakingPrivate | undefined,
  ): Promise<{ permission: PermissionJson; madePrivate: MapRef[]; madeLayers: MadeLayer[] }>;
  /** Removes the team's read permission, and with it the export, write and manage ones. */
  remove(layerId: string, teamId: string): Promise<void>;
  /** The team, for the "View as" tile token (D-084); undefined if unknown. */
  team(id: string): Promise<{ id: string } | undefined>;
  /**
   * What a non-admin user reads of each layer, judged exactly as the tile path
   * judges a token for their teams (`layerAccess`), from the database rather
   * than the catalog cache. Unreadable layers are left out. Admins read all.
   */
  readAccess(
    user: AccessUser,
    layers: readonly CachedLayer[],
  ): Promise<Map<string, LayerReadAccess>>;
  /** `readAccess` with whether the user may export (`canExport`), edit and manage each layer. */
  access(user: AccessUser, layers: readonly CachedLayer[]): Promise<Map<string, LayerUserAccess>>;
  /**
   * The permissions of the user's teams on these layers, from the database,
   * shaped as the catalog's (`permissionsByTeam`): for checks that must see a change
   * at once, such as an export's download (D-100). Empty for admins.
   */
  teamPermissions(
    user: Pick<CurrentUser, "teams" | "isAdmin">,
    layers: readonly CachedLayer[],
  ): Promise<Pick<CatalogSnapshot, "permissionsByTeam">>;
  /** Which of these layers someone who isn't an admin manages now (D-169), read at once. */
  managedOf(user: Pick<CurrentUser, "id">, layerIds: readonly string[]): Promise<Set<string>>;
  /** Every team that has `manage` on each layer, by name: for admins (D-169). */
  managers(layerIds: readonly string[]): Promise<Map<string, { id: string; name: string }[]>>;
  /** Which of these uploads the user may open: a publisher those of their teams (D-169). */
  openUploads(
    user: Pick<CurrentUser, "role" | "isAdmin" | "teams">,
    uploadIds: readonly string[],
  ): Promise<Set<string>>;
  /**
   * Of these layers, those whose original file the user may download (D-101):
   * it was uploaded, and they manage every layer made from it. Whether the file
   * is still stored is only known when it is asked for.
   */
  downloadableOriginals(
    user: Pick<CurrentUser, "id" | "isAdmin">,
    layerIds: readonly string[],
  ): Promise<Set<string>>;
  /** The public maps that read the layer whole for everyone, whatever its row rules (D-170). */
  publicMapsOpening(layerId: string): Promise<MapRef[]>;
}

const EMPTY: Pick<CatalogSnapshot, "permissionsByTeam"> = { permissionsByTeam: new Map() };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const layerNotFound = (id: string) => notThere("layer", id);
const teamNotFound = (id: string) => notThere("team", id);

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

/** On a `manage` row: the same team reads the whole layer (D-169). Without that it means nothing. */
const wholeRead = sql`exists (
  select 1 from ${schema.permissions} r
  where r.team_id = ${schema.permissions.teamId} and r.layer_id = ${schema.permissions.layerId}
    and r.action = 'read' and r.row_filter is null
)`;

const permissionColumns = {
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
};

export function createPermissionService(
  db: Db,
  options: {
    dataSchema?: string | undefined;
    /** For the maps made private with a row rule (D-225), in the same transaction. */
    audit?: Pick<AuditService, "record"> | undefined;
  } = {},
): PermissionService {
  const dataSchema = options.dataSchema ?? "karta_data";

  async function permissions(tx: DbOrTx, where: ReturnType<typeof and>): Promise<PermissionJson[]> {
    const rows = await tx
      .select(permissionColumns)
      .from(schema.permissions)
      .innerJoin(schema.teams, eq(schema.teams.id, schema.permissions.teamId))
      .innerJoin(schema.layers, eq(schema.layers.id, schema.permissions.layerId))
      .where(where)
      .orderBy(asc(schema.teams.name), asc(schema.teams.id));
    const marked = (action: "export" | "write" | "manage") =>
      new Set(rows.filter((r) => r.action === action).map((r) => `${r.teamId}/${r.layerId}`));
    const exported = marked("export");
    const written = marked("write");
    const managed = marked("manage");
    const reads = rows.filter((r) => r.action === "read");
    const live = await liveAttributesFor(tx, reads);
    return reads.map(({ action: _, ...r }) => ({
      ...r,
      rowFilter: (r.rowFilter ?? null) as RowRule | null,
      export: exported.has(`${r.teamId}/${r.layerId}`),
      write: written.has(`${r.teamId}/${r.layerId}`),
      manage: managed.has(`${r.teamId}/${r.layerId}`),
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
            editing: schema.layers.editing,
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

  /**
   * The team; locked in a change, so it can't be deleted before the change is
   * stored, and so that a map share being granted waits for the permission, or
   * the permission for the share (D-168, `lockTeams` in maps/service.ts).
   */
  async function team(tx: DbOrTx, id: string, lock = false) {
    if (!UUID.test(id)) return undefined;
    const query = tx
      .select({ id: schema.teams.id })
      .from(schema.teams)
      .where(eq(schema.teams.id, id));
    const [found] = await (lock ? query.for("no key update") : query);
    return found;
  }

  /** The teams' permissions on these layers, as the catalog holds them; none for admins. */
  async function teamPermissions(
    user: Pick<CurrentUser, "teams" | "isAdmin">,
    layers: readonly CachedLayer[],
  ) {
    const teamIds = user.teams.map((t) => t.id).filter((id) => UUID.test(id));
    const rows =
      !user.isAdmin && teamIds.length > 0 && layers.length > 0
        ? await db
            .select({
              id: schema.permissions.id,
              teamId: schema.permissions.teamId,
              layerId: schema.permissions.layerId,
              rowFilter: schema.permissions.rowFilter,
              action: schema.permissions.action,
            })
            .from(schema.permissions)
            .where(inArray(schema.permissions.teamId, teamIds))
        : [];
    const layersById = new Map(layers.map((l) => [l.id, l]));
    // A rule that no longer fits denies here too; the catalog load logs it.
    return permissionsByTeam(rows, layersById, () => {});
  }

  async function access(
    user: AccessUser,
    layers: readonly CachedLayer[],
  ): Promise<Map<string, LayerUserAccess>> {
    const result = new Map<string, LayerUserAccess>();
    if (user.isAdmin) {
      for (const l of layers) {
        result.set(l.id, {
          read: "whole",
          export: canExport(user, l, EMPTY).ok,
          write: true,
          manage: true,
          makePublic: true,
          managedBy: [],
        });
      }
      return result;
    }
    const catalog = {
      mapsById: new Map(),
      permissionsByTeam: await teamPermissions(user, layers),
    };
    const teamIds = user.teams.map((t) => t.id);
    const known = teamIds.filter((id) => UUID.test(id));
    // By name, as managedBy lists them.
    const teams = new Map<string, ManagingTeam>(
      known.length > 0
        ? (
            await db
              .select({
                id: schema.teams.id,
                name: schema.teams.name,
                canMakePublic: schema.teams.canMakePublic,
              })
              .from(schema.teams)
              .where(inArray(schema.teams.id, known))
              .orderBy(sql`lower(${schema.teams.name})`, asc(schema.teams.id))
          ).map((t) => [t.id, t])
        : [],
    );
    // The token the session would exchange for (D-044); its expiry is not read.
    const caller = {
      kind: "token" as const,
      claims: { sub: user.id, teams: teamIds, admin: false },
      expiresAt: new Date(8.64e15),
    };
    for (const layer of layers) {
      const read = layerAccess(caller, layer, undefined, catalog);
      if (!read.read) continue;
      const managing = new Set(managingTeams(teamIds, layer, catalog));
      const managedBy = [...teams.values()].filter((t) => managing.has(t.id));
      const manage = managesLayer(user, layer, catalog);
      result.set(layer.id, {
        read: read.rowFilter === null ? "whole" : "rows",
        export: canExport(user, layer, catalog).ok,
        // Both are needed: the role that edits, and a team with write (D-165).
        write: can(user, "edit_features") && teamsAccess(teamIds, layer, catalog, "write").read,
        manage,
        makePublic: manage && managedBy.some((t) => t.canMakePublic),
        managedBy: managedBy.map(({ id, name }) => ({ id, name })),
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

    async put(layerId, teamId, rowFilter, exportAllowed, writeAllowed, manageAllowed, makePrivate) {
      const audit = options.audit;
      if (makePrivate && !audit) throw new Error("Making maps private needs the audit log.");
      const id = await transact(db, async (tx) => {
        // Locked first: a switch to cached, a publish or a change to public
        // waits for this, or this sees its result (D-086).
        const layer = await lockedLayer(tx, layerId);
        const found = await team(tx, teamId, true);
        if (!found) throw teamNotFound(teamId);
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
        if (manageAllowed === true && rule !== null) {
          throw new ApiError(
            409,
            "manage_needs_whole_read",
            "A team that manages a layer reads all of it: it can't have a row rule on it.",
          );
        }
        const [had] = await tx
          .select({ id: schema.permissions.id })
          .from(schema.permissions)
          .where(
            and(
              eq(schema.permissions.layerId, layer.id),
              eq(schema.permissions.teamId, found.id),
              eq(schema.permissions.action, "read"),
            ),
          );
        // A JSON null would read as a rule; store SQL null for the whole layer.
        const value = rule === null ? sql`null` : sql`${JSON.stringify(rule)}::jsonb`;
        const [row] = await tx
          .insert(schema.permissions)
          .values({ teamId: found.id, layerId: layer.id, action: "read", rowFilter: value })
          .onConflictDoUpdate({
            target: [
              schema.permissions.teamId,
              schema.permissions.layerId,
              schema.permissions.action,
            ],
            set: { rowFilter: value, updatedAt: sql`now()` },
          })
          .returning({ id: schema.permissions.id });
        if (!row) throw new Error("The permission was not stored.");
        if (writeAllowed === true) {
          const block =
            featureEditBlock(layer, dataSchema) ??
            ((await hasRecipe(tx, layer.id)) ? "has_recipe" : null);
          // A team that has it keeps it while the table is locked, for the next time (D-192).
          const keeps =
            block === "locked" &&
            had !== undefined &&
            (
              await tx
                .select({ id: schema.permissions.id })
                .from(schema.permissions)
                .where(
                  and(
                    eq(schema.permissions.layerId, layer.id),
                    eq(schema.permissions.teamId, found.id),
                    eq(schema.permissions.action, "write"),
                  ),
                )
            ).length > 0;
          if (block && !keeps) throw new ApiError(409, "not_editable", EDIT_BLOCK_MESSAGES[block]);
        }
        // No rule of their own: the read rule applies to exports and edits (D-099, D-125).
        const besideRead = async (
          action: "export" | "write" | "manage",
          allowed: boolean | undefined,
        ) => {
          if (allowed === true) {
            await tx
              .insert(schema.permissions)
              .values({ teamId: found.id, layerId: layer.id, action, rowFilter: sql`null` })
              .onConflictDoNothing();
          } else if (allowed === false) {
            await tx
              .delete(schema.permissions)
              .where(
                and(
                  eq(schema.permissions.layerId, layer.id),
                  eq(schema.permissions.teamId, found.id),
                  eq(schema.permissions.action, action),
                ),
              );
          }
        };
        // A new read never revives an export or write left from an earlier one (D-168).
        await besideRead("export", exportAllowed ?? (had ? undefined : false));
        await besideRead("write", writeAllowed ?? (had ? undefined : false));
        // Manage goes with a row rule too (D-169).
        await besideRead("manage", rule ? false : (manageAllowed ?? (had ? undefined : false)));
        // From now on the team's own permission decides on its shared maps too, also
        // once it is gone: the layer leaves what the shares grant (D-168).
        const maps = await tx
          .update(schema.mapTeams)
          .set({
            grantedLayerIds: sql`array_remove(${schema.mapTeams.grantedLayerIds}, ${layer.id}::uuid)`,
          })
          .where(
            and(
              eq(schema.mapTeams.teamId, found.id),
              sql`${layer.id}::uuid = any(${schema.mapTeams.grantedLayerIds})`,
            ),
          )
          .returning({ id: schema.mapTeams.mapId });
        for (const map of maps) {
          await notifyCatalog(tx, { entity: "map", id: map.id, action: "update" });
        }
        await notifyCatalog(tx, { entity: "permission", id: row.id, action: "update" });
        // Only with a rule: a team that reads the whole layer sees no more on a public map.
        const madePrivate =
          makePrivate && audit && rule !== null
            ? await makePrivateMapsOpening(tx, audit, layer.id, { teamId: found.id }, makePrivate)
            : [];
        const madeLayers =
          rule !== null ? await stopRecipesOf(tx, layer.id, "row_rule", audit) : [];
        return { teamId: found.id, layerId: layer.id, madePrivate, madeLayers };
      });
      const [json] = await permissions(
        db,
        and(eq(schema.permissions.layerId, id.layerId), eq(schema.permissions.teamId, id.teamId)),
      );
      if (!json) throw layerNotFound(layerId);
      return { permission: json, madePrivate: id.madePrivate, madeLayers: id.madeLayers };
    },

    async remove(layerId, teamId) {
      await transact(db, async (tx) => {
        await lockedLayer(tx, layerId);
        if (!UUID.test(teamId)) throw teamNotFound(teamId);
        const removed = await tx
          .delete(schema.permissions)
          .where(
            // Export, write and manage need read: all go (D-099, D-125, D-169).
            and(eq(schema.permissions.layerId, layerId), eq(schema.permissions.teamId, teamId)),
          )
          .returning({ id: schema.permissions.id });
        for (const r of removed) {
          await notifyCatalog(tx, { entity: "permission", id: r.id, action: "delete" });
        }
      });
    },

    team: (id) => team(db, id),

    async readAccess(user, layers) {
      const all = await access(user, layers);
      return new Map([...all].map(([id, a]) => [id, a.read]));
    },

    async teamPermissions(user, layers) {
      return { permissionsByTeam: await teamPermissions(user, layers) };
    },

    async managedOf(user, layerIds) {
      if (layerIds.length === 0 || !UUID.test(user.id)) return new Set();
      const l = schema.layers;
      const rows = await db
        .select({ id: l.id })
        .from(l)
        .where(and(inArray(l.id, [...layerIds]), managesLayerSql(sql`${l}.id`, user.id)));
      return new Set(rows.map((r) => r.id));
    },

    async managers(layerIds) {
      const result = new Map<string, { id: string; name: string }[]>();
      if (layerIds.length === 0) return result;
      const rows = await db
        .select({
          layerId: schema.permissions.layerId,
          id: schema.teams.id,
          name: schema.teams.name,
        })
        .from(schema.permissions)
        .innerJoin(schema.teams, eq(schema.teams.id, schema.permissions.teamId))
        .where(
          and(
            inArray(schema.permissions.layerId, [...layerIds]),
            eq(schema.permissions.action, "manage"),
            wholeRead,
          ),
        )
        .orderBy(sql`lower(${schema.teams.name})`, asc(schema.teams.id));
      for (const { layerId, ...team } of rows) {
        const teams = result.get(layerId) ?? [];
        teams.push(team);
        result.set(layerId, teams);
      }
      return result;
    },

    async openUploads(user, uploadIds) {
      if (user.isAdmin) return new Set(uploadIds);
      const teamIds = user.teams.map((t) => t.id).filter((id) => UUID.test(id));
      if (!can(user, "manage_layers") || teamIds.length === 0 || uploadIds.length === 0) {
        return new Set();
      }
      const rows = await db
        .select({ id: schema.uploads.id })
        .from(schema.uploads)
        .where(
          and(inArray(schema.uploads.id, [...uploadIds]), inArray(schema.uploads.teamId, teamIds)),
        );
      return new Set(rows.map((r) => r.id));
    },

    async downloadableOriginals(user, layerIds) {
      if (layerIds.length === 0) return new Set();
      const l = schema.layers;
      const rows = await db
        .select({ id: l.id })
        .from(l)
        .innerJoin(schema.uploads, eq(schema.uploads.id, l.uploadId))
        .where(
          and(
            inArray(l.id, [...layerIds]),
            eq(l.sourceType, "upload"),
            notInArray(schema.uploads.status, ["pending", "aborted"]),
            user.isAdmin ? undefined : managesWholeUploadSql(sql`${l}.upload_id`, user.id),
          ),
        );
      return new Set(rows.map((r) => r.id));
    },

    async publicMapsOpening(layerId) {
      if (!UUID.test(layerId)) return [];
      return db
        .select({ id: schema.maps.id, slug: schema.maps.slug, title: schema.maps.title })
        .from(schema.maps)
        .where(opensLayerSql(layerId))
        .orderBy(asc(schema.maps.title), asc(schema.maps.id));
    },

    access,
  };
}
