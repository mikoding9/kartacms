/** The routes of an import (D-190), and how the panel follows one. */
import type { ScopedMutator } from "swr";
import { POLL_MS, usePolledSWR } from "../activity/shared.tsx";
import type { JobEvent } from "../notifications/events.ts";
import type { FileOutcome, ImportStatus, ImportWay, PhotoImport } from "./types.ts";

export const importsKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/attachment-imports`;

export const importKey = (layerId: string, id: string) =>
  `${importsKey(layerId)}/${encodeURIComponent(id)}`;

/** The field and the way to match by; what is left out is Karta's to choose. */
export interface Choice {
  field?: string | undefined;
  way?: ImportWay | undefined;
}

function choiceParams({ field, way }: Choice): URLSearchParams {
  const params = new URLSearchParams();
  if (field !== undefined) params.set("field", field);
  if (way !== undefined) params.set("way", way);
  return params;
}

export function previewKey(layerId: string, id: string, choice: Choice): string {
  const params = choiceParams(choice).toString();
  return `${importKey(layerId, id)}/preview${params && `?${params}`}`;
}

export function filesKey(
  layerId: string,
  id: string,
  choice: Choice,
  outcome: FileOutcome,
  offset: number,
  limit: number,
): string {
  const params = choiceParams(choice);
  params.set("status", outcome);
  params.set("offset", String(offset));
  params.set("limit", String(limit));
  return `${importKey(layerId, id)}/files?${params}`;
}

/** Where the panel shows a layer's imports, or one of them. */
export const importPage = (layerId: string, id?: string) =>
  `/layers/${layerId}/photos${id === undefined ? "" : `/${id}`}`;

const MOVING: ReadonlySet<ImportStatus> = new Set(["reading", "importing"]);
/** Karta is at work on it. */
export const isMoving = ({ status }: Pick<PhotoImport, "status">) => MOVING.has(status);
/** Not over yet: a layer has one of these at a time. */
export const isActive = ({ status }: Pick<PhotoImport, "status">) =>
  MOVING.has(status) || status === "uploading" || status === "preview";

const ofLayer = (layerId: string) => (event: JobEvent) =>
  event.layerId === layerId &&
  (event.type === "attachment_import" || event.type === "attachment_import_read");

export const useImports = (layerId: string) =>
  usePolledSWR<{ imports: PhotoImport[] }>(
    importsKey(layerId),
    (data) => (data?.imports.some(isMoving) ? POLL_MS : 0),
    { matchEvent: ofLayer(layerId) },
  );

export const useImport = (layerId: string, id: string) =>
  usePolledSWR<{ import: PhotoImport }>(
    importKey(layerId, id),
    (data) => (data && isMoving(data.import) ? POLL_MS : 0),
    { matchEvent: ofLayer(layerId) },
  );

/** Loads again what an import changes: the imports, the layer's count, and features' photos. */
export function reloadAttachments(mutate: ScopedMutator, layerId: string): Promise<unknown> {
  const prefix = `/api/layers/${encodeURIComponent(layerId)}/`;
  return mutate(
    (key) => typeof key === "string" && key.startsWith(prefix) && key.includes("/attachment"),
  );
}
