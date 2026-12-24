/** Reading a feature's attachments and showing them: for the panel, and for `/pub`. */
import { and, asc, eq, isNotNull, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";
import type { Storage } from "../storage/types.js";
import { belongsSql, givenUpSql, type LayerData } from "./data.js";

const a = schema.attachments;
const adder = alias(schema.users, "adder");
const deleter = alias(schema.users, "deleter");

type Person = { id: string; name: string };
type AttachmentRow = typeof a.$inferSelect;

/** An attachment as people see it. The fields with `?` are only for who may edit the feature. */
export interface AttachmentJson {
  id: string;
  /** Null until the worker has looked at the file. */
  kind: "image" | "pdf" | null;
  status: AttachmentRow["status"];
  /** Null for a photo that isn't one's to edit: its name may say something. */
  filename: string | null;
  caption: string | null;
  /** Bytes of the file as it came. */
  size: number;
  width: number | null;
  height: number | null;
  /** Signed addresses: of the versions of a photo, and of a PDF as a download. */
  small: string | null;
  large: string | null;
  file: string | null;
  error: string | null;
  createdAt: string;
  createdBy?: Person | null;
  /** Among the deleted ones only. */
  deletedAt?: string;
  deletedBy?: Person | null;
}

export interface AttachmentView {
  row: AttachmentRow;
  createdBy: Person | null;
  deletedBy: Person | null;
}

/** Attachments with who added and deleted them, in the order they are shown. */
export async function findAttachments(tx: DbOrTx, where: SQL | undefined) {
  const rows = await tx
    .select({
      row: a,
      createdBy: { id: adder.id, name: adder.name },
      deletedBy: { id: deleter.id, name: deleter.name },
    })
    .from(a)
    .leftJoin(adder, eq(adder.id, a.createdBy))
    .leftJoin(deleter, eq(deleter.id, a.deletedBy))
    .where(where)
    .orderBy(asc(a.position), asc(a.createdAt), asc(a.id));
  return rows as AttachmentView[];
}

/**
 * - `ready`: what readers see.
 * - `all`: also those being worked on and those refused, for who may edit.
 * - `deleted`: also the deleted ones, but not one that was refused: it has no file.
 *
 * None whose file never came.
 */
export type Shown = "ready" | "all" | "deleted";

export function shownSql(
  layerId: string,
  data: LayerData,
  featureId: string,
  shown: Shown,
): SQL | undefined {
  const deleted = and(isNotNull(a.deletedAt), ne(a.status, "failed"));
  return and(
    belongsSql(layerId, data),
    eq(a.featureId, featureId),
    sql`not ${givenUpSql}`,
    shown === "deleted" ? or(isNull(a.deletedAt), deleted) : isNull(a.deletedAt),
    shown === "ready" ? eq(a.status, "ready") : undefined,
  );
}

/** The JSON, with addresses that work for `seconds`. */
export async function attachmentJson(
  { row, createdBy, deletedBy }: AttachmentView,
  options: { editor: boolean; storage: Pick<Storage, "presignGet">; seconds: number },
): Promise<AttachmentJson> {
  const { editor, storage, seconds } = options;
  const ready = row.status === "ready";
  const sign = (key: string | null, filename?: string) =>
    ready && key !== null ? storage.presignGet(key, { expiresIn: seconds, filename }) : null;
  const [small, large, file] = await Promise.all([
    sign(row.smallKey),
    sign(row.largeKey),
    // As a download, never shown inside the pages (D-187).
    row.kind === "pdf" ? sign(row.originalKey, row.filename) : null,
  ]);
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    filename: editor || row.kind === "pdf" ? row.filename : null,
    caption: row.caption,
    size: row.size,
    width: row.width,
    height: row.height,
    small,
    large,
    file,
    error: editor ? row.error : null,
    createdAt: row.createdAt.toISOString(),
    ...(editor ? { createdBy } : {}),
    ...(editor && row.deletedAt ? { deletedAt: row.deletedAt.toISOString(), deletedBy } : {}),
  };
}
