/**
 * What a person may make a layer from (D-253). A source is a vector layer from an upload or
 * a registered table, or a raster of values whose file is still there (D-261), without a row
 * rule for any team, that the person reads and exports whole. The same question is asked when a recipe is checked, when it is saved, and before
 * each run, then with the rights its owner has at that moment.
 *
 * What a person can't open is said to be missing: one answer for both, and never its title.
 */
import {
  checkRecipe,
  geometryFamily,
  RECIPE_LIMITS,
  type RecipeCheck,
  type RecipeProblem,
  type RecipeShape,
  rasterShape,
  recipeLayers,
} from "@karta/job-types/recipe";
import { asc, inArray, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { readsLayerSql } from "../permissions/managed.js";
import { MAX_DEPTH, type Stopped } from "./made.js";
import { type InstalledTools, installedTools, toolNames } from "./tools.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whose rights count. */
export interface RecipeUser {
  id: string;
  isAdmin: boolean;
}

/** A layer that a recipe names and that is there. */
interface Source {
  id: string;
  title: string;
  revision: number;
  readable: boolean;
  /** A text says why it can't be used, for someone who can open it. */
  shape: RecipeShape | string;
  ruled: boolean;
}

export interface Judged extends RecipeCheck {
  /** Of the layers it names, those that are there, the unreadable ones too. */
  sources: Source[];
  /** Why a run that nobody asked for must stop for good; null when it may go on. */
  stop: Stopped | null;
  /** Of the custom tools it uses, those that are installed. */
  tools: InstalledTools;
}

const NO_DATA =
  "This layer can't be used: only points, lines and areas from an upload or a table can, and uploaded rasters.";
const NO_FILE = "This layer can't be used: its original file is gone. Upload it again.";

/**
 * The layers that a recipe names. With `lock` they are held until the transaction ends, in
 * the order of their ids, as the worker holds them: whoever stores a row rule, takes a
 * permission away or deletes a layer locks its row first.
 */
async function readSources(
  tx: DbOrTx,
  user: RecipeUser,
  ids: readonly string[],
  lock: boolean,
): Promise<Source[]> {
  const known = ids.filter((id) => UUID.test(id));
  if (known.length === 0) return [];
  const l = schema.layers;
  const query = tx
    .select({
      id: l.id,
      title: l.title,
      revision: l.revision,
      kind: l.kind,
      sourceType: l.sourceType,
      sourceTable: l.sourceTable,
      geometryColumn: l.geometryColumn,
      srid: l.srid,
      geometryType: l.geometryType,
      attributes: l.attributes,
      raster: l.raster,
    })
    .from(l)
    .where(inArray(l.id, known))
    .orderBy(asc(l.id));
  const layers = lock ? await query.for("share") : await query;
  // A statement of its own, after the locks: one statement would still see the
  // permissions as they were before it waited.
  const rights = await tx
    .select({
      id: l.id,
      ruled: sql<boolean>`exists (select 1 from ${schema.permissions} rp
        where rp.layer_id = ${sql`${l}.id`} and rp.row_filter is not null)`,
      // It can't be deleted while a layer uses it, and the layer is locked.
      hasFile: sql<boolean>`exists (select 1 from ${schema.uploads} ru
        where ru.id = ${l.uploadId} and ru.status not in ('pending', 'aborted'))`,
      reads: user.isAdmin ? sql<boolean>`true` : readsLayerSql(sql`${l}.id`, user.id),
      exports: user.isAdmin
        ? sql<boolean>`true`
        : sql<boolean>`(${l.visibility} = 'public' or exists (
            select 1 from ${schema.permissions} pe
            join ${schema.permissions} pr on pr.team_id = pe.team_id and pr.layer_id = pe.layer_id
              and pr.action = 'read' and pr.row_filter is null
            join ${schema.teamMembers} tm on tm.team_id = pe.team_id
              and tm.user_id = ${user.id}::uuid
            where pe.layer_id = ${sql`${l}.id`} and pe.action = 'export'))`,
    })
    .from(l)
    .where(inArray(l.id, known));
  const byId = new Map(rights.map((right) => [right.id, right]));
  return layers.flatMap((layer) => {
    const right = byId.get(layer.id);
    if (!right) return [];
    let shape: RecipeShape | string = NO_DATA;
    if (layer.kind === "raster" && layer.sourceType === "upload") {
      shape = right.hasFile ? rasterShape(layer.raster) : NO_FILE;
    } else if (
      layer.kind === "vector" &&
      layer.sourceType !== "remote" &&
      layer.sourceTable !== null &&
      layer.geometryColumn !== null &&
      layer.srid !== null
    ) {
      shape = {
        kind: "vector",
        geometryFamily: geometryFamily(layer.geometryType),
        fields: layer.attributes.filter((a) => a.name !== layer.geometryColumn),
      };
    }
    let problem: string | null = null;
    if (typeof shape === "string") problem = shape;
    else if (right.ruled) {
      problem =
        "This layer can't be used: a team sees only some of its features, and the new layer would show them all.";
    } else if (!right.exports) {
      problem = "This layer can't be used: none of your teams may export it.";
    }
    return [
      {
        id: layer.id,
        title: layer.title,
        revision: layer.revision,
        readable: right.reads,
        shape: problem ?? shape,
        ruled: right.ruled,
      },
    ];
  });
}

/** Checks a recipe against what the person may use now. */
export async function judge(
  tx: DbOrTx,
  user: RecipeUser,
  recipe: unknown,
  { lock = false }: { lock?: boolean } = {},
): Promise<Judged> {
  // One more than it may have is enough to say so.
  const ids = recipeLayers(recipe).slice(0, RECIPE_LIMITS.sources + 1);
  const sources = await readSources(tx, user, ids, lock);
  const tools = await installedTools(tx, recipe);
  const checked = checkRecipe(
    recipe,
    new Map(sources.filter((s) => s.readable).map((s) => [s.id, s.shape])),
    tools.usable,
  );
  let stop: Stopped | null = null;
  if (sources.length < ids.length) stop = "source_gone";
  else if (sources.some((s) => s.ruled)) stop = "row_rule";
  else if (sources.some((s) => !s.readable || typeof s.shape === "string")) stop = "no_access";
  else if (toolNames(recipe).some((name) => !tools.usable.has(name))) stop = "tool_gone";
  return { ...checked, sources, stop, tools };
}

/** 422 invalid_recipe unless nothing is wrong. */
export function assertValid(problems: readonly RecipeProblem[]): void {
  const [first] = problems;
  if (!first) return;
  const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
  const where = first.step ? `Step ${first.step}: ` : "";
  throw new ApiError(422, "invalid_recipe", `${where}${first.message}${more}`, { problems });
}

/**
 * Only one at a time changes which layer is made from which, so that two changes can't
 * close a circle together. Before any other lock.
 */
export async function lockRecipes(tx: DbOrTx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('karta.recipes'::text, 0))`);
}

/**
 * The problem with recipes on recipes: the layer would be made from itself, or there would
 * be more than MAX_DEPTH of them one on the other. `layerId`: the made layer, if it is there.
 */
export async function chainProblem(
  tx: DbOrTx,
  sourceIds: readonly string[],
  layerId: string | undefined,
): Promise<RecipeProblem | undefined> {
  const ids = sourceIds.filter((id) => UUID.test(id));
  if (ids.length === 0) return undefined;
  // `union` keeps a layer once for each depth, however many ways lead to it.
  const { rows } = await tx.execute<{ up: number; down: number; circle: boolean }>(sql`
    with recursive up (id, depth) as (
      select unnest(${sql.param(ids)}::uuid[]), 1
      union
      select s.source_layer_id, up.depth + 1
      from up join ${schema.recipeSources} s on s.layer_id = up.id
      where up.depth <= ${MAX_DEPTH} and up.id is distinct from ${layerId ?? null}::uuid
    ), down (id, depth) as (
      select ${layerId ?? null}::uuid, 0
      union
      select s.layer_id, down.depth + 1
      from down join ${schema.recipeSources} s on s.source_layer_id = down.id
      where down.depth <= ${MAX_DEPTH}
    )
    select (select max(depth) from up)::int as up, (select max(depth) from down)::int as down,
      exists (select 1 from up where id = ${layerId ?? null}::uuid) as circle`);
  const found = rows[0];
  if (!found) return undefined;
  if (found.circle) {
    return {
      step: null,
      path: "",
      message:
        "The layer would be made from itself: one of its sources is this layer, or is made from it.",
    };
  }
  if (found.up + found.down > MAX_DEPTH) {
    return {
      step: null,
      path: "",
      message: `At most ${MAX_DEPTH} recipes can build one on the other.`,
    };
  }
  return undefined;
}
