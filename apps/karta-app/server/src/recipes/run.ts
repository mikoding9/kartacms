/**
 * Starting a run of a recipe (D-253): the job that makes a layer again, and what the
 * schedule's runner asks before it. The worker does the work, and looks at the sources
 * once more in the transaction that writes the result.
 */
import { eq, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx, JobRow, JobService } from "../jobs/service.js";
import { assertManages } from "../permissions/manage.js";
import { uploadRights } from "../uploads/access.js";
import type { StorageLimit } from "../uploads/limit.js";
import { checkReplace } from "../uploads/service.js";
import { madeTooOften, type Stopped } from "./made.js";
import { bytesLeft, mustWait } from "./retry.js";
import { type Judged, judge } from "./rights.js";

export type RecipeRow = typeof schema.recipes.$inferSelect;

/** How soon after a run a changed source may start the next one. */
export const FOLLOW_MINUTES = 10;

export const STOP_MESSAGES: Record<Stopped, string> = {
  row_rule: "This recipe has stopped: a team now has a row rule on one of its source layers.",
  source_gone: "This recipe has stopped: one of its source layers was deleted.",
  no_access:
    "This recipe has stopped: the person whose rights it uses can't use one of its source layers any more, or may not make this layer.",
  tool_gone: "This recipe has stopped: a tool that it uses is no longer installed.",
  tool_changed:
    "This recipe has stopped: a tool that it uses has changed, and the recipe no longer fits it. Someone has to change the recipe.",
};

/** The recipe of a layer that the caller has locked. */
export async function recipeOf(tx: DbOrTx, layerId: string): Promise<RecipeRow | undefined> {
  const [row] = await tx.select().from(schema.recipes).where(eq(schema.recipes.layerId, layerId));
  return row;
}

/**
 * The first problem is in a step with a custom tool, which has another manifest than when it
 * was last used.
 */
function toolChanged({ problems, tools }: Judged, { recipe, lastRun }: RecipeRow): boolean {
  const number = problems[0]?.step;
  const step = number ? recipe.steps[number - 1] : undefined;
  if (step?.tool !== "custom" || typeof tools.usable.get(step.name) !== "object") return false;
  const before = lastRun?.tools.find((tool) => tool.name === step.name);
  return before !== undefined && before.manifest_hash !== tools.hashes.get(step.name);
}

/** Not in a job's own words: whoever manages the layer reads them, and may not open its sources. */
function misfit({ problems, tools }: Judged, { recipe }: RecipeRow): ApiError {
  const step = problems[0]?.step;
  const custom = step ? recipe.steps[step - 1] : undefined;
  if (custom?.tool === "custom" && typeof tools.usable.get(custom.name) !== "object") {
    return new ApiError(
      422,
      "invalid_recipe",
      `The tool of step ${step} of the recipe can't be used now. An admin can see why.`,
    );
  }
  return new ApiError(
    422,
    "invalid_recipe",
    `${step ? `Step ${step} of the recipe` : "The recipe"} no longer fits its source layers: a field may have been renamed or removed. Someone who can open them has to change the recipe.`,
  );
}

/**
 * Records the job that makes a layer again, for a run of its schedule, with the rights
 * that the recipe's owner has now. Gives why the recipe must stop instead, if it must, or
 * `later` while another run of its owner has the room that is left, or when the layer was
 * made again several times just now.
 * The caller's transaction holds the layer's row.
 */
export async function recordRun(
  tx: DbOrTx,
  jobs: Pick<JobService, "record">,
  storage: StorageLimit,
  layerId: string,
  recipe: RecipeRow,
): Promise<{ job: JobRow } | { stop: Stopped } | { later: true }> {
  if (recipe.stopped !== null) return { stop: recipe.stopped };
  const { ownerId } = recipe;
  if (ownerId === null || !(await stillMakes(tx, ownerId, layerId))) return { stop: "no_access" };
  const { isAdmin } = await uploadRights(tx, { id: ownerId });
  const judged = await judge(tx, { id: ownerId, isAdmin }, recipe.recipe, { lock: true });
  if (judged.stop) return { stop: judged.stop };
  if (judged.recipe === null) {
    if (toolChanged(judged, recipe)) return { stop: "tool_changed" };
    throw misfit(judged, recipe);
  }
  await checkReplace(tx, layerId, "vector", { ofRecipe: true });
  if (await madeTooOften(tx, layerId)) return { later: true };
  if (await mustWait(tx, storage, ownerId)) return { later: true };
  const maxBytes = await bytesLeft(tx, storage, ownerId, "recipe", recipe);
  const job = await jobs.record(tx, {
    type: "recipe_run",
    layerId,
    payload: {
      recipe: judged.recipe as unknown as Record<string, unknown>,
      layer_id: layerId,
      owner_id: ownerId,
      ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
    },
  });
  return { job };
}

/** Whether the owner could press Run on the layer now. */
async function stillMakes(tx: DbOrTx, ownerId: string, layerId: string): Promise<boolean> {
  try {
    await assertManages(tx, { id: ownerId, key: undefined }, layerId);
    return true;
  } catch (e) {
    if (e instanceof ApiError) return false;
    throw e;
  }
}

/** Wants a run of each recipe that follows its sources and has fallen behind one. */
export async function followSources(tx: DbOrTx): Promise<void> {
  const s = schema.layerSchedules;
  const longAgo = sql`now() - make_interval(mins => ${FOLLOW_MINUTES})`;
  // What two rounds do at once, one of them finds done: the row is wanted already.
  await tx.execute(sql`
    update ${s} set run_requested_at = now(), run_by_hand = false
    from ${schema.recipes} r
    where r.layer_id = ${s}.layer_id and r.follow and r.stopped is null
      and ${s}.enabled and ${s}.run_id is null and ${s}.run_requested_at is null
      and r.made_at <= ${longAgo}
      and (${s}.last_run_at is null or ${s}.last_run_at <= ${longAgo})
      and exists (select 1 from ${schema.recipeSources} rs
        left join ${schema.layers} l on l.id = rs.source_layer_id
        where rs.layer_id = r.layer_id
          and l.revision::text is distinct from r.source_state ->> rs.source_layer_id::text)`);
}
