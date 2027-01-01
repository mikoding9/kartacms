/** The errors about maps that more than one file here gives, or that are long to say. */
import { pgError } from "../db/errors.js";
import { ApiError, notThere } from "../errors.js";

export const mapNotFound = (id: string) => notThere("map", id);

export const adminRequired = () =>
  new ApiError(403, "admin_required", "Only its owner or an admin can change this map.");

export const keyedMap = () =>
  new ApiError(
    403,
    "admin_required",
    "An admin made a key for this map, so only admins can change it. Ask one, or work on a copy.",
  );

export const adminShared = () =>
  new ApiError(
    403,
    "admin_required",
    "An admin shared this map with a team, so only admins can change it. Ask one, or work on a copy.",
  );

export const versionNotFound = (id: string) =>
  new ApiError(404, "version_not_found", `This map has no version with id ${id}.`);

/** Whoever restores may open these, so they read them and may know their titles. */
export const layersWouldOpen = (layers: { id: string; title: string }[]) =>
  new ApiError(
    409,
    "layers_would_open",
    `This version has ${layers.length === 1 ? "a private layer" : `${layers.length} private layers`} that the map doesn't show to others now; restoring it opens ${layers.length === 1 ? "it" : "them"}. Name ${layers.length === 1 ? "it" : "them"} in openLayers to go ahead.`,
    { layers },
  );

export const versionUnreadable = () =>
  new ApiError(
    422,
    "version_unreadable",
    "This version was saved by an older Karta and can't be read any more.",
  );

export const slugTaken = (slug: string) =>
  new ApiError(
    409,
    "map_slug_taken",
    `Another map already uses the slug “${slug}”. Choose another.`,
  );

/** Foreign key violations, from a write racing a delete, as the API's codes. */
export function foreignKeyError(e: unknown): never {
  const err = pgError(e);
  if (err?.code === "23503") {
    if (err.constraint === "map_layers_layer_id_layers_id_fk") {
      throw new ApiError(
        422,
        "layer_not_found",
        "A layer of this map was deleted. Reload the page, then save again.",
      );
    }
    if (err.constraint === "map_layers_style_id_styles_id_fk") {
      throw new ApiError(
        422,
        "style_not_found",
        "A style this map uses was deleted. Reload the page and choose another.",
      );
    }
    if (err.constraint === "maps_basemap_id_basemaps_id_fk") {
      throw new ApiError(
        422,
        "basemap_not_found",
        "This basemap was deleted. Reload the page and choose another.",
      );
    }
  }
  if (err?.code === "23505" && err.constraint === "maps_slug_key") {
    throw new ApiError(
      409,
      "map_slug_taken",
      "Another map already uses this slug. Choose another.",
    );
  }
  throw e;
}
