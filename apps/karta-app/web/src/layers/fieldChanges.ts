/**
 * Adding, renaming and removing a field of an uploaded layer (D-178), followed from
 * any tab of the layer's page. The worker does it as a `layer_fields` job;
 * `useFollowFieldChanges` watches it, and the ones other people start, loads the
 * layer again when it ends, and only then lets go: until that moment
 * `useFieldChanges().job` is set, and forms that name fields hold their Save, so
 * that a form never sends the names from before the change.
 *
 * `useFollowRename` carries what is unsaved in a form over to the new name, in the
 * same render that brings the layer with it.
 */
import { useEffect, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { create } from "zustand";
import {
  isJobActive,
  jobRefreshInterval,
  progressInJob,
  usePolledSWR,
} from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { FieldChangeResult, FieldType, Job, Layer } from "../api/types.ts";
import { isJobFinished, useJobEvents } from "../notifications/events.ts";
import { useStoreLayer } from "./shared.tsx";

export type FieldChange =
  | { action: "add"; name: string; type: FieldType }
  | { action: "rename"; name: string; newName: string }
  | { action: "remove"; name: string };

export interface FieldOutcome {
  jobId: string;
  change: FieldChange;
  status: "succeeded" | "failed" | "cancelled";
  error: string | null;
  /** What the job says it did; null when it did not succeed. */
  result: FieldChangeResult | null;
}

interface LayerChanges {
  /** The change being made; `change` is null when it was started elsewhere. */
  job: { id: string; change: FieldChange | null } | null;
  /** The last rename, from its start on: the layer can show it before the job is seen to end. */
  rename: { from: string; to: string } | null;
  /** How the last change started here ended. */
  outcome: FieldOutcome | null;
  /** Raised by each change that was made. */
  version: number;
}

const NONE: LayerChanges = { job: null, rename: null, outcome: null, version: 0 };

const useStore = create<{ layers: Record<string, LayerChanges> }>()(() => ({ layers: {} }));

function patch(layerId: string, update: Partial<LayerChanges>) {
  useStore.setState(({ layers }) => ({
    layers: { ...layers, [layerId]: { ...(layers[layerId] ?? NONE), ...update } },
  }));
}

/** Jobs already dealt with: their last event can arrive after the poll saw them end. */
const settled = new Set<string>();

export function resetFieldChangesForTests(): void {
  settled.clear();
  useStore.setState({ layers: {} });
}

export const useFieldChanges = (layerId: string): LayerChanges =>
  useStore((state) => state.layers[layerId] ?? NONE);

export const clearFieldOutcome = (layerId: string) => patch(layerId, { outcome: null });

const layerKey = (layerId: string) => `/api/layers/${encodeURIComponent(layerId)}`;
const fieldKey = (layerId: string, name: string) =>
  `${layerKey(layerId)}/fields/${encodeURIComponent(name)}`;
const jobKey = (jobId: string) => `/api/jobs/${encodeURIComponent(jobId)}`;
export const fieldUsageKey = (layerId: string, name: string) => `${fieldKey(layerId, name)}/usage`;

/** Sends a change and starts following its job. Throws what the server refuses. */
export function useStartFieldChange(layerId: string) {
  const { mutate } = useSWRConfig();
  return async (change: FieldChange): Promise<void> => {
    const { job } =
      change.action === "add"
        ? await api<{ job: Job }>(`${layerKey(layerId)}/fields`, {
            method: "POST",
            body: { name: change.name, type: change.type },
          })
        : await api<{ job: Job }>(
            fieldKey(layerId, change.name),
            change.action === "rename"
              ? { method: "PATCH", body: { name: change.newName } }
              : { method: "DELETE" },
          );
    await mutate(jobKey(job.id), { job }, { revalidate: false });
    void mutate("/api/jobs");
    patch(layerId, {
      job: { id: job.id, change },
      outcome: null,
      ...(change.action === "rename" && { rename: { from: change.name, to: change.newName } }),
    });
  };
}

/** Running and waiting field changes, of any layer the caller manages. */
const ACTIVE_KEY = "/api/jobs?type=layer_fields&status=queued,running&limit=100";
const RETRY_MS = 2000;

/** Mounted once on a layer's page, for whoever may change its fields. */
export function useFollowFieldChanges(layer: Layer, enabled: boolean): void {
  const { mutate } = useSWRConfig();
  const storeLayer = useStoreLayer();
  const { id, slug } = layer;
  const { job: tracked } = useFieldChanges(id);

  // One that was already running when the page opened.
  const { data: active } = useSWR<{ jobs: Job[] }, ApiError>(enabled ? ACTIVE_KEY : null);
  const running = active?.jobs.find((job) => job.layerId === id && isJobActive(job));
  const runningId = running?.id;
  useEffect(() => {
    if (runningId && !tracked) patch(id, { job: { id: runningId, change: null } });
  }, [id, runningId, tracked]);

  // One that somebody starts, or runs again, while it is open.
  useJobEvents((event) => {
    if (event.type !== "layer_fields" || event.layerId !== id || tracked) return;
    if (isJobFinished(event.status) && settled.has(event.id)) return;
    // What is cached can be the end of an earlier attempt.
    void mutate(jobKey(event.id), undefined, { revalidate: false });
    patch(id, { job: { id: event.id, change: null } });
  }, enabled);

  const { data, error } = usePolledSWR<{ job: Job }>(
    enabled && tracked ? jobKey(tracked.id) : null,
    jobRefreshInterval,
    { matchEvent: (event) => event.id === tracked?.id, progressIn: progressInJob },
  );
  const job = data && data.job.id === tracked?.id ? data.job : null;
  // A job that can't be read any more says nothing: look at the layer.
  const gone = error?.status === 404 || error?.status === 403;
  const ended = job && !isJobActive(job) ? job.status : gone ? "gone" : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once for each change that ends.
  useEffect(() => {
    if (!tracked || !ended) return;
    let live = true;
    const settle = async () => {
      const { change } = tracked;
      const changed = ended === "succeeded" || ended === "gone";
      const result = ended === "succeeded" ? (job?.result as FieldChangeResult | null) : null;
      // Somebody else's rename is known only now.
      if (!change && result?.action === "rename" && result.new_name) {
        patch(id, { rename: { from: result.name, to: result.new_name } });
      }
      while (changed && live) {
        try {
          const answer = await api<{ layer: Layer }>(layerKey(id));
          if (live) await storeLayer(answer.layer);
          break;
        } catch (cause) {
          if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
            // Deleted, or not theirs any more: let the page say so.
            void mutate(layerKey(id));
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        }
      }
      if (changed) await reload();
      if (!live) return;
      settled.add(tracked.id);
      // The list from before would bring the job back.
      void mutate(ACTIVE_KEY, { jobs: [] });
      const { version } = useStore.getState().layers[id] ?? NONE;
      patch(id, {
        job: null,
        ...(changed ? { version: version + 1 } : { rename: null }),
        outcome:
          change && ended !== "gone"
            ? {
                jobId: tracked.id,
                change,
                status: ended as FieldOutcome["status"],
                error: job?.error ?? null,
                result,
              }
            : null,
      });
    };
    /**
     * Everything else that names the layer's fields. An editor starts from what is
     * cached, so nothing from before may stay there; what is on screen is replaced
     * without a gap, so that no form is taken down with what is unsaved in it.
     */
    const reload = async () => {
      const own = `${layerKey(id)}/`;
      const keys: string[] = [];
      const drop = (key: string) =>
        key.startsWith(`${own}items`) ||
        key.startsWith(`${own}fields/`) ||
        key.startsWith(`/ogc/collections/${encodeURIComponent(slug)}/`) ||
        key.startsWith("/api/maps");
      await mutate((key) => {
        if (typeof key === "string" && key.startsWith(own) && !drop(key)) keys.push(key);
        return false;
      });
      void mutate((key) => typeof key === "string" && drop(key), undefined, { revalidate: true });
      void mutate((key) => key === "/api/jobs" || key === "/api/teams");
      await Promise.all(
        keys.map((key) => mutate(key, api(key), { revalidate: false }).catch(() => undefined)),
      );
    };
    void settle();
    return () => {
      live = false;
    };
  }, [id, tracked, ended]);
}

/**
 * Calls `apply(from, to)` while rendering, once, when the layer first comes with a
 * field under its new name. `apply` may only set state of the calling component.
 */
export function useFollowRename(
  layer: Pick<Layer, "id" | "attributes">,
  apply: (from: string, to: string) => void,
): void {
  const { rename } = useFieldChanges(layer.id);
  const [applied, setApplied] = useState<LayerChanges["rename"]>(null);
  if (!rename || rename === applied) return;
  const has = (name: string) => layer.attributes.some((attribute) => attribute.name === name);
  if (has(rename.from) || !has(rename.to)) return;
  setApplied(rename);
  apply(rename.from, rename.to);
}

const NAMES_FIELDS = new Set([
  "invalid_fields",
  "invalid_popup_title",
  "invalid_feature_id_column",
  "invalid_time_attribute",
  "invalid_search_attributes",
]);

/**
 * After a refused save of settings that name fields: loads the layer as it is now, and
 * says whether the refusal came from a field in `names` that is gone (or `fields_changed`).
 */
export function useFieldsChanged(layerId: string) {
  const storeLayer = useStoreLayer();
  return async (error: unknown, names: readonly string[]): Promise<boolean> => {
    if (!(error instanceof ApiError)) return false;
    const changed = error.code === "fields_changed";
    if (!changed && !NAMES_FIELDS.has(error.code)) return false;
    try {
      const { layer } = await api<{ layer: Layer }>(layerKey(layerId));
      await storeLayer(layer);
      const now = new Set(layer.attributes.map((attribute) => attribute.name));
      return changed || names.some((name) => !now.has(name));
    } catch {
      return changed;
    }
  };
}
