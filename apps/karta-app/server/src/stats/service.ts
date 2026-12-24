import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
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

export interface StatsService {
  /** How many styles the given layers have. */
  styleCount(layerIds: string[]): Promise<number>;
  /** Figures only admins see; cheap COUNT and SUM queries. */
  admin(now?: Date): Promise<AdminStats>;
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
  };
}
