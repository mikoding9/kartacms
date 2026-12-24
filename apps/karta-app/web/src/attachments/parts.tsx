/** What the feature panel and the feature form both show of attachments (D-186). */
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { LuFile, LuFileText, LuImage } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { formatBytes } from "../fields/bytes.ts";
import { Alert, Button, ProgressBar } from "../ui/index.tsx";
import { openLightbox } from "./lightbox.ts";
import { type AttachmentList, fetchList } from "./list.ts";
import { type Sending, type SendQueue, sameTarget, type Target } from "./sendQueue.ts";
import { type Attachment, httpUrl, isPhoto, LIST_MAX_AGE_MS } from "./types.ts";

export const nameOf = (item: Attachment) =>
  item.filename ?? (item.kind === "pdf" ? "File" : (item.caption ?? "Photo"));

/** The files being sent to a feature; null for one that isn't saved yet. */
export function useSending(queue: SendQueue, target: Target | null): Sending[] {
  const items = useSyncExternalStore(queue.subscribe, queue.items);
  return items.filter((item) => sameTarget(item.target, target));
}

/**
 * A small picture. Every answer has a new address for the same picture: the one that
 * is shown stays until it has run out, so that polling doesn't load them all again.
 */
export function Thumb({ attachment, className }: { attachment: Attachment; className?: string }) {
  const shown = useRef<{ address: string; at: number } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const latest = httpUrl(attachment.small);
  const old = shown.current;
  if (latest && (!old || failed === old.address || Date.now() - old.at > LIST_MAX_AGE_MS)) {
    if (old?.address !== latest) shown.current = { address: latest, at: Date.now() };
  }
  const address = shown.current?.address;
  const Icon =
    attachment.kind === "pdf" ? LuFileText : attachment.kind === "image" ? LuImage : LuFile;
  return (
    <span
      className={`flex size-14 shrink-0 items-center justify-center overflow-hidden rounded border border-neutral-200 bg-neutral-50 text-neutral-400 ${className ?? ""}`}
    >
      {address && failed !== address ? (
        <img
          src={address}
          alt=""
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setFailed(address)}
          className="size-full object-cover"
        />
      ) : (
        <Icon className="size-5" aria-hidden />
      )}
    </span>
  );
}

/** Starts a download; in a new tab while leaving the page would ask about files being sent. */
export function startDownload(address: string, newTab = false): void {
  const link = document.createElement("a");
  link.href = address;
  link.rel = "noopener noreferrer";
  if (newTab) link.target = "_blank";
  document.body.append(link);
  link.click();
  link.remove();
}

/** Opens a photo large, and downloads a file, with addresses that still work. */
export function useOpenAttachment(key: string | null, list: AttachmentList | undefined) {
  const { mutate } = useSWRConfig();
  const close = useRef<(() => void) | null>(null);
  useEffect(() => () => close.current?.(), []);

  const refresh = async (): Promise<Attachment[]> => {
    if (key === null) return [];
    const fresh = await fetchList(key);
    void mutate(key, fresh, { revalidate: false });
    return fresh.attachments.filter((item) => !item.deletedAt);
  };

  return {
    openPhoto(photo: Attachment, opener: HTMLElement) {
      if (!list) return;
      const photos = list.attachments.filter((item) => isPhoto(item) && !item.deletedAt);
      const index = photos.findIndex((item) => item.id === photo.id);
      if (index < 0) return;
      close.current = openLightbox({
        photos,
        index,
        refresh,
        returnFocus: opener,
        loadedAt: list.loadedAt,
      });
    },
    /** Rejects with a message when the file can't be reached. */
    async download(item: Attachment, newTab: boolean) {
      let file: Attachment | undefined = item;
      if (!list || Date.now() - list.loadedAt > LIST_MAX_AGE_MS) {
        file = (await refresh()).find((other) => other.id === item.id);
      }
      const address = httpUrl(file?.file);
      if (!address) throw new Error("This file is no longer available.");
      startDownload(address, newTab);
    },
  };
}

/** A photo as a button that opens it large. */
export function PhotoButton({
  photo,
  label,
  onOpen,
  className,
}: {
  photo: Attachment;
  label: string;
  onOpen: (photo: Attachment, opener: HTMLElement) => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={photo.caption ?? undefined}
      onClick={(event) => onOpen(photo, event.currentTarget)}
      className="shrink-0 rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600"
    >
      <Thumb attachment={photo} {...(className !== undefined && { className })} />
    </button>
  );
}

const STATUS_TEXT: Record<Exclude<Sending["status"], "failed">, string> = {
  held: "Sent once the feature is saved",
  waiting: "Waiting to be sent",
  sending: "Sending",
  finishing: "Almost done",
};

/** Marks the button that takes its row out of a list, for `focusNextRemove`. */
export const REMOVES = { "data-removes-row": "" };

/**
 * Before a row goes: the focus moves to the same button of the next row, or the
 * previous one, so that it stays where the person is. False: there is no other.
 */
export function focusNextRemove(button: HTMLElement): boolean {
  const row = button.closest("li");
  for (const other of [row?.nextElementSibling, row?.previousElementSibling]) {
    const next = other?.querySelector<HTMLElement>("[data-removes-row]");
    if (next) {
      next.focus();
      return true;
    }
  }
  return false;
}

/** A file on its way: its progress and Cancel, or why it failed. */
export function SendingRow({
  item,
  queue,
  onRemove,
}: {
  item: Sending;
  queue: SendQueue;
  /** Called with the button of a row that is about to go: put the focus elsewhere. */
  onRemove?: (button: HTMLElement) => void;
}) {
  const { file, status } = item;
  const failed = status === "failed";
  return (
    <li aria-label={file.name} className="space-y-1 px-2 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 flex-1 basis-40">
          <span className="font-medium break-all text-neutral-900">{file.name}</span>{" "}
          <span className="text-xs text-neutral-500">{formatBytes(file.size)}</span>
        </span>
        {failed && item.canRetry && (
          <Button
            className="px-2 py-1 text-xs"
            aria-label={`Try again: ${file.name}`}
            onClick={() => queue.retry(item.key)}
          >
            Try again
          </Button>
        )}
        <Button
          className="px-2 py-1 text-xs"
          aria-label={`${failed || status === "held" ? "Remove" : "Cancel"} ${file.name}`}
          {...REMOVES}
          onClick={(event) => {
            onRemove?.(event.currentTarget);
            queue.cancel(item.key);
          }}
        >
          {failed || status === "held" ? "Remove" : "Cancel"}
        </Button>
      </div>
      {status === "failed" ? (
        <p role="alert" className="text-xs text-red-700">
          {item.error}
        </p>
      ) : status === "sending" ? (
        <ProgressBar
          value={file.size > 0 ? item.loaded / file.size : null}
          label={`Sending ${file.name}`}
        />
      ) : (
        <p className="text-xs text-neutral-600">{STATUS_TEXT[status]}</p>
      )}
    </li>
  );
}

/** The layer has other data than the open feature came from, or soon will. */
export function DataChangedAlert({
  replacing,
  onReload,
}: {
  replacing: boolean;
  onReload: () => void;
}): ReactNode {
  return (
    <Alert
      tone="warning"
      title={replacing ? "The layer's data is being replaced" : "The layer's data was replaced"}
    >
      <p>
        {replacing
          ? "Photos and files can't be changed until that ends. Load the feature again then."
          : "It changed since you opened this feature, and its number may be another feature's now."}
      </p>
      <p>That drops what you typed and didn't save, and the files that aren't sent yet.</p>
      <Button className="mt-2" onClick={onReload}>
        Load the feature again
      </Button>
    </Alert>
  );
}
