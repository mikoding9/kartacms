/**
 * /preview/<draft> (D-207): the visitor's page, drawn from a draft that someone
 * is editing, and following it, or from an earlier version of a map (D-217). It is the viewer itself with another style, so it
 * shows what visitors will get. For those who are signed in and may edit the
 * map; tiles are read with their own rights.
 */
import type { Map as MapLibreMap, StyleSpecification } from "maplibre-gl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LuEye, LuX } from "react-icons/lu";
import { APP_NAME } from "../brand/name.ts";
import { openDraftStream } from "./draftStream.ts";
import { type DraftNote, fetchDraftStyle, readDraftNote, readViewerMeta } from "./style.ts";
import { KeyRejectedError, type MapTokenSource, startMapToken } from "./token.ts";
import { ViewerMap } from "./ViewerApp.tsx";

type Phase =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "gone" }
  | { kind: "unreadable" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; style: StyleSpecification };

const RETRY_MS = 5000;

export function PreviewApp({ id, fetch: fetchProp }: { id: string; fetch?: typeof fetch }) {
  const fetchImpl = useMemo<typeof fetch>(
    () => fetchProp ?? ((input, init) => fetch(input, init)),
    [fetchProp],
  );
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [connected, setConnected] = useState(true);
  const token = useRef<MapTokenSource | null>(null);
  const map = useRef<MapLibreMap | null>(null);
  /** What the page's own switch chose (D-203), and how to draw the page with it. */
  const basemap = useRef<string | null>(null);
  const reload = useRef(async () => {});

  useEffect(() => {
    let stopped = false;
    let busy = false;
    let again = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stream = () => {};
    const end = (kind: "signed-out" | "gone" | "unreadable") => {
      if (stopped) return;
      stream();
      setPhase({ kind });
    };
    const source = startMapToken(null, {
      fetch: fetchImpl,
      onRejected: () => end("signed-out"),
    });
    token.current = source;

    /** Reads the style; a change that comes meanwhile is read right after it. */
    const load = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      clearTimeout(retry);
      do {
        again = false;
        const result = await fetchDraftStyle(id, fetchImpl, basemap.current);
        if (stopped) return;
        if (result.kind === "ok") setPhase({ kind: "ready", style: result.style });
        else if (result.kind !== "failed") end(result.kind);
        else {
          // What is drawn already stays.
          const { message } = result;
          setPhase((now) => (now.kind === "ready" ? now : { kind: "failed", message }));
          retry = setTimeout(() => void load(), RETRY_MS);
        }
      } while (again);
      busy = false;
    };

    reload.current = load;

    source.ready.then(
      () => {
        if (stopped) return;
        void load();
        let first = true;
        stream = openDraftStream(id, {
          onVersion: () => {
            // The first says what `load` is just reading, unless it changed in between.
            if (first && busy) again = true;
            else void load();
            first = false;
          },
          onCamera: (view) => map.current?.easeTo({ ...view, duration: 400 }),
          onGone: () => void load(),
          onConnected: setConnected,
        });
      },
      (error: unknown) => {
        if (stopped) return;
        if (error instanceof KeyRejectedError) end("signed-out");
        else
          setPhase({
            kind: "failed",
            message: "The preview could not be opened. Reload the page.",
          });
      },
    );
    return () => {
      stopped = true;
      clearTimeout(retry);
      stream();
      source.stop();
      token.current = null;
    };
  }, [id, fetchImpl]);

  const style = phase.kind === "ready" ? phase.style : null;
  const meta = useMemo(() => (style ? readViewerMeta(style) : null), [style]);
  const note = useMemo(() => (style ? readDraftNote(style) : null), [style]);
  useEffect(() => {
    document.title = meta ? `Preview: ${meta.title}` : "Preview";
  }, [meta]);
  const getToken = useCallback(() => token.current?.current(), []);
  const refreshToken = useCallback(() => token.current?.refresh(), []);
  const onMap = useCallback((next: MapLibreMap | null) => {
    map.current = next;
  }, []);

  if (style && meta) {
    return (
      <>
        <ViewerMap
          style={style}
          meta={meta}
          embed={false}
          rowsAt={`/api/map-drafts/${encodeURIComponent(id)}/data/`}
          fetchImpl={fetchImpl}
          getToken={getToken}
          refreshToken={refreshToken}
          onMap={onMap}
          onBasemap={async (next) => {
            basemap.current = next;
            await reload.current();
            return true;
          }}
        />
        {note && <PreviewNote note={note} connected={connected} />}
      </>
    );
  }
  return (
    <main className="flex h-full items-center justify-center p-6 text-neutral-900">
      <div role="status" className="max-w-md text-center text-sm text-neutral-600">
        {phase.kind === "loading" && <p>Loading preview…</p>}
        {phase.kind === "failed" && <p>{phase.message}</p>}
        {phase.kind === "gone" && (
          <>
            <h1 className="text-lg font-semibold text-neutral-900">
              This preview is not available
            </h1>
            <p className="mt-2">
              It may have been deleted, or you may not edit its map. Open it again from the map's
              editor.
            </p>
          </>
        )}
        {phase.kind === "unreadable" && (
          <>
            <h1 className="text-lg font-semibold text-neutral-900">This version can't be shown</h1>
            <p className="mt-2">
              This version of {APP_NAME} can't read the design of its page, so it can't be restored
              either. The map itself is as it was.
            </p>
          </>
        )}
        {phase.kind === "signed-out" && (
          <>
            <h1 className="text-lg font-semibold text-neutral-900">Sign in to see this preview</h1>
            <p className="mt-2">
              <a href="/" target="_blank" rel="noopener" className="text-link underline">
                Sign in
              </a>
              , then reload this page.
            </p>
          </>
        )}
      </div>
    </main>
  );
}

const dateTime = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

const pill =
  "absolute bottom-2.5 left-2.5 z-20 rounded-lg border border-neutral-200 bg-surface text-xs text-neutral-700 shadow-md";

/** Says that this is no published page, and what visitors wouldn't see of it. */
function PreviewNote({ note, connected }: { note: DraftNote; connected: boolean }) {
  const [open, setOpen] = useState(true);
  const { kept } = note;
  // A version never changes, so it doesn't matter whether the page still hears of changes.
  const state = kept
    ? `Version of ${dateTime(kept.createdAt)}`
    : !connected
      ? "Reconnecting…"
      : note.unsaved
        ? "Not saved yet"
        : "As saved";
  const details = [
    ...(kept?.name ? [`“${kept.name}”`] : []),
    ...(note.closed.length > 0 ? [`Visitors don't see ${note.closed.join(", ")}.`] : []),
    ...(note.hidden > 0
      ? [
          note.hidden === 1
            ? `One layer is left out: ${kept ? "it was deleted, or " : ""}you can't read it.`
            : `${note.hidden} layers are left out: ${kept ? "deleted, or " : ""}you can't read them.`,
        ]
      : []),
  ];
  if (!open) {
    return (
      <button
        type="button"
        aria-label="About this preview"
        title="About this preview"
        onClick={() => setOpen(true)}
        className={`${pill} p-1.5`}
      >
        <LuEye className="size-4" aria-hidden />
      </button>
    );
  }
  return (
    <aside aria-label="Preview" className={`${pill} max-w-72 px-2.5 py-1.5`}>
      <div className="flex items-center gap-1.5">
        <LuEye className="size-3.5 shrink-0" aria-hidden />
        <p role="status">
          <strong className="font-semibold">Preview</strong> · {state}
        </p>
        <button
          type="button"
          aria-label="Hide this note"
          title="Hide this note"
          onClick={() => setOpen(false)}
          className="-mr-1 rounded p-0.5 hover:bg-neutral-100"
        >
          <LuX className="size-3.5" aria-hidden />
        </button>
      </div>
      {details.map((line) => (
        <p key={line} className="mt-1">
          {line}
        </p>
      ))}
    </aside>
  );
}
