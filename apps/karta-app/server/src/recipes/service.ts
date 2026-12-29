/**
 * Layers made from other layers (D-253), as people make, change and read them. The runs
 * after the first go through the layer's schedule (schedules/runner.ts), which records
 * their jobs with recipes/run.ts.
 */
import { isDeepStrictEqual } from "node:util";
import {
  geometryFamily,
  type Recipe,
  type RecipeCheck,
  type RecipeStat,
  type RecipeStep,
  recipeLayers,
} from "@karta/job-types/recipe";
import type { RowRule } from "@karta/job-types/row-rule";
import { asc, eq, inArray, sql } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import type { DbOrTx, JobRow, JobService } from "../jobs/service.js";
import { assertManages, type Manager } from "../permissions/manage.js";
import { mayReadLayerSql } from "../permissions/managed.js";
import { refuseOpenJobs } from "../registry/open-jobs.js";
import { wantRun } from "../schedules/want.js";
import { assertUploadTeam, uploadRights } from "../uploads/access.js";
import { assertRoom, type StorageLimit } from "../uploads/limit.js";
import { type PersonRef, personRef } from "../users/names.js";
import type { MadeLayer, Stopped } from "./made.js";
import { bytesLeft, refuseSecondRun } from "./retry.js";
import { assertValid, chainProblem, type Judged, judge, lockRecipes } from "./rights.js";
import { type RecipeRow, recipeOf } from "./run.js";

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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const recipeNotFound = (id: string) =>
  new ApiError(404, "recipe_not_found", "This layer isn't made from other layers.", { id });

/** Stands for a layer that the reader can't open: the same one everywhere in an answer. */
const madeUpId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** The figure by its new name only. */
const hideField = ({ op, as }: RecipeStat): RecipeStat =>
  op === "count" ? { op, as } : { op, field: as, as };

/**
 * The recipe without what it says of layers that the reader can't open: their ids, which of
 * their features count, and what their fields are called.
 */
function hide(recipe: Recipe, hidden: ReadonlyMap<string, string>): Recipe {
  if (hidden.size === 0) return recipe;
  const nothingOfSource = hidden.has(recipe.source);
  const steps = recipe.steps.map((step): RecipeStep => {
    if (!("layer" in step)) {
      if (!nothingOfSource || step.tool === "buffer") return step;
      // To be shown only: no recipe may have a condition without a part.
      if (step.tool === "filter") return { ...step, where: { all: [] } as unknown as RowRule };
      return { ...step, ...(step.stats && { stats: step.stats.map(hideField) }) };
    }
    const layer = hidden.get(step.layer);
    if (layer === undefined) return step;
    const { where: _, ...rest } = step;
    if (rest.tool !== "join") return { ...rest, layer };
    return {
      ...rest,
      layer,
      ...(rest.take && { take: rest.take.map(({ as }) => ({ field: as, as })) }),
      ...(rest.stats && {
        stats: rest.stats.map(hideField),
      }),
    };
  });
  return { ...recipe, source: hidden.get(recipe.source) ?? recipe.source, steps };
}

const KIND_WORDS = { point: "points", line: "lines", polygon: "areas" };

/** That the recipe gives another kind of shape than the layer has, with its style. */
function otherKind(
  { steps }: Pick<RecipeCheck, "steps">,
  layer: Pick<typeof schema.layers.$inferSelect, "geometryType">,
): string | undefined {
  const gives = steps.at(-1)?.geometryFamily ?? null;
  const has = geometryFamily(layer.geometryType);
  if (gives === null || has === null || gives === has) return undefined;
  return `This recipe gives ${KIND_WORDS[gives]}, and this layer has ${KIND_WORDS[has]}. Make a new layer from it instead.`;
}

export function createRecipeService(
  db: Db,
  options: {
    jobs: Pick<JobService, "record" | "enqueue">;
    /** Begins a round at once where this replica does them (D-185). */
    wake?: (() => void) | undefined;
  } & StorageLimit,
): RecipeService {
  const { jobs } = options;

  /** The recipe in full, when this person may use it now; 422 invalid_recipe otherwise. */
  async function assertUsable(
    tx: DbOrTx,
    user: { id: string; isAdmin: boolean },
    recipe: unknown,
    layerId?: string,
  ): Promise<Judged & { recipe: Recipe }> {
    const judged = await judge(tx, user, recipe, { lock: true });
    assertValid(judged.problems);
    if (judged.recipe === null) throw new Error("A recipe without problems was not returned.");
    const chain = await chainProblem(tx, recipeLayers(recipe), layerId);
    if (chain) assertValid([chain]);
    return { ...judged, recipe: judged.recipe };
  }

  async function view(tx: DbOrTx, row: RecipeRow, user: CurrentUser): Promise<RecipeView> {
    const ids = recipeLayers(row.recipe);
    const l = schema.layers;
    const layers = await tx
      .select({
        id: l.id,
        title: l.title,
        revision: l.revision,
        readable: mayReadLayerSql(sql`${l}.id`, user.id),
      })
      .from(l)
      .where(inArray(l.id, ids));
    const byId = new Map(layers.map((layer) => [layer.id, layer]));
    const lastTitles = new Map(
      (
        await tx
          .select({ id: schema.recipeSources.sourceLayerId, title: schema.recipeSources.title })
          .from(schema.recipeSources)
          .where(eq(schema.recipeSources.layerId, row.layerId))
      ).map(({ id, title }) => [id, title]),
    );
    const hidden = new Map<string, string>();
    const sources = ids.map((id): RecipeSource => {
      const layer = byId.get(id);
      const current = layer !== undefined && row.sourceState[id] === layer.revision;
      if (layer?.readable) return { id, title: layer.title, readable: true, current };
      // Of a deleted one nobody can say any more who could open it: its last title is for
      // those who surely could.
      if (!layer && (user.isAdmin || user.id === row.ownerId)) {
        return { id, title: lastTitles.get(id) ?? null, readable: false, current };
      }
      hidden.set(id, madeUpId(hidden.size + 1));
      return { id: hidden.get(id) as string, title: null, readable: false, current };
    });
    const [run] = await tx
      .select()
      .from(schema.layerSchedules)
      .where(eq(schema.layerSchedules.layerId, row.layerId));
    const running = run !== undefined && (run.runId !== null || run.runRequestedAt !== null);
    const status = running ? "running" : (run?.lastStatus ?? null);
    return {
      recipe: hide(row.recipe, hidden),
      sources,
      current: sources.every((source) => source.current),
      follow: row.follow,
      stopped: row.stopped,
      owner: personRef(row.ownerId),
      madeAt: row.madeAt,
      // The first is how many features the source has, and the others follow from it.
      stepCounts: hidden.has(row.recipe.source) ? [] : row.stepCounts,
      bytes: row.bytes,
      lastRun:
        run && status
          ? {
              status,
              startedAt: run.runRequestedAt ? null : run.lastRunAt,
              endedAt: running ? null : run.lastEndedAt,
              error: running ? null : run.lastError,
              jobId: run.runRequestedAt ? null : run.jobId,
            }
          : null,
    };
  }

  async function change(
    layerId: string,
    { recipe: given, follow, run }: RecipeChange,
    user: CurrentUser,
  ): Promise<RecipeView> {
    const { seen, wake } = await transact(db, async (tx) => {
      if (given !== undefined) await lockRecipes(tx);
      const { layer, isAdmin } = await assertManages(tx, user, layerId);
      const before = await recipeOf(tx, layerId);
      if (!before) throw recipeNotFound(layerId);
      const values: Partial<typeof schema.recipes.$inferInsert> = {};
      let another = false;
      if (follow !== undefined) values.follow = follow;
      const wantsRun = run === true;
      // To save it, to run it, and to have it followed again after it stopped, are all to
      // use its sources: with this person's rights from now on.
      if (given !== undefined || wantsRun || (follow === true && before.stopped !== null)) {
        // A run under way would write what the recipe was.
        await refuseOpenJobs(tx, layerId, ["recipe_run"]);
        const judged = await assertUsable(
          tx,
          { id: user.id, isAdmin },
          given ?? before.recipe,
          given === undefined ? undefined : layerId,
        );
        const other = otherKind(judged, layer);
        if (other) throw new ApiError(422, "geometry_changes", other);
        another = !isDeepStrictEqual(judged.recipe, before.recipe);
        Object.assign(values, { ownerId: user.id, stopped: null });
        if (another) {
          // The present data are of the recipe as it was, so of no state of these sources.
          Object.assign(values, { recipe: judged.recipe, sourceState: {} });
          await tx.delete(schema.recipeSources).where(eq(schema.recipeSources.layerId, layerId));
          await tx
            .insert(schema.recipeSources)
            .values(judged.sources.map(({ id, title }) => ({ layerId, sourceLayerId: id, title })));
        }
      }
      const [after] = await tx
        .update(schema.recipes)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(schema.recipes.layerId, layerId))
        .returning();
      if (!after) throw recipeNotFound(layerId);
      const now = run ?? another;
      if (now || values.stopped === null || follow === true) {
        await wantRun(tx, layerId, user.id, { now, follow: follow === true });
      }
      if (now) await refuseSecondRun(tx, options, user.id);
      if (after.ownerId !== before.ownerId && after.ownerId !== null) {
        await assertRoom(tx, options, { userId: user.id, adding: after.bytes, reader: "self" });
      } else if (now) await bytesLeft(tx, options, user.id, "self", after);
      return { seen: await view(tx, after, user), wake: now };
    });
    if (wake) options.wake?.();
    return seen;
  }

  return {
    async check(recipe, user, layerId) {
      const l = schema.layers;
      const [layer] = layerId
        ? await db
            .select({
              geometryType: l.geometryType,
              readable: mayReadLayerSql(sql`${l}.id`, user.id),
            })
            .from(l)
            .where(eq(l.id, layerId))
        : [];
      if (layerId && !layer?.readable) throw notThere("layer", layerId);
      const judged = await judge(db, user, recipe);
      const problems = [...judged.problems];
      const other = layer && otherKind(judged, layer);
      if (other) problems.push({ step: null, path: "", message: other });
      const chain = await chainProblem(
        db,
        // Only of what the person can open: whether another id is a layer isn't told.
        judged.sources.filter((source) => source.readable).map((source) => source.id),
        layerId,
      );
      if (chain) problems.push(chain);
      return {
        steps: judged.steps,
        problems,
        sources: judged.sources
          .filter((source) => source.readable)
          .map(({ id, title }) => ({ id, title })),
      };
    },

    async create({ title, teamId, recipe, follow }, user) {
      const job = await transact(db, async (tx) => {
        await lockRecipes(tx);
        const rights = await uploadRights(tx, user);
        await assertUploadTeam(tx, rights, teamId);
        const judged = await assertUsable(tx, rights, recipe);
        await refuseSecondRun(tx, options, user.id);
        const maxBytes = await bytesLeft(tx, options, user.id, "self", undefined);
        return jobs.record(tx, {
          type: "recipe_run",
          createdBy: user.id,
          payload: {
            recipe: judged.recipe as unknown as Record<string, unknown>,
            owner_id: user.id,
            title,
            follow,
            ...(teamId !== null ? { team_id: teamId } : {}),
            ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
          },
        });
      });
      // After commit (D-061).
      return jobs.enqueue(job);
    },

    async get(layerId, user) {
      const row = UUID.test(layerId) ? await recipeOf(db, layerId) : undefined;
      if (!row) throw recipeNotFound(layerId);
      return view(db, row, user);
    },

    change,

    run: (layerId, user) => change(layerId, { run: true }, user),

    async remove(layerId, user) {
      await transact(db, async (tx) => {
        await assertManages(tx, user, layerId);
        if (!(await recipeOf(tx, layerId))) throw recipeNotFound(layerId);
        // It would write into what is an ordinary layer by then.
        await refuseOpenJobs(tx, layerId, ["recipe_run"]);
        const [gone] = await tx
          .delete(schema.recipes)
          .where(eq(schema.recipes.layerId, layerId))
          .returning({ ownerId: schema.recipes.ownerId, bytes: schema.recipes.bytes });
        // The data stay, so they go on counting for the person they counted for (D-196).
        if (gone?.ownerId) {
          await tx
            .insert(schema.keptLayers)
            .values({ layerId, ownerId: gone.ownerId, bytes: gone.bytes });
        }
        // It has no address, so without the recipe there is nothing it could do.
        await tx.delete(schema.layerSchedules).where(eq(schema.layerSchedules.layerId, layerId));
        await notifyCatalog(tx, { entity: "layer", id: layerId, action: "update" });
      });
    },

    async madeFrom(layerId, user) {
      const l = schema.layers;
      const [source] = UUID.test(layerId)
        ? await db
            .select({ readable: mayReadLayerSql(sql`${l}.id`, user.id) })
            .from(l)
            .where(eq(l.id, layerId))
        : [];
      if (!source?.readable) throw notThere("layer", layerId);
      const rows = await db
        .select({
          id: l.id,
          slug: l.slug,
          title: l.title,
          readable: mayReadLayerSql(sql`${l}.id`, user.id),
        })
        .from(schema.recipeSources)
        .innerJoin(l, eq(l.id, schema.recipeSources.layerId))
        .where(eq(schema.recipeSources.sourceLayerId, layerId))
        .orderBy(asc(sql`lower(${l.title})`), asc(l.id));
      return rows.filter((row) => row.readable).map(({ id, slug, title }) => ({ id, slug, title }));
    },
  };
}
