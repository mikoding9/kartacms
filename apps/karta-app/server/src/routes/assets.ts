import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { FontService } from "../assets/fonts.js";
import { MAX_FONT_BYTES } from "../assets/fonts.js";
import { type IconFile, MAX_ICONS_PER_REQUEST, type SpriteSetService } from "../assets/sprites.js";
import { MAX_SVG_BYTES } from "../assets/svg.js";
import type { AuthEnv } from "../auth/guard.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";

const NameBody = z.strictObject({ name: z.string().trim().min(1).max(100) });
const IconNameBody = z.strictObject({ name: z.string().trim().min(1).max(64) });

const invalidBody = (error: z.ZodError) => ({
  error: "invalid_body",
  message: z.prettifyError(error),
});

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
export function assetRoutes(sprites: SpriteSetService, fonts: FontService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  // ---------------------------------------------------------------- sprite sets

  routes.get("/sprite-sets", async (c) => c.json({ spriteSets: await sprites.list() }));

  routes.post("/sprite-sets", async (c) => {
    const body = NameBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({ spriteSet: await sprites.create(body.data.name) }, 201);
  });

  routes.patch("/sprite-sets/:id", async (c) => {
    const body = NameBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({ spriteSet: await sprites.rename(c.req.param("id"), body.data.name) });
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
            error: "icon_too_large",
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
      return c.json(result, 201);
    },
  );

  routes.patch("/sprite-sets/:id/icons/:iconId", async (c) => {
    const body = IconNameBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json(
      await sprites.renameIcon(
        c.req.param("id"),
        c.req.param("iconId"),
        body.data.name,
        c.var.user.id,
      ),
    );
  });

  routes.delete("/sprite-sets/:id/icons/:iconId", async (c) =>
    c.json(await sprites.removeIcon(c.req.param("id"), c.req.param("iconId"), c.var.user.id)),
  );

  // ---------------------------------------------------------------- fonts

  routes.get("/fonts", async (c) => c.json({ fonts: await fonts.list() }));

  routes.post(
    "/fonts",
    bodyLimit({
      maxSize: MAX_FONT_BYTES + FORM_OVERHEAD,
      onError: (c) =>
        c.json(
          {
            error: "font_too_large",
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
      return c.json(await fonts.upload(file, c.var.user.id), 201);
    },
  );

  routes.delete("/fonts/:id", async (c) => {
    await fonts.remove(c.req.param("id"));
    return c.body(null, 204);
  });

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const assetDocs: RouteDoc[] = [];
