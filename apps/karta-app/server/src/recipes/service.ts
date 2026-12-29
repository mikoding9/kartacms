/** Layers made from other layers (D-253), for the routes. */
import type { Recipe, RecipeCheck } from "@karta/job-types/recipe";
import type { CurrentUser } from "../auth/guard.js";
import type { JobRow } from "../jobs/service.js";
import type { Manager } from "../permissions/manage.js";
import type { PersonRef } from "../users/names.js";
import type { MadeLayer, Stopped } from "./made.js";

export interface CheckedRecipe extends Pick<RecipeCheck, "steps" | "problems"> {
  /** Of the recipe's layers, those the person can open. */
  sources: { id: string; title: string }[];
}

export interface NewRecipe {
  title: string;
  teamId: string | null;
  recipe: unknown;
  follow: boolean;
}

export interface RecipeChange {
  recipe?: unknown;
  follow?: boolean | undefined;
  /** Make the layer again now; when left out, if the recipe is another one. */
  run?: boolean | undefined;
}

export interface RecipeSource {
  /** Of a layer that the person can't open: made up, and the same as in `recipe`. */
  id: string;
  title: string | null;
  readable: boolean;
  /** The layer's present data were made from this source as it is now. */
  current: boolean;
}

/** The recipe of a made layer, as one person may see it. */
export interface RecipeView {
  recipe: Recipe;
  sources: RecipeSource[];
  current: boolean;
  follow: boolean;
  stopped: Stopped | null;
  owner: PersonRef | null;
  madeAt: Date;
  /** Features after the source and after each step. */
  stepCounts: number[];
  bytes: number;
  lastRun: {
    status: "running" | "ok" | "unchanged" | "failed" | "cancelled";
    startedAt: Date | null;
    endedAt: Date | null;
    error: string | null;
    jobId: string | null;
  } | null;
}

export interface RecipeService {
  /** What each step gives and what is wrong. `layerId`: the made layer it is for, if any. */
  check(recipe: unknown, user: CurrentUser, layerId?: string | undefined): Promise<CheckedRecipe>;
  create(input: NewRecipe, user: CurrentUser): Promise<JobRow>;
  /** 404 recipe_not_found for a layer without one. */
  get(layerId: string, user: CurrentUser): Promise<RecipeView>;
  /** The person's rights count from now on. */
  change(layerId: string, change: RecipeChange, user: CurrentUser): Promise<RecipeView>;
  /** As `change`, with nothing but `run`. */
  run(layerId: string, user: CurrentUser): Promise<RecipeView>;
  /** The layer keeps its data and is an ordinary one from now on. */
  remove(layerId: string, user: Manager): Promise<void>;
  /** The layers made from this one that the person can open. */
  madeFrom(layerId: string, user: CurrentUser): Promise<MadeLayer[]>;
}
