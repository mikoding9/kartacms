/**
 * Fonts (D-064): the bundled ones, read from the glyphs dir, and uploaded
 * TTF/OTF files, which a `glyph_build` job turns into glyph PBFs. The font's
 * name comes from the file, so it is known only once the job has run.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { type JobJson, type JobService, jobToJson } from "../jobs/service.js";
import type { Storage } from "../storage/types.js";

type FontRow = typeof schema.fonts.$inferSelect;

export interface FontJson {
  id: string | null;
  name: string | null;
  builtIn: boolean;
  status: "ready" | "pending" | "failed";
  error: string | null;
  filename: string | null;
  job: JobJson | null;
}

export interface FontService {
  /** The bundled fonts first, then the uploaded ones, oldest first. */
  list(): Promise<FontJson[]>;
  upload(
    file: { filename: string; bytes: Uint8Array },
    userId: string | null,
  ): Promise<{ font: FontJson; job: JobJson }>;
  remove(id: string): Promise<void>;
  /** The uploaded file of one that is ready. */
  file(id: string): Promise<FontFile>;
}

/** Largest font file accepted, in bytes (D-064). */
export const MAX_FONT_BYTES = 20 * 1024 * 1024;
export const FONT_EXTENSIONS = [".ttf", ".otf"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True when the bytes start like an sfnt font: TrueType (00 01 00 00 or
 * "true") or OpenType with CFF outlines ("OTTO").
 */
export function isFontFile(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  const tag = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0);
  return tag === "\u0000\u0001\u0000\u0000" || tag === "OTTO" || tag === "true";
}

export interface FontFile {
  body: ReadableStream<Uint8Array>;
  type: string;
  length?: number | undefined;
}

/** A ready font's own file (D-204); null when there is none. */
export async function openFont(
  storage: Pick<Storage, "get">,
  fonts: readonly { id: string; sourceKey: string }[],
  id: string,
): Promise<FontFile | null> {
  const font = fonts.find((item) => item.id === id);
  const object = font && (await storage.get(font.sourceKey));
  if (!font || !object) return null;
  const type = font.sourceKey.endsWith(".otf") ? "font/otf" : "font/ttf";
  return { body: object.body, type, length: object.contentLength };
}

export function createFontService(
  db: Db,
  storage: Storage,
  jobs: Pick<JobService, "record" | "enqueue">,
  options: { bundledFonts: () => readonly string[] },
): FontService {
  const notFound = (id: string) =>
    new ApiError(404, "font_not_found", `No uploaded font with id ${id}.`);

  async function withJobs(rows: FontRow[]): Promise<FontJson[]> {
    if (rows.length === 0) return [];
    const fontIdOf = sql<string>`${schema.jobs.payload} ->> 'font_id'`;
    const latest = await db
      .selectDistinctOn([fontIdOf], { fontId: fontIdOf, job: schema.jobs })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.type, "glyph_build"),
          inArray(
            fontIdOf,
            rows.map((r) => r.id),
          ),
        ),
      )
      .orderBy(fontIdOf, desc(schema.jobs.createdAt), desc(schema.jobs.id));
    const jobByFont = new Map(latest.map((r) => [r.fontId, r.job]));
    return rows.map((r) => {
      const job = jobByFont.get(r.id);
      return {
        id: r.id,
        name: r.name,
        builtIn: false,
        status: r.status,
        error: r.error,
        filename: r.filename,
        job: job ? jobToJson(job) : null,
      };
    });
  }

  return {
    async file(id) {
      const rows = UUID.test(id)
        ? await db
            .select({ id: schema.fonts.id, sourceKey: schema.fonts.sourceKey })
            .from(schema.fonts)
            .where(and(eq(schema.fonts.id, id), eq(schema.fonts.status, "ready")))
        : [];
      const font = await openFont(storage, rows, id);
      if (!font) throw new ApiError(404, "font_not_found", "No such font, or it isn't ready.");
      return font;
    },

    async list() {
      const bundled: FontJson[] = options.bundledFonts().map((name) => ({
        id: null,
        name,
        builtIn: true,
        status: "ready",
        error: null,
        filename: null,
        job: null,
      }));
      const rows = await db
        .select()
        .from(schema.fonts)
        .orderBy(asc(schema.fonts.createdAt), asc(schema.fonts.id));
      return [...bundled, ...(await withJobs(rows))];
    },

    async upload(file, userId) {
      const dot = file.filename.lastIndexOf(".");
      const ext = dot >= 0 ? file.filename.slice(dot).toLowerCase() : "";
      if (!(FONT_EXTENSIONS as readonly string[]).includes(ext)) {
        throw new ApiError(
          415,
          "unsupported_font",
          `Only TrueType (.ttf) and OpenType (.otf) fonts can be uploaded, not ${ext || "this file"}.`,
        );
      }
      if (file.bytes.byteLength > MAX_FONT_BYTES) {
        throw new ApiError(
          413,
          "file_too_large",
          `The font is larger than ${MAX_FONT_BYTES / 1024 / 1024} MB.`,
        );
      }
      if (!isFontFile(file.bytes)) {
        throw new ApiError(415, "unsupported_font", "The file is not a TrueType or OpenType font.");
      }
      const id = randomUUID();
      const sourceKey = `fonts/${id}/source${ext}`;
      await storage.put(sourceKey, file.bytes, {
        contentType: ext === ".otf" ? "font/otf" : "font/ttf",
      });
      let recorded: { font: FontRow; job: Awaited<ReturnType<JobService["record"]>> };
      try {
        recorded = await db.transaction(async (tx) => {
          const [font] = await tx
            .insert(schema.fonts)
            .values({
              id,
              filename: file.filename.slice(0, 255),
              sourceKey,
              status: "pending",
              uploadedBy: userId,
            })
            .returning();
          if (!font) throw new Error("Inserting the font returned no row.");
          const job = await jobs.record(tx, {
            type: "glyph_build",
            payload: { font_id: id },
            createdBy: userId,
          });
          return { font, job };
        });
      } catch (e) {
        await storage.delete(sourceKey).catch(() => {});
        throw e;
      }
      const job = await jobs.enqueue(recorded.job);
      const [font] = await withJobs([recorded.font]);
      if (!font) throw new Error("The font vanished.");
      return { font: { ...font, job: jobToJson(job) }, job: jobToJson(job) };
    },

    async remove(id) {
      // Bundled fonts have no id, so they cannot be deleted.
      if (!UUID.test(id)) throw notFound(id);
      await db.transaction(async (tx) => {
        const [font] = await tx.delete(schema.fonts).where(eq(schema.fonts.id, id)).returning();
        if (!font) throw notFound(id);
        // A ready font leaves the catalog snapshot; files are left for cleanup.
        await notifyCatalog(tx, { entity: "font", id: font.id, action: "delete" });
      });
    },
  };
}
