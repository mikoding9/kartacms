import { and, count, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { storedBytes } from "../attachments/service.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

/** The admin-only figures of the dashboard (D-145). */
export interface AdminStats {
  users: number;
  /** Uploads, builds still in use (superseded ones are waiting for cleanup), exports and attachments, in bytes. */
  storageBytes: number;
  jobs: { running: number; failed24h: number };
}

/** What one person has done themselves of a newcomer's four steps (D-145). */
export interface FirstSteps {
  /** Loaded a file, or made a layer from a table, a remote source or nothing. */
  data: boolean;
  /** Made or changed a style: of a layer, or of a map they made. */
  style: boolean;
  map: boolean;
  /** Made a map public that still is, shared one with a team, or gave one a key. */
  share: boolean;
}

export interface StatsService {
  /** How many styles the given layers have. */
  styleCount(layerIds: string[]): Promise<number>;
  /** Figures only admins see; cheap COUNT and SUM queries. */
  admin(now?: Date): Promise<AdminStats>;
  firstSteps(userId: string): Promise<FirstSteps>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function createStatsService(db: Db): StatsService {
  return {
    async styleCount(layerIds) {
      if (layerIds.length === 0) return 0;
      const [row] = await db
        .select({ n: count() })
        .from(schema.styles)
        .where(inArray(schema.styles.layerId, layerIds));
      return row?.n ?? 0;
    },

    async admin(now = new Date()) {
      const since = new Date(now.getTime() - DAY_MS);
      const [users, uploads, builds, exports, attached, running, failed] = await Promise.all([
        db.select({ n: count() }).from(schema.users),
        db
          .select({ bytes: sql<string>`coalesce(sum(${schema.uploads.size}), 0)` })
          .from(schema.uploads)
          // A zip of photos (D-190) goes once they are in: its bytes would count twice.
          .where(eq(schema.uploads.forAttachments, false)),
        db
          .select({
            bytes: sql<string>`coalesce(sum(${schema.builds.size} + coalesce(${schema.builds.tilesSize}, 0)), 0)`,
          })
          .from(schema.builds)
          .where(isNull(schema.builds.supersededAt)),
        db
          .select({ bytes: sql<string>`coalesce(sum(${schema.exports.sizeBytes}), 0)` })
          .from(schema.exports),
        storedBytes(db),
        db.select({ n: count() }).from(schema.jobs).where(eq(schema.jobs.status, "running")),
        db
          .select({ n: count() })
          .from(schema.jobs)
          .where(
            and(
              eq(schema.jobs.status, "failed"),
              sql`coalesce(${schema.jobs.finishedAt}, ${schema.jobs.updatedAt}) >= ${since.toISOString()}`,
            ),
          ),
      ]);
      return {
        users: users[0]?.n ?? 0,
        storageBytes:
          Number(uploads[0]?.bytes ?? 0) +
          Number(builds[0]?.bytes ?? 0) +
          Number(exports[0]?.bytes ?? 0) +
          attached,
        jobs: { running: running[0]?.n ?? 0, failed24h: failed[0]?.n ?? 0 },
      };
    },

    /**
     * Never by what there is: a layer comes with a style, and others add layers and
     * maps too. Layers, styles and what is public don't say who did it, so those come
     * from the audit log, which forgets after KARTA_AUDIT_RETENTION_DAYS.
     *
     * Sample data (D-218) doesn't count: not its upload, not its map, and not a style of
     * its layers, which the entry about its map names, also once they are gone. A copy
     * of its map is a map like any other.
     */
    async firstSteps(userId) {
      const { uploads, auditEvents, maps, mapLayers, mapTeams, apiKeys } = schema;
      const did = (entityType: string, actions: SQL) => sql`
        select 1 from ${auditEvents} e
        where e.actor_id = ${userId}::uuid and e.entity_type = ${entityType} and ${actions}`;
      const ownUploads = sql`
        select 1 from ${uploads} u
        where u.uploaded_by = ${userId}::uuid and u.status = 'done' and not u.for_attachments
          and u.sample is null`;
      const styled = did(
        "style",
        sql`e.action in ('create', 'update') and not exists (
          select 1 from ${auditEvents} s
          where s.actor_id = ${userId}::uuid and s.entity_type = 'sample' and s.action = 'finish'
            and s.details -> 'layers' ? (e.details -> 'parent' ->> 'id'))`,
      );
      const { rows } = await db.execute<{ [K in keyof FirstSteps]: boolean }>(sql`
        with maps as (select m.id, m.owner_id, m.visibility from ${maps} m
          where m.sample_upload_id is null)
        select
          exists (${ownUploads}) or exists (${did("layer", sql`e.action = 'create'`)}) as data,
          exists (${styled})
            -- A copy brings along the styles of who made the map, so it says nothing.
            or exists (
              select 1 from maps m
              join ${mapLayers} l on l.map_id = m.id and l.style is not null
              where m.owner_id = ${userId}::uuid and exists (
                ${did("map", sql`e.action = 'create' and e.entity_id = m.id::text`)}
              )
            ) as style,
          exists (select 1 from maps m where m.owner_id = ${userId}::uuid) as map,
          exists (
            select 1 from ${mapTeams} t join maps m on m.id = t.map_id
            where t.created_by = ${userId}::uuid
          )
            or exists (
              select 1 from ${apiKeys} k join maps m on m.id = k.map_id
              where k.user_id = ${userId}::uuid
            )
            or exists (
              select 1 from maps m where m.visibility = 'public' and exists (
                ${did("map", sql`e.action = 'set_visibility' and e.entity_id = m.id::text`)}
              )
            ) as share`);
      const row = rows[0];
      return {
        data: row?.data ?? false,
        style: row?.style ?? false,
        map: row?.map ?? false,
        share: row?.share ?? false,
      };
    },
  };
}
