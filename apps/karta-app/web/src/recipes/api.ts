/** What the recipe routes take and answer (D-253, D-254: experimental). */
import type { Recipe, RecipeProblem, RecipeShape } from "@karta/job-types/recipe";
import type { ToolManifest } from "@karta/job-types/tool";
import { useMemo } from "react";
import useSWR from "swr";
import { type ApiError, api } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { layerExportable } from "../exports/formats.ts";
import { useDebounced } from "../ui/useDebounced.ts";

/** POST /api/recipes/check */
export interface RecipeCheck {
  /** After the source, then after each step. */
  steps: RecipeShape[];
  problems: RecipeProblem[];
  sources: { id: string; title: string }[];
}

/** Why a made layer isn't made again by itself. */
export type RecipeStopped = "row_rule" | "source_gone" | "no_access" | "tool_gone" | "tool_changed";

/** GET /api/tools: the custom tools of this Karta (D-260, experimental). */
export interface InstalledTool {
  name: string;
  /** With the version, null until the tool has answered once. */
  title: string | null;
  description: string | null;
  version: string | null;
  /** As the operator states it. */
  image: string | null;
  state: "ok" | "unreachable" | "invalid";
  /** Why it can't be used. */
  message: string | null;
  seenAt: string | null;
  /** The last good one. */
  manifest: ToolManifest | null;
}
export const TOOLS_KEY = "/api/tools";

/** What a tool was given and reported when the layer was last made. Not checked. */
export interface UsedTool {
  /** The step's number, from 1. */
  step: number;
  name: string;
  version: string;
  image: string | null;
  /** Empty, as are `used` and `notes`, for who can't open every layer of the recipe. */
  params: Record<string, unknown>;
  /** The layer of each input but the first; null: not given. */
  inputs: Record<string, string | null>;
  used: Record<string, unknown>;
  notes: string[];
}

export interface RecipeSource {
  /** Of a layer the reader can't open: made up, and the same as in the recipe. */
  id: string;
  /** Null for a layer the reader can't open. A deleted one keeps its last title. */
  title: string | null;
  /** Nothing changed in it since the layer was made. */
  current: boolean;
  readable: boolean;
}

/** GET /api/layers/:id/recipe, for whoever manages the layer. */
export interface LayerRecipe {
  recipe: Recipe;
  sources: RecipeSource[];
  /** No source has changed, and none is gone. */
  current: boolean;
  follow: boolean;
  stopped: RecipeStopped | null;
  madeAt: string;
  /** Features of the source, then after each step. */
  stepCounts: number[];
  /** Empty without tools. Absent from older servers. */
  usedTools?: UsedTool[];
}

/** A layer made from another one: those the reader may see. */
export interface MadeLayer {
  id: string;
  title: string;
}

export const recipeKey = (layerId: string) => `/api/layers/${encodeURIComponent(layerId)}/recipe`;
export const madeLayersKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/made-layers`;

/** How long the recipe stays the same before the server is asked about it. */
const CHECK_DELAY_MS = 400;

/** What the server says of a finished recipe; nothing while it changes. `layerId`: the made layer. */
export function useRecipeCheck(recipe: Recipe | null, layerId?: string) {
  const now = recipe ? JSON.stringify(recipe) : null;
  const settled = useDebounced(now, CHECK_DELAY_MS);
  const asked = now !== null && settled === now ? now : null;
  const { data, error } = useSWR<RecipeCheck, ApiError>(
    asked && ["/api/recipes/check", asked],
    ([path, sent]: [string, string]) =>
      api<RecipeCheck>(path, { method: "POST", body: { recipe: JSON.parse(sent), layerId } }),
    { revalidateOnFocus: false, shouldRetryOnError: false },
  );
  return { check: data, error, checking: now !== null && !data && !error };
}

/** As far as the panel can tell; the server checks the rights and the row rules again. */
const usable = (layer: Layer): boolean =>
  (layer.kind === "vector" || layer.raster?.settings.kind === "data") &&
  layer.sourceType !== "remote" &&
  layer.access !== "rows" &&
  layer.hasRowRules !== true &&
  layerExportable(layer, layer.canManage);

/** Why it can't be used, or its manifest. One that can't be reached may be back for the run. */
const manifestOf = ({ state, message, manifest }: InstalledTool): ToolManifest | string =>
  manifest && state !== "invalid"
    ? manifest
    : `This tool can't be used now.${message ? ` ${message}` : ""}`;

/** The layers that a recipe can use, by title, and the installed tools. `except`: the made layer itself. */
export function useRecipeLayers(except?: string) {
  const { data, error, isLoading } = useSWR<{ layers: Layer[] }, ApiError>("/api/layers");
  // Without an answer there are none: everything else works.
  const installed = useSWR<{ tools: InstalledTool[] }, ApiError>(TOOLS_KEY, {
    shouldRetryOnError: false,
  });
  const tools = installed.data?.tools;
  return useMemo(() => {
    const layers = (data?.layers ?? [])
      .filter((layer) => layer.id !== except && usable(layer))
      .sort((a, b) => a.title.localeCompare(b.title));
    return {
      layers,
      byId: new Map(layers.map((layer) => [layer.id, layer])),
      manifests: new Map((tools ?? []).map((tool) => [tool.name, manifestOf(tool)])),
      error,
      isLoading: isLoading || installed.isLoading,
    };
  }, [data, tools, error, isLoading, installed.isLoading, except]);
}
export type RecipeLayers = ReturnType<typeof useRecipeLayers>;
