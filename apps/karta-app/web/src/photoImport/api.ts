/** The routes of an import (D-190), and how the panel follows one. */
import type { ScopedMutator } from "swr";
import { LOOSE_POLL_MS, POLL_MS, usePolledSWR } from "../activity/shared.tsx";
import { api } from "../api/client.ts";
import type { JobEvent } from "../notifications/events.ts";
import type { FileOutcome, ImportStatus, ImportWay, LeftOutCounts, PhotoImport } from "./types.ts";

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

/** One that waits for a person may be ended in another tab, which no job tells. */
const WAITING_POLL_MS = 15_000;
const pollMs = (imports: PhotoImport[]) =>
  imports.some(isMoving) ? POLL_MS : imports.some(isActive) ? WAITING_POLL_MS : 0;

const ofLayer = (layerId: string) => (event: JobEvent) =>
  event.layerId === layerId &&
  (event.type === "attachment_import" || event.type === "attachment_import_read");

/** Its counts grow with the job's progress, and a person or a clean-up may end it. */
const FOLLOW = { refetchOnProgress: true, livePollMs: LOOSE_POLL_MS };

export const useImports = (layerId: string) =>
  usePolledSWR<{ imports: PhotoImport[] }>(
    importsKey(layerId),
    (data) => pollMs(data?.imports ?? []),
    { ...FOLLOW, matchEvent: ofLayer(layerId) },
  );

export const useImport = (layerId: string, id: string) =>
  usePolledSWR<{ import: PhotoImport }>(
    importKey(layerId, id),
    (data) => pollMs(data ? [data.import] : []),
    { ...FOLLOW, matchEvent: ofLayer(layerId) },
  );

/** How many files an import that has begun left out, by reason: the lists' own totals. */
export async function fetchLeftOut(
  layerId: string,
  { id, counts }: Pick<PhotoImport, "id" | "counts">,
): Promise<LeftOutCounts> {
  const total = async (outcome: FileOutcome, among: number) =>
    among === 0
      ? 0
      : (await api<{ total: number }>(filesKey(layerId, id, {}, outcome, 0, 1))).total;
  const [unmatched, several, overLimit, existing, repeated] = await Promise.all([
    total("unmatched", counts.unmatched),
    total("several", counts.unmatched),
    total("over_limit", counts.unmatched),
    total("existing", counts.skipped),
    total("repeated", counts.skipped),
  ]);
  return { unmatched, several, overLimit, existing, repeated, unusable: counts.unusable };
}

/**
 * Loads again what an import changes: the imports, the layer's count, and features' photos.
 * Not a preview, which is slow and has a button for it.
 */
export function reloadAttachments(mutate: ScopedMutator, layerId: string): Promise<unknown> {
  const prefix = `/api/layers/${encodeURIComponent(layerId)}/`;
  return mutate(
    (key) =>
      typeof key === "string" &&
      key.startsWith(prefix) &&
      key.includes("/attachment") &&
      !key.includes("/preview"),
  );
}
