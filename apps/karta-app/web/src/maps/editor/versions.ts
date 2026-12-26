/** A map's earlier versions (D-217, D-228): their addresses and what is said of them. */
import { formatDateTime } from "../../activity/shared.tsx";
import { ApiError } from "../../api/client.ts";
import type { MapVersion, MapVersionLeftOut, NamedLayer } from "../../api/types.ts";
import { APP_NAME } from "../../brand/name.ts";
import { mapMessage } from "../messages.ts";

export const MAX_VERSION_NAME = 100;

export const versionsUrl = (mapId: string, cursor?: string) =>
  `/api/maps/${encodeURIComponent(mapId)}/versions${
    cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`
  }`;

export const versionUrl = (mapId: string, versionId: string) =>
  `${versionsUrl(mapId)}/${encodeURIComponent(versionId)}`;

/** When a version was saved, as other times in the panel; `exact` adds the seconds. */
export function versionTime(iso: string, exact = false): string {
  const date = new Date(iso);
  if (!exact || Number.isNaN(date.getTime())) return formatDateTime(iso);
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

/** The versions that share their minute with another of the list: only seconds tell them apart. */
export function sameMinute(versions: Pick<MapVersion, "id" | "createdAt">[]): Set<string> {
  const byMinute = new Map<string, string[]>();
  for (const { id, createdAt } of versions) {
    const minute = versionTime(createdAt);
    byMinute.set(minute, [...(byMinute.get(minute) ?? []), id]);
  }
  return new Set([...byMinute.values()].filter((ids) => ids.length > 1).flat());
}

/** “Before the move”, or: the version of 3 Dec 2026, 10:00. With `exact`, to the second. */
export const versionLabel = (
  { name, createdAt }: Pick<MapVersion, "name" | "createdAt">,
  exact = false,
) => (name ? `“${name}”` : `the version of ${versionTime(createdAt, exact)}`);

/**
 * What a restore could not bring back, one sentence each. The server gives only
 * counts: gone and not allowed must look the same (D-113). It may be the map's
 * owner who can't read a layer, so nothing here says that it is the reader.
 */
export function leftOutLines({ layers, styles, basemap }: MapVersionLeftOut): string[] {
  return [
    ...(layers === 1
      ? ["1 layer was left out: it was deleted, or it can't be on this map now."]
      : layers > 1
        ? [`${layers} layers were left out: they were deleted, or they can't be on this map now.`]
        : []),
    ...(styles === 1
      ? ["1 layer has its default style: the style it had can't be used any more."]
      : styles > 1
        ? [`${styles} layers have their default style: the styles they had can't be used any more.`]
        : []),
    ...(basemap ? ["The map has the default basemap: the one it had was deleted."] : []),
  ];
}

/** The private layers a restore would show to visitors, when the server asks first; else null. */
export function layersToOpen(error: unknown): NamedLayer[] | null {
  if (!(error instanceof ApiError) || error.code !== "layers_would_open") return null;
  const { layers } = error.details;
  return Array.isArray(layers) && layers.length > 0 ? (layers as NamedLayer[]) : null;
}

const MESSAGES: Record<string, string> = {
  version_not_found: "This version isn't kept any more.",
  version_current:
    "This version is the map as it is now, so it can't be deleted. Change the map and save it first.",
  version_unreadable: `This version of ${APP_NAME} can't read the design of its page, so it can't be restored. The map stays as it is.`,
  map_not_editable: "You can't change this map any more.",
  map_not_found: "The map was deleted, or you can't open it any more.",
};

export const versionMessage = (error: unknown): string =>
  (error instanceof ApiError && MESSAGES[error.code]) || mapMessage(error);
