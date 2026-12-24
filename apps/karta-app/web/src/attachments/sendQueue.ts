/**
 * Sends photos and PDFs to features (D-186), at most three at once. One queue
 * belongs to the Data tab, not to a form: sending goes on when the form closes or
 * another feature is chosen.
 *
 * A file is recorded (POST), put straight into storage, and completed, after which
 * the server lists it. Files added to a feature that isn't saved yet are held until
 * `release` says which feature it became. A target holds the `data` its id is of, so
 * a file never lands on another feature after a replace.
 */
import { ApiError, api } from "../api/client.ts";
import { put, StorageError } from "../uploads/uploadFile.ts";
import { attachmentType } from "./files.ts";
import type { Attachment } from "./types.ts";

export interface Target {
  id: string | number;
  data: string;
}

export interface Sending {
  key: string;
  /** Null: a feature that isn't saved yet. */
  target: Target | null;
  file: File;
  status: "held" | "waiting" | "sending" | "finishing" | "failed";
  /** Bytes sent so far. */
  loaded: number;
  /** Its record on the server, which the feature's list may hold too. */
  attachmentId: string | null;
  error: string | null;
  canRetry: boolean;
  /** Refused because the layer's data was, or is being, replaced. */
  dataChanged: DataChange | null;
}

export type DataChange = "replaced" | "replacing";

export const MAX_AT_ONCE = 3;

export const sameTarget = (a: Target | null, b: Target | null) =>
  a === b || (a !== null && b !== null && String(a.id) === String(b.id) && a.data === b.data);

/** Whether a refusal means that the layer's data was, or is being, replaced. */
export function dataChange(error: unknown): DataChange | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === "data_replaced") return "replaced";
  return error.code === "replace_active" ? "replacing" : null;
}

/** Refusals that sending the same file again can't change. */
const FINAL = new Set([
  "heic_not_supported",
  "unsupported_format",
  "empty_file",
  "file_too_large",
  "invalid_body",
  "data_replaced",
  "attachments_off",
  "write_required",
  "row_not_editable",
  "item_not_found",
  "layer_not_found",
  "not_editable",
]);

/** No connection, or a server in trouble: it may have done it all the same. */
const isPassing = (error: unknown) =>
  error instanceof ApiError &&
  (error.status === 0 || error.status === 401 || error.status === 429 || error.status >= 500);

export const attachmentPath = (layerId: string, id: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/attachments/${encodeURIComponent(id)}`;

export const featureAttachmentsPath = (layerId: string, fid: string | number) =>
  `/api/layers/${encodeURIComponent(layerId)}/items/${encodeURIComponent(String(fid))}/attachments`;

interface Created {
  attachment: Attachment;
  upload: { url: string; headers: Record<string, string>; expiresAt: string };
}

/** What a run needs beside what is shown. */
interface Run {
  abort: AbortController;
  running: boolean;
  /** The file is in storage: only `complete` is left. */
  arrived: boolean;
}

export type SendQueue = ReturnType<typeof createSendQueue>;

export function createSendQueue({
  layerId,
  onSent,
  createXhr = () => new XMLHttpRequest(),
}: {
  layerId: string;
  /** The file is there and being processed; called just before it leaves the queue. */
  onSent: (target: Target, attachment: Attachment) => void;
  createXhr?: () => XMLHttpRequest;
}) {
  let items: readonly Sending[] = [];
  const runs = new Map<string, Run>();
  const listeners = new Set<() => void>();
  const discardListeners = new Set<() => void>();
  let nextKey = 0;
  let running = 0;
  // One after the other, so that the files get the order they were chosen in.
  let creating: Promise<unknown> = Promise.resolve();

  const set = (next: readonly Sending[]) => {
    items = next;
    for (const listener of listeners) listener();
  };
  const patch = (key: string, change: Partial<Sending>) =>
    set(items.map((item) => (item.key === key ? { ...item, ...change } : item)));

  /** Best effort: the server drops a record whose file never comes too. */
  const discard = (id: string | null) => {
    if (id === null) return;
    void api(`${attachmentPath(layerId, id)}?forGood=true`, { method: "DELETE" })
      .catch(() => undefined)
      .then(() => {
        for (const listener of discardListeners) listener();
      });
  };

  function pump() {
    for (const item of items) {
      if (running >= MAX_AT_ONCE) return;
      const run = runs.get(item.key);
      if (item.status === "waiting" && item.target && run && !run.running) {
        void send(item, item.target, run);
      }
    }
  }

  async function send(item: Sending, target: Target, run: Run) {
    const { key, file } = item;
    const { signal } = run.abort;
    const stopIfCancelled = () => {
      if (signal.aborted) throw new DOMException("Cancelled.", "AbortError");
    };
    let id = item.attachmentId;
    run.running = true;
    running += 1;
    patch(key, { status: run.arrived ? "finishing" : "sending", loaded: 0 });
    try {
      if (!run.arrived) {
        const turn = creating.then(() => {
          stopIfCancelled();
          // Not aborted under way: its answer has the id to delete.
          return api<Created>(featureAttachmentsPath(layerId, target.id), {
            method: "POST",
            body: {
              data: target.data,
              filename: file.name.slice(-255),
              size: file.size,
              contentType: attachmentType(file),
            },
          });
        });
        creating = turn.catch(() => undefined);
        const { attachment, upload } = await turn;
        id = attachment.id;
        stopIfCancelled();
        patch(key, { attachmentId: id });
        const progress = (loaded: number) => patch(key, { loaded });
        await put(createXhr, upload.url, file, upload.headers, progress, signal);
        run.arrived = true;
        stopIfCancelled();
        patch(key, { status: "finishing", loaded: file.size });
      }
      const { attachment } = await api<{ attachment: Attachment }>(
        `${attachmentPath(layerId, id ?? "")}/complete`,
        { method: "POST" },
      );
      stopIfCancelled();
      onSent(target, attachment);
      runs.delete(key);
      set(items.filter((other) => other.key !== key));
    } catch (error) {
      if (signal.aborted) {
        discard(id);
        return;
      }
      if (!run.arrived || !isPassing(error)) {
        // From the start next time.
        discard(id);
        id = null;
        run.arrived = false;
      }
      const known = error instanceof ApiError || error instanceof StorageError;
      patch(key, {
        status: "failed",
        attachmentId: id,
        error: known ? error.message : "Something went wrong. Try again.",
        canRetry: !(error instanceof ApiError && FINAL.has(error.code)),
        dataChanged: dataChange(error),
      });
    } finally {
      run.running = false;
      running -= 1;
      pump();
    }
  }

  function cancelWhere(which: (item: Sending) => boolean) {
    const gone = items.filter(which);
    if (gone.length === 0) return;
    set(items.filter((item) => !gone.includes(item)));
    for (const { key, attachmentId } of gone) {
      const run = runs.get(key);
      runs.delete(key);
      // A run under way deletes its own record once it has stopped.
      if (run?.running) run.abort.abort();
      else discard(attachmentId);
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Called once a record given up here is deleted on the server, or could not be. */
    onDiscarded(listener: () => void) {
      discardListeners.add(listener);
      return () => {
        discardListeners.delete(listener);
      };
    },
    /** The same array until something changes. */
    items: () => items,

    /** Adds files; one with a problem stays in the list with it, and is never sent. */
    add(target: Target | null, files: readonly { file: File; problem: string | null }[]) {
      const added = files.map(({ file, problem }): Sending => {
        nextKey += 1;
        const key = `send-${nextKey}`;
        runs.set(key, { abort: new AbortController(), running: false, arrived: false });
        return {
          key,
          target,
          file,
          status: problem !== null ? "failed" : target ? "waiting" : "held",
          loaded: 0,
          attachmentId: null,
          error: problem,
          canRetry: false,
          dataChanged: null,
        };
      });
      set([...items, ...added]);
      pump();
    },

    /** The new feature was saved: its files go to it. */
    release(target: Target) {
      cancelWhere((item) => item.target === null && item.status !== "held");
      set(
        items.map((item) =>
          item.status === "held" ? { ...item, target, status: "waiting" as const } : item,
        ),
      );
      pump();
    },

    retry(key: string) {
      const item = items.find((one) => one.key === key);
      if (item?.status !== "failed" || !item.canRetry) return;
      patch(key, { status: "waiting", error: null, dataChanged: null });
      pump();
    },

    cancel: (key: string) => cancelWhere((item) => item.key === key),
    /** Null: those of the feature that wasn't saved. */
    cancelFor: (target: Target | null) => cancelWhere((item) => sameTarget(item.target, target)),
    cancelFailed: (target: Target) =>
      cancelWhere((item) => item.status === "failed" && sameTarget(item.target, target)),
    cancelAll: () => cancelWhere(() => true),
  };
}
