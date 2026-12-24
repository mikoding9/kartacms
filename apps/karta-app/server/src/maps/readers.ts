/** Who reads which maps, as SQL (D-085, D-133). */
import { eq, or, type SQL, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";

/** Whose maps: an admin, or someone in these teams. */
export interface MapReader {
  id: string;
  isAdmin: boolean;
  teamIds: readonly string[];
}

/** Whether the map is shared with one of the teams (D-133). */
export function sharedWith(mapId: SQL | typeof schema.maps.id, teamIds: readonly string[]): SQL {
  return sql`exists (select 1 from ${schema.mapTeams} mt
    where mt.map_id = ${mapId} and mt.team_id = any(${sql.param([...teamIds])}::uuid[]))`;
}

/** A non-admin reads their own maps, public ones and those shared with their teams (D-085, D-133). */
export function readableBy(actor: MapReader | undefined): SQL | undefined {
  if (!actor || actor.isAdmin) return undefined;
  return or(
    eq(schema.maps.ownerId, actor.id),
    eq(schema.maps.visibility, "public"),
    ...(actor.teamIds.length > 0 ? [sharedWith(schema.maps.id, actor.teamIds)] : []),
  );
}
