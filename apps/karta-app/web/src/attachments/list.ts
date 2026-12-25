/** A feature's attachments in the panel (D-186): asked for, and followed while they are processed. */
import { useEffect, useState } from "react";
import useSWR, { type ScopedMutator } from "swr";
import { type ApiError, api } from "../api/client.ts";
import { attachmentSummaryKey } from "../layers/attachmentSummary.ts";
import { featureAttachmentsPath, type Target } from "./sendQueue.ts";
import type { Attachment } from "./types.ts";

export interface AttachmentList {
  attachments: Attachment[];
  /** When it was asked for (`Date.now()`): its addresses run out. */
  loadedAt: number;
}

export const PROCESSING_POLL_MS = 2000;
export const SLOW_POLL_MS = 10_000;
/** Processing takes seconds; after this long it is asked for less often. */
export const SLOW_AFTER_MS = 30_000;

export const listKey = (layerId: string, { id, data }: Target, deleted: boolean) =>
  `${featureAttachmentsPath(layerId, id)}?data=${encodeURIComponent(data)}${deleted ? "&deleted=true" : ""}`;

export async function fetchList(key: string): Promise<AttachmentList> {
  const loadedAt = Date.now();
  const { attachments } = await api<{ attachments: Attachment[] }>(key);
  return { attachments, loadedAt };
}

/**
 * `deleted`: the deleted ones too, for who may edit the feature. `own`: the records of
 * the files being sent from here, whose end the queue tells; any other pending file is
 * somebody else's, or another tab's, and is asked for now and then.
 */
export function useAttachments(
  layerId: string,
  target: Target | null,
  deleted: boolean,
  own: ReadonlySet<string | null>,
) {
  const key = target ? listKey(layerId, target, deleted) : null;
  const [pollMs, setPollMs] = useState(0);
  // SWR doesn't poll while the page is hidden.
  const answer = useSWR<AttachmentList, ApiError>(key, fetchList, { refreshInterval: pollMs });
  const processing = (answer.data?.attachments ?? [])
    .filter((item) => item.status === "processing" && !item.deletedAt)
    .map((item) => item.id)
    .join();
  const awaited = (answer.data?.attachments ?? []).some(
    (item) => item.status === "pending" && !item.deletedAt && !own.has(item.id),
  );
  useEffect(() => {
    if (processing === "") {
      setPollMs(awaited ? SLOW_POLL_MS : 0);
      return;
    }
    setPollMs(PROCESSING_POLL_MS);
    const timer = setTimeout(() => setPollMs(SLOW_POLL_MS), SLOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, [processing, awaited]);
  return { ...answer, key };
}

/** Changes a feature's lists as they are shown now, and asks for them again unless told not to. */
export function changeLists(
  mutate: ScopedMutator,
  layerId: string,
  target: Target,
  change: (attachments: Attachment[]) => Attachment[],
  revalidate = true,
): void {
  for (const deleted of [false, true]) {
    void mutate(
      listKey(layerId, target, deleted),
      (current: AttachmentList | undefined) =>
        current ? { ...current, attachments: change(current.attachments) } : current,
      { revalidate },
    );
  }
  // The count in the layer's Photos and files, where it shows.
  if (revalidate) void mutate(attachmentSummaryKey(layerId));
}

/** The attachment in place of the one with its id, or at the end. */
export const withAttachment =
  (attachment: Attachment) =>
  (list: Attachment[]): Attachment[] =>
    list.some((item) => item.id === attachment.id)
      ? list.map((item) => (item.id === attachment.id ? attachment : item))
      : [...list, attachment];
