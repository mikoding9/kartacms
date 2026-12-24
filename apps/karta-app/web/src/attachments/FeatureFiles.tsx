/**
 * Layer detail › Data › the selected feature: its photos and files (D-186), for
 * whoever reads it. Nothing shows when there are none and the person can't add any.
 * For who may edit it, files still being sent or refused are here too, since they
 * go on after the form closes.
 */
import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import { LuDownload, LuImagePlus } from "react-icons/lu";
import { ApiError } from "../api/client.ts";
import { formatBytes } from "../fields/bytes.ts";
import { Button } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { useAttachments } from "./list.ts";
import { nameOf, PhotoButton, SendingRow, useOpenAttachment, useSending } from "./parts.tsx";
import type { SendQueue, Target } from "./sendQueue.ts";
import { isPhoto } from "./types.ts";

export function FeatureFiles({
  layerId,
  target,
  queue,
  canEdit,
  onAdd,
}: {
  layerId: string;
  target: Target;
  queue: SendQueue;
  canEdit: boolean;
  /** Opens the form. */
  onAdd: () => void;
}) {
  const sending = useSending(queue, target);
  const known = new Set(sending.map((item) => item.attachmentId));
  const { data, error, key, mutate } = useAttachments(layerId, target, false, known);
  const { openPhoto, download } = useOpenAttachment(key, data);

  // A row that was cancelled or removed took its buttons with it.
  const sectionRef = useRef<HTMLElement>(null);
  const [removed, setRemoved] = useState(0);
  useEffect(() => {
    if (removed === 0) return;
    const section = sectionRef.current;
    (section?.querySelector<HTMLElement>("button") ?? section)?.focus();
  }, [removed]);

  const all = data?.attachments.filter((item) => !known.has(item.id)) ?? [];
  const photos = all.filter(isPhoto);
  const files = all.filter((item) => item.status === "ready" && item.kind === "pdf");
  const processing = all.filter((item) => item.status === "processing").length;
  const failed = all.filter((item) => item.status === "failed").length;
  const empty = all.length === 0 && sending.length === 0;

  if (error && !data) {
    return (
      <Section>
        <p className="text-xs text-red-700">The photos and files could not be loaded.</p>
        <Button className="px-2 py-1 text-xs" onClick={() => void mutate()}>
          Try again
        </Button>
      </Section>
    );
  }
  if ((!data && sending.length === 0) || (empty && !canEdit)) return null;
  return (
    <Section ref={sectionRef}>
      {photos.length > 0 && (
        <ul aria-label="Photos" className="flex flex-wrap gap-2">
          {photos.map((photo, index) => (
            <li key={photo.id}>
              <PhotoButton
                photo={photo}
                label={`Open ${photo.caption ?? `photo ${index + 1} of ${photos.length}`}`}
                onOpen={openPhoto}
                className="size-16"
              />
            </li>
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <ul aria-label="Files" className="space-y-1">
          {files.map((file) => (
            <li key={file.id} className="text-sm">
              <button
                type="button"
                aria-label={`Download ${nameOf(file)}, ${formatBytes(file.size)}`}
                onClick={() =>
                  void download(file, queue.items().length > 0).catch((caught: unknown) =>
                    toast.error(
                      caught instanceof ApiError || caught instanceof Error
                        ? caught.message
                        : "The file could not be downloaded.",
                    ),
                  )
                }
                className="inline-flex items-baseline gap-1 rounded text-left text-link hover:underline focus-visible:outline-2 focus-visible:outline-primary-600"
              >
                <LuDownload className="size-3.5 shrink-0 self-center" aria-hidden />
                <span className="break-all">{nameOf(file)}</span>
                <span className="shrink-0 text-xs text-neutral-500">{formatBytes(file.size)}</span>
              </button>
              {file.caption && <p className="ml-5 text-xs text-neutral-600">{file.caption}</p>}
            </li>
          ))}
        </ul>
      )}
      {sending.length > 0 && (
        <ul
          aria-label="Files being sent"
          className="divide-y divide-neutral-100 rounded-md border border-neutral-200"
        >
          {sending.map((item) => (
            <SendingRow
              key={item.key}
              item={item}
              queue={queue}
              onRemove={() => setRemoved((count) => count + 1)}
            />
          ))}
        </ul>
      )}
      <p role="status" className="text-xs text-neutral-600 empty:hidden">
        {processing > 0 &&
          `${processing} ${processing === 1 ? "file is" : "files are"} processing.`}
        {processing > 0 && failed > 0 && " "}
        {failed > 0 &&
          `${failed} ${failed === 1 ? "file was" : "files were"} refused: edit the feature to see why.`}
      </p>
      {canEdit && empty && (
        <Button className="px-2 py-1 text-xs" onClick={onAdd}>
          <LuImagePlus className="size-3.5" aria-hidden />
          Add photos
        </Button>
      )}
    </Section>
  );
}

function Section({ ref, children }: { ref?: Ref<HTMLElement>; children: ReactNode }) {
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label="Photos and files"
      className="outline-none space-y-2 border-t border-neutral-200 px-3 py-2"
    >
      {children}
    </section>
  );
}
