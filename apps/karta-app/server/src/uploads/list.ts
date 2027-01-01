/**
 * Uploads as people see them (D-198): the list, and one with its jobs and layers. Each
 * answer names only what the person may see.
 */
import { and, count, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { visibleJobs } from "../jobs/access.js";
import { jobToJson } from "../jobs/service.js";
import { managesWholeUploadSql, outer, readsLayerSql } from "../permissions/managed.js";
import { containsPattern, DEFAULT_LIST_LIMIT } from "../routes/list-query.js";
import type { UploadUser } from "./access.js";
import { check, load, toJson, uploadToJson } from "./rows.js";
import type { LayerRef, ShownUpload, UploadDeps, UploadRow, UploadService } from "./types.js";
import { earlierFiles, REPLACED_GRACE_SECONDS, unusedUpload } from "./unused.js";

/** How many layers a listed upload names. */
const SHOWN_LAYERS = 2;

/** The methods of the upload service that only read. */
export function createUploadReads({
  db,
  options,
}: UploadDeps): Pick<UploadService, "list" | "get"> {
  /** For a query over uploads: what `ShownUpload` adds. */
  const shown = (user: UploadUser) => ({
    canDownload: sql<boolean>`(${schema.uploads.status} not in ('pending', 'aborted')
      and ${user.isAdmin ? sql`true` : managesWholeUploadSql(schema.uploads.id, user.id)})`,
    // As `refuseInUse` decides.
    inUse: sql<ShownUpload["inUse"]>`case
      when exists (select 1 from ${schema.layers} il where il.upload_id = ${outer(schema.uploads.id)})
        then 'layer'
      when exists (select 1 from ${schema.jobs} ij where ij.upload_id = ${outer(schema.uploads.id)}
        and ij.type <> 'drop_uploaded_table' and ij.status in ('queued', 'running'))
        then 'job' end`,
    mine: sql<boolean>`(${schema.uploads.countsFor} is not distinct from ${user.id}::uuid)`,
  });

  /** What `ShownUpload` says of the layers of these uploads: those in use, and the earlier files. */
  async function layersOf(
    found: { id: string; status: UploadRow["status"]; inUse: ShownUpload["inUse"] }[],
    user: UploadUser,
  ): Promise<Map<string, Pick<ShownUpload, "layers" | "layerCount" | "earlierOf">>> {
    const seen = user.isAdmin ? sql<boolean>`true` : readsLayerSql(schema.layers.id, user.id);
    const ref = {
      id: schema.layers.id,
      slug: schema.layers.slug,
      title: schema.layers.title,
      uploadId: schema.layers.uploadId,
      seen,
    };
    const used = found.filter((f) => f.inUse === "layer").map((f) => f.id);
    const idle = found
      .filter((f) => f.inUse === null && f.status !== "pending" && f.status !== "aborted")
      .map((f) => f.id);
    const [using, earlier] = await Promise.all([
      used.length
        ? db
            .select(ref)
            .from(schema.layers)
            .where(inArray(schema.layers.uploadId, used))
            .orderBy(schema.layers.createdAt, schema.layers.id)
        : [],
      earlierFiles(db, idle, options.replacedGraceSeconds ?? REPLACED_GRACE_SECONDS),
    ]);
    const before = earlier.length
      ? await db
          .select(ref)
          .from(schema.layers)
          .where(
            inArray(
              schema.layers.id,
              earlier.map((e) => e.layerId),
            ),
          )
      : [];
    const asRef = ({ id, slug, title }: (typeof using)[number]): LayerRef => ({ id, slug, title });
    return new Map(
      found.map(({ id }) => {
        const mine = using.filter((l) => l.uploadId === id);
        const was = earlier.find((e) => e.uploadId === id);
        const layer = was && before.find((l) => l.id === was.layerId && l.seen);
        return [
          id,
          {
            layers: mine
              .filter((l) => l.seen)
              .slice(0, SHOWN_LAYERS)
              .map(asRef),
            layerCount: mine.length,
            earlierOf: was
              ? { layer: layer ? asRef(layer) : null, deletedAfter: was.deletedAfter }
              : null,
          },
        ];
      }),
    );
  }

  const NO_LAYERS = { layers: [], layerCount: 0, earlierOf: null };

  return {
    async list(filter, user) {
      const where: SQL[] = [eq(schema.uploads.forAttachments, false)];
      if (!user.isAdmin) {
        where.push(
          inArray(
            schema.uploads.teamId,
            db
              .select({ id: schema.teamMembers.teamId })
              .from(schema.teamMembers)
              .where(eq(schema.teamMembers.userId, user.id)),
          ),
        );
      }
      if (filter.status?.length) where.push(inArray(schema.uploads.status, [...filter.status]));
      if (filter.q) where.push(sql`${schema.uploads.filename} ilike ${containsPattern(filter.q)}`);
      if (filter.unused !== undefined) {
        where.push(filter.unused ? unusedUpload : sql`not ${unusedUpload}`);
      }
      const condition = and(...where);
      const sort = filter.sort ?? { field: "created", descending: true };
      const column = {
        created: schema.uploads.createdAt,
        filename: schema.uploads.filename,
        size: schema.uploads.size,
        status: schema.uploads.status,
      }[sort.field];
      const [rows, [counted]] = await Promise.all([
        db
          .select({
            upload: schema.uploads,
            team: { id: schema.teams.id, name: schema.teams.name },
            ...shown(user),
          })
          .from(schema.uploads)
          .leftJoin(schema.teams, eq(schema.teams.id, schema.uploads.teamId))
          .where(condition)
          .orderBy(
            sort.descending ? desc(column) : column,
            sort.descending ? desc(schema.uploads.id) : schema.uploads.id,
          )
          .limit(filter.limit ?? DEFAULT_LIST_LIMIT)
          .offset(filter.offset ?? 0),
        db
          .select({
            total: count(),
            // An aborted upload has no file.
            totalSize: sql<number>`coalesce(sum(${schema.uploads.size})
              filter (where ${schema.uploads.status} <> 'aborted'), 0)::float8`,
            ownSize: sql<number>`coalesce(sum(${schema.uploads.size})
              filter (where ${schema.uploads.status} <> 'aborted'
                and ${schema.uploads.countsFor} is not distinct from ${user.id}::uuid), 0)::float8`,
          })
          .from(schema.uploads)
          .where(condition),
      ]);
      const layers = await layersOf(
        rows.map(({ upload, inUse }) => ({ id: upload.id, status: upload.status, inUse })),
        user,
      );
      return {
        uploads: rows.map(({ upload, team, ...can }) => ({
          ...uploadToJson(upload, team),
          ...can,
          ...(layers.get(upload.id) ?? NO_LAYERS),
        })),
        total: counted?.total ?? 0,
        totalSize: counted?.totalSize ?? 0,
        ownSize: counted?.ownSize ?? 0,
      };
    },

    async get(id, user) {
      await transact(db, (tx) => check(tx, id, user, "read"));
      const upload = await load(db, id);
      const { isAdmin, id: userId } = user;
      const [[can], jobRows, layers] = await Promise.all([
        db.select(shown(user)).from(schema.uploads).where(eq(schema.uploads.id, id)),
        db
          .select()
          .from(schema.jobs)
          .where(and(eq(schema.jobs.uploadId, id), visibleJobs(user)))
          .orderBy(desc(schema.jobs.createdAt)),
        db
          .select({ id: schema.layers.id, slug: schema.layers.slug, title: schema.layers.title })
          .from(schema.layers)
          .where(
            and(
              eq(schema.layers.uploadId, id),
              isAdmin ? undefined : readsLayerSql(schema.layers.id, userId),
            ),
          )
          .orderBy(schema.layers.createdAt),
      ]);
      const shownAs = can ?? { canDownload: false, inUse: null, mine: false };
      const of = await layersOf([{ id, status: upload.status, inUse: shownAs.inUse }], user);
      return {
        upload: { ...(await toJson(db, upload)), ...shownAs, ...(of.get(id) ?? NO_LAYERS) },
        jobs: jobRows.map((j) => jobToJson(j, user)),
        layers,
      };
    },
  };
}
