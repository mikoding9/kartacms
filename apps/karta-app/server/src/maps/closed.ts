/**
 * What a map's answer says of layers that are closed to whoever asks (D-170, D-223).
 */
import { designForEditor, designForReader, layersNamed } from "@karta/job-types/map-data";
import type { MapDesign } from "@karta/job-types/map-design";
import { and, inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";
import { readsLayerSql } from "../permissions/managed.js";
import type { MapLayerJson } from "./service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A layer that the map's owner is told of without its title is closed to them. */
type Listed = Pick<MapLayerJson, "layerId"> & { layer: Pick<MapLayerJson["layer"], "title"> };

/**
 * Which of these layers are open to someone who is no admin: those they see on the
 * map, by whatever way, and others they read by their own rights.
 */
export async function openTo(
  db: DbOrTx,
  userId: string,
  layerIds: Iterable<string>,
  onMap: readonly Listed[],
): Promise<(layerId: string) => boolean> {
  const open = new Set(onMap.flatMap((l) => (l.layer.title === null ? [] : [l.layerId])));
  const asked = [...new Set(layerIds)].filter((id) => !open.has(id) && UUID.test(id));
  if (asked.length > 0) {
    const read = await db
      .select({ id: schema.layers.id })
      .from(schema.layers)
      .where(and(inArray(schema.layers.id, asked), readsLayerSql(schema.layers.id, userId)));
    for (const { id } of read) open.add(id);
  }
  return (id) => open.has(id);
}

/** The design as the person may see it: with markers for the map's owner, who may save it. */
export async function designFor(
  db: DbOrTx,
  design: MapDesign | null,
  person: { id: string; isAdmin: boolean; owns: boolean } | undefined,
  onMap: readonly Listed[],
): Promise<MapDesign | null> {
  if (!design || !person || person.isAdmin) return design;
  const open = await openTo(db, person.id, layersNamed(design), onMap);
  if (!person.owns) return designForReader(design, open);
  const listed = new Set(onMap.map((l) => l.layerId));
  return designForEditor(design, open, (id) => listed.has(id));
}
