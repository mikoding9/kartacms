/**
 * Keeps the editor's draft on the server (D-207): about half a second after a
 * change, one request at a time, with the latest state. So closing the tab
 * loses nothing, and the preview can follow.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "../../api/client.ts";
import type { MapSaveBody } from "../../api/types.ts";
import { type MapDraft, sameDraft } from "../draft.ts";
import { groupsOf, itemsFrom, layersOf } from "../items.ts";
import { noteOnMap, useLastMap } from "../lastMap.ts";

/** A change is sent this long after it; those until then go with it. */
export const KEEP_MS = 500;
const RETRY_MS = 5000;

/** The draft as the API keeps it: like a save, with texts as they were typed. */
export type DraftDoc = Omit<MapSaveBody, "revision">;

interface ServerDraft {
  id: string;
  version: number;
  baseRevision: number;
  doc: DraftDoc | null;
  updatedAt: string;
}

export function docFromDraft({ items, description, ...rest }: MapDraft): DraftDoc {
  return {
    ...rest,
    description,
    basemapId: rest.noBasemap ? null : rest.basemapId,
    layers: layersOf(items),
    groups: groupsOf(items),
  };
}

export function draftFromDoc({
  layers,
  groups,
  description,
  design = null,
  ...rest
}: DraftDoc): MapDraft {
  return { ...rest, design, description: description ?? "", items: itemsFrom(layers, groups) };
}

/** Unsaved changes from before, for the author to go on with or not. */
export interface DraftOffer {
  draft: MapDraft;
  updatedAt: string;
  /** The map was saved after they were begun. */
  outdated: boolean;
  /** This tab kept it, and nobody saved the map since: no need to ask. */
  own: boolean;
}

export type KeepState =
  /** Not known yet, or this server keeps no drafts. */
  | "off"
  /** All that changed is on the server. */
  | "kept"
  | "pending"
  /** The last try failed; another follows. */
  | "failed"
  /** Another tab changed the draft: nothing is sent until the author decides. */
  | "elsewhere";

export interface ServerDraftState {
  state: KeepState;
  offer: DraftOffer | null;
  /** What was there before is known and dealt with: the editor may change the draft by itself. */
  ready: boolean;
  /** Ends the offer; what is in the editor counts from here on. */
  settle: () => void;
  /** After "elsewhere": this tab's changes replace the other's. */
  takeOver: () => void;
  /** The draft's id for the preview, made if there is none yet. */
  open: () => Promise<string>;
  id: string | null;
}

export function useServerDraft({
  mapId,
  enabled,
  revision,
  draft,
  saved,
}: {
  mapId: string;
  enabled: boolean;
  revision: number;
  draft: MapDraft;
  saved: MapDraft;
}): ServerDraftState {
  const url = `/api/maps/${encodeURIComponent(mapId)}/draft`;
  const [state, setState] = useState<KeepState>("off");
  const [offer, setOffer] = useState<DraftOffer | null>(null);
  const [id, setId] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const now = useRef({ revision, draft, saved });
  now.current = { revision, draft, saved };
  /** What the server has: null for no row. */
  const server = useRef<Pick<ServerDraft, "id" | "version"> | null>(null);
  /** The doc sent last, as JSON; undefined: whatever is there must be replaced. */
  const sent = useRef<string | undefined>("null");
  const running = useRef<Promise<void> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const paused = useRef(true);
  const mounted = useRef(true);

  const current = useCallback((): DraftDoc | null => {
    const { draft, saved } = now.current;
    return sameDraft(draft, saved) ? null : docFromDraft(draft);
  }, []);

  const put = useCallback(
    async (doc: DraftDoc | null) => {
      const answer = await api<Pick<ServerDraft, "id" | "version">>(url, {
        method: "PUT",
        body: {
          version: server.current?.version ?? null,
          baseRevision: now.current.revision,
          doc,
        },
      });
      server.current = answer;
      noteOnMap(mapId, { draft: { id: answer.id, version: answer.version } });
      sent.current = JSON.stringify(doc);
      if (mounted.current) setId(answer.id);
    },
    [url, mapId],
  );

  /** Sends what isn't there yet, until nothing is left. */
  const flush = useCallback((): Promise<void> => {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (running.current) return running.current;
    const run = async () => {
      try {
        while (!paused.current) {
          const doc = current();
          if (JSON.stringify(doc) === sent.current) break;
          await put(doc);
        }
        if (mounted.current && !paused.current) setState("kept");
      } catch (error) {
        const elsewhere = error instanceof ApiError && error.code === "draft_changed";
        if (elsewhere) paused.current = true;
        if (!mounted.current) return;
        setState(elsewhere ? "elsewhere" : "failed");
        if (!elsewhere) timer.current = setTimeout(() => void flush(), RETRY_MS);
      }
    };
    // Cleared after it is set, also when there was nothing to send.
    const all = run().finally(() => {
      running.current = null;
    });
    running.current = all;
    return all;
  }, [current, put]);

  const schedule = useCallback(() => {
    if (paused.current || timer.current !== undefined) return;
    if (JSON.stringify(current()) === sent.current && !running.current) return;
    setState("pending");
    timer.current = setTimeout(() => void flush(), KEEP_MS);
  }, [current, flush]);

  useEffect(() => {
    mounted.current = true;
    if (!enabled) return;
    let cancelled = false;
    api<{ draft: ServerDraft | null }>(url).then(
      ({ draft: found }) => {
        if (cancelled) return;
        setAsked(true);
        server.current = found && { id: found.id, version: found.version };
        sent.current = JSON.stringify(found?.doc ?? null);
        if (found) setId(found.id);
        const before = found?.doc && draftFromDoc(found.doc);
        if (found && before && !sameDraft(before, now.current.saved)) {
          const outdated = found.baseRevision !== now.current.revision;
          const { last } = useLastMap.getState();
          const kept = last?.mapId === mapId ? last.draft : undefined;
          setOffer({
            draft: before,
            updatedAt: found.updatedAt,
            outdated,
            own: !outdated && kept?.id === found.id && kept.version === found.version,
          });
          return;
        }
        paused.current = false;
        setState("kept");
        schedule();
      },
      // Without drafts the editor works as it is: they are lost with the tab.
      () => {
        if (!cancelled) setAsked(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [url, mapId, enabled, schedule]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: any change of the draft or of what is saved.
  useEffect(schedule, [draft, saved, schedule]);

  // The last half second goes out as the editor closes.
  useEffect(
    () => () => {
      mounted.current = false;
      if (timer.current !== undefined) void flush();
    },
    [flush],
  );

  return {
    state,
    offer,
    ready: asked && offer === null,
    id,
    settle: useCallback(() => {
      setOffer(null);
      paused.current = false;
      setState("kept");
      schedule();
    }, [schedule]),
    takeOver: useCallback(() => {
      api<{ draft: ServerDraft | null }>(url).then(
        ({ draft: found }) => {
          server.current = found && { id: found.id, version: found.version };
          sent.current = undefined;
          paused.current = false;
          void flush();
        },
        () => setState("elsewhere"),
      );
    }, [url, flush]),
    open: useCallback(async () => {
      if (!paused.current) await flush();
      if (!server.current) await put(current());
      if (!server.current) throw new Error("no draft");
      return (server.current as Pick<ServerDraft, "id">).id;
    }, [flush, put, current]),
  };
}
