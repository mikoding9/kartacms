/**
 * Sprite sets and their icons (D-063). Icons pass through karta-app, which
 * checks each SVG and stores it as uploaded; every change to a set's icons
 * starts a `sprite_build` job, and the worker builds the sheets.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { type JobJson, type JobRow, type JobService, jobToJson } from "../jobs/service.js";
import type { GetResult, Storage } from "../storage/types.js";
import { spriteUrl } from "../styles/assets.js";
import { checkSvg, MAX_SVG_BYTES } from "./svg.js";

type SetRow = typeof schema.spriteSets.$inferSelect;
type IconRow = typeof schema.icons.$inferSelect;

export interface IconJson {
  id: string;
  name: string;
  createdAt: Date;
}

export interface SpriteSetJson {
  id: string;
  name: string;
  slug: string;
  revision: number;
  /** Icons are built recolourable, as signed distance fields (D-149). */
  sdf: boolean;
  built: boolean;
  /** Public /pub base URL of the current build (no extension), or null. */
  spriteUrl: string | null;
  icons: IconJson[];
  /** The latest sprite_build job of the set. */
  job: JobJson | null;
}

/** An uploaded file, as the route hands it over. */
export interface IconFile {
  filename: string;
  bytes: Uint8Array;
}

export interface SpriteSetService {
  list(): Promise<SpriteSetJson[]>;
  /** `sdf` defaults to true: recolourable icons (D-149). */
  create(name: string, sdf?: boolean): Promise<SpriteSetJson>;
  /** Changing `sdf` rebuilds a set that has icons. */
  update(
    id: string,
    changes: { name?: string | undefined; sdf?: boolean | undefined },
    userId: string | null,
  ): Promise<SpriteSetJson>;
  remove(id: string): Promise<void>;
  addIcons(
    setId: string,
    files: IconFile[],
    name: string | undefined,
    userId: string | null,
  ): Promise<{ icons: IconJson[]; job: JobJson }>;
  /** The icon's SVG as uploaded, for previews in the admin panel (D-149). */
  iconSvg(setId: string, iconId: string): Promise<GetResult>;
  renameIcon(
    setId: string,
    iconId: string,
    name: string,
    userId: string | null,
  ): Promise<{ icon: IconJson; job: JobJson }>;
  removeIcon(setId: string, iconId: string, userId: string | null): Promise<{ job: JobJson }>;
}

export const DEFAULT_SPRITE_SET_SLUG = "default";
export const MAX_SET_NAME = 100;
export const MAX_ICONS_PER_REQUEST = 100;
const ICON_NAME = /^[a-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIQUE_VIOLATION = "23505";

/** An icon name from a file name: no extension, [a-z0-9_-], 1 to 64 characters. */
export function iconNameFromFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const stem = base.replace(/\.[^.]*$/, "");
  return stem
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

export function checkIconName(name: string): string {
  if (!ICON_NAME.test(name)) {
    throw new ApiError(
      400,
      "invalid_body",
      `"${name}" is not a valid icon name: use 1 to 64 of a-z, 0-9, "_" and "-".`,
    );
  }
  return name;
}

/** Where an icon's checked SVG is stored, relative to the storage prefix. */
export function iconKey(setId: string, iconId: string): string {
  return `sprites/${setId}/icons/${iconId}.svg`;
}

function iconToJson(row: IconRow): IconJson {
  return { id: row.id, name: row.name, createdAt: row.createdAt };
}

function cleanSetName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SET_NAME) {
    throw new ApiError(
      400,
      "invalid_body",
      `A sprite set name has 1 to ${MAX_SET_NAME} characters.`,
    );
  }
  return trimmed;
}

export function createSpriteSetService(
  db: Db,
  storage: Storage,
  jobs: Pick<JobService, "record" | "enqueue">,
  options: { pubBaseUrl: string },
): SpriteSetService {
  const pubBaseUrl = options.pubBaseUrl.replace(/\/+$/, "");
  const setNotFound = (id: string) =>
    new ApiError(404, "sprite_set_not_found", `No sprite set with id ${id}.`);
  const iconNotFound = (id: string) =>
    new ApiError(
      404,
      "icon_not_found",
      "This icon is not in the set. Someone may have deleted it. Reload the page.",
      { id },
    );
  const iconNameTaken = (name: string) =>
    new ApiError(409, "icon_name_taken", `The set already has an icon named "${name}".`);

  /**
   * The set. Its own `id` goes into storage keys and job payloads, never the
   * caller's: the URL may spell it in capitals, and both are compared as text.
   */
  async function getSet(id: string): Promise<SetRow> {
    if (!UUID.test(id)) throw setNotFound(id);
    const [row] = await db.select().from(schema.spriteSets).where(eq(schema.spriteSets.id, id));
    if (!row) throw setNotFound(id);
    return row;
  }

  async function toJson(sets: SetRow[]): Promise<SpriteSetJson[]> {
    if (sets.length === 0) return [];
    const ids = sets.map((s) => s.id);
    const icons = await db
      .select()
      .from(schema.icons)
      .where(inArray(schema.icons.spriteSetId, ids))
      .orderBy(asc(schema.icons.name));
    // The latest sprite_build job of each set; the set id is in the payload (D-061).
    const setIdOf = sql<string>`${schema.jobs.payload} ->> 'sprite_set_id'`;
    const latest = await db
      .selectDistinctOn([setIdOf], { setId: setIdOf, job: schema.jobs })
      .from(schema.jobs)
      .where(and(eq(schema.jobs.type, "sprite_build"), inArray(setIdOf, ids)))
      .orderBy(setIdOf, desc(schema.jobs.createdAt), desc(schema.jobs.id));
    const jobBySet = new Map(latest.map((r) => [r.setId, r.job]));
    return sets.map((s) => {
      const built = s.storagePrefix !== null;
      const job = jobBySet.get(s.id);
      return {
        id: s.id,
        name: s.name,
        slug: s.slug,
        revision: s.revision,
        sdf: s.sdf,
        built,
        spriteUrl: built ? spriteUrl(pubBaseUrl, s) : null,
        icons: icons.filter((i) => i.spriteSetId === s.id).map(iconToJson),
        job: job ? jobToJson(job) : null,
      };
    });
  }

  async function one(id: string): Promise<SpriteSetJson> {
    const [json] = await toJson([await getSet(id)]);
    if (!json) throw setNotFound(id);
    return json;
  }

  /** Records a sprite_build job for the set in the caller's transaction. */
  function recordBuild(
    tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
    setId: string,
    userId: string | null,
  ): Promise<JobRow> {
    return jobs.record(tx, {
      type: "sprite_build",
      payload: { sprite_set_id: setId },
      createdBy: userId,
    });
  }

  function nameTakenError(e: unknown, onConflict: () => ApiError): never {
    if (pgError(e)?.code === UNIQUE_VIOLATION) throw onConflict();
    throw e;
  }

  return {
    async list() {
      return toJson(await db.select().from(schema.spriteSets).orderBy(asc(schema.spriteSets.name)));
    },

    async create(rawName, sdf = true) {
      const name = cleanSetName(rawName);
      const taken = () =>
        new ApiError(409, "sprite_set_name_taken", `A sprite set named "${name}" already exists.`);
      let row: SetRow | undefined;
      try {
        row = await db.transaction(async (tx) => {
          // The same slug rules as layers, from the SQL function (D-058).
          const slug = await tx.execute<{ slug: string }>(
            sql`select karta.slugify(${name}) as slug`,
          );
          const [created] = await tx
            .insert(schema.spriteSets)
            .values({ name, slug: slug.rows[0]?.slug ?? "icons", sdf })
            .returning();
          if (created) {
            await notifyCatalog(tx, { entity: "sprite_set", id: created.id, action: "insert" });
          }
          return created;
        });
      } catch (e) {
        nameTakenError(e, taken);
      }
      if (!row) throw new Error("Inserting the sprite set returned no row.");
      return one(row.id);
    },

    async update(givenId, changes, userId) {
      const name = changes.name === undefined ? undefined : cleanSetName(changes.name);
      const before = await getSet(givenId);
      const id = before.id;
      let build: JobRow | undefined;
      try {
        build = await transact(db, async (tx) => {
          // The slug stays: styles refer to it.
          await tx
            .update(schema.spriteSets)
            .set({
              ...(name === undefined ? {} : { name }),
              ...(changes.sdf === undefined ? {} : { sdf: changes.sdf }),
              updatedAt: new Date(),
            })
            .where(eq(schema.spriteSets.id, id));
          await notifyCatalog(tx, { entity: "sprite_set", id, action: "update" });
          if (changes.sdf === undefined || changes.sdf === before.sdf) return undefined;
          const [icon] = await tx
            .select({ id: schema.icons.id })
            .from(schema.icons)
            .where(eq(schema.icons.spriteSetId, id))
            .limit(1);
          return icon ? recordBuild(tx, id, userId) : undefined;
        });
      } catch (e) {
        nameTakenError(
          e,
          () =>
            new ApiError(
              409,
              "sprite_set_name_taken",
              `A sprite set named "${name}" already exists.`,
            ),
        );
      }
      if (build) await jobs.enqueue(build);
      return one(id);
    },

    async remove(givenId) {
      const set = await getSet(givenId);
      const id = set.id;
      if (set.slug === DEFAULT_SPRITE_SET_SLUG) {
        throw new ApiError(
          409,
          "sprite_set_is_default",
          "The Default sprite set cannot be deleted.",
        );
      }
      // Its icons go with it (cascade). Stored files are left for the cleanup task (rule 7).
      await transact(db, async (tx) => {
        await tx.delete(schema.spriteSets).where(eq(schema.spriteSets.id, id));
        await notifyCatalog(tx, { entity: "sprite_set", id, action: "delete" });
      });
    },

    async addIcons(givenSetId, files, name, userId) {
      const { id: setId } = await getSet(givenSetId);
      if (files.length === 0) {
        throw new ApiError(400, "invalid_body", 'Send one or more SVG files in "file" fields.');
      }
      if (files.length > MAX_ICONS_PER_REQUEST) {
        throw new ApiError(400, "invalid_body", `At most ${MAX_ICONS_PER_REQUEST} icons at once.`);
      }
      if (name !== undefined && files.length > 1) {
        throw new ApiError(400, "invalid_body", "A name can be given only with a single file.");
      }

      // Every file is checked before anything is stored.
      const checked = files.map((f) => {
        if (!f.filename.toLowerCase().endsWith(".svg")) {
          throw new ApiError(422, "invalid_svg", `${f.filename}: only .svg files are accepted.`);
        }
        if (f.bytes.byteLength > MAX_SVG_BYTES) {
          throw new ApiError(
            413,
            "file_too_large",
            `${f.filename} is larger than ${MAX_SVG_BYTES / 1024} KB.`,
          );
        }
        const result = checkSvg(f.bytes);
        if (!result.ok) throw new ApiError(422, "invalid_svg", `${f.filename}: ${result.reason}`);
        const iconName =
          name !== undefined ? checkIconName(name.trim()) : iconNameFromFilename(f.filename);
        if (!iconName) {
          throw new ApiError(
            400,
            "invalid_body",
            `${f.filename}: no icon name can be made from the file name; give a name.`,
          );
        }
        return { id: randomUUID(), name: checkIconName(iconName), bytes: f.bytes };
      });
      const seen = new Set<string>();
      for (const c of checked) {
        if (seen.has(c.name)) throw iconNameTaken(c.name);
        seen.add(c.name);
      }
      const existing = await db
        .select({ name: schema.icons.name })
        .from(schema.icons)
        .where(
          and(
            eq(schema.icons.spriteSetId, setId),
            inArray(
              schema.icons.name,
              checked.map((c) => c.name),
            ),
          ),
        );
      if (existing[0]) throw iconNameTaken(existing[0].name);

      // Stored first, so the build the rows start always finds the files.
      const keys = checked.map((c) => iconKey(setId, c.id));
      await Promise.all(
        checked.map((c, i) =>
          storage.put(keys[i] as string, c.bytes, { contentType: "image/svg+xml" }),
        ),
      );
      let result: { icons: IconRow[]; job: JobRow };
      try {
        result = await transact(db, async (tx) => {
          const icons = await tx
            .insert(schema.icons)
            .values(
              checked.map((c, i) => ({
                id: c.id,
                spriteSetId: setId,
                name: c.name,
                storageKey: keys[i] as string,
              })),
            )
            .returning();
          return { icons, job: await recordBuild(tx, setId, userId) };
        });
      } catch (e) {
        await Promise.all(keys.map((k) => storage.delete(k).catch(() => {})));
        if (pgError(e)?.code === "23503") throw setNotFound(setId); // deleted meanwhile
        nameTakenError(e, () => iconNameTaken(checked[0]?.name ?? ""));
      }
      const job = await jobs.enqueue(result.job);
      const icons = [...result.icons].sort((a, b) => a.name.localeCompare(b.name));
      return { icons: icons.map(iconToJson), job: jobToJson(job) };
    },

    async iconSvg(setId, iconId) {
      if (!UUID.test(setId)) throw setNotFound(setId);
      if (!UUID.test(iconId)) throw iconNotFound(iconId);
      const [icon] = await db
        .select({ storageKey: schema.icons.storageKey })
        .from(schema.icons)
        .where(and(eq(schema.icons.id, iconId), eq(schema.icons.spriteSetId, setId)));
      const file = icon && (await storage.get(icon.storageKey));
      if (!file) throw iconNotFound(iconId);
      return file;
    },

    async renameIcon(givenSetId, iconId, rawName, userId) {
      const name = checkIconName(rawName.trim());
      const { id: setId } = await getSet(givenSetId);
      if (!UUID.test(iconId)) throw iconNotFound(iconId);
      let result: { icon: IconRow; job: JobRow };
      try {
        result = await transact(db, async (tx) => {
          const [icon] = await tx
            .update(schema.icons)
            .set({ name, updatedAt: new Date() })
            .where(and(eq(schema.icons.id, iconId), eq(schema.icons.spriteSetId, setId)))
            .returning();
          if (!icon) throw iconNotFound(iconId);
          return { icon, job: await recordBuild(tx, setId, userId) };
        });
      } catch (e) {
        nameTakenError(e, () => iconNameTaken(name));
      }
      const job = await jobs.enqueue(result.job);
      return { icon: iconToJson(result.icon), job: jobToJson(job) };
    },

    async removeIcon(givenSetId, iconId, userId) {
      const { id: setId } = await getSet(givenSetId);
      if (!UUID.test(iconId)) throw iconNotFound(iconId);
      const recorded = await db.transaction(async (tx) => {
        const [icon] = await tx
          .delete(schema.icons)
          .where(and(eq(schema.icons.id, iconId), eq(schema.icons.spriteSetId, setId)))
          .returning();
        if (!icon) throw iconNotFound(iconId);
        return recordBuild(tx, setId, userId);
      });
      // The SVG stays until the cleanup task: a build running now may still read it.
      return { job: jobToJson(await jobs.enqueue(recorded)) };
    },
  };
}
