/**
 * The rule for a large live layer. A live layer's tiles are read from the table
 * on each request, and seen whole (far out) a tile holds a large part of the
 * layer: measured, 200,000 polygons of 63 MB gave tiles of 1.4 MB in 2.2 s, and
 * 2.5 million polygons of 790 MB ran into the 15 s limit, so the map stayed empty.
 * Published, the same layer answered in 0.13 s (docs/speed.md). The panel says so
 * where the layer is looked at, and offers to publish it.
 */
import type { Layer } from "../api/types.ts";

/**
 * From this size of its table a live layer gets the hint: 32 MB, about 100,000 of
 * the measured polygons, where a tile of the whole layer takes about a second.
 * Bytes and not features, because a tile's cost follows what it reads: points are
 * far smaller than polygons, so a layer of points gets the hint only at several
 * times as many features.
 */
export const LARGE_LAYER_BYTES = 32 * 1024 * 1024;

export const buildsKey = (layerId: string) => `/api/layers/${layerId}/builds`;

/** What the rule reads of a layer; all of it may be missing (an older server, the map's own copy). */
export type LargeLayerFacts = {
  [K in "kind" | "sourceType" | "mode" | "canManage" | "dataSize" | "hasRowRules"]?:
    | Layer[K]
    | undefined;
};

/** A vector layer of a table or an upload, read live, whose table is large. */
export function isLargeLive(layer: LargeLayerFacts): boolean {
  return (
    layer.kind === "vector" &&
    (layer.sourceType === "postgis_table" || layer.sourceType === "upload") &&
    layer.mode === "live" &&
    (layer.dataSize?.bytes ?? 0) >= LARGE_LAYER_BYTES
  );
}

/** 2,527,807 → "2.5 million", 200,704 → "200,000": the count is an estimate, so two digits. */
export function roughCount(count: number): string {
  if (count >= 999_500) {
    const millions = Math.round(count / 100_000) / 10;
    return `${millions >= 10 ? Math.round(millions).toLocaleString("en") : millions} million`;
  }
  const digits = Math.max(String(Math.round(count)).length - 2, 0);
  return (Math.round(count / 10 ** digits) * 10 ** digits).toLocaleString("en");
}

/**
 * What the person can do about it:
 * - `publish`: start the build here;
 * - `review`: the layer has row rules, which publishing removes (D-055): only the
 *   Publishing tab's own steps, which ask about each team, may do that;
 * - `none`: someone else has to.
 */
export type LargeLayerAction = "publish" | "review" | "none";

export interface LargeLayerHintText {
  text: string;
  action: LargeLayerAction;
}

const WHY = "Read live, it is slow or empty when seen whole.";

/**
 * The hint for this layer and this person, or null when there is none to give.
 * `subject` names the layer where several are shown. `whoIsSaid`: the page already
 * says who can change the layer, so the hint does not say it a second time.
 */
export function largeLayerHint(
  layer: LargeLayerFacts,
  canAdminister: boolean,
  subject = "This layer",
  whoIsSaid = false,
): LargeLayerHintText | null {
  if (!isLargeLive(layer)) return null;
  const features = layer.dataSize?.features ?? 0;
  const size =
    features >= 1000
      ? `${subject} has about ${roughCount(features)} features.`
      : `${subject} is large.`;
  const start = `${size} ${WHY}`;
  if (!layer.canManage) {
    const how = `${start} Publishing makes it fast.`;
    return {
      text: whoIsSaid
        ? how
        : `${how} Only admins and the publishers of a team that manages this layer can publish it.`,
      action: "none",
    };
  }
  if (layer.hasRowRules) {
    return canAdminister
      ? {
          text: `${start} Publishing makes it fast, but removes its row rules.`,
          action: "review",
        }
      : {
          text: `${start} Publishing makes it fast, but removes its row rules, and only an admin can do that. Ask an admin.`,
          action: "none",
        };
  }
  return { text: `${start} Publish it to make it fast.`, action: "publish" };
}

/** While the build runs. */
export const beingPublishedText = (subject = "This layer") =>
  `${subject} is being published. Until that is done it is read live, and is slow or empty when seen whole.`;
