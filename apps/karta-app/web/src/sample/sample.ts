/**
 * "Try it with sample data" (D-219): the person's own sample data, and which of its two
 * dialogs is open. Any button may open one; SampleDialogs is mounted once, by AppShell.
 */
import { useCallback, useEffect, useRef } from "react";
import useSWR, { useSWRConfig } from "swr";
import { create } from "zustand";
import type { ApiError } from "../api/client.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";

export const SAMPLE_KEY = "/api/sample";
export const REMOVAL_KEY = "/api/sample/removal";
/** The map is made a moment after the load, which no job event tells. */
const POLL_MS = 1500;

export interface SampleRef {
  id: string;
  title: string;
}

/** What GET /api/sample answers in `sample`. */
export interface Sample {
  state: "loading" | "failed" | "ready" | "removing";
  error: string | null;
  /** 0 to 1. */
  progress: number;
  map: SampleRef | null;
  layers: SampleRef[];
  /** A removal left only what other maps use. */
  kept: boolean;
}

/** What GET /api/sample/removal answers in `removal`. */
export interface SampleRemoval {
  map: (SampleRef & { public: boolean; shared: boolean }) | null;
  layers: (SampleRef & {
    public: boolean;
    stays: boolean;
    usedBy: SampleRef[];
    usedByOthers: number;
  })[];
  changed: boolean;
  unsaved: boolean;
  refused: { code: string; message: string } | null;
}

/** The map in the editor, with its page around it, which says what to try. */
export const sampleMapHref = (map: { id: string }) => `/maps/${map.id}?page`;

interface SampleDialog {
  open: "load" | "remove" | null;
  show: (dialog: "load" | "remove") => void;
  close: () => void;
}

export const useSampleDialog = create<SampleDialog>()((set) => ({
  open: null,
  show: (open) => set({ open }),
  close: () => set({ open: null }),
}));

/** The person's sample data, followed while it loads; undefined until it is known. */
export function useSample(enabled = true) {
  const user = useCurrentUser();
  const { data, error, mutate } = useSWR<{ sample: Sample | null }, ApiError>(
    enabled && can(user, "manage_layers") ? SAMPLE_KEY : null,
    { refreshInterval: (answer) => (answer?.sample?.state === "loading" ? POLL_MS : 0) },
  );
  return { sample: data?.sample, error, mutate };
}

/** Loads again what lists maps, layers and files, wherever it is shown. */
export function useRefreshLists() {
  const { mutate } = useSWRConfig();
  return useCallback(
    () =>
      mutate(
        (key) =>
          typeof key === "string" && /^\/api\/(stats|maps|layers|uploads|jobs)(?=$|\?)/.test(key),
      ),
    [mutate],
  );
}

/** Calls `onReady` once the data is there, if it wasn't when this began to look. */
export function useSampleReady(sample: Sample | null | undefined, onReady: (s: Sample) => void) {
  // Undefined: not known yet. A quick load may never be seen under way.
  const before = useRef<Sample["state"] | "none" | undefined>(undefined);
  const latest = useRef(onReady);
  latest.current = onReady;
  useEffect(() => {
    if (sample === undefined) return;
    const waited = before.current !== undefined && before.current !== "ready";
    before.current = sample?.state ?? "none";
    if (waited && sample?.state === "ready") latest.current(sample);
  }, [sample]);
}
