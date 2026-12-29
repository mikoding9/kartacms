/** How many photos and files a layer's features have (D-186), for whoever manages the layer. */
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import type { Layer } from "../api/types.ts";

/** GET /api/layers/:id/attachments/summary: those that are deleted don't count. */
export interface AttachmentSummary {
  count: number;
  /** Those of a photo's versions included. */
  bytes: number;
}

export const attachmentSummaryKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/attachments/summary`;

/**
 * Whether the layer's features can have photos and files: from an upload, with a feature
 * id. Never a registered table's, also when its features can be changed (D-192), nor one's
 * that is made from other layers: each run would lose them (D-253).
 */
export const canHaveAttachments = (layer: Layer) =>
  layer.kind === "vector" &&
  layer.sourceType === "upload" &&
  !layer.hasRecipe &&
  !!layer.effectiveFeatureId;

/** Who sees the photos and files of a layer that doesn't keep them private. */
export const layerAudience = (layer: Pick<Layer, "visibility">) =>
  layer.visibility === "public"
    ? "Anyone can see them, without signing in, because the layer is public."
    : "Whoever sees the layer sees them, also through a shared map or a map's key.";

export const useAttachmentSummary = (layerId: string | null) =>
  useSWR<AttachmentSummary, ApiError>(layerId === null ? null : attachmentSummaryKey(layerId));
