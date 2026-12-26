/**
 * "Try it with sample data" (D-218): one click gives a person a finished map with two
 * layers, and one takes it all away again.
 *
 * - The file is an ordinary upload with an ordinary load, by the person and for their
 *   team, so every right and the storage limit hold as for any other.
 * - The map is made by `finish`, in the background role, once the load has succeeded: the
 *   panel may be closed by then. The upload's `sample` says that it is made, so it is made
 *   once, also when the person has deleted it since.
 * - What belongs to the sample is told by ids alone: the upload's mark, the layers whose
 *   data still comes from that upload, and the map that names it. A layer with new data,
 *   and a copy of the map, are the person's own.
 * - Removing goes through the services that delete a map, a layer and a file for a person,
 *   with their refusals. Each is a transaction of its own, so a removal that stopped is
 *   simply done again. A layer that another map uses stays, and the file with it. Even an
 *   admin's removal keeps it, though an admin may delete such a layer elsewhere.
 */
import { and, asc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { AuditService } from "../audit/service.js";
import type { CurrentUser } from "../auth/guard.js";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx, JobService } from "../jobs/service.js";
import { reason } from "../maintenance.js";
import type { MapActor, MapService } from "../maps/service.js";
import type { LayerRegistry } from "../registry/layers.js";
import { sampleExists, type UploadRow, type UploadService } from "../uploads/service.js";
import {
  readSampleFile,
  readSampleMap,
  SAMPLE_FILE,
  type SampleMap,
  tableInFile,
  withLayerIds,
} from "./content.js";

/** A file still being stored after this long: the process that stored it is gone. */
const STORED_WITHIN_MS = 2 * 60_000;

export interface SampleRef {
  id: string;
  title: string;
}

/** A person's sample data as it is now. */
export interface SampleJson {
  /**
   * `loading` until the map is made; `failed`: it can be loaded again; `ready`;
   * `removing`: a removal has begun, and something is left.
   */
  state: "loading" | "failed" | "ready" | "removing";
  /** Why it failed. */
  error: string | null;
  /** Of the load, 0 to 1. */
  progress: number;
  /** Null: not made yet, or deleted. */
  map: SampleRef | null;
  layers: SampleRef[];
  /** A removal left only layers that other maps use: there is nothing to do about it now. */
  kept: boolean;
}

/** What a removal would do now. */
export interface SampleRemovalJson {
  map: (SampleRef & { public: boolean; shared: boolean }) | null;
  layers: (SampleRef & {
    public: boolean;
    /** Another map uses it. */
    stays: boolean;
    /** Those of the person, by their title. */
    usedBy: SampleRef[];
    /** How many of other people. */
    usedByOthers: number;
  })[];
  /** The map was saved, or a layer's style, rows or files changed, since the sample was made. */
  changed: boolean;
  /** The map has changes that nobody saved, which a copy doesn't have. */
  unsaved: boolean;
  /** Why nothing can be removed now. */
  refused: { code: string; message: string } | null;
}

export type SampleUser = Pick<CurrentUser, "id" | "email" | "isAdmin" | "key">;

export interface SampleService {
  /** The person's sample data; null: none. */
  get(userId: string): Promise<SampleJson | null>;
  /**
   * Stores the file and starts its load. 409 sample_exists while the person has sample
   * data; one whose load failed gives way.
   */
  start(teamId: string | null, user: SampleUser): Promise<SampleJson>;
  /** What `remove` would do; 404 sample_not_found without sample data. */
  look(user: SampleUser, actor: MapActor): Promise<SampleRemovalJson>;
  /**
   * Removes it, and stops a load under way. Refused as a whole when the person may not
   * delete the map or one of the layers. Resolves to what went, and what is left.
   */
  remove(
    user: SampleUser,
    actor: MapActor,
  ): Promise<{ removed: SampleRemoved; left: SampleJson | null }>;
  /**
   * Makes the map of every sample whose load has succeeded. Resolves to how many. One that
   * fails holds up no other, and is due again: the first failure is thrown at the end.
   */
  finish(): Promise<number>;
}

export interface SampleRemoved {
  uploadId: string;
  mapId: string | null;
  layerIds: string[];
  file: boolean;
}

export interface SampleOptions {
  uploads: Pick<UploadService, "storeSample" | "discard" | "delete">;
  jobs: Pick<JobService, "cancel">;
  registry: Pick<LayerRegistry, "remove">;
  maps: Pick<MapService, "remove" | "createWhole">;
  audit: Pick<AuditService, "record">;
  log?: ((message: string) => void) | undefined;
}

const sampleNotFound = () =>
  new ApiError(404, "sample_not_found", "You have no sample data. It may be removed already.");
const stillStored = () =>
  new ApiError(
    409,
    "sample_starting",
    "The sample data is just being stored. Try again in a moment.",
  );

/** Ends a deletion's transaction after all its checks: it would have gone. */
class WouldGo extends Error {}
/** Another map uses the layer. */
class Used extends Error {}
/** It is not, or no longer, part of the sample. */
class NotOurs extends Error {}

type Fate = "goes" | "stays" | "gone";

export function createSampleService(db: Db, options: SampleOptions): SampleService {
  const { uploads, jobs, registry, maps, audit } = options;
  const log = options.log ?? (() => {});
  const u = schema.uploads;

  /** An upload that was given up is no sample any more. */
  const theirs = (userId: string) =>
    and(eq(u.uploadedBy, userId), isNotNull(u.sample), ne(u.status, "aborted"));

  async function find(userId: string): Promise<UploadRow | undefined> {
    const [row] = await db.select().from(u).where(theirs(userId));
    return row;
  }

  async function mapOf(tx: DbOrTx, sample: UploadRow) {
    const [map] = await tx
      .select()
      .from(schema.maps)
      .where(
        and(
          eq(schema.maps.sampleUploadId, sample.id),
          // Someone else's by now is not for this person to remove.
          eq(schema.maps.ownerId, sample.uploadedBy ?? ""),
        ),
      );
    return map;
  }

  const layersOf = (tx: DbOrTx, sample: UploadRow) =>
    tx
      .select({
        id: schema.layers.id,
        title: schema.layers.title,
        visibility: schema.layers.visibility,
        sourceTable: schema.layers.sourceTable,
      })
      .from(schema.layers)
      .where(eq(schema.layers.uploadId, sample.id))
      .orderBy(asc(schema.layers.title), asc(schema.layers.id));

  async function toJson(sample: UploadRow): Promise<SampleJson> {
    const [map, layers, [job]] = await Promise.all([
      mapOf(db, sample),
      layersOf(db, sample),
      db
        .select({
          status: schema.jobs.status,
          progress: schema.jobs.progress,
          error: schema.jobs.error,
        })
        .from(schema.jobs)
        .where(and(eq(schema.jobs.uploadId, sample.id), eq(schema.jobs.type, "vector_ingest")))
        .orderBy(sql`${schema.jobs.createdAt} desc`)
        .limit(1),
    ]);
    const failed =
      sample.status === "failed" || job?.status === "failed" || job?.status === "cancelled";
    return {
      state: sample.sample === "loading" && failed ? "failed" : (sample.sample ?? "ready"),
      error: failed ? (sample.error ?? job?.error ?? "The sample data could not be loaded.") : null,
      progress: job?.progress ?? 0,
      map: map ? { id: map.id, title: map.title } : null,
      layers: layers.map(({ id, title }) => ({ id, title })),
      kept: sample.sample === "removing" && !map && (await allUsed(sample, layers)),
    };
  }

  async function allUsed(sample: UploadRow, layers: { id: string }[]): Promise<boolean> {
    for (const { id } of layers) {
      if ((await otherMaps(db, sample, id)).length === 0) return false;
    }
    return layers.length > 0;
  }

  /** The maps that use a layer, but for the sample's own. */
  const otherMaps = (tx: DbOrTx, sample: UploadRow, layerId: string) =>
    tx
      .select({ id: schema.maps.id, title: schema.maps.title, ownerId: schema.maps.ownerId })
      .from(schema.mapLayers)
      .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
      .where(
        and(
          eq(schema.mapLayers.layerId, layerId),
          sql`not coalesce(${schema.maps.sampleUploadId} = ${sample.id}::uuid
            and ${schema.maps.ownerId} = ${sample.uploadedBy}::uuid, false)`,
        ),
      )
      .orderBy(asc(schema.maps.title), asc(schema.maps.id));

  /**
   * Deletes the sample's map, or with `look` only finds out whether it could: every check
   * is made, and the transaction then undone.
   */
  async function removeMap(
    sample: UploadRow,
    mapId: string,
    actor: MapActor,
    look = false,
  ): Promise<Fate> {
    try {
      await maps.remove(mapId, actor, {
        within: async (_, map) => {
          if (map.sampleUploadId !== sample.id || map.ownerId !== sample.uploadedBy) {
            throw new NotOurs();
          }
          if (look) throw new WouldGo();
        },
      });
      return "goes";
    } catch (e) {
      if (e instanceof WouldGo) return "goes";
      if (e instanceof NotOurs || (e instanceof ApiError && e.code === "map_not_found")) {
        return "gone";
      }
      throw e;
    }
  }

  /** The same for a layer, unless another map uses it. */
  async function removeLayer(
    sample: UploadRow,
    layerId: string,
    user: SampleUser,
    look = false,
  ): Promise<Fate> {
    try {
      await registry.remove(layerId, user, {
        uploadId: sample.id,
        // The layer's lock keeps new uses out: a map's row for it needs a share of it.
        within: async (tx) => {
          if ((await otherMaps(tx, sample, layerId)).length > 0) throw new Used();
          if (look) throw new WouldGo();
        },
      });
      return "goes";
    } catch (e) {
      if (e instanceof WouldGo) return "goes";
      if (e instanceof Used) return "stays";
      if (e instanceof ApiError && e.code === "layer_in_use") return "stays";
      // Its data is another file's by now.
      if (e instanceof ApiError && e.code === "upload_changed") return "gone";
      if (e instanceof ApiError && e.code === "layer_not_found") {
        const [there] = await db
          .select({ id: schema.layers.id })
          .from(schema.layers)
          .where(eq(schema.layers.id, layerId));
        if (!there) return "gone";
      }
      throw e;
    }
  }

  /** Whether what a removal takes along is more than what the sample came with. */
  async function changesOf(sample: UploadRow, mapId: string | null) {
    const { rows } = await db.execute<{ changed: boolean; unsaved: boolean }>(sql`
      with ours as (select l.id, l.created_at from ${schema.layers} l
        where l.upload_id = ${sample.id}::uuid)
      select
        exists (select 1 from ${schema.maps} m where m.id = ${mapId}::uuid and m.revision > 1)
          or exists (select 1 from ${schema.featureEdits} e join ours on ours.id = e.layer_id)
          or exists (select 1 from ${schema.attachments} a join ours on ours.id = a.layer_id)
          or exists (select 1 from ${schema.styles} s join ours on ours.id = s.layer_id
            where s.created_at > ours.created_at or s.updated_at > s.created_at) as changed,
        exists (select 1 from ${schema.mapDrafts} d
          where d.map_id = ${mapId}::uuid and d.doc is not null) as unsaved`);
    return { changed: rows[0]?.changed ?? false, unsaved: rows[0]?.unsaved ?? false };
  }

  /** What stands in the way of a removal as a whole; undefined: nothing. */
  async function refusalOf(
    sample: UploadRow,
    user: SampleUser,
    actor: MapActor,
  ): Promise<ApiError | undefined> {
    try {
      const map = await mapOf(db, sample);
      if (map) await removeMap(sample, map.id, actor, true);
      for (const layer of await layersOf(db, sample)) {
        await removeLayer(sample, layer.id, user, true);
      }
      return undefined;
    } catch (e) {
      if (e instanceof ApiError) return e;
      throw e;
    }
  }

  /** Stops the loads that are queued or running. One that ends just now has made its layers. */
  async function stopLoads(sample: UploadRow, user: SampleUser): Promise<void> {
    const open = await db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.uploadId, sample.id),
          eq(schema.jobs.type, "vector_ingest"),
          inArray(schema.jobs.status, ["queued", "running"]),
        ),
      );
    for (const { id } of open) {
      try {
        await jobs.cancel(id, user);
      } catch (e) {
        if (!(e instanceof ApiError && e.code === "job_not_cancellable")) throw e;
      }
    }
  }

  /** Deletes the file, once nothing uses it. */
  async function removeFile(sample: UploadRow): Promise<boolean> {
    try {
      // As the server: it is theirs by its mark, also after they left the team.
      await uploads.delete(sample.id, null, {
        within: async (_, upload) => {
          if (upload.uploadedBy !== sample.uploadedBy || upload.sample === null) {
            throw new NotOurs();
          }
        },
      });
      return true;
    } catch (e) {
      if (e instanceof NotOurs) return false;
      if (e instanceof ApiError && ["upload_in_use", "upload_not_found"].includes(e.code)) {
        return e.code === "upload_not_found";
      }
      throw e;
    }
  }

  /** Gives up a file that never arrived because its process died; false: it may still arrive. */
  async function giveUp(sample: UploadRow): Promise<boolean> {
    if (Date.now() - sample.updatedAt.getTime() < STORED_WITHIN_MS) return false;
    await uploads.discard(sample.id);
    return true;
  }

  /** What went, also when the rest did not. */
  async function recordRemoval(
    user: SampleUser,
    title: string | null,
    { uploadId, ...gone }: SampleRemoved,
  ): Promise<void> {
    if (gone.mapId === null && gone.layerIds.length === 0 && !gone.file) return;
    try {
      await audit.record({
        actorId: user.id,
        actorLabel: user.email,
        action: "delete",
        entityType: "sample",
        entityId: uploadId,
        title,
        method: "DELETE",
        route: "/api/sample",
        status: 200,
        details: { map: gone.mapId, layers: gone.layerIds, file: gone.file },
        key: user.key,
      });
    } catch (e) {
      log(`Sample data: could not record the removal of ${uploadId}: ${reason(e)}`);
    }
  }

  async function makeMap(sample: UploadRow, content: SampleMap): Promise<boolean> {
    /** In every transaction first: nobody has made the map, and no removal has begun. */
    const claim = async (tx: DbOrTx): Promise<void> => {
      const [due] = await tx
        .select({ id: u.id })
        .from(u)
        .where(and(eq(u.id, sample.id), eq(u.sample, "loading"), eq(u.status, "done")))
        .for("no key update");
      if (!due) throw new NotOurs();
      await tx.update(u).set({ sample: "ready" }).where(eq(u.id, sample.id));
    };
    const layers = await layersOf(db, sample);
    const idOf = new Map(layers.map((l) => [tableInFile(l.sourceTable ?? ""), l.id]));
    try {
      if (sample.uploadedBy === null || content.layers.some((l) => !idOf.has(l.table))) {
        // The person is gone, or was quick to delete a layer: there is no map to make.
        await db.transaction(claim);
        return false;
      }
      const ownerId = sample.uploadedBy;
      await maps.createWhole(
        {
          title: content.title,
          description: content.description,
          view: content.view,
          design: withLayerIds(content.design, idOf),
          sampleUploadId: sample.id,
          ownerId,
        },
        content.layers.map((l) => ({
          layerId: idOf.get(l.table) ?? "",
          styleId: null,
          visible: true,
          opacity: 1,
          interaction: l.interaction,
          style: l.style,
        })),
        {
          before: claim,
          after: async (tx, map) => {
            for (const { table, about } of content.layers) {
              const id = idOf.get(table) ?? "";
              const [described] = await tx
                .update(schema.layers)
                .set(about)
                // Unless the person was quicker.
                .where(
                  and(
                    eq(schema.layers.id, id),
                    sql`${schema.layers.description} is null
                      and ${schema.layers.attribution} is null
                      and ${schema.layers.fields} = '[]'::jsonb`,
                  ),
                )
                .returning({ id: schema.layers.id });
              if (described) await notifyCatalog(tx, { entity: "layer", id, action: "update" });
            }
            // Says which layers were the sample's once they are gone, for the first steps.
            const [person] = await tx
              .select({ email: schema.users.email })
              .from(schema.users)
              .where(eq(schema.users.id, ownerId));
            await audit.record(
              {
                actorId: ownerId,
                actorLabel: person?.email ?? null,
                action: "finish",
                entityType: "sample",
                entityId: sample.id,
                title: map.title,
                method: "POST",
                route: "/api/sample",
                status: 200,
                details: { map: map.id, layers: [...idOf.values()] },
              },
              tx,
            );
          },
        },
      );
      return true;
    } catch (e) {
      if (e instanceof NotOurs) return false;
      throw e;
    }
  }

  return {
    async get(userId) {
      const sample = await find(userId);
      return sample ? toJson(sample) : null;
    },

    async start(teamId, user) {
      const before = await find(user.id);
      if (before?.status === "pending") {
        if (!(await giveUp(before))) throw sampleExists();
      } else if (before) {
        const { state, layers, map } = await toJson(before);
        // A load that failed, or was cancelled on its page, made nothing: it gives way.
        const nothing = layers.length === 0 && map === null;
        if (state !== "failed" || !nothing || !(await removeFile(before))) throw sampleExists();
      }
      await uploads.storeSample(
        {
          filename: SAMPLE_FILE,
          contentType: "application/geopackage+sqlite3",
          body: await readSampleFile(),
          teamId,
        },
        user,
      );
      const made = await find(user.id);
      if (!made) throw sampleNotFound();
      return toJson(made);
    },

    async look(user, actor) {
      const sample = await find(user.id);
      if (!sample) throw sampleNotFound();
      const [map, layers] = [await mapOf(db, sample), await layersOf(db, sample)];
      const [shares] = map
        ? await db
            .select({
              shared: sql<boolean>`exists (select 1 from ${schema.mapTeams} t
                  where t.map_id = ${map.id}::uuid)
                or exists (select 1 from ${schema.apiKeys} k
                  where k.map_id = ${map.id}::uuid and k.revoked_at is null)`,
            })
            .from(sql`(select 1) as one`)
        : [];
      const refused = await refusalOf(sample, user, actor);
      return {
        map: map
          ? {
              id: map.id,
              title: map.title,
              public: map.visibility === "public",
              shared: shares?.shared ?? false,
            }
          : null,
        layers: await Promise.all(
          layers.map(async ({ id, title, visibility }) => {
            const using = await otherMaps(db, sample, id);
            const own = using.filter((m) => m.ownerId === user.id);
            return {
              id,
              title,
              public: visibility === "public",
              stays: using.length > 0,
              usedBy: own.map((m) => ({ id: m.id, title: m.title })),
              usedByOthers: using.length - own.length,
            };
          }),
        ),
        ...(await changesOf(sample, map?.id ?? null)),
        refused: refused ? { code: refused.code, message: refused.message } : null,
      };
    },

    async remove(user, actor) {
      const sample = await find(user.id);
      if (!sample) throw sampleNotFound();
      const removed: SampleRemoved = {
        uploadId: sample.id,
        mapId: null,
        layerIds: [],
        file: false,
      };
      if (sample.status === "pending") {
        if (!(await giveUp(sample))) throw stillStored();
        return { removed: { ...removed, file: true }, left: null };
      }
      const refused = await refusalOf(sample, user, actor);
      if (refused) throw refused;
      const title = (await mapOf(db, sample))?.title ?? null;
      // From now on no map is made for it.
      await db
        .update(u)
        .set({ sample: "removing" })
        .where(and(eq(u.id, sample.id), theirs(user.id)));
      try {
        await stopLoads(sample, user);
        const map = await mapOf(db, sample);
        if (map && (await removeMap(sample, map.id, actor)) === "goes") removed.mapId = map.id;
        let stays = false;
        for (const layer of await layersOf(db, sample)) {
          const fate = await removeLayer(sample, layer.id, user);
          if (fate === "goes") removed.layerIds.push(layer.id);
          if (fate === "stays") stays = true;
        }
        removed.file = !stays && (await removeFile(sample));
      } catch (e) {
        if (e instanceof ApiError) throw e;
        log(`Sample data: removing ${sample.id} stopped: ${reason(e)}`);
        throw new ApiError(
          503,
          "sample_removal_stopped",
          "Not everything could be removed. Try again: it goes on where it stopped.",
        );
      } finally {
        await recordRemoval(user, title, removed);
      }
      const left = await find(user.id);
      return { removed, left: left ? await toJson(left) : null };
    },

    async finish() {
      const due = await db
        .select()
        .from(u)
        .where(and(eq(u.sample, "loading"), eq(u.status, "done")))
        .orderBy(asc(u.createdAt));
      if (due.length === 0) return 0;
      const content = await readSampleMap();
      let count = 0;
      const failures: unknown[] = [];
      for (const sample of due) {
        try {
          if (await makeMap(sample, content)) count++;
        } catch (e) {
          failures.push(e);
        }
      }
      if (failures.length > 0) throw failures[0];
      return count;
    },
  };
}
