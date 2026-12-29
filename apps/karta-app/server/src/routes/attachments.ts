import { type Context, Hono } from "hono";
import { z } from "zod";
import { ATTACHMENT_TYPES, shownCaption } from "../attachments/files.js";
import type { AttachmentService } from "../attachments/service.js";
import type { AuthEnv } from "../auth/guard.js";
import * as schema from "../db/schema.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { madeByRecipe } from "../openapi/recipe-error.js";
import { named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { installationLimitDoc, STILL_OVER, storageLimitDoc } from "./uploads.js";

const MAX_CAPTION = 500;

/** `data`, the fingerprint a feature came with (D-186). */
export const DataToken = z.string().min(1).max(64).meta({
  description:
    "`data` as it came with the feature: which data its id is of (D-186). After a replace the same id is another feature.",
});

const Caption = z
  .string()
  .max(MAX_CAPTION)
  .transform(shownCaption)
  .nullable()
  .meta({
    description: `At most ${MAX_CAPTION} characters; also a photo's alternative text. One line: line breaks become spaces. Null: none.`,
  });

const ListQuery = z.strictObject({
  data: DataToken,
  deleted: z.enum(["true", "false"]).optional().meta({
    description: "`true`: the deleted ones too, for who may edit the feature.",
  }),
});

const CreateBody = z.strictObject({
  data: DataToken,
  filename: z.string().min(1).max(255),
  size: z.number().int().min(0).meta({ description: "Bytes." }),
  contentType: z
    .string()
    .max(200)
    .meta({ description: ATTACHMENT_TYPES.join(", ") }),
  caption: Caption.optional(),
});

const CaptionBody = z.strictObject({ caption: Caption });

const OrderBody = z.strictObject({
  data: DataToken,
  ids: z.array(z.uuid()).max(1000).meta({
    description:
      "Every attachment of the feature that is neither deleted nor failed, once, in the new order.",
  }),
});

const DeleteQuery = z.strictObject({
  forGood: z.enum(["true", "false"]).optional().meta({
    description: "`true`: delete the files now. It can't be restored.",
  }),
});

/** Photos and PDFs on features (D-186, D-187), under /api. The service checks who may what. */
export function attachmentRoutes(attachments: AttachmentService | undefined): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const service = (): AttachmentService => {
    if (attachments) return attachments;
    throw new ApiError(503, "unavailable", "Photos and files are not served here.");
  };
  const body = async <T extends z.ZodType>(c: Context, shape: T): Promise<z.infer<T>> => {
    const parsed = shape.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
    return parsed.data;
  };
  const query = <T extends z.ZodType>(c: Context, shape: T): z.infer<T> => {
    const parsed = shape.safeParse(c.req.query());
    if (!parsed.success) throw new ApiError(400, "invalid_query", z.prettifyError(parsed.error));
    return parsed.data;
  };
  // The answers hold signed addresses.
  routes.use("/layers/:id/attachments/*", noStore);
  routes.use("/layers/:id/items/:fid/attachments/*", noStore);

  // Not in the upload settings: those are for publishers, and an editor adds photos too.
  routes.get("/attachments/settings", (c) => c.json(service().settings()));

  routes.get("/layers/:id/items/:fid/attachments", async (c) => {
    const { data, deleted } = query(c, ListQuery);
    const { id, fid } = c.req.param();
    const options = { deleted: deleted === "true" };
    return c.json({ attachments: await service().list(c.var.user, id, fid, data, options) });
  });

  routes.post("/layers/:id/items/:fid/attachments", async (c) => {
    const { caption = null, ...file } = await body(c, CreateBody);
    const { id, fid } = c.req.param();
    // Nothing to tell of before the file is there: `complete` is the entry in the audit log.
    c.set("audit", false);
    return c.json(await service().create(c.var.user, id, fid, { ...file, caption }), 201);
  });

  routes.put("/layers/:id/items/:fid/attachments/order", async (c) => {
    const { data, ids } = await body(c, OrderBody);
    const { id, fid } = c.req.param();
    const ordered = await service().setOrder(c.var.user, id, fid, data, ids);
    c.set("audit", { entityType: "feature", entityId: fid, action: "order_attachments" });
    return c.json({ attachments: ordered });
  });

  // For who manages the layer: the guard checks (D-171).
  routes.get("/layers/:id/attachments/summary", async (c) =>
    c.json(await service().summary(c.req.param("id"))),
  );

  routes.post("/layers/:id/attachments/:aid/complete", async (c) => {
    const { id, aid } = c.req.param();
    const { attachment, started } = await service().complete(c.var.user, id, aid);
    c.set("audit", started ? { action: "create" } : false);
    return c.json({ attachment });
  });

  routes.patch("/layers/:id/attachments/:aid", async (c) => {
    const { caption } = await body(c, CaptionBody);
    const { id, aid } = c.req.param();
    return c.json({ attachment: await service().setCaption(c.var.user, id, aid, caption) });
  });

  routes.delete("/layers/:id/attachments/:aid", async (c) => {
    const forGood = query(c, DeleteQuery).forGood === "true";
    const { id, aid } = c.req.param();
    const { filename } = await service().remove(c.var.user, id, aid, { forGood });
    c.set("audit", { title: filename, ...(forGood ? { details: { forGood } } : {}) });
    return c.body(null, 204);
  });

  routes.post("/layers/:id/attachments/:aid/restore", async (c) => {
    const { id, aid } = c.req.param();
    return c.json({ attachment: await service().restore(c.var.user, id, aid) });
  });

  routes.get("/layers/:id/attachments/:aid/original", async (c) => {
    const { id, aid } = c.req.param();
    return c.json({ url: await service().original(c.var.user, id, aid) });
  });

  return routes;
}

const noStore = async (c: Context, next: () => Promise<void>) => {
  await next();
  c.header("Cache-Control", "no-store");
};

// --- OpenAPI (D-109) -----------------------------------------------------------------

const signed = (of: string) =>
  z
    .string()
    .nullable()
    .meta({ description: `A signed address of ${of}; it works for a few minutes. Else null.` });

/** `AttachmentJson`; `/pub` has the same without what is for editors. */
const attachmentShape = {
  id: Uuid,
  kind: z.enum(schema.attachmentKind.enumValues).nullable().meta({
    description: "From the content; null until the file was looked at.",
  }),
  status: z.enum(schema.attachmentStatus.enumValues).meta({
    description:
      "pending: being sent; processing: being looked at; ready; failed: refused, `error` says why. Only who may edit the feature sees others than ready ones.",
  }),
  filename: z.string().nullable().meta({
    description: "Null for a photo, unless the caller may edit the feature.",
  }),
  caption: z.string().nullable(),
  size: z.number().int().meta({ description: "Bytes of the file as it came." }),
  width: z.number().int().nullable().meta({ description: "Of the photo as it came, upright." }),
  height: z.number().int().nullable(),
  small: signed("a photo, 400 pixels on the long side, as WebP without metadata"),
  large: signed("the same with 2000 pixels"),
  file: signed("a PDF, as a download"),
  error: z.string().nullable().meta({ description: "For who may edit the feature." }),
  createdAt: Timestamp,
};

export const PublicAttachmentSchema = named(
  "FeatureAttachment",
  "A photo or PDF on a feature (D-186).",
  z.strictObject(attachmentShape),
);

const AttachmentSchema = named(
  "Attachment",
  "A photo or PDF on a feature (D-186), as the caller sees it.",
  z.strictObject({
    ...attachmentShape,
    createdBy: Person.nullable().optional().meta({
      description: "For who may edit the feature; null once that person is deleted.",
    }),
    deletedAt: Timestamp.optional().meta({ description: "Of a deleted one, with `deleted=true`." }),
    deletedBy: Person.nullable().optional(),
  }),
);

const One = z.strictObject({ attachment: AttachmentSchema });
const Many = z.strictObject({ attachments: z.array(AttachmentSchema) });

const ITEM = { id: "The layer's id.", fid: "The feature id." };
const ONE = { id: "The layer's id.", aid: "The attachment's id." };

const invalidQuery: ErrorDoc = {
  status: 400,
  code: "invalid_query",
  when: "An unknown parameter, or no `data` where it is needed.",
};
const layerGone: ErrorDoc = {
  status: 404,
  code: "layer_not_found",
  when: "No such layer, or one the caller cannot read.",
};
const itemGone: ErrorDoc = {
  status: 404,
  code: "item_not_found",
  when: "No feature with this id, or one outside the caller's row rule.",
};
const attachmentGone: ErrorDoc = {
  status: 404,
  code: "attachment_not_found",
  when: "No such attachment of the layer's present data, one that is deleted, or one of a feature that is gone or outside the caller's row rule.",
};
const notYours: ErrorDoc[] = [
  {
    status: 403,
    code: "write_required",
    when: "The caller is a viewer, or none of their teams has `write` on the layer.",
  },
  {
    status: 403,
    code: "row_not_editable",
    when: "The caller reads the feature, but may not edit it (D-166).",
  },
];
const off: ErrorDoc[] = [
  layerGone,
  { status: 409, code: "attachments_off", when: "Attachments are turned off for the layer." },
  {
    status: 409,
    code: "not_editable",
    when: "The layer is not from an upload or has no feature id.",
  },
];
const changeErrors: ErrorDoc[] = [
  madeByRecipe,
  ...notYours,
  ...off,
  { status: 409, code: "replace_active", when: "The layer's data is being replaced." },
];
const replaced: ErrorDoc = {
  status: 409,
  code: "data_replaced",
  when: "`data` is not of the layer's present data: it was replaced since.",
};
const tooMany: ErrorDoc = {
  status: 409,
  code: "too_many_attachments",
  when: "The feature has as many as it may have (`KARTA_ATTACHMENTS_PER_FEATURE`, 20 by default). `limit` says how many.",
};

export const attachmentDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/attachments/settings",
    operationId: "getAttachmentSettings",
    tag: "Items",
    summary: "Get attachment limits",
    auth: "user",
    stability: "stable",
    responses: {
      200: {
        description: "The limits.",
        schema: z.strictObject({
          maxBytes: z.number().int().meta({
            description: "The most bytes a file can have (`KARTA_ATTACHMENT_MAX_BYTES`).",
          }),
          perFeature: z.number().int().meta({
            description: "How many a feature can have (`KARTA_ATTACHMENTS_PER_FEATURE`).",
          }),
          importMaxFiles: z.number().int().meta({
            description: "The most files a zip of them can have (D-190).",
          }),
        }),
      },
    },
  },
  {
    method: "get",
    path: "/layers/:id/items/:fid/attachments",
    operationId: "listAttachments",
    tag: "Items",
    summary: "List a feature's attachments",
    description:
      "The photos and PDFs of a feature, in order (D-186), for whoever reads it. Who may edit it also gets those still being processed and those refused. Empty where attachments are off, and when `data` is of data that was replaced.",
    auth: "user",
    stability: "stable",
    params: ITEM,
    query: ListQuery,
    responses: { 200: { description: "The attachments.", schema: Many } },
    errors: [
      invalidQuery,
      ...notYours.map((e) => ({ ...e, when: `With \`deleted=true\`: ${e.when}` })),
      layerGone,
      itemGone,
    ],
  },
  {
    method: "post",
    path: "/layers/:id/items/:fid/attachments",
    operationId: "createAttachment",
    tag: "Items",
    summary: "Add a photo or PDF",
    description: [
      "The first of three steps (D-186). Then `PUT` the file to `upload.url` with `upload.headers`, before `upload.expiresAt`, and call `…/complete`. It needs what editing the feature needs.",
      "",
      "A JPEG, PNG, WebP or PDF, at most `KARTA_ATTACHMENT_MAX_BYTES` (20 MB by default). The original of a photo, with the place it was taken, stays with those who may edit the feature; others get versions without metadata (D-187). A PDF is served as it is.",
    ].join("\n"),
    auth: "user",
    stability: "stable",
    params: ITEM,
    body: CreateBody,
    bodyExamples: {
      photo: {
        data: "3f1c9a5be27d4408",
        filename: "bridge.jpg",
        size: 2_400_000,
        contentType: "image/jpeg",
        caption: "The north side",
      },
    },
    responses: {
      201: {
        description: "The attachment, pending, and where to send the file.",
        schema: z.strictObject({
          attachment: AttachmentSchema,
          upload: z.strictObject({
            url: z.string(),
            headers: z.strictObject({ "Content-Type": z.string() }),
            expiresAt: Timestamp,
          }),
        }),
      },
    },
    errors: [
      { status: 400, code: "invalid_body", when: "The body's shape." },
      { status: 400, code: "empty_file", when: "`size` is 0." },
      ...changeErrors,
      itemGone,
      replaced,
      tooMany,
      storageLimitDoc("`size` is more than you may still store."),
      installationLimitDoc,
      { status: 413, code: "file_too_large", when: "`size` is over the limit." },
      { status: 415, code: "unsupported_format", when: "Another type of file." },
      {
        status: 415,
        code: "heic_not_supported",
        when: "A HEIC, HEIF or AVIF photo: save it as JPEG first.",
      },
    ],
  },
  {
    method: "put",
    path: "/layers/:id/items/:fid/attachments/order",
    operationId: "orderAttachments",
    tag: "Items",
    summary: "Order a feature's attachments",
    auth: "user",
    stability: "stable",
    params: ITEM,
    body: OrderBody,
    responses: { 200: { description: "The attachments in their new order.", schema: Many } },
    errors: [
      { status: 400, code: "invalid_body", when: "The body's shape." },
      ...changeErrors,
      itemGone,
      replaced,
      {
        status: 409,
        code: "attachments_changed",
        when: "`ids` doesn't name each of them once: one was added or deleted since.",
      },
    ],
  },
  {
    method: "get",
    path: "/layers/:id/attachments/summary",
    operationId: "getAttachmentSummary",
    tag: "Layers",
    summary: "Count a layer's attachments",
    description:
      "How many a replace of the layer's data would remove, and their size. Counted too while attachments are turned off.",
    auth: "manage",
    stability: "stable",
    params: { id: "The layer's id." },
    responses: {
      200: {
        description: "The number and the bytes, those of a photo's versions included.",
        schema: z.strictObject({ count: z.number().int(), bytes: z.number().int() }),
      },
    },
    errors: [layerGone],
  },
  {
    method: "post",
    path: "/layers/:id/attachments/:aid/complete",
    operationId: "completeAttachment",
    tag: "Items",
    summary: "Complete an attachment",
    description:
      "Checks that the file has arrived with the size that was said, and starts the job that looks at it. `status` is then `processing`, and `ready` or `failed` once it is done. Asking twice is harmless.",
    auth: "user",
    stability: "stable",
    params: ONE,
    responses: { 200: { description: "The attachment.", schema: One } },
    errors: [
      ...changeErrors,
      attachmentGone,
      {
        ...tooMany,
        when: `The file came after \`expiresAt\`, and others took its place. ${tooMany.when}`,
      },
      storageLimitDoc(STILL_OVER),
      installationLimitDoc,
      { status: 409, code: "upload_incomplete", when: "Storage doesn't have the file yet." },
      {
        status: 409,
        code: "size_differs",
        when: "The file has another size than was said; the attachment was removed.",
      },
      {
        status: 413,
        code: "file_too_large",
        when: "The file is over the limit; the attachment was removed.",
      },
    ],
  },
  {
    method: "patch",
    path: "/layers/:id/attachments/:aid",
    operationId: "updateAttachment",
    tag: "Items",
    summary: "Change an attachment's caption",
    auth: "user",
    stability: "stable",
    params: ONE,
    body: CaptionBody,
    responses: { 200: { description: "The attachment.", schema: One } },
    errors: [
      { status: 400, code: "invalid_body", when: "The body's shape, or a caption too long." },
      ...changeErrors,
      attachmentGone,
    ],
  },
  {
    method: "delete",
    path: "/layers/:id/attachments/:aid",
    operationId: "deleteAttachment",
    tag: "Items",
    summary: "Delete an attachment",
    description:
      "Hides it at once and keeps the file for 30 days, in which it can be restored. With `forGood=true` it is gone, with its files; should storage be away, the clean-up deletes them later.",
    auth: "user",
    stability: "stable",
    params: ONE,
    query: DeleteQuery,
    responses: { 204: { description: "Deleted." } },
    errors: [invalidQuery, ...changeErrors, attachmentGone],
  },
  {
    method: "post",
    path: "/layers/:id/attachments/:aid/restore",
    operationId: "restoreAttachment",
    tag: "Items",
    summary: "Restore a deleted attachment",
    description: "One that isn't deleted stays as it is.",
    auth: "user",
    stability: "stable",
    params: ONE,
    responses: { 200: { description: "The attachment.", schema: One } },
    errors: [...changeErrors, attachmentGone, tooMany],
  },
  {
    method: "get",
    path: "/layers/:id/attachments/:aid/original",
    operationId: "getAttachmentOriginal",
    tag: "Items",
    summary: "Get an attachment's original file",
    description:
      "A signed address of the file as it came, as a download, for who may edit the feature. A photo's may hold the place it was taken (D-187).",
    auth: "user",
    stability: "stable",
    params: ONE,
    responses: {
      200: { description: "The address.", schema: z.strictObject({ url: z.string() }) },
    },
    errors: [...notYours, ...off, attachmentGone],
  },
];
