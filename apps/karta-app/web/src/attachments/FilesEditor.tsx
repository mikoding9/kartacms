/**
 * The feature form's "Photos and files" (D-186, D-187): add, describe, order,
 * download, delete and restore. Each change is saved at once, apart from the form's
 * Save, so it stands outside the <form>. A new feature's files wait until it is saved.
 * Files on their way are in the Data tab's queue (sendQueue.ts), which outlives this.
 */
import { type DragEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  LuArrowDown,
  LuArrowUp,
  LuDownload,
  LuGripVertical,
  LuImagePlus,
  LuTrash2,
} from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { formatDateTime } from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import { formatBytes } from "../fields/bytes.ts";
import {
  Alert,
  Button,
  Collapsible,
  ConfirmDialog,
  IconButton,
  Input,
  Spinner,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { useReorder } from "../ui/useReorder.ts";
import {
  installationIsTighter,
  roomLeft,
  roomProblem,
  StorageLine,
  useStorage,
} from "../uploads/storage.tsx";
import {
  ACCEPT,
  type AttachmentSettings,
  attachmentProblem,
  attachmentType,
  SETTINGS_KEY,
  tooManyText,
} from "./files.ts";
import { changeLists, useAttachments, withAttachment } from "./list.ts";
import {
  DataChangedAlert,
  focusNextRemove,
  nameOf,
  PhotoButton,
  REMOVES,
  SendingRow,
  startDownload,
  Thumb,
  useOpenAttachment,
  useSending,
} from "./parts.tsx";
import {
  attachmentPath,
  type DataChange,
  dataChange,
  featureAttachmentsPath,
  type SendQueue,
  type Target,
} from "./sendQueue.ts";
import { type Attachment, httpUrl, isPhoto } from "./types.ts";

const MAX_CAPTION = 500;

const messageOf = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");

export function FilesEditor({
  layerId,
  target,
  queue,
  onReload,
  focusOnOpen = false,
}: {
  layerId: string;
  /** Null: a feature that isn't saved yet. */
  target: Target | null;
  queue: SendQueue;
  /** Loads the layer's data and the feature again. */
  onReload: () => void;
  /** Opened to add files: the section, far down the form, comes into view with the focus in it. */
  focusOnOpen?: boolean;
}) {
  const { mutate } = useSWRConfig();
  const { data: settings } = useSWR<AttachmentSettings, ApiError>(SETTINGS_KEY);
  const sending = useSending(queue, target);
  const known = new Set(sending.map((item) => item.attachmentId));
  const { data, error, key, mutate: reload } = useAttachments(layerId, target, true, known);
  const { storage, reload: reloadStorage } = useStorage();
  const { openPhoto } = useOpenAttachment(key, data);
  const [changed, setChanged] = useState<DataChange | null>(null);
  const [over, setOver] = useState(false);
  const [forGood, setForGood] = useState<Attachment | null>(null);
  const [deleting, setDeleting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const headingId = useId();

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, as it opens.
  useEffect(() => {
    if (!focusOnOpen) return;
    sectionRef.current?.scrollIntoView?.({ block: "start" });
    addRef.current?.focus({ preventScroll: true });
  }, []);

  const all = data?.attachments.filter((item) => !known.has(item.id)) ?? [];
  const live = all.filter((item) => !item.deletedAt);
  const deleted = all.filter((item) => item.deletedAt);
  const ordered = live.filter((item) => item.status !== "failed").map((item) => item.id);
  const underWay = sending.filter((item) => item.status !== "failed").length;
  const processing = live.filter((item) => item.status === "processing").length;
  const taken = ordered.length + underWay;
  const full = settings !== undefined && taken >= settings.perFeature;
  const hasPdf =
    live.some((item) => item.kind === "pdf") ||
    sending.some((item) => attachmentType(item.file) === "application/pdf");

  // A file counts for the storage once the server has its record.
  const recorded = sending.map((item) => item.attachmentId).join();
  const seenRecords = useRef(recorded);
  useEffect(() => {
    if (seenRecords.current === recorded) return;
    seenRecords.current = recorded;
    reloadStorage();
  });

  // And one that is given up counts until that record is deleted.
  const reloadLatest = useRef(reloadStorage);
  reloadLatest.current = reloadStorage;
  useEffect(() => queue.onDiscarded(() => reloadLatest.current()), [queue]);

  const dataChanged = changed ?? sending.find((item) => item.dataChanged)?.dataChanged ?? null;

  /** Says why a change was refused; that the data changed has a place of its own. */
  const refuse = (caught: unknown, title?: string) => {
    const change = dataChange(caught);
    // An answer that comes after the form closed (Undo in its toast) has no place here.
    if (change && mounted.current) setChanged(change);
    else toast.error(messageOf(caught), title);
  };
  const change = (how: (list: Attachment[]) => Attachment[], revalidate = true) => {
    if (target) changeLists(mutate, layerId, target, how, revalidate);
  };

  function add(files: readonly File[]) {
    let places = settings ? settings.perFeature - taken : Infinity;
    // Those of all features that wait for their turn, and don't count yet.
    let bytes = roomLeft(storage);
    for (const item of queue.items()) {
      if (item.attachmentId === null && item.status !== "failed") bytes -= item.file.size;
    }
    queue.add(
      target,
      files.map((file) => {
        const problem = attachmentProblem(file, settings);
        if (problem !== null) return { file, problem };
        if (settings && places <= 0) return { file, problem: tooManyText(settings.perFeature) };
        const tooMuch = roomProblem(file, Math.max(bytes, 0), installationIsTighter(storage));
        if (tooMuch !== null) {
          // Perhaps they made room elsewhere: adding it again then works.
          reloadStorage();
          return { file, problem: tooMuch };
        }
        places -= 1;
        bytes -= file.size;
        return { file, problem: null };
      }),
    );
  }

  // --- Order. Quick moves in a row are sent one after the other, the last one counts.
  const wanted = useRef<string[] | null>(null);
  const saving = useRef(false);
  async function saveOrder(ids: string[]) {
    if (!target) return;
    change((list) => inOrder(list, ids), false);
    wanted.current = ids;
    if (saving.current) return;
    saving.current = true;
    try {
      while (wanted.current) {
        const next: string[] = wanted.current;
        wanted.current = null;
        await api(`${featureAttachmentsPath(layerId, target.id)}/order`, {
          method: "PUT",
          body: { data: target.data, ids: next },
        });
      }
    } catch (caught) {
      wanted.current = null;
      refuse(caught, "The order could not be changed");
    } finally {
      saving.current = false;
      change((list) => list);
    }
  }
  const reorder = useReorder<HTMLOListElement>({
    ids: ordered,
    titleOf: (id) => {
      const item = live.find((one) => one.id === id);
      return item ? nameOf(item) : "The file";
    },
    onMove: (id, to) => {
      const next = ordered.filter((other) => other !== id);
      next.splice(to, 0, id);
      void saveOrder(next);
    },
  });
  // The order names every file the server has, those under way too, which this list
  // doesn't show, and one that arrived but could not be completed.
  const unfinished = sending.some((item) => item.status === "failed" && item.attachmentId !== null);
  const canOrder = ordered.length > 1 && underWay === 0 && !unfinished;

  // --- Delete and restore.
  async function restore(item: Attachment): Promise<boolean> {
    try {
      const { attachment } = await api<{ attachment: Attachment }>(
        `${attachmentPath(layerId, item.id)}/restore`,
        { method: "POST" },
      );
      change((list) => withAttachment(attachment)(list));
      return true;
    } catch (caught) {
      refuse(caught, `${nameOf(item)} could not be restored`);
      return false;
    }
  }

  /** The row of this button goes: the focus stays near it. */
  const leaveRow = (button: HTMLElement) => {
    if (!focusNextRemove(button)) addRef.current?.focus();
  };

  async function remove(item: Attachment) {
    const refused = item.status === "failed";
    // Hidden at once.
    const now = new Date().toISOString();
    change(
      (list) =>
        refused
          ? list.filter((other) => other.id !== item.id)
          : list.map((other) => (other.id === item.id ? { ...other, deletedAt: now } : other)),
      false,
    );
    try {
      // A refused one has no file to keep.
      await api(`${attachmentPath(layerId, item.id)}${refused ? "?forGood=true" : ""}`, {
        method: "DELETE",
      });
      if (!refused) {
        toast.success(
          <>
            {nameOf(item)} was deleted. <Undo onUndo={() => restore(item)} />
          </>,
        );
      }
    } catch (caught) {
      change(withAttachment(item), false);
      refuse(caught, `${nameOf(item)} could not be deleted`);
    } finally {
      change((list) => list);
      reloadStorage();
    }
  }

  /** The dialog's focus goes back to its button, unless that went with the file. */
  const goneForGood = useRef(false);
  async function removeForGood(item: Attachment) {
    goneForGood.current = false;
    setDeleting(true);
    try {
      await api(`${attachmentPath(layerId, item.id)}?forGood=true`, { method: "DELETE" });
      change((list) => list.filter((other) => other.id !== item.id));
      goneForGood.current = true;
      reloadStorage();
    } catch (caught) {
      refuse(caught, `${nameOf(item)} could not be deleted`);
    } finally {
      setDeleting(false);
      setForGood(null);
    }
  }

  async function downloadOriginal(item: Attachment) {
    try {
      const { url } = await api<{ url: string }>(`${attachmentPath(layerId, item.id)}/original`);
      const address = httpUrl(url);
      if (!address) throw new Error("No address.");
      startDownload(address, queue.items().length > 0);
    } catch (caught) {
      refuse(caught, `${nameOf(item)} could not be downloaded`);
    }
  }

  const limits = settings
    ? `, up to ${formatBytes(settings.maxBytes)} each and ${settings.perFeature} per feature`
    : "";
  return (
    <section
      ref={sectionRef}
      aria-labelledby={headingId}
      onDragOver={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setOver(false);
        add([...event.dataTransfer.files]);
      }}
      className="mt-4 space-y-3 border-t border-neutral-200 pt-4"
    >
      <div>
        <h3 id={headingId} className="text-sm font-semibold text-neutral-900">
          Photos and files
        </h3>
        <p className="text-xs text-neutral-600">
          {target
            ? "Changes here are saved at once, apart from Save."
            : "These are sent once you have saved the feature."}
        </p>
      </div>

      {dataChanged && (
        <DataChangedAlert replacing={dataChanged === "replacing"} onReload={onReload} />
      )}
      {error && !data && (
        <Alert title="The photos and files could not be loaded">
          <p>{error.message}</p>
          <Button className="mt-2" onClick={() => void reload()}>
            Try again
          </Button>
        </Alert>
      )}
      {target && !data && !error && <Spinner label="Loading photos and files" />}

      {live.length > 0 && (
        <ol
          ref={reorder.listRef}
          aria-label="Photos and files, in order"
          className="divide-y divide-neutral-100 rounded-md border border-neutral-200"
        >
          {live.map((item) => {
            const at = ordered.indexOf(item.id);
            const name = nameOf(item);
            const movable = canOrder && at >= 0;
            return (
              <li
                key={item.id}
                aria-label={name}
                {...(movable && reorder.rowProps(item.id))}
                className={`flex items-start gap-2 bg-surface px-2 py-2 ${
                  reorder.isDropTarget(item.id) ? "ring-2 ring-primary-500 ring-inset" : ""
                } ${reorder.isDragging(item.id) ? "opacity-50" : ""}`}
              >
                {ordered.length > 1 && at >= 0 && (
                  <IconButton
                    label={`Reorder ${name}: drag, or Alt with the up and down arrow keys`}
                    disabled={!movable}
                    {...reorder.handleProps(item.id)}
                    className="cursor-grab p-1 text-neutral-400 hover:bg-transparent"
                  >
                    <LuGripVertical className="size-4" aria-hidden />
                  </IconButton>
                )}
                {isPhoto(item) ? (
                  <PhotoButton photo={item} label={`Open ${name}`} onOpen={openPhoto} />
                ) : (
                  <Thumb attachment={item} />
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-start gap-x-2">
                    <div className="min-w-0 flex-1 basis-32 text-sm">
                      <p className="truncate font-medium text-neutral-900" title={name}>
                        {name}
                      </p>
                      <p className="text-xs text-neutral-500">
                        {formatBytes(item.size)}
                        {item.createdBy && ` · ${item.createdBy.name}`} ·{" "}
                        {formatDateTime(item.createdAt)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center">
                      {at >= 0 && ordered.length > 1 && (
                        <>
                          <IconButton
                            className="p-1"
                            label={`Move ${name} up`}
                            disabled={!movable || at === 0}
                            onClick={() => reorder.move(item.id, at - 1)}
                          >
                            <LuArrowUp className="size-4" aria-hidden />
                          </IconButton>
                          <IconButton
                            className="p-1"
                            label={`Move ${name} down`}
                            disabled={!movable || at === ordered.length - 1}
                            onClick={() => reorder.move(item.id, at + 1)}
                          >
                            <LuArrowDown className="size-4" aria-hidden />
                          </IconButton>
                        </>
                      )}
                      {(item.status === "ready" || item.status === "processing") && (
                        <IconButton
                          className="p-1"
                          label={`Download original of ${name}`}
                          onClick={() => void downloadOriginal(item)}
                        >
                          <LuDownload className="size-4" aria-hidden />
                        </IconButton>
                      )}
                      <IconButton
                        className="p-1"
                        label={`${item.status === "failed" ? "Remove" : "Delete"} ${name}`}
                        {...REMOVES}
                        onClick={(event) => {
                          leaveRow(event.currentTarget);
                          void remove(item);
                        }}
                      >
                        <LuTrash2 className="size-4" aria-hidden />
                      </IconButton>
                    </div>
                  </div>
                  {item.status === "failed" ? (
                    <p role="alert" className="text-xs text-red-700">
                      {item.error ?? "The file could not be used."}
                    </p>
                  ) : (
                    <>
                      {item.status !== "ready" && (
                        <p className="flex items-center gap-1.5 text-xs text-neutral-600">
                          <Spinner className="size-3" />
                          {item.status === "processing" ? "Processing" : "Being sent"}
                        </p>
                      )}
                      {item.status !== "pending" && (
                        <Caption
                          layerId={layerId}
                          item={item}
                          onSaved={(saved) => change(withAttachment(saved))}
                          onRefused={(caught) => {
                            if (!dataChange(caught)) return false;
                            refuse(caught, `The caption of ${name} was not saved`);
                            return true;
                          }}
                        />
                      )}
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <p aria-live="polite" className="sr-only">
        {reorder.announcement}
      </p>

      {sending.length > 0 && (
        <ul
          aria-label={target ? "Files being sent" : "Files to send"}
          className="divide-y divide-neutral-100 rounded-md border border-neutral-200"
        >
          {sending.map((item) => (
            <SendingRow key={item.key} item={item} queue={queue} onRemove={leaveRow} />
          ))}
        </ul>
      )}
      <p role="status" className="text-xs text-neutral-600 empty:hidden">
        {target && underWay > 0
          ? `Sending ${underWay} ${underWay === 1 ? "file" : "files"}.${ordered.length > 1 ? " The order can be changed after that." : ""}`
          : unfinished && ordered.length > 1
            ? "The order can be changed once every file is sent or removed."
            : processing > 0
              ? `Processing ${processing} ${processing === 1 ? "file" : "files"}.`
              : ""}
      </p>

      <div
        className={`rounded-md border border-dashed p-3 text-sm ${
          over ? "border-primary-500 bg-primary-50" : "border-neutral-300"
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={ACCEPT}
          aria-label="Choose photos and files"
          className="hidden"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            // So that the same file can be chosen again.
            event.target.value = "";
            if (files.length > 0) add(files);
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            ref={addRef}
            // Focusable while full: the focus comes here after a delete.
            focusableWhenDisabled
            disabled={full}
            onClick={() => inputRef.current?.click()}
          >
            <LuImagePlus className="size-4" aria-hidden />
            Add photos or files
          </Button>
          <span className="text-neutral-600">or drop them here</span>
        </div>
        <p className="mt-2 text-xs text-neutral-500">
          {full
            ? tooManyText(settings.perFeature)
            : `JPEG, PNG, WebP or PDF${limits}. Others see photos without the place and time they were taken; only people who can edit the feature can download the original.`}
        </p>
        <StorageLine storage={storage} />
        {live.length === 0 && (
          <p className="mt-1 text-xs text-neutral-700">
            Replacing the layer's file later removes all its photos and files.
          </p>
        )}
        {(hasPdf || live.length === 0) && (
          <p className="mt-1 text-xs text-neutral-700">
            A PDF is passed on as it is, with the author and title stored in it.
          </p>
        )}
      </div>

      {deleted.length > 0 && (
        <Collapsible summary={`Deleted (${deleted.length})`} triggerClassName="text-sm">
          <p className="mb-2 text-xs text-neutral-600">
            Kept for 30 days after they were deleted.
            {roomLeft(storage) !== Infinity &&
              " Those you added count for your storage until then."}
          </p>
          <ul
            aria-label="Deleted photos and files"
            className="divide-y divide-neutral-100 rounded-md border border-neutral-200"
          >
            {deleted.map((item) => (
              <li
                key={item.id}
                aria-label={nameOf(item)}
                className="flex flex-wrap items-center gap-2 px-2 py-2 text-sm"
              >
                <Thumb attachment={item} className="size-10" />
                <div className="min-w-0 flex-1 basis-32">
                  <p className="truncate text-neutral-900">{nameOf(item)}</p>
                  <p className="text-xs text-neutral-500">
                    Deleted{item.deletedBy ? ` by ${item.deletedBy.name}` : ""},{" "}
                    {formatDateTime(item.deletedAt ?? null)}
                  </p>
                </div>
                <Button
                  className="px-2 py-1 text-xs"
                  aria-label={`Restore ${nameOf(item)}`}
                  onClick={() => {
                    addRef.current?.focus();
                    void restore(item);
                  }}
                >
                  Restore
                </Button>
                <Button
                  variant="ghost"
                  className="px-2 py-1 text-xs text-red-700"
                  aria-label={`Delete ${nameOf(item)} for good`}
                  onClick={() => {
                    goneForGood.current = false;
                    setForGood(item);
                  }}
                >
                  Delete for good
                </Button>
              </li>
            ))}
          </ul>
        </Collapsible>
      )}
      <ConfirmDialog
        open={forGood !== null}
        onOpenChange={(open) => !open && !deleting && setForGood(null)}
        title={`Delete ${forGood ? nameOf(forGood) : "the file"} for good?`}
        confirmLabel="Delete for good"
        tone="danger"
        busy={deleting}
        finalFocus={() => (goneForGood.current ? addRef.current : true)}
        onConfirm={() => forGood && void removeForGood(forGood)}
      >
        The file is removed now and can't be restored.
      </ConfirmDialog>
    </section>
  );
}

/** The list with these in this order; the others keep their places after them. */
const inOrder = (list: Attachment[], ids: string[]) => {
  const place = (item: Attachment) => {
    const at = ids.indexOf(item.id);
    return at < 0 ? ids.length : at;
  };
  return [...list].sort((a, b) => place(a) - place(b));
};

/** In the toast: brings the file back, once. */
function Undo({ onUndo }: { onUndo: () => Promise<boolean> }): ReactNode {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  if (state === "done") return <span role="status">It is back.</span>;
  return (
    <button
      type="button"
      disabled={state === "busy"}
      className="rounded font-medium underline focus-visible:outline-2 focus-visible:outline-primary-600"
      onClick={async () => {
        setState("busy");
        setState((await onUndo()) ? "done" : "idle");
      }}
    >
      Undo
    </button>
  );
}

/** Saved when the field is left, or with Enter. */
function Caption({
  layerId,
  item,
  onSaved,
  onRefused,
}: {
  layerId: string;
  item: Attachment;
  onSaved: (saved: Attachment) => void;
  /** Whether the refusal is told elsewhere. */
  onRefused: (error: unknown) => boolean;
}) {
  const stored = item.caption ?? "";
  const onServer = useRef(stored);
  onServer.current = stored;
  /** What was typed and isn't saved yet; null: the stored caption shows. */
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const latest = useRef<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const id = useId();
  const name = nameOf(item);

  const type = (text: string) => {
    latest.current = text;
    setDraft(text);
    setError(null);
  };

  async function save() {
    const text = latest.current;
    if (text === null || busy.current) return;
    if (text.trim() === onServer.current) {
      latest.current = null;
      setDraft(null);
      setError(null);
      return;
    }
    busy.current = true;
    let saved = false;
    try {
      const { attachment } = await api<{ attachment: Attachment }>(
        attachmentPath(layerId, item.id),
        { method: "PATCH", body: { caption: text.trim() || null } },
      );
      saved = true;
      onServer.current = attachment.caption ?? "";
      onSaved(attachment);
      setError(null);
      // What was typed since stays.
      if (latest.current === text) {
        latest.current = null;
        setDraft(null);
      }
    } catch (caught) {
      const told = onRefused(caught);
      const message = messageOf(caught);
      if (mounted.current) setError(message);
      else if (!told) toast.error(message, `The caption of ${name} was not saved`);
    } finally {
      busy.current = false;
    }
    // The field was left, or its form closed, while an earlier text was being saved.
    if (saved && latest.current !== null && document.activeElement?.id !== id) void save();
  }

  return (
    <div>
      <Input
        id={id}
        aria-label={`Caption of ${name}`}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        placeholder="Caption"
        maxLength={MAX_CAPTION}
        value={draft ?? stored}
        onChange={(event) => type(event.target.value)}
        onBlur={() => void save()}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void save();
          }
        }}
        className="py-1 text-xs"
      />
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
