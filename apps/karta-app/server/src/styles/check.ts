/**
 * Whether a layer can be drawn with a style: one stored for the layer (D-062), or
 * one that a map has for itself (D-205).
 */
import { asc, eq, isNotNull } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import type { Layer } from "../registry/layers.js";
import { RemoteOptions } from "../remote/options.js";
import { glyphsUrl, spriteId, spriteUrl } from "./assets.js";
import { invalidStyleMessage, validateLayerStyle } from "./validate.js";

/** A vector remote layer's source layers (D-091); undefined for other layers. */
export async function sourceLayersOf(tx: DbOrTx, layer: Layer): Promise<string[] | undefined> {
  if (layer.sourceType !== "remote" || layer.kind !== "vector") return undefined;
  const [row] = await tx
    .select({ options: schema.remoteSources.options })
    .from(schema.remoteSources)
    .where(eq(schema.remoteSources.layerId, layer.id));
  const options = RemoteOptions.safeParse(row?.options ?? {});
  return options.success ? (options.data.sourceLayers ?? []) : [];
}

/** An uploaded raster's current build: how its tiles hold pixels (D-103). */
export async function rasterBuildOf(
  tx: DbOrTx,
  layer: Layer,
): Promise<
  { tileEncoding: "image" | "dem" | null; encoding: { offset: number } | null } | undefined
> {
  if (layer.kind !== "raster" || layer.sourceType === "remote" || !layer.currentBuildId) {
    return undefined;
  }
  const [build] = await tx
    .select({ tileEncoding: schema.builds.tileEncoding, encoding: schema.builds.encoding })
    .from(schema.builds)
    .where(eq(schema.builds.id, layer.currentBuildId));
  return build;
}

/** Validates a spec against the style the layer would be assembled into. */
export async function checkSpec(
  tx: DbOrTx,
  pubBaseUrl: string,
  layer: Layer,
  spec: unknown,
): Promise<unknown> {
  const sets = await tx
    .select({ slug: schema.spriteSets.slug, revision: schema.spriteSets.revision })
    .from(schema.spriteSets)
    .where(isNotNull(schema.spriteSets.storagePrefix))
    .orderBy(asc(schema.spriteSets.slug));
  const result = validateLayerStyle(spec, {
    slug: layer.slug,
    kind: layer.kind,
    tileEncoding: (await rasterBuildOf(tx, layer))?.tileEncoding,
    sourceLayers: await sourceLayersOf(tx, layer),
    sprites: sets.map((s) => ({ id: spriteId(s.slug), url: spriteUrl(pubBaseUrl, s) })),
    glyphs: glyphsUrl(pubBaseUrl),
  });
  if (!result.ok) throw new ApiError(422, "invalid_style", invalidStyleMessage(result.problems));
  return spec;
}
