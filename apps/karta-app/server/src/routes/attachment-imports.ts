import { type Context, Hono } from "hono";
import { z } from "zod";
import { IMPORT_MAX_FILES } from "../attachments/data.js";
import {
  type AttachmentImportService,
  FILE_OUTCOMES,
  IMPORT_COUNTS,
} from "../attachments/imports.js";
import type { AuthEnv } from "../auth/guard.js";
import * as schema from "../db/schema.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { madeByRecipe } from "../openapi/recipe-error.js";
import { named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { nameOwn } from "../users/names.js";
import { DataToken } from "./attachments.js";
import { anyOf, Offset, parseListQuery, Total } from "./list-query.js";
import {
  installationLimitDoc,
  SentParts,
  STARTED_UPLOADS,
  STILL_OVER,
  storageLimitDoc,
} from "./uploads.js";

const Field = z.string().min(1).max(63).meta({
  description: "A text or whole-number field of the layer.",
});
const WayOf = z.enum(schema.attachmentImportWay.enumValues).meta({
  description:
    "`name_has_value`: the file's name says the field's value, or the folder it lies in; when both do, it must be of the same feature. `folder_has_value`: only the folder counts, for photos numbered in a folder for each feature. `field_has_name`: the field holds the file's name, or several of them.",
});

const CreateBody = z.strictObject({
  data: DataToken,
  filename: z.string().trim().min(1).max(255),
  size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).meta({ description: "Bytes." }),
  contentType: z.string().max(255),
});
const CompleteBody = z.strictObject({ parts: SentParts.optional() });
const PreviewQuery = z.strictObject({ field: Field.optional(), way: WayOf.optional() });
const FilesQuery = z.strictObject({
  field: Field.optional(),
  way: WayOf.optional(),
  status: anyOf(FILE_OUTCOMES, "files with this outcome").optional(),
  offset: Offset.optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(IMPORT_MAX_FILES)
    .optional()
    .meta({ description: `Files per page, 1 to ${IMPORT_MAX_FILES}; 100 by default.` }),
});
const StartBody = z.strictObject({
  field: Field,
  way: WayOf,
  fingerprint: z
    .string()
    .min(1)
    .max(64)
    .meta({ description: "Of the preview that was agreed to." }),
});

/** Many photos and PDFs from a zip (D-190), under /api. The service checks who may what. */
export function attachmentImportRoutes(
  imports: AttachmentImportService | undefined,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const service = (): AttachmentImportService => {
    if (imports) return imports;
    throw new ApiError(503, "unavailable", "Photos and files are not served here.");
  };
  const body = async <T extends z.ZodType>(c: Context, shape: T): Promise<z.infer<T>> => {
    // An empty body is fine where nothing is needed.
    const text = await c.req.text();
    let json: unknown;
    try {
      json = text.trim() === "" ? {} : JSON.parse(text);
    } catch {
      json = undefined;
    }
    const parsed = shape.safeParse(json);
    if (!parsed.success) throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
    return parsed.data;
  };
  const at = "/layers/:id/attachment-imports";

  routes.get(at, async (c) => c.json({ imports: await service().list(c.req.param("id")) }));

  routes.post(at, async (c) => {
    const input = await body(c, CreateBody);
    // The audit log tells of the start: until then nothing is added.
    c.set("audit", false);
    // It holds a signed address.
    c.header("Cache-Control", "no-store");
    const created = await service().create(c.var.user, c.req.param("id"), input);
    // It is the caller's own.
    await nameOwn(c.var.user, [created.sending.upload.uploadedBy]);
    return c.json({ import: created.import, ...created.sending }, 201);
  });

  routes.get(`${at}/:iid`, async (c) => {
    const { id, iid } = c.req.param();
    return c.json({ import: await service().get(id, iid) });
  });

  routes.post(`${at}/:iid/complete`, async (c) => {
    const { parts } = await body(c, CompleteBody);
    const { id, iid } = c.req.param();
    c.set("audit", false);
    return c.json({ import: await service().complete(c.var.user, id, iid, parts) });
  });

  routes.get(`${at}/:iid/preview`, async (c) => {
    const parsed = parseListQuery(c, PreviewQuery);
    if ("response" in parsed) return parsed.response;
    const { id, iid } = c.req.param();
    return c.json({ preview: await service().preview(id, iid, parsed.data) });
  });

  routes.get(`${at}/:iid/files`, async (c) => {
    const parsed = parseListQuery(c, FilesQuery);
    if ("response" in parsed) return parsed.response;
    const { id, iid } = c.req.param();
    return c.json(await service().files(id, iid, parsed.data));
  });

  routes.post(`${at}/:iid/start`, async (c) => {
    const chosen = await body(c, StartBody);
    const { id, iid } = c.req.param();
    const started = await service().start(c.var.user, id, iid, chosen);
    const { field, way } = chosen;
    c.set("audit", {
      title: started.import.filename,
      details: { field, way, files: started.matched },
    });
    return c.json({ import: started.import });
  });

  routes.post(`${at}/:iid/stop`, async (c) => {
    const { id, iid } = c.req.param();
    const { import: now, stopped } = await service().stop(c.var.user, id, iid);
    c.set("audit", stopped === null ? false : { title: stopped });
    return c.json({ import: now });
  });

  routes.post(`${at}/:iid/undo`, async (c) => {
    const { id, iid } = c.req.param();
    const { removed, filename } = await service().undo(c.var.user, id, iid);
    c.set("audit", removed === 0 ? false : { title: filename, details: { removed } });
    return c.json({ removed });
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const Count = z.number().int();

export const AttachmentImportSchema = named(
  "AttachmentImport",
  "Photos and PDFs added to a layer's features from one zip (D-190).",
  z.strictObject({
    id: Uuid,
    status: z.enum(schema.attachmentImportStatus.enumValues).meta({
      description:
        "uploading: the zip is being sent; reading: a job lists what is in it; preview: it waits for `start`; importing; done; stopped by a person; failed, `error` says why; undone.",
    }),
    filename: z.string(),
    size: Count.nullable().meta({
      description: "Bytes of the zip; null once it is deleted, after the import.",
    }),
    field: z.string().nullable().meta({ description: "What was chosen at the start; else null." }),
    way: WayOf.nullable(),
    data: z.string().meta({ description: "Which data it is of, as `data` of a feature." }),
    counts: z
      .strictObject(
        Object.fromEntries(IMPORT_COUNTS.map((name) => [name, Count])) as Record<
          (typeof IMPORT_COUNTS)[number],
          typeof Count
        >,
      )
      .meta({
        description:
          "Files of the zip. toAdd: those that were to be added at the start, of which added is the progress; skipped: the feature has it already, or it is in the zip twice; refused: it could not be added; unmatched: left out at the start for another reason; unusable: not a photo or PDF Karta takes; waiting: nothing has happened to it yet, or never did where the import ended early.",
      }),
    progress: z.number().nullable().meta({
      description: "From 0 to 1 while reading or importing; else null.",
    }),
    error: z.string().nullable(),
    canUndo: z.boolean().meta({
      description: "It is over, not for 30 days yet, and some of what it added is there.",
    }),
    undoUntil: Timestamp.nullable().meta({ description: "Null when it can't be undone." }),
    createdAt: Timestamp,
    createdBy: Person.nullable(),
    finishedAt: Timestamp.nullable(),
  }),
);

const PreviewSchema = named(
  "AttachmentImportPreview",
  "What an import would do, matched by one field (D-190).",
  z.strictObject({
    field: z.string(),
    way: WayOf,
    suggested: z.boolean().meta({ description: "Karta chose the field." }),
    others: z.array(z.strictObject({ way: WayOf, matched: Count })).meta({
      description:
        "The other ways that would add files by the same field, and how many. Not those that would only add files to the features they go to already.",
    }),
    counts: z
      .strictObject({
        files: Count,
        matched: Count,
        features: Count,
        unmatched: Count,
        several: Count,
        overLimit: Count,
        existing: Count,
        repeated: Count,
        unusable: Count,
      })
      .meta({
        description:
          "matched: files that would be added, to `features` features. Left out: unmatched: no feature; several: more than one feature, a name and a folder of different ones, or two files the field can't tell apart; overLimit: their feature would get too many; existing: their feature has them; repeated: twice in the zip for one feature; unusable. The groups add up to `files`.",
      }),
    numbered: z
      .strictObject({
        files: Count,
        example: z.strictObject({ path: z.string(), value: z.string() }),
      })
      .nullable()
      .meta({
        description:
          "A doubt, in the way `name_has_value`: matched files whose name is only a number of 1 to 3 digits, in at least two folders, none of which says a feature. In `101/1.jpg` the 1 may be the photo's number and 101 a feature that this layer doesn't have. They would still be added. Else null.",
      }),
    fingerprint: z.string().meta({ description: "For `start`: which result was agreed to." }),
    examples: z
      .array(
        z.strictObject({
          path: z.string(),
          value: z.string().meta({ description: "As the field says it." }),
          featureId: z.string(),
          title: z.string().nullable().meta({
            description: "The feature's popup title; null when the layer has none.",
          }),
        }),
      )
      .meta({ description: "At most 5, of different features." }),
  }),
);

const FileSchema = named(
  "AttachmentImportFile",
  "A file in the zip of an import (D-190).",
  z.strictObject({
    n: Count.meta({ description: "Its place in the zip, which can hold a path twice." }),
    path: z.string().meta({ description: "As the zip says." }),
    size: Count,
    outcome: z.enum(FILE_OUTCOMES).meta({
      description:
        "While the import is a preview: matched, unmatched, several, over_limit, existing, repeated or unusable. Once started, a matched one is waiting, added, refused, existing or repeated; the others stay as they were.",
    }),
    problem: z.string().nullable().meta({ description: "Why it isn't added, for people." }),
    value: z.string().nullable().meta({
      description:
        "In a preview, the value it was found by. Once started, what the field says now of its feature; null when the feature, the field or the data is gone.",
    }),
    featureId: z.string().nullable(),
  }),
);

const One = z.strictObject({ import: AttachmentImportSchema });
const LAYER = { id: "The layer's id." };
const IMPORT = { ...LAYER, iid: "The import's id." };

const invalidBody: ErrorDoc = { status: 400, code: "invalid_body", when: "The body's shape." };
const invalidQuery: ErrorDoc = {
  status: 400,
  code: "invalid_query",
  when: "An unknown parameter, or a value outside its range.",
};
const layerGone: ErrorDoc = {
  status: 404,
  code: "layer_not_found",
  when: "No such layer, or one the caller cannot read.",
};
const importGone: ErrorDoc = {
  status: 404,
  code: "import_not_found",
  when: "The layer has no such import, or it was stopped before its start.",
};
const wholeLayer: ErrorDoc = {
  status: 403,
  code: "whole_layer_required",
  when: "The caller manages the layer, but may edit only some of its rows (D-166).",
};
const off: ErrorDoc = {
  status: 409,
  code: "attachments_off",
  when: "Attachments are turned off for the layer.",
};
const replaced: ErrorDoc = {
  status: 409,
  code: "data_replaced",
  when: "The layer's data was replaced since. Send the zip again.",
};
const replacing: ErrorDoc = {
  status: 409,
  code: "replace_active",
  when: "The layer's data is being replaced.",
};
const notReady: ErrorDoc = {
  status: 409,
  code: "import_not_ready",
  when: "The zip has not been read yet, or the import has started or is over.",
};
const badField: ErrorDoc[] = [
  { status: 400, code: "invalid_field", when: "`field` is neither text nor whole numbers." },
  { status: 422, code: "field_not_found", when: "The layer has no such field." },
];
const slow: ErrorDoc = {
  status: 503,
  code: "query_timed_out",
  when: "Comparing the names with the layer took longer than a statement may.",
};
const changed: ErrorDoc = {
  status: 409,
  code: "preview_changed",
  when: "The result is no longer the one of `fingerprint`: features, photos or fields changed. Ask for the preview again.",
};
const noField: ErrorDoc = {
  status: 409,
  code: "no_field",
  when: "No `field` was given, and the layer has none that files can be matched by.",
};

export const attachmentImportDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/layers/:id/attachment-imports",
    operationId: "listAttachmentImports",
    tag: "Layers",
    summary: "List imports of photos",
    description: "The last 20, newest first. They are kept for 30 days after they end.",
    auth: "manage",
    stability: "stable",
    params: LAYER,
    responses: {
      200: {
        description: "The imports.",
        schema: z.strictObject({ imports: z.array(AttachmentImportSchema) }),
      },
    },
    errors: [layerGone],
  },
  {
    method: "post",
    path: "/layers/:id/attachment-imports",
    operationId: "createAttachmentImport",
    tag: "Layers",
    summary: "Add many photos from a zip",
    description: [
      "The first step of an import (D-190); one at a time for a layer.",
      "",
      "1. Send the zip as `method` says, like a file of data: one `PUT`, or parts with `POST /api/uploads/{id}/parts`. `upload.id` is the upload's id.",
      "2. `…/complete`. A job reads the zip; the import is then a `preview`.",
      "3. `…/preview` says which files find which features, by a field Karta suggests or you choose.",
      "4. `…/start` with that preview's `fingerprint`. A job adds the files.",
      "",
      "Files are found by name: `A-12.jpg`, `A-12_1.jpg` or `A-12/any.jpg` for the feature whose field says A-12, by their folder alone, or the field holds the file's name. Upper and lower case don't matter. A file that fits several features is added to none. The zip is deleted when the import is over, or after a day without an answer.",
    ].join("\n"),
    auth: "manage",
    stability: "stable",
    params: LAYER,
    body: CreateBody,
    bodyExamples: {
      "A zip": {
        data: "3f1c9a5be27d4408",
        filename: "trees.zip",
        size: 2_400_000_000,
        contentType: "application/zip",
      },
    },
    responses: {
      201: {
        description: "The import, and how to send its zip.",
        schema: z.union([
          STARTED_UPLOADS[0].extend({ import: AttachmentImportSchema }),
          STARTED_UPLOADS[1].extend({ import: AttachmentImportSchema }),
        ]),
      },
    },
    errors: [
      invalidBody,
      { status: 400, code: "empty_file", when: "`size` is 0." },
      wholeLayer,
      madeByRecipe,
      layerGone,
      off,
      replaced,
      replacing,
      {
        status: 409,
        code: "import_active",
        when: "Another import of the layer isn't over. `importId` says which.",
      },
      storageLimitDoc("`size` is more than you may still store."),
      installationLimitDoc,
      { status: 413, code: "file_too_large", when: "`size` is over `KARTA_UPLOAD_MAX_BYTES`." },
      { status: 415, code: "unsupported_format", when: "The name doesn't end in .zip." },
    ],
  },
  {
    method: "get",
    path: "/layers/:id/attachment-imports/:iid",
    operationId: "getAttachmentImport",
    tag: "Layers",
    summary: "Get an import of photos",
    auth: "manage",
    stability: "stable",
    params: IMPORT,
    responses: { 200: { description: "The import.", schema: One } },
    errors: [layerGone, importGone],
  },
  {
    method: "post",
    path: "/layers/:id/attachment-imports/:iid/complete",
    operationId: "completeAttachmentImport",
    tag: "Layers",
    summary: "Complete the zip of an import",
    description:
      "Checks that the zip has arrived and starts the job that reads it. A zip sent in parts lists every part's ETag. Asking twice is harmless.",
    auth: "manage",
    stability: "stable",
    params: IMPORT,
    body: CompleteBody,
    bodyOptional: true,
    responses: { 200: { description: "The import.", schema: One } },
    errors: [
      invalidBody,
      wholeLayer,
      madeByRecipe,
      layerGone,
      importGone,
      off,
      replaced,
      {
        status: 409,
        code: "upload_incomplete",
        when: "Parts are missing or unknown, storage refused them, or the stored size differs from the declared one. A failed multipart upload ends the import.",
      },
      { status: 409, code: "upload_not_pending", when: "The upload was given up." },
      storageLimitDoc(STILL_OVER),
      installationLimitDoc,
    ],
  },
  {
    method: "get",
    path: "/layers/:id/attachment-imports/:iid/preview",
    operationId: "previewAttachmentImport",
    tag: "Layers",
    summary: "Preview an import of photos",
    description:
      "What `start` would do now; nothing is changed. Without `field`, Karta suggests the one by which the most files find a feature. Without `way`, the one that finds the most.",
    auth: "manage",
    stability: "stable",
    params: IMPORT,
    query: PreviewQuery,
    responses: {
      200: { description: "The preview.", schema: z.strictObject({ preview: PreviewSchema }) },
    },
    errors: [
      invalidQuery,
      ...badField,
      layerGone,
      importGone,
      off,
      replaced,
      notReady,
      noField,
      changed,
      slow,
    ],
  },
  {
    method: "get",
    path: "/layers/:id/attachment-imports/:iid/files",
    operationId: "listAttachmentImportFiles",
    tag: "Layers",
    summary: "List the files of an import",
    description:
      "By path. While the import is a preview, `field` and `way` say how the files are matched; without them, as `…/preview` would. Once it has started they are ignored. Empty until the zip has been read.",
    auth: "manage",
    stability: "stable",
    params: IMPORT,
    query: FilesQuery,
    responses: {
      200: {
        description: "The page of files, and how many match.",
        schema: z.strictObject({ files: z.array(FileSchema), total: Total }),
      },
    },
    errors: [
      invalidQuery,
      ...badField,
      layerGone,
      importGone,
      off,
      replaced,
      noField,
      changed,
      slow,
    ],
  },
  {
    method: "post",
    path: "/layers/:id/attachment-imports/:iid/start",
    operationId: "startAttachmentImport",
    tag: "Layers",
    summary: "Start an import of photos",
    description:
      "Matches the files again and starts the job that adds them, if the result is exactly the preview's. While it runs, the layer's data can't be replaced, nor its attachments turned off.",
    auth: "manage",
    stability: "stable",
    params: IMPORT,
    body: StartBody,
    bodyExamples: {
      "By a tree's code": {
        field: "code",
        way: "name_has_value",
        fingerprint: "9b2cf535f27731c974343645a3985328",
      },
    },
    responses: { 200: { description: "The import.", schema: One } },
    errors: [
      invalidBody,
      wholeLayer,
      madeByRecipe,
      layerGone,
      importGone,
      off,
      replaced,
      replacing,
      notReady,
      changed,
      { status: 409, code: "nothing_matched", when: "No file would be added." },
      storageLimitDoc(
        "The files to add are more than the person who sent the zip may still store. The zip itself doesn't count here.",
      ),
      installationLimitDoc,
      slow,
    ],
  },
  {
    method: "post",
    path: "/layers/:id/attachment-imports/:iid/stop",
    operationId: "stopAttachmentImport",
    tag: "Layers",
    summary: "Stop an import of photos",
    description:
      "One that has not started is deleted with its zip, and `import` is null. One that is adding files stops at the next; what was added stays, and can be undone. Asking twice is harmless.",
    auth: "manage",
    stability: "stable",
    params: IMPORT,
    responses: {
      200: {
        description: "The import, or null when there is none any more.",
        schema: z.strictObject({ import: AttachmentImportSchema.nullable() }),
      },
    },
    errors: [layerGone],
  },
  {
    method: "post",
    path: "/layers/:id/attachment-imports/:iid/undo",
    operationId: "undoAttachmentImport",
    tag: "Layers",
    summary: "Undo an import of photos",
    description:
      "Deletes what the import added, also while attachments are turned off. Each can be restored for 30 days, as after a delete by hand. What others added stays.",
    auth: "manage",
    stability: "stable",
    params: IMPORT,
    responses: {
      200: {
        description: "How many were deleted; 0 when there was nothing left of it.",
        schema: z.strictObject({ removed: Count }),
      },
    },
    errors: [
      wholeLayer,
      madeByRecipe,
      layerGone,
      importGone,
      { status: 409, code: "import_active", when: "The import is not over yet." },
      { status: 409, code: "undo_expired", when: "It ended more than 30 days ago." },
    ],
  },
];
