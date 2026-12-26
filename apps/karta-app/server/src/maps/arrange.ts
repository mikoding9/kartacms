/**
 * What a save checks about a map's groups (D-174) and its layers' display
 * filters (D-175). The filter's translation is shared with the admin SPA
 * (`@karta/job-types/map-filter`).
 */
import {
  type MapFilterLayer,
  type MapFilterResult,
  mapFilterExpression,
} from "@karta/job-types/map-filter";
import type { RowRule } from "@karta/job-types/row-rule";
import { sql } from "drizzle-orm";
import type { MapGroup } from "../db/schema.js";
import { ApiError } from "../errors.js";
import { constantProblem } from "../filters/rule.js";
import type { DbOrTx } from "../jobs/service.js";
import { reason } from "../reason.js";

export const MAX_MAP_GROUPS = 50;
export const MAX_MAP_GROUP_TITLE = 100;

type Placed = { layerId: string; groupId?: string | null | undefined };

/** The groups that hold one of the layers, in the order of the layers. */
export function groupsInUse(groups: readonly MapGroup[], layers: readonly Placed[]): MapGroup[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  return [...new Set(layers.map((l) => l.groupId))].flatMap((id) => (id && byId.get(id)) || []);
}

/** Every layer's group is one of the map's, and its layers stand together (D-174). */
export function checkGroups(groups: readonly MapGroup[], layers: readonly Placed[]): void {
  const known = new Set(groups.map((g) => g.id));
  const seen = new Set<string>();
  let before: string | null = null;
  for (const { layerId, groupId = null } of layers) {
    if (groupId !== null && !known.has(groupId)) {
      throw new ApiError(422, "group_not_found", `The map has no group with id ${groupId}.`, {
        layerId,
        groupId,
      });
    }
    if (groupId !== null && groupId !== before && seen.has(groupId)) {
      const title = groups.find((g) => g.id === groupId)?.title;
      throw new ApiError(
        422,
        "group_split",
        `The layers of the group “${title}” must stand next to each other.`,
        { groupId },
      );
    }
    if (groupId !== null) seen.add(groupId);
    before = groupId;
  }
}

/** A filter's translation; a fault in it costs this layer only, never the whole catalog. */
export function translateFilter(filter: unknown, layer: MapFilterLayer): MapFilterResult {
  try {
    return mapFilterExpression(filter, layer);
  } catch (e) {
    return {
      ok: false,
      error: "invalid_filter",
      path: "",
      reason: `The filter could not be checked: ${reason(e)}`,
    };
  }
}

/** Refuses a filter that isn't a rule for the layer, or that its tiles can't answer as SQL does. */
export async function checkFilter(
  db: DbOrTx,
  filter: RowRule,
  layer: MapFilterLayer & { id: string },
): Promise<void> {
  const refuse = (
    error: Extract<MapFilterResult, { ok: false }>["error"],
    path: string,
    reason: string,
  ) =>
    new ApiError(error === "invalid_filter" ? 400 : 422, error, reason, {
      layerId: layer.id,
      path,
      reason,
    });
  const result = translateFilter(filter, layer);
  if (!result.ok) throw refuse(result.error, result.path, result.reason);
  const problem = constantProblem(filter, layer.attributes);
  if (problem) {
    throw refuse("invalid_filter", problem.path, `${problem.path} ${problem.message}`);
  }
  // A client always ignores the case of accented letters; a database with the
  // C locale doesn't.
  const texts = accentedTexts(filter);
  if (texts.length === 0) return;
  const { rows } = await db.execute<{ i: number }>(sql`
    select i::int - 1 as i
    from unnest(${sql.param(texts.map((t) => raised(t.value)))}::text[],
      ${sql.param(texts.map((t) => t.value.toLowerCase()))}::text[]) with ordinality as t(raised, lowered, i)
    where lower(raised) <> lowered order by i limit 1`);
  const odd = rows[0] && texts[rows[0].i];
  if (odd) {
    throw refuse(
      "filter_not_supported",
      odd.path,
      `The database doesn't ignore the case of every letter in “${odd.value}”, and a map would. Leave out the accented letters, or use “is”.`,
    );
  }
}

/** The text with each letter in upper case that has a single one of its own. */
const raised = (text: string): string =>
  [...text]
    .map((c) => {
      const upper = c.toUpperCase();
      return upper.toLowerCase() === c.toLowerCase() ? upper : c;
    })
    .join("");

/** The `contains` values with letters beyond ASCII. */
function accentedTexts(rule: RowRule, path = ""): { path: string; value: string }[] {
  const at = (key: string) => (path ? `${path}.${key}` : key);
  if ("all" in rule) return rule.all.flatMap((r, i) => accentedTexts(r, `${at("all")}[${i}]`));
  if ("any" in rule) return rule.any.flatMap((r, i) => accentedTexts(r, `${at("any")}[${i}]`));
  if ("not" in rule) return accentedTexts(rule.not, at("not"));
  return rule.op === "contains" && /[^\p{ASCII}]/u.test(rule.value)
    ? [{ path: at("value"), value: rule.value }]
    : [];
}
