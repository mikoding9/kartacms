import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { FontService } from "../assets/fonts.js";
import { MAX_FONT_BYTES } from "../assets/fonts.js";
import { type IconFile, MAX_ICONS_PER_REQUEST, type SpriteSetService } from "../assets/sprites.js";
import { MAX_SVG_BYTES } from "../assets/svg.js";
import type { AuthEnv } from "../auth/guard.js";
import { APP_NAME } from "../brand.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import type { JobJson } from "../jobs/service.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { type NamePeople, nameOwn } from "../users/names.js";
import { JobSchema } from "./jobs.js";
import { fontAnswer, imageResponse } from "./thumbnails.js";

const NameBody = z.strictObject({ name: z.string().trim().min(1).max(100) });
const Sdf = z.boolean().meta({
  description:
    "Build the icons recolourable, as signed distance fields: one shape each, coloured by `icon-color`. False keeps the SVGs' own colours.",
});
const NewSetBody = z.strictObject({
  name: NameBody.shape.name,
  sdf: Sdf.default(true),
});
const SetChangesBody = z
  .strictObject({ name: NameBody.shape.name.optional(), sdf: Sdf.optional() })
  .refine((b) => b.name !== undefined || b.sdf !== undefined, "Give a name, sdf, or both.");
const IconNameBody = z.strictObject({ name: z.string().trim().min(1).max(64) });

const invalidBody = (error: z.ZodError) => errorJson("invalid_body", z.prettifyError(error));

/** Multipart overhead allowed on top of the files themselves. */
const FORM_OVERHEAD = 64 * 1024;

/** The `file` fields of a multipart form, read into memory (they are small). */
async function formFiles(
  c: Context,
): Promise<{ files: IconFile[]; fields: Record<string, string[]> }> {
  const type = c.req.header("Content-Type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) {
    throw new ApiError(400, "invalid_body", "Send the files as multipart/form-data.");
  }
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    throw new ApiError(400, "invalid_body", "The multipart body could not be read.");
  }
  const files: IconFile[] = [];
  const fields: Record<string, string[]> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      fields[key] = [...(fields[key] ?? []), value];
    } else if (key === "file") {
      files.push({ filename: value.name, bytes: new Uint8Array(await value.arrayBuffer()) });
    }
  }
  return { files, fields };
}

/**
 * Sprite sets, icons and fonts (D-063, D-064), under /api. Reads need a
 * signed-in user; changes need an admin (the /api guards).
 */
export function assetRoutes(
  sprites: SpriteSetService,
  fonts: FontService,
  people: NamePeople = nameOwn,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  /** The answer, with the names of who started its jobs. */
  const withNames = async <T>(
    c: Context<AuthEnv>,
    answer: T,
    jobs: (JobJson | null)[],
  ): Promise<T> => {
    await people(
      c.var.user,
      jobs.map((job) => job?.createdBy),
    );
    return answer;
  };
  routes.onError(apiErrorResponse);

  // ---------------------------------------------------------------- sprite sets

  routes.get("/sprite-sets", async (c) => {
    const spriteSets = await sprites.list();
    return c.json(
      await withNames(
        c,
        { spriteSets },
        spriteSets.map((set) => set.job),
      ),
    );
  });

  routes.post("/sprite-sets", async (c) => {
    const body = NewSetBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({ spriteSet: await sprites.create(body.data.name, body.data.sdf) }, 201);
  });

  routes.patch("/sprite-sets/:id", async (c) => {
    const body = SetChangesBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const spriteSet = await sprites.update(c.req.param("id"), body.data, c.var.user.id);
    return c.json(await withNames(c, { spriteSet }, [spriteSet.job]));
  });

  routes.delete("/sprite-sets/:id", async (c) => {
    await sprites.remove(c.req.param("id"));
    return c.body(null, 204);
  });

  routes.post(
    "/sprite-sets/:id/icons",
    bodyLimit({
      maxSize: MAX_ICONS_PER_REQUEST * (MAX_SVG_BYTES + 1024) + FORM_OVERHEAD,
      onError: (c) =>
        c.json(
          {
            error: "file_too_large",
            message: `Send at most ${MAX_ICONS_PER_REQUEST} icons of ${MAX_SVG_BYTES / 1024} KB each.`,
          },
          413,
        ),
    }),
    async (c) => {
      const { files, fields } = await formFiles(c);
      const names = fields.name ?? [];
      if (names.length > 1) {
        throw new ApiError(400, "invalid_body", 'Give at most one "name".');
      }
      const result = await sprites.addIcons(
        c.req.param("id"),
        files,
        names[0]?.trim() || undefined,
        c.var.user.id,
      );
      return c.json(await withNames(c, result, [result.job]), 201);
    },
  );

  // The file as uploaded, for signed-in users only: SVG can carry script (D-063).
  // Uploads are checked for it; the headers stop it should one ever get through.
  routes.get("/sprite-sets/:id/icons/:iconId/svg", async (c) => {
    const file = await sprites.iconSvg(c.req.param("id"), c.req.param("iconId"));
    return c.body(file.body, 200, {
      "Content-Type": "image/svg+xml",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
      "X-Content-Type-Options": "nosniff",
      // An icon's file never changes: a new upload is a new icon.
      "Cache-Control": "private, max-age=31536000, immutable",
    });
  });

  routes.patch("/sprite-sets/:id/icons/:iconId", async (c) => {
    const body = IconNameBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const result = await sprites.renameIcon(
      c.req.param("id"),
      c.req.param("iconId"),
      body.data.name,
      c.var.user.id,
    );
    return c.json(await withNames(c, result, [result.job]));
  });

  routes.delete("/sprite-sets/:id/icons/:iconId", async (c) => {
    const { id, iconId } = c.req.param();
    const result = await sprites.removeIcon(id, iconId, c.var.user.id);
    return c.json(await withNames(c, result, [result.job]));
  });

  // ---------------------------------------------------------------- fonts

  routes.get("/fonts", async (c) => {
    const list = await fonts.list();
    return c.json(
      await withNames(
        c,
        { fonts: list },
        list.map((font) => font.job),
      ),
    );
  });

  routes.post(
    "/fonts",
    bodyLimit({
      maxSize: MAX_FONT_BYTES + FORM_OVERHEAD,
      onError: (c) =>
        c.json(
          {
            error: "file_too_large",
            message: `The font is larger than ${MAX_FONT_BYTES / 1024 / 1024} MB.`,
          },
          413,
        ),
    }),
    async (c) => {
      const { files } = await formFiles(c);
      const [file, ...rest] = files;
      if (!file || rest.length > 0) {
        throw new ApiError(400, "invalid_body", 'Send exactly one font in a "file" field.');
      }
      const added = await fonts.upload(file, c.var.user.id);
      return c.json(await withNames(c, added, [added.job, added.font.job]), 201);
    },
  );

  // For the texts of a map's page in the editor and the preview (D-204).
  routes.get("/fonts/:id/file", async (c) => imageResponse(await fonts.file(c.req.param("id"))));

  routes.delete("/fonts/:id", async (c) => {
    await fonts.remove(c.req.param("id"));
    return c.body(null, 204);
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** An icon of a sprite set (`IconJson`). */
const SpriteIconSchema = named(
  "SpriteIcon",
  "An icon of a sprite set. Its name is the image name in styles, after the set's prefix.",
  z.strictObject({ id: Uuid, name: z.string(), createdAt: Timestamp }),
);

/** A sprite set (`SpriteSetJson`). */
export const SpriteSetSchema = named(
  "SpriteSet",
  "A set of SVG icons, built into one sprite sheet. Styles name its icons as `karta-<slug>:<icon>`.",
  z.strictObject({
    id: Uuid,
    name: z.string(),
    slug: z.string().meta({ description: "Fixed at creation: styles refer to it." }),
    revision: z.number().int().meta({ description: "Bumped by each build." }),
    sdf: Sdf,
    built: z.boolean(),
    spriteUrl: z.string().nullable().meta({
      description: "The /pub URL of the current build, without extension; null until built.",
    }),
    icons: z.array(SpriteIconSchema),
    job: JobSchema.nullable().meta({ description: "The set's latest build job." }),
  }),
);

/** A font (`FontJson`). */
export const FontSchema = named(
  "Font",
  `A font styles can name in \`text-font\`: bundled with ${APP_NAME}, or uploaded.`,
  z.strictObject({
    id: Uuid.nullable().meta({ description: "Null for a bundled font." }),
    name: z.string().nullable().meta({
      description: "The font-stack name, read from the file; null until the build has run.",
    }),
    builtIn: z.boolean(),
    status: z.enum(["ready", "pending", "failed"]),
    error: z.string().nullable(),
    filename: z.string().nullable(),
    job: JobSchema.nullable().meta({ description: "The font's latest glyph build job." }),
  }),
);

const OneSpriteSet = z.strictObject({ spriteSet: SpriteSetSchema });

const setNotFound: ErrorDoc = {
  status: 404,
  code: "sprite_set_not_found",
  when: "No such sprite set.",
};
const setNameTaken: ErrorDoc = {
  status: 409,
  code: "sprite_set_name_taken",
  when: "Another sprite set has this name.",
};
const iconNotFound: ErrorDoc = {
  status: 404,
  code: "icon_not_found",
  when: "No such icon in this set.",
};
const iconNameTaken: ErrorDoc = {
  status: 409,
  code: "icon_name_taken",
  when: "The set already has an icon of this name.",
};
const multipart = (description: string) => ({ contentType: "multipart/form-data", description });

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const assetDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/sprite-sets",
    operationId: "listSpriteSets",
    tag: "Sprites and fonts",
    summary: "List sprite sets",
    auth: "user",
    stability: "stable",
    responses: {
      200: {
        description: "The sprite sets by name, with their icons.",
        schema: z.strictObject({ spriteSets: z.array(SpriteSetSchema) }),
      },
    },
  },
  {
    method: "post",
    path: "/sprite-sets",
    operationId: "createSpriteSet",
    tag: "Sprites and fonts",
    summary: "Make a sprite set",
    description: "An empty set; its slug comes from the name. Add icons to build it.",
    auth: "admin",
    stability: "stable",
    body: NewSetBody,
    responses: { 201: { description: "The set.", schema: OneSpriteSet } },
    errors: [setNameTaken],
  },
  {
    method: "patch",
    path: "/sprite-sets/:id",
    operationId: "updateSpriteSet",
    tag: "Sprites and fonts",
    summary: "Change a sprite set",
    description:
      "Its name, or whether its icons are recolourable. The slug stays, so styles keep working. Changing `sdf` starts a `sprite_build` job when the set has icons.",
    auth: "admin",
    stability: "stable",
    params: { id: "The set's id." },
    body: SetChangesBody,
    responses: { 200: { description: "The set.", schema: OneSpriteSet } },
    errors: [setNotFound, setNameTaken],
  },
  {
    method: "delete",
    path: "/sprite-sets/:id",
    operationId: "deleteSpriteSet",
    tag: "Sprites and fonts",
    summary: "Delete a sprite set",
    description: "Deletes the set and its icons. Styles that name them lose those icons.",
    auth: "admin",
    stability: "stable",
    params: { id: "The set's id." },
    responses: { 204: { description: "Deleted." } },
    errors: [
      setNotFound,
      { status: 409, code: "sprite_set_is_default", when: "The Default set cannot be deleted." },
    ],
  },
  {
    method: "post",
    path: "/sprite-sets/:id/icons",
    operationId: "addSpriteIcons",
    tag: "Sprites and fonts",
    summary: "Add icons to a sprite set",
    description:
      "Each SVG is checked (well-formed, no scripts, no external references) and stored; then a `sprite_build` job rebuilds the set's sheets. Icon names come from the file names, or from `name` for a single file. Nothing is stored unless every file passes.",
    auth: "admin",
    stability: "stable",
    params: { id: "The set's id." },
    rawBody: multipart(
      "One or more `file` fields with SVG files (at most 100, 256 KB each), and optionally one `name` field when there is a single file: 1 to 64 of a-z, 0-9, `_` and `-`.",
    ),
    responses: {
      201: {
        description: "The new icons and the build job.",
        schema: z.strictObject({ icons: z.array(SpriteIconSchema), job: JobSchema }),
      },
    },
    errors: [
      {
        status: 400,
        code: "invalid_body",
        when: "Not multipart, no files, too many, a `name` with several files, or no valid icon name.",
      },
      setNotFound,
      iconNameTaken,
      {
        status: 413,
        code: "file_too_large",
        when: `An icon is over ${MAX_SVG_BYTES / 1024} KB, or the request holds too many; \`message\` says the limit.`,
      },
      {
        status: 422,
        code: "invalid_svg",
        when: `A file is not an .svg, or not an SVG ${APP_NAME} accepts; \`message\` says why.`,
      },
    ],
  },
  {
    method: "get",
    path: "/sprite-sets/:id/icons/:iconId/svg",
    operationId: "getSpriteIconSvg",
    tag: "Sprites and fonts",
    summary: "Get an icon's SVG",
    description:
      "The file as uploaded, for previews. Maps use the built sheets under `/pub`, never this.",
    auth: "user",
    stability: "stable",
    params: { id: "The set's id.", iconId: "The icon's id." },
    responses: { 200: { description: "The SVG.", contentType: "image/svg+xml" } },
    errors: [setNotFound, iconNotFound],
  },
  {
    method: "patch",
    path: "/sprite-sets/:id/icons/:iconId",
    operationId: "renameSpriteIcon",
    tag: "Sprites and fonts",
    summary: "Rename an icon",
    description: "Starts a `sprite_build` job. Styles that use the old name lose the icon.",
    auth: "admin",
    stability: "stable",
    params: { id: "The set's id.", iconId: "The icon's id." },
    body: IconNameBody,
    responses: {
      200: {
        description: "The icon and the build job.",
        schema: z.strictObject({ icon: SpriteIconSchema, job: JobSchema }),
      },
    },
    errors: [
      {
        status: 400,
        code: "invalid_body",
        when: "The name is not 1 to 64 of a-z, 0-9, `_` and `-`.",
      },
      setNotFound,
      iconNotFound,
      iconNameTaken,
    ],
  },
  {
    method: "delete",
    path: "/sprite-sets/:id/icons/:iconId",
    operationId: "deleteSpriteIcon",
    tag: "Sprites and fonts",
    summary: "Delete an icon",
    description: "Starts a `sprite_build` job that rebuilds the sheets without it.",
    auth: "admin",
    stability: "stable",
    params: { id: "The set's id.", iconId: "The icon's id." },
    responses: {
      200: { description: "The build job.", schema: z.strictObject({ job: JobSchema }) },
    },
    errors: [setNotFound, iconNotFound],
  },
  {
    method: "get",
    path: "/fonts",
    operationId: "listFonts",
    tag: "Sprites and fonts",
    summary: "List fonts",
    auth: "user",
    stability: "stable",
    responses: {
      200: {
        description: "The bundled fonts, then the uploaded ones, oldest first.",
        schema: z.strictObject({ fonts: z.array(FontSchema) }),
      },
    },
  },
  {
    method: "get",
    path: "/fonts/:id/file",
    operationId: "getFontFile",
    tag: "Sprites and fonts",
    summary: "An uploaded font's file",
    description:
      "The TrueType or OpenType file, for the map editor. Visitors get the fonts a map's page uses from `/pub/maps/{slug}/fonts/{id}`.",
    auth: "user",
    stability: "stable",
    params: { id: "The font's id." },
    responses: fontAnswer,
    errors: [
      { status: 404, code: "font_not_found", when: "No such uploaded font, or it isn't ready." },
    ],
  },
  {
    method: "post",
    path: "/fonts",
    operationId: "uploadFont",
    tag: "Sprites and fonts",
    summary: "Upload a font",
    description:
      "Stores a TrueType or OpenType file and starts a `glyph_build` job, which reads the font's name and builds its glyphs. The font is usable once its status is `ready`.",
    auth: "admin",
    stability: "stable",
    rawBody: multipart("Exactly one `file` field: a .ttf or .otf file of at most 20 MB."),
    responses: {
      201: {
        description: "The font (pending) and its build job.",
        schema: z.strictObject({ font: FontSchema, job: JobSchema }),
      },
    },
    errors: [
      { status: 400, code: "invalid_body", when: "Not multipart, or not exactly one file." },
      {
        status: 413,
        code: "file_too_large",
        when: `The file is over ${MAX_FONT_BYTES / 1024 / 1024} MB.`,
      },
      {
        status: 415,
        code: "unsupported_font",
        when: "Not a .ttf or .otf file, or not a TrueType or OpenType font.",
      },
    ],
  },
  {
    method: "delete",
    path: "/fonts/:id",
    operationId: "deleteFont",
    tag: "Sprites and fonts",
    summary: "Delete an uploaded font",
    description:
      "Bundled fonts cannot be deleted. Styles that name the font fall back to the next font of their stack.",
    auth: "admin",
    stability: "stable",
    params: { id: "The font's id." },
    responses: { 204: { description: "Deleted." } },
    errors: [{ status: 404, code: "font_not_found", when: "No uploaded font with this id." }],
  },
];
