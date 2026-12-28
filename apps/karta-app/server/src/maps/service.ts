/**
 * Maps (D-026, D-067 to D-069): an ordered list of layers, each with a style,
 * visibility and opacity, over a basemap, with an optional saved view.
 *
 * - The editor saves the whole map at once with `replace`, checked against
 *   the revision it started from: the map row is locked, so of two saves from
 *   the same revision exactly one wins and the other gets 409 map_changed.
 * - Every write bumps the revision and sends the catalog NOTIFY (entity
 *   `map`) in its transaction. Visibility is the exception: it is set on its
 *   own (D-071), outside the editor's draft, so it does not bump the revision.
 * - Deleting a layer, style or basemap needs nothing here: the foreign keys
 *   cascade or set null, and the catalog reloads on any NOTIFY.
 * - A non-admin actor (D-085) reads their own maps and public ones, and edits
 *   and deletes only their own private maps with no active map key (D-113),
 *   with layers one of their teams can read. Without an actor, or with an admin,
 *   every map.
 * - A publisher makes their own map public, or private again, when every layer
 *   on it is public or managed by a team of theirs that may make things public,
 *   and no row rule is bypassed (D-170). While that stays true, and only then,
 *   they also edit it while it is public; a save may not make it untrue. An
 *   owner may always make their map private or delete it, unless a map key or an
 *   admin's share holds it.
 * - A public map records the layers it opens, `opened_layer_ids` (D-170): an
 *   admin's all of them, a publisher's those they could make public. Any other
 *   layer on it reads as if the map were private.
 * - A map can be shared with teams (D-133, D-165), whose members then read it.
 *   An admin's share grants the layers the team has no permission on, recorded
 *   layer by layer (D-168), so like a map key it leaves the map to admins; an
 *   owner shares only with teams that read every layer.
 * - An API key, an admin's too, opens nothing (D-172): not visibility or shares,
 *   nor by a save. A save with one puts no layer on a map that map keys or a
 *   public map would open, and adds nothing to what the map opens or its shares
 *   grant, so that a layer made private later is closed there again.
 * - A map's layers can stand in groups, next to each other (D-174), and each can
 *   have a display filter (D-175). A filter opens and hides nothing: it is
 *   drawn by the client. One on a layer hidden from the owner is neither shown
 *   to them nor kept by their save, nor checked, which would tell of the layer.
 * - Map keys and owner edits are ordered by the map row: a save locks it
 *   `FOR UPDATE` and then counts the active keys; creating a map key locks it
 *   `FOR SHARE` in the insert's transaction. So a key is either committed
 *   before the save counts, which refuses it, or created after it commits.
 * - Locks are taken in one order: the person who asks, their teams, the map,
 *   its layers. A change that names its author needs the person's row anyway,
 *   and deleting a person updates their maps.
 */
import { blockFields, CLOSED, designForReader, fillClosed } from "@karta/job-types/map-data";
import type { LayerInteraction, MapDesign } from "@karta/job-types/map-design";
import type { Below } from "@karta/job-types/map-scene";
import type { RowRule } from "@karta/job-types/row-rule";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  like,
  ne,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notAChoice, notAChoiceMessage, notThere } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { keyNotAllowed, type RequestKey, refuseKey } from "../keys/use.js";
import { canonicalJson } from "../permissions/canonical.js";
import { isAdminNow } from "../permissions/manage.js";
import {
  hiddenOnMapSql,
  type MapLayerScope,
  managesLayerSql,
  mapHasRowRuleSql,
  mapManagedSql,
  mapNotManaged,
  mapPictureHiddenSql,
  mapPublishableSql,
  mapRowRuleAdminOnly,
  mapTakenDown,
  mayOpenLayerSql,
  mayReadLayerSql,
  notOpenedSql,
  notPublic,
} from "../permissions/managed.js";
import { styleColumns, unknownFieldWarnings } from "../registry/columns.js";
import { type Layer, nextFreeSlug, slugify } from "../registry/layers.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";
import { checkSpec } from "../styles/check.js";
import { checkFilter, checkGroups, groupsInUse, translateFilter } from "./arrange.js";
import { designFor } from "./closed.js";
import { readableDesign } from "./design.js";
import { keepVersion, type MapVersionDoc, type VersionLayer, versionOf } from "./keep-version.js";
import { readableBy, sharedWith } from "./readers.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type MapRow = typeof schema.maps.$inferSelect;

export const MAX_MAP_LAYERS = 100;
export const MAX_MAP_TITLE = 200;
export const MAX_MAP_DESCRIPTION = 5000;
export const MAX_MAP_SLUG = 100;
export const MAP_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface MapLayerInput {
  layerId: string;
  /** Null: the layer's default style. */
  styleId: string | null;
  visible: boolean;
  opacity: number;
  /** One of the map's groups (D-174); absent or null: none. */
  groupId?: string | null | undefined;
  /** The rows the map shows, for display only (D-175); absent or null: all. */
  filter?: RowRule | null | undefined;
  /** What a click and the pointer do (D-206); absent or null: a popup with the fields. */
  interaction?: LayerInteraction | null | undefined;
  /** A style of this map alone (D-205); absent or null: `styleId`. */
  style?: LayerStyleSpec | null | undefined;
  /** Under the basemap's names or buildings (D-205); absent or null: above all of it. */
  below?: Below | null | undefined;
}

export interface MapLayerJson extends MapLayerInput {
  groupId: string | null;
  /** Null too for a layer hidden from the map's owner. */
  filter: RowRule | null;
  interaction: LayerInteraction | null;
  style: LayerStyleSpec | null;
  below: Below | null;
  /** Why the stored filter no longer works; the map then shows nothing of the layer (D-175). */
  filterProblem: string | null;
  /**
   * The map is public but doesn't open the layer, which isn't public (D-170):
   * only those with rights of their own see it on the map.
   */
  closed: boolean;
  /**
   * All but `id` and `visibility` are null when the map's owner can't read the
   * layer any more: they can take it off, not learn what it is now. Another
   * reader isn't given such a layer at all.
   */
  layer: {
    id: string;
    slug: string | null;
    title: string | null;
    geometryType: string | null;
    kind: "vector" | "raster" | null;
    /** For the Share dialog: the private layers a public map makes readable (D-071). */
    visibility: "public" | "private";
  };
  /** The chosen style's name, or the default style's. */
  styleName: string | null;
}

/** A team a map is shared with (D-133). */
export interface MapTeamJson {
  id: string;
  name: string;
  /** An admin shared it, so it may grant layers the team has no permission on (D-168). */
  grants: boolean;
}

/** A layer of a map by name; a null title when its owner can't read it any more. */
export interface NamedLayer {
  id: string;
  title: string | null;
}

/** A team the map may be shared with, for the Share dialog (D-133). */
export interface MapTeamChoice {
  id: string;
  name: string;
  /** Null: not shared with it; else whether the share grants (an admin made it). */
  shared: { grants: boolean } | null;
  /** The map's layers the team can't read on its own nor by this share, in map order. */
  unreadable: NamedLayer[];
  /** The map's layers this share lets the team read whole (D-168), in map order. */
  granted: NamedLayer[];
}

export interface MapSummaryJson {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  /** For search and the catalogue (D-122). */
  keywords: string[];
  /** `/pub/thumbnails/<id>`, answered only while the map is public (D-123); null for none. */
  thumbnailUrl: string | null;
  /**
   * `/api/maps/<id>/thumbnail?v=<thumbnail id>`, the same picture for the admin
   * panel whatever the visibility, to whoever may read the map (D-152); null for none,
   * and where it may show what they can't read (D-170, D-223).
   */
  panelThumbnailUrl: string | null;
  /**
   * Someone chose the picture, in the panel or through the API, so the editor keeps
   * it at each save (D-230); false for one the editor took, and for none.
   */
  thumbnailChosen: boolean;
  basemapId: string | null;
  noBasemap: boolean;
  visibility: MapVisibility;
  /** Keys of this map that are neither revoked nor expired (D-072). */
  activeKeyCount: number;
  view: schema.MapView | null;
  revision: number;
  /** Null once the owner is deleted (D-082). */
  owner: { id: string; name: string } | null;
  /** The teams it is shared with, by name (D-133). */
  teams: MapTeamJson[];
  /**
   * Whether its layers let the actor make it public (D-170). Their own maps
   * only; its keys and shares are not counted: see `canMakeMapPublic`.
   */
  publishable: boolean;
  /** Whether a public map is in the catalogue and open to search engines (D-208). */
  listed: boolean;
  /** An admin took it down: its owner can't make it public again (D-208). */
  takenDown: boolean;
  /** The same of a public map without the layers it doesn't open (D-170). */
  publishableWithoutClosed: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface MapJson extends MapSummaryJson {
  /** Bottom first. */
  layers: MapLayerJson[];
  /** Those that hold one of `layers` (D-174), bottom first. */
  groups: schema.MapGroup[];
  /**
   * How its page looks (D-202); null: as a map without a design. It names no layer
   * that is closed to the actor; its owner gets a marker for a block about one (D-223).
   */
  design: MapDesign | null;
}

export type MapListItem = MapSummaryJson & {
  layerCount: number;
  /** Up to `LISTED_TITLES`, the top layer first, without those hidden from the actor. */
  layerTitles: string[];
  basemapName: string | null;
};

const LISTED_TITLES = 5;

export interface NewMap {
  title: string;
  description?: string | null | undefined;
  layerIds?: string[] | undefined;
}

export type WholeMap = Omit<typeof schema.maps.$inferInsert, "slug"> & { title: string };

/** Run in the transaction that inserts a map, which may run more than once. */
export interface WholeMapSteps {
  /** First of all; an error leaves everything as it was. */
  before?: ((tx: DbOrTx) => Promise<void>) | undefined;
  after?: ((tx: DbOrTx, map: MapRef) => Promise<void>) | undefined;
}

/** The whole map, as the editor saves it (D-069). */
export interface MapDocument {
  revision: number;
  slug: string;
  title: string;
  description: string | null;
  /** Absent: kept as they are. */
  keywords?: string[] | undefined;
  basemapId: string | null;
  noBasemap: boolean;
  view: schema.MapView | null;
  layers: readonly MapLayerInput[];
  /** Absent: none. One without a layer is dropped (D-174). */
  groups?: readonly schema.MapGroup[] | undefined;
  /** Absent: kept as it is; null: none. A marker stands for the block the map has (D-223). */
  design?: MapDesign | null | undefined;
  /** An admin confirms that granting shares also grant the added layers (D-168). */
  grantLayers?: boolean | undefined;
  /** Not stored: a key may only repeat what the map is (D-172); a session's is ignored. */
  visibility?: unknown;
}

export interface MapChanges {
  title?: string | undefined;
  description?: string | null | undefined;
  slug?: string | undefined;
  /** Catalogue metadata (D-122): changing only these does not bump the revision. */
  keywords?: string[] | undefined;
}

/** A map named in an answer about something else. */
export interface MapRef {
  id: string;
  slug: string;
  title: string;
}

export type MapVisibility = "public" | "private";

/** Who asks, for the owner rules of D-085. */
export interface MapActor {
  id: string;
  isAdmin: boolean;
  /** Maps shared with any of these teams are readable (D-133). */
  teamIds: readonly string[];
  /** Of the given layers, those none of the actor's teams can read. */
  unreadable(layerIds: readonly string[]): Promise<string[]>;
  /** The API key they act through, or undefined, said outright (D-172). */
  key: RequestKey | undefined;
}

/** What decides whether a non-admin may change a map. */
export interface MapState {
  ownerId: string | null;
  visibility: MapVisibility;
  activeKeyCount: number;
  adminShared: boolean;
  publishable: boolean;
  /** Only ever true of a private map (D-208). */
  takenDown: boolean;
}

/**
 * Whether the actor may make the map public (D-170): an
 * admin, or its owner when its layers allow it, no map key (D-113) or admin's
 * share (D-133) leaves the map to admins, and no admin took it down (D-208).
 */
export function canMakeMapPublic(
  map: Omit<MapState, "visibility">,
  actor: Pick<MapActor, "id" | "isAdmin">,
): boolean {
  return (
    actor.isAdmin ||
    (map.ownerId === actor.id &&
      map.activeKeyCount === 0 &&
      !map.adminShared &&
      !map.takenDown &&
      map.publishable)
  );
}

/**
 * Whether the actor may edit the map: an admin, or the owner of a
 * private map (D-085) that has no active map key (D-113) and no share an admin
 * made (D-133). Both expose the map's layers, so its owner may no longer
 * change them. Nor a public map, unless they could make it public (D-170).
 */
export function canEditMap(map: MapState, actor: Pick<MapActor, "id" | "isAdmin">): boolean {
  if (actor.isAdmin) return true;
  return map.visibility === "public"
    ? canMakeMapPublic(map, actor)
    : map.ownerId === actor.id && map.activeKeyCount === 0 && !map.adminShared;
}

/**
 * Whether the owner of a public map may save it only once the layers it doesn't
 * open are off it (D-170): nothing else is in the way.
 */
export function canEditMapWithoutClosed(
  map: MapState & { publishableWithoutClosed: boolean },
  actor: Pick<MapActor, "id" | "isAdmin">,
): boolean {
  return (
    map.visibility === "public" &&
    !canEditMap(map, actor) &&
    canMakeMapPublic({ ...map, publishable: map.publishableWithoutClosed }, actor)
  );
}

/** Whether the actor may work on the map in the editor, with a draft of their own (D-207). */
export function mayWorkOn(map: MapJson, actor: Pick<MapActor, "id" | "isAdmin">): boolean {
  const state = {
    ownerId: map.owner?.id ?? null,
    visibility: map.visibility,
    activeKeyCount: map.activeKeyCount,
    adminShared: map.teams.some((t) => t.grants),
    publishable: map.publishable,
    takenDown: map.takenDown,
    publishableWithoutClosed: map.publishableWithoutClosed,
  };
  return canEditMap(state, actor) || canEditMapWithoutClosed(state, actor);
}

/** The map, for whoever may work on it: 404 for one they can't read, 403 for one they may not change. */
export async function mapToWorkOn(
  maps: Pick<MapService, "get">,
  id: string,
  actor: MapActor,
): Promise<MapJson> {
  const map = await maps.get(id, actor);
  if (!mayWorkOn(map, actor)) {
    throw new ApiError(403, "map_not_editable", "You can't change this map.");
  }
  return map;
}

/** What a restored version had and the map couldn't get back; never which, or why (D-113). */
export interface LeftOut {
  /** Layers that are gone, or that the map may not have now. */
  layers: number;
  /** Layers whose style is gone or no longer fits: they have their default one. */
  styles: number;
  /** The basemap is gone: the map has the default one. */
  basemap: boolean;
}

/** Of the given layers, those the team cannot read (D-133). */
export type TeamUnreadable = (teamId: string, layerIds: readonly string[]) => Promise<string[]>;

export interface MapService {
  list(actor?: MapActor): Promise<MapListItem[]>;
  /** How many maps `list` would give. */
  count(actor?: MapActor): Promise<number>;
  get(id: string, actor?: MapActor): Promise<MapJson>;
  /**
   * The map's stored thumbnail, checked as `get` (D-152); null when it has none,
   * or it may show the actor a layer (D-170) or rows of one (D-223) that they can't
   * see on the map.
   */
  thumbnailOf(id: string, actor?: MapActor): Promise<{ id: string; type: string } | null>;
  create(input: NewMap, ownerId: string | null, actor?: MapActor): Promise<MapJson>;
  /**
   * A map with everything on it, by the server itself (D-219). The caller answers for
   * the design and the styles, and for whose layers they are.
   */
  createWhole(
    values: WholeMap,
    layers: readonly MapLayerInput[],
    steps?: WholeMapSteps,
  ): Promise<MapJson>;
  replace(id: string, doc: MapDocument, actor?: MapActor): Promise<MapJson>;
  /** What its own styles and its page read that its layers don't have (D-237), in words. */
  fieldWarnings(map: Pick<MapJson, "layers" | "design">): Promise<string[]>;
  update(id: string, changes: MapChanges, actor?: MapActor): Promise<MapJson>;
  /**
   * Saves the map as an earlier version has it (D-217), checked against the
   * revision like `replace`. The slug and all that decides who sees the map stay.
   * It opens no layer that its owner and the actor couldn't both open, and none
   * that isn't in `openLayers`: 409 layers_would_open names those, and nothing changes.
   */
  restore(
    id: string,
    versionId: string,
    asked: { revision: number; openLayers?: readonly string[] | undefined },
    actor: MapActor,
  ): Promise<{ map: MapJson; leftOut: LeftOut }>;
  duplicate(
    id: string,
    title: string | undefined,
    ownerId: string | null,
    actor?: MapActor,
  ): Promise<MapJson>;
  /**
   * Shares the map with a team (D-133); not part of the draft, no revision
   * bump. An admin's share grants the layers the team can't read, only with
   * `grantLayers`, and again when made again (D-168); an owner's needs a team
   * that reads them all.
   */
  shareWithTeam(
    id: string,
    teamId: string,
    options: { grantLayers?: boolean | undefined; userId?: string | null | undefined },
    teamUnreadable: TeamUnreadable,
    actor?: MapActor,
  ): Promise<MapJson>;
  /**
   * Every team, whether the map is shared with it, and the map's
   * layers it can't read (D-133): for the Share dialog. Admins and the owner.
   */
  teamChoices(
    id: string,
    teamUnreadable: TeamUnreadable,
    actor?: MapActor,
  ): Promise<MapTeamChoice[]>;
  /** Stops sharing with the team: an admin, or the map's owner. Narrows only. */
  unshareTeam(id: string, teamId: string, actor?: MapActor): Promise<MapJson>;
  /**
   * Public or private (D-071): an admin, or the owner by D-170, who may always
   * make it private unless admins hold it. Not part of the editor's draft: no
   * revision bump. Without an actor, the server itself.
   */
  setVisibility(id: string, visibility: MapVisibility, actor?: MapActor): Promise<MapJson>;
  /** Puts a public map in the catalogue, or takes it out (D-208): for admins. */
  setListed(id: string, listed: boolean, actor?: MapActor): Promise<MapJson>;
  /** `within` runs in the transaction, with the map locked, and may refuse. */
  remove(
    id: string,
    actor?: MapActor,
    options?: { within?: ((tx: Tx, map: MapRow) => Promise<void>) | undefined },
  ): Promise<void>;
  /**
   * The maps a layer is in, for the layer's delete dialog; those the actor can't
   * read are only counted. A non-admin must manage the layer (D-169), and someone
   * else's map stops them from deleting it: `blocksDelete`, never for an admin.
   * `opensLayer`: a public map that keeps showing the layer once it is private
   * (D-170); `otherOpening` counts those among `otherMaps`.
   */
  usingLayer(
    layerId: string,
    actor?: MapActor,
  ): Promise<{
    maps: (MapRef & { blocksDelete: boolean; opensLayer: boolean })[];
    otherMaps: number;
    otherOpening: number;
  }>;
  /** 404 for a map the actor cannot read, 403 for one they may not change; as `update`. */
  checkEditable(id: string, actor?: MapActor): Promise<void>;
  /**
   * Points the map at a stored thumbnail (D-123), checked as `update`. Not part
   * of the editor's draft: no revision bump, no catalog change. Resolves to the id of
   * the one before. One that nobody chose (`chosen: false`, the editor's own at a
   * save) leaves a chosen one where it is (D-230), and resolves to `kept`, its id,
   * unless it is to `replace` that one.
   */
  setThumbnail(
    id: string,
    thumbnail: { id: string; type: string; chosen: boolean; replace?: boolean | undefined },
    actor?: MapActor,
  ): Promise<{ before: string | null } | { kept: string }>;
  /**
   * Takes the map's thumbnail off, chosen or not, checked as `update`; resolves to
   * its id, for the caller to delete the object.
   */
  clearThumbnail(id: string, actor?: MapActor): Promise<string | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const mapNotFound = (id: string) => notThere("map", id);
const adminRequired = () =>
  new ApiError(403, "admin_required", "Only its owner or an admin can change this map.");
const keyedMap = () =>
  new ApiError(
    403,
    "admin_required",
    "An admin made a key for this map, so only admins can change it. Ask one, or work on a copy.",
  );
const adminShared = () =>
  new ApiError(
    403,
    "admin_required",
    "An admin shared this map with a team, so only admins can change it. Ask one, or work on a copy.",
  );
export const versionNotFound = (id: string) =>
  new ApiError(404, "version_not_found", `This map has no version with id ${id}.`);
/** Whoever restores may open these, so they read them and may know their titles. */
const layersWouldOpen = (layers: { id: string; title: string }[]) =>
  new ApiError(
    409,
    "layers_would_open",
    `This version has ${layers.length === 1 ? "a private layer" : `${layers.length} private layers`} that the map doesn't show to others now; restoring it opens ${layers.length === 1 ? "it" : "them"}. Name ${layers.length === 1 ? "it" : "them"} in openLayers to go ahead.`,
    { layers },
  );
export const versionUnreadable = () =>
  new ApiError(
    422,
    "version_unreadable",
    "This version was saved by an older Karta and can't be read any more.",
  );
const slugTaken = (slug: string) =>
  new ApiError(
    409,
    "map_slug_taken",
    `Another map already uses the slug “${slug}”. Choose another.`,
  );

/** "<title> (copy)", shortened so it stays within the title limit. */
export function copyTitle(title: string): string {
  const suffix = " (copy)";
  return `${title.slice(0, MAX_MAP_TITLE - suffix.length).trimEnd()}${suffix}`;
}

/** Problems with a layer list that need no database: 400 duplicate_layer. */
export function checkLayerList(layerIds: readonly string[]): void {
  if (layerIds.length > MAX_MAP_LAYERS) {
    throw new ApiError(400, "invalid_body", `A map has at most ${MAX_MAP_LAYERS} layers.`);
  }
  const seen = new Set<string>();
  for (const id of layerIds) {
    if (seen.has(id)) {
      throw new ApiError(
        400,
        "duplicate_layer",
        "A layer is in this map twice. Remove one of them.",
        { id },
      );
    }
    seen.add(id);
  }
}

/** Whether a filter was sent back unchanged. One nested too deep to compare is not: its check refuses it. */
function sameFilter(stored: unknown, sent: unknown): boolean {
  try {
    return canonicalJson(stored) === canonicalJson(sent);
  } catch (e) {
    if (e instanceof RangeError) return false;
    throw e;
  }
}

/** Why a stored filter can't be drawn on the layer as it is now; null when it can. */
function filterProblem(
  filter: RowRule,
  layer: Parameters<typeof translateFilter>[1],
): string | null {
  const result = translateFilter(filter, layer);
  return result.ok ? null : result.reason;
}

/** Foreign key violations, from a write racing a delete, as the API's codes. */
function foreignKeyError(e: unknown): never {
  const err = pgError(e);
  if (err?.code === "23503") {
    if (err.constraint === "map_layers_layer_id_layers_id_fk") {
      throw new ApiError(
        422,
        "layer_not_found",
        "A layer of this map was deleted. Reload the page, then save again.",
      );
    }
    if (err.constraint === "map_layers_style_id_styles_id_fk") {
      throw new ApiError(
        422,
        "style_not_found",
        "A style this map uses was deleted. Reload the page and choose another.",
      );
    }
    if (err.constraint === "maps_basemap_id_basemaps_id_fk") {
      throw new ApiError(
        422,
        "basemap_not_found",
        "This basemap was deleted. Reload the page and choose another.",
      );
    }
  }
  if (err?.code === "23505" && err.constraint === "maps_slug_key") {
    throw new ApiError(
      409,
      "map_slug_taken",
      "Another map already uses this slug. Choose another.",
    );
  }
  throw e;
}

/** The map's keys that are neither revoked nor expired (D-072), as of the statement. */
function activeKeys(mapId: SQL | typeof schema.maps.id): SQL<number> {
  return sql<number>`(
    select count(*)::int from ${schema.apiKeys}
    where ${schema.apiKeys.mapId} = ${mapId}
      and ${schema.apiKeys.revokedAt} is null
      and (${schema.apiKeys.expiresAt} is null or ${schema.apiKeys.expiresAt} > now())
  )`;
}

/** Other people's personal teams bear their names (D-195), so only admins see those. */
function visibleTeams(actor: MapActor | undefined): SQL | undefined {
  if (!actor || actor.isAdmin) return undefined;
  return or(
    eq(schema.teams.personal, false),
    sql`exists (select 1 from ${schema.teamMembers} m
      where m.team_id = ${schema.teams.id} and m.user_id = ${actor.id})`,
    // The map is shared with it already: its owner can see and end that.
    isNotNull(schema.mapTeams.mapId),
  );
}

async function maySeeTeam(tx: Tx, teamId: string, actor: MapActor | undefined): Promise<boolean> {
  if (!actor || actor.isAdmin) return true;
  const [team] = await tx
    .select({ personal: schema.teams.personal })
    .from(schema.teams)
    .where(eq(schema.teams.id, teamId));
  if (!team?.personal) return team !== undefined;
  const [member] = await tx
    .select({ id: schema.teamMembers.userId })
    .from(schema.teamMembers)
    .where(and(eq(schema.teamMembers.teamId, teamId), eq(schema.teamMembers.userId, actor.id)));
  return member !== undefined;
}

export function createMapService(
  db: Db,
  options: {
    /** Deletes the picture of a map that is gone, best effort. */
    dropThumbnail?: ((id: string | null) => Promise<void>) | undefined;
    /** Public URL of /pub, for the sprites and glyphs a style is checked with. */
    pubBaseUrl?: string | undefined;
  } = {},
): MapService {
  const { pubBaseUrl = "http://localhost/pub" } = options;

  /** Refuses a style that the layer couldn't be drawn with, and says which layer it is. */
  async function checkStyle(tx: Tx, layer: Layer, style: LayerStyleSpec): Promise<void> {
    try {
      await checkSpec(tx, pubBaseUrl, layer, style);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      throw new ApiError(e.status, e.code, `The style of “${layer.title}”: ${e.message}`, {
        layerId: layer.id,
      });
    }
  }

  /** `page` reads the groups and the design too: they can be large, and a list has no use for them. */
  async function summary(
    tx: Db | Tx,
    where: SQL | undefined,
    actor: MapActor | undefined,
    { page = false } = {},
  ) {
    const ofPage = <T>(column: T): T => (page ? column : (sql`null` as T));
    return tx
      .select({
        id: schema.maps.id,
        slug: schema.maps.slug,
        title: schema.maps.title,
        description: schema.maps.description,
        keywords: schema.maps.keywords,
        thumbnailId: schema.maps.thumbnailId,
        thumbnailChosen: schema.maps.thumbnailChosen,
        basemapId: schema.maps.basemapId,
        noBasemap: schema.maps.noBasemap,
        visibility: schema.maps.visibility,
        listed: schema.maps.listed,
        takenDown: schema.maps.takenDown,
        activeKeyCount: activeKeys(schema.maps.id),
        view: schema.maps.view,
        groups: ofPage(schema.maps.groups),
        design: ofPage(schema.maps.design),
        revision: schema.maps.revision,
        ownerId: schema.users.id,
        ownerName: schema.users.name,
        teams: sql<MapTeamJson[]>`coalesce((
          select json_agg(json_build_object('id', tm.id, 'name', tm.name, 'grants', mt.grants)
            order by tm.name, tm.id)
          from ${schema.mapTeams} mt join ${schema.teams} tm on tm.id = mt.team_id
          where mt.map_id = ${schema.maps.id}
        ), '[]'::json)`,
        publishable:
          !actor || actor.isAdmin
            ? sql<boolean>`true`
            : sql<boolean>`case when ${schema.maps.ownerId} = ${actor.id}::uuid
                then ${mapPublishableSql(schema.maps.id, actor.id)} else false end`,
        publishableWithoutClosed:
          !actor || actor.isAdmin
            ? sql<boolean>`true`
            : sql<boolean>`case when ${schema.maps.ownerId} = ${actor.id}::uuid
                  and ${schema.maps.visibility} = 'public'
                then ${mapPublishableSql(schema.maps.id, actor.id, { opened: true })} else false end`,
        pictureHidden:
          !actor || actor.isAdmin ? sql<boolean>`false` : mapPictureHiddenSql(actor.id),
        createdAt: schema.maps.createdAt,
        updatedAt: schema.maps.updatedAt,
      })
      .from(schema.maps)
      .leftJoin(schema.users, eq(schema.users.id, schema.maps.ownerId))
      .where(where)
      .orderBy(desc(schema.maps.updatedAt), asc(schema.maps.id));
  }

  function toSummary(r: Awaited<ReturnType<typeof summary>>[number]): MapSummaryJson {
    // Only `owner` and `thumbnailUrl` go out (D-111); the groups and the design go with the layers.
    const {
      ownerId,
      ownerName,
      thumbnailId: stored,
      pictureHidden,
      groups: _,
      design: __,
      ...rest
    } = r;
    const thumbnailId = pictureHidden ? null : stored;
    return {
      ...rest,
      // Of the picture they can see: nothing is said of one that is kept from them.
      thumbnailChosen: thumbnailId !== null && rest.thumbnailChosen,
      thumbnailUrl: thumbnailId ? `/pub/thumbnails/${thumbnailId}` : null,
      panelThumbnailUrl: thumbnailId ? `/api/maps/${rest.id}/thumbnail?v=${thumbnailId}` : null,
      owner: ownerId && ownerName !== null ? { id: ownerId, name: ownerName } : null,
    };
  }

  /** Whether the layer is hidden from the actor, in a query of layers and maps. */
  const hiddenFrom = (actor: MapActor | undefined): SQL<boolean> =>
    !actor || actor.isAdmin ? sql<boolean>`false` : hiddenOnMapSql(actor.id);

  /** A map's layers in order, for its owner or an admin: no title for one hidden from them. */
  async function namedLayers(tx: Db | Tx, mapId: string, actor: MapActor | undefined) {
    const rows = await tx
      .select({
        id: schema.layers.id,
        title: schema.layers.title,
        visibility: schema.layers.visibility,
        hidden: hiddenFrom(actor),
      })
      .from(schema.mapLayers)
      .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
      .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
      .where(eq(schema.mapLayers.mapId, mapId))
      .orderBy(asc(schema.mapLayers.position));
    return rows.map(({ hidden, title, ...l }) => ({ ...l, title: hidden ? null : title }));
  }

  /** Whether the actor reads the map without owning it: public or shared with a team of theirs. */
  async function readsWithoutOwning(tx: Tx, row: MapRow, actor: MapActor): Promise<boolean> {
    if (row.visibility === "public") return true;
    if (actor.teamIds.length === 0) return false;
    const shared = await tx.execute<{ shared: boolean }>(
      sql`select ${sharedWith(sql`${row.id}::uuid`, actor.teamIds)} as shared`,
    );
    return shared.rows[0]?.shared === true;
  }

  /**
   * 404 for a map the actor cannot read; 403 for one they read but may not
   * change. Called with the map row locked (`lockMap`), so the active keys are
   * counted after any key whose insert held the row has committed (D-113).
   */
  async function checkEditable(tx: Tx, row: MapRow, actor: MapActor | undefined): Promise<void> {
    if (!actor || actor.isAdmin) return;
    await checkWithdrawable(tx, row, actor);
    if (row.visibility !== "private") await checkPublishable(tx, row.id, actor);
  }

  /**
   * What `checkEditable` asks but for the layers: enough to make the map private
   * or to delete it (D-170), which only narrows what people read. Called with
   * the map locked too.
   */
  async function checkWithdrawable(
    tx: Tx,
    row: MapRow,
    actor: MapActor | undefined,
  ): Promise<void> {
    if (!actor || actor.isAdmin) return;
    if (row.ownerId !== actor.id) {
      throw (await readsWithoutOwning(tx, row, actor)) ? adminRequired() : mapNotFound(row.id);
    }
    const counts = await tx.execute<{ keys: number; shares: number }>(
      sql`select ${activeKeys(sql`${row.id}::uuid`)} as keys,
        (select count(*)::int from ${schema.mapTeams} mt
          where mt.map_id = ${row.id}::uuid and mt.grants) as shares`,
    );
    const { keys = 0, shares = 0 } = counts.rows[0] ?? {};
    if (keys > 0) throw keyedMap();
    if (shares > 0) throw adminShared();
  }

  /**
   * Refuses unless the map's layers let the actor make it public (D-170): 403
   * make_public_required, or row_rule_admin_only when only a row rule is in the way.
   * Whoever changes a public map is asked the same; the message says which it is.
   */
  async function checkPublishable(
    tx: Tx,
    mapId: string,
    actor: MapActor,
    { making = false, ...scope }: MapLayerScope & { making?: boolean } = {},
  ): Promise<void> {
    const id = sql`${mapId}::uuid`;
    const { rows } = await tx.execute<{ managed: boolean; ruled: boolean }>(
      sql`select ${mapManagedSql(id, actor.id, scope)} as managed, ${mapHasRowRuleSql(id, scope)} as ruled`,
    );
    if (rows[0]?.managed !== true) {
      throw mapNotManaged({ isPublic: !making });
    }
    if (rows[0].ruled) throw mapRowRuleAdminOnly();
  }

  /** The actor as they are now, locked: an admin by their session may be one no more. */
  async function lockActor(tx: Tx, actor: MapActor | undefined): Promise<MapActor | undefined> {
    return actor && { ...actor, isAdmin: await isAdminNow(tx, actor) };
  }

  /**
   * Locks the map for a change by the actor, and gives them back as they are now.
   * What D-170 depends on is held with it, so the answer stays true until the
   * change is stored: first the person and, for a non-admin, their teams; then
   * the map; and with `layers`, or for a non-admin's public map, its layers and
   * those in `adding`, whose visibility and permissions change only under their
   * row's lock. Layers come before the map's list of them is rewritten, as when
   * one is deleted.
   */
  async function lockFor(
    tx: Tx,
    id: string,
    actor: MapActor | undefined,
    { layers = false, adding = [] }: { layers?: boolean; adding?: readonly string[] } = {},
  ): Promise<{ row: MapRow; by: MapActor | undefined }> {
    const by = await lockActor(tx, actor);
    const isAdmin = !by || by.isAdmin;
    if (!isAdmin) {
      await tx
        .select({ id: schema.teams.id })
        .from(schema.teams)
        .where(
          inArray(
            schema.teams.id,
            tx
              .select({ id: schema.teamMembers.teamId })
              .from(schema.teamMembers)
              .where(eq(schema.teamMembers.userId, by.id)),
          ),
        )
        .orderBy(asc(schema.teams.id))
        .for("key share");
    }
    const row = await lockMap(tx, id);
    const mayChange = isAdmin || row.ownerId === by.id;
    if (mayChange && (layers || (!isAdmin && row.visibility === "public"))) {
      const on = await tx
        .select({ id: schema.mapLayers.layerId })
        .from(schema.mapLayers)
        .where(eq(schema.mapLayers.mapId, id));
      const ids = [...new Set([...on.map((l) => l.id), ...adding.filter((l) => UUID.test(l))])];
      if (ids.length > 0) {
        await tx
          .select({ id: schema.layers.id })
          .from(schema.layers)
          .where(inArray(schema.layers.id, ids))
          .orderBy(asc(schema.layers.id))
          .for("share");
      }
    }
    return { row, by };
  }

  /**
   * Records which layers the map, public now, opens to everyone (D-170): an
   * admin's all of them; a non-admin's those that aren't public, which
   * `checkPublishable` has just found to be theirs to open. The others read
   * through the map only while they are public themselves.
   */
  async function openLayers(tx: Tx, mapId: string, by: MapActor | undefined): Promise<void> {
    const opened = await tx
      .select({ id: schema.layers.id })
      .from(schema.mapLayers)
      .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
      .where(
        and(
          eq(schema.mapLayers.mapId, mapId),
          by && !by.isAdmin ? ne(schema.layers.visibility, "public") : undefined,
        ),
      )
      .orderBy(asc(schema.mapLayers.position));
    await tx
      .update(schema.maps)
      .set({ openedLayerIds: opened.map((l) => l.id) })
      .where(eq(schema.maps.id, mapId));
  }

  /**
   * 422 layer_not_found for a layer none of the actor's teams reads, exactly as
   * for a missing one (D-085, D-113): a non-admin cannot tell the two apart.
   * Admins read every layer.
   */
  async function checkReadable(actor: MapActor | undefined, layerIds: readonly string[]) {
    if (!actor || actor.isAdmin || layerIds.length === 0) return;
    const [unreadable] = await actor.unreadable(layerIds);
    if (unreadable !== undefined) {
      throw notAChoice("layer", unreadable);
    }
  }

  /**
   * The map's layers as the actor may see them: one hidden from them is left out,
   * or for the map's owner listed without saying what it is.
   */
  async function layersOf(
    tx: Db | Tx,
    mapId: string,
    actor: MapActor | undefined,
  ): Promise<MapLayerJson[]> {
    const chosen = alias(schema.styles, "chosen_style");
    const fallback = alias(schema.styles, "default_style");
    const rows = await tx
      .select({
        layerId: schema.mapLayers.layerId,
        styleId: schema.mapLayers.styleId,
        visible: schema.mapLayers.visible,
        opacity: schema.mapLayers.opacity,
        groupId: schema.mapLayers.groupId,
        filter: schema.mapLayers.filter,
        interaction: schema.mapLayers.interaction,
        style: schema.mapLayers.style,
        below: schema.mapLayers.below,
        attributes: schema.layers.attributes,
        primaryKey: schema.layers.primaryKey,
        sourceType: schema.layers.sourceType,
        slug: schema.layers.slug,
        title: schema.layers.title,
        geometryType: schema.layers.geometryType,
        kind: schema.layers.kind,
        layerVisibility: schema.layers.visibility,
        styleName: sql<string | null>`coalesce(${chosen.name}, ${fallback.name})`,
        closed: sql<boolean>`${schema.maps.visibility} = 'public' and ${notOpenedSql}`,
        hidden: hiddenFrom(actor),
        ownerId: schema.maps.ownerId,
      })
      .from(schema.mapLayers)
      .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
      .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
      .leftJoin(chosen, eq(chosen.id, schema.mapLayers.styleId))
      .leftJoin(fallback, eq(fallback.id, schema.layers.defaultStyleId))
      .where(eq(schema.mapLayers.mapId, mapId))
      .orderBy(asc(schema.mapLayers.position));
    return rows
      .filter((r) => !r.hidden || r.ownerId === actor?.id)
      .map((r) => ({
        layerId: r.layerId,
        styleId: r.styleId,
        visible: r.visible,
        opacity: r.opacity,
        groupId: r.groupId,
        filter: r.hidden ? null : r.filter,
        interaction: r.hidden ? null : r.interaction,
        style: r.hidden ? null : r.style,
        below: r.below,
        filterProblem: r.hidden || r.filter === null ? null : filterProblem(r.filter, r),
        closed: r.closed,
        layer: {
          id: r.layerId,
          slug: r.hidden ? null : r.slug,
          title: r.hidden ? null : r.title,
          geometryType: r.hidden ? null : r.geometryType,
          kind: r.hidden ? null : r.kind,
          visibility: r.layerVisibility,
        },
        styleName: r.hidden ? null : r.styleName,
      }));
  }

  async function getIn(tx: Db | Tx, id: string, actor?: MapActor): Promise<MapJson> {
    if (!UUID.test(id)) throw mapNotFound(id);
    const [row] = await summary(tx, and(eq(schema.maps.id, id), readableBy(actor)), actor, {
      page: true,
    });
    if (!row) throw mapNotFound(id);
    const layers = await layersOf(tx, id, actor);
    return {
      ...toSummary(row),
      layers,
      groups: groupsInUse(row.groups, layers),
      design: await designFor(
        tx,
        row.design,
        actor && { id: actor.id, isAdmin: actor.isAdmin, owns: row.ownerId === actor.id },
        layers,
      ),
    };
  }

  async function lockMap(tx: Tx, id: string): Promise<MapRow> {
    if (!UUID.test(id)) throw mapNotFound(id);
    const [row] = await tx.select().from(schema.maps).where(eq(schema.maps.id, id)).for("update");
    if (!row) throw mapNotFound(id);
    return row;
  }

  /** A free slug from the title: "parks", then "parks-2", … */
  async function freeSlug(tx: Tx, title: string): Promise<string> {
    const base = slugify(title, "map");
    const taken = await tx
      .select({ slug: schema.maps.slug })
      .from(schema.maps)
      .where(or(eq(schema.maps.slug, base), like(schema.maps.slug, `${base}-%`)));
    return nextFreeSlug(
      base,
      taken.map((t) => t.slug),
    );
  }

  async function ensureSlugFree(tx: Tx, slug: string, except: string): Promise<void> {
    const [other] = await tx
      .select({ id: schema.maps.id })
      .from(schema.maps)
      .where(and(eq(schema.maps.slug, slug), ne(schema.maps.id, except)))
      .limit(1);
    if (other) throw slugTaken(slug);
  }

  /** Every layer exists (422 layer_not_found); every style is of its layer (422 style_not_found). */
  async function checkLayers(tx: Tx, layers: readonly MapLayerInput[]): Promise<void> {
    checkLayerList(layers.map((l) => l.layerId));
    const ids = layers.map((l) => l.layerId);
    const bad = ids.find((id) => !UUID.test(id));
    if (bad) throw notAChoice("layer", bad);
    if (ids.length > 0) {
      // A layer deleted after this check is caught by the foreign key.
      const found = await tx
        .select({ id: schema.layers.id })
        .from(schema.layers)
        .where(inArray(schema.layers.id, ids));
      const known = new Set(found.map((f) => f.id));
      const missing = ids.find((id) => !known.has(id));
      if (missing) throw notAChoice("layer", missing);
    }
    const withStyle = layers.filter((l) => l.styleId !== null);
    if (withStyle.length === 0) return;
    const badStyle = withStyle.find((l) => !UUID.test(l.styleId ?? ""));
    if (badStyle) {
      throw notAChoice("style", badStyle.styleId);
    }
    const styles = await tx
      .select({ id: schema.styles.id, layerId: schema.styles.layerId })
      .from(schema.styles)
      .where(
        inArray(
          schema.styles.id,
          withStyle.map((l) => l.styleId ?? ""),
        ),
      );
    const layerOf = new Map(styles.map((s) => [s.id, s.layerId]));
    for (const l of withStyle) {
      if (layerOf.get(l.styleId ?? "") !== l.layerId) {
        throw new ApiError(422, "style_not_found", notAChoiceMessage("style"), {
          id: l.styleId,
          layerId: l.layerId,
        });
      }
    }
  }

  async function checkBasemap(tx: Tx, basemapId: string | null): Promise<void> {
    if (basemapId === null) return;
    const [found] = UUID.test(basemapId)
      ? await tx
          .select({ id: schema.basemaps.id })
          .from(schema.basemaps)
          .where(eq(schema.basemaps.id, basemapId))
      : [];
    if (!found) throw notAChoice("basemap", basemapId);
  }

  /**
   * Locks teams against a permission given to them at the same moment
   * (`put` in permissions/service.ts takes the same lock), so a layer is never
   * both granted by a share and given a permission (D-168). In id order, and
   * after the map's layers are written, since `put` locks its layer first.
   */
  async function lockTeams(tx: Tx, teamIds: readonly string[]) {
    if (teamIds.length === 0) return [];
    return tx
      .select({ id: schema.teams.id })
      .from(schema.teams)
      .where(inArray(schema.teams.id, [...teamIds]))
      .orderBy(asc(schema.teams.id))
      .for("no key update");
  }

  /** Of these layers, for each team, those it has a permission on, fitting or not. */
  async function permittedLayers(
    tx: Tx,
    teamIds: readonly string[],
    layerIds: readonly string[],
  ): Promise<Map<string, Set<string>>> {
    const byTeam = new Map<string, Set<string>>(teamIds.map((id) => [id, new Set()]));
    if (teamIds.length === 0 || layerIds.length === 0) return byTeam;
    const rows = await tx
      .select({ teamId: schema.permissions.teamId, layerId: schema.permissions.layerId })
      .from(schema.permissions)
      .where(
        and(
          eq(schema.permissions.action, "read"),
          inArray(schema.permissions.teamId, [...teamIds]),
          inArray(schema.permissions.layerId, [...layerIds]),
        ),
      );
    for (const p of rows) byTeam.get(p.teamId)?.add(p.layerId);
    return byTeam;
  }

  /**
   * After an admin's save: what each admin's share grants follows the layers
   * (D-168). An added layer is granted to a team with no permission on it; one
   * that left the map leaves the grants; the others stay as they were. New
   * grants of layers that aren't public need `confirmed`: 409 share_grants_layers
   * otherwise. A key grants nothing new (D-172): 403 in place of the 409.
   */
  async function updateGrants(
    tx: Tx,
    mapId: string,
    layerIds: readonly string[],
    added: readonly string[],
    confirmed: boolean,
    key: RequestKey | undefined,
  ) {
    const ofMap = and(eq(schema.mapTeams.mapId, mapId), eq(schema.mapTeams.grants, true));
    const shares = await tx
      .select({ teamId: schema.mapTeams.teamId })
      .from(schema.mapTeams)
      .where(ofMap);
    const teamIds = (
      await lockTeams(
        tx,
        shares.map((s) => s.teamId),
      )
    ).map((t) => t.id);
    if (teamIds.length === 0) return;
    // Read again: a permission given while waiting for the lock took its layer out.
    const current = await tx
      .select({ teamId: schema.mapTeams.teamId, granted: schema.mapTeams.grantedLayerIds })
      .from(schema.mapTeams)
      .where(ofMap);
    const permitted = await permittedLayers(tx, teamIds, added);
    if (!confirmed && added.length > 0) {
      const layers = await tx
        .select({ id: schema.layers.id, title: schema.layers.title })
        .from(schema.layers)
        .where(and(inArray(schema.layers.id, [...added]), ne(schema.layers.visibility, "public")));
      const inOrder = layers.sort((a, b) => layerIds.indexOf(a.id) - layerIds.indexOf(b.id));
      const names = await tx
        .select({ id: schema.teams.id, name: schema.teams.name })
        .from(schema.teams)
        .where(inArray(schema.teams.id, teamIds))
        .orderBy(asc(schema.teams.name), asc(schema.teams.id));
      const teams = names
        .map((t) => ({ ...t, layers: inOrder.filter((l) => !permitted.get(t.id)?.has(l.id)) }))
        .filter((t) => t.layers.length > 0);
      if (teams.length > 0 && key) {
        throw keyNotAllowed(
          "The map is shared with a team that has no permission on a layer you added. Granting it can't be done with an API key: sign in instead.",
        );
      }
      if (teams.length > 0) {
        throw new ApiError(
          409,
          "share_grants_layers",
          `The map is shared with ${teams.length === 1 ? "a team" : `${teams.length} teams`} with no permission on a layer you added; saving lets ${teams.length === 1 ? "it" : "them"} read that layer whole through the map. Send grantLayers: true to go ahead.`,
          { teams },
        );
      }
    }
    for (const { teamId, granted } of current) {
      const keep = new Set(granted);
      for (const id of key ? [] : added) {
        if (permitted.get(teamId)?.has(id) === false) keep.add(id);
      }
      await tx
        .update(schema.mapTeams)
        .set({ grantedLayerIds: layerIds.filter((id) => keep.has(id)) })
        .where(and(eq(schema.mapTeams.mapId, mapId), eq(schema.mapTeams.teamId, teamId)));
    }
  }

  /**
   * With an API key, refuses a save that would open a layer to others (D-172). A
   * public layer is open already, but a map key would keep reading it once it is
   * private, so to a map with a key nothing is added.
   */
  async function refuseOpeningByKey(
    tx: Tx,
    map: MapRow,
    doc: MapDocument,
    added: readonly string[],
    by: MapActor | undefined,
  ): Promise<void> {
    if (!by?.key) return;
    if (doc.visibility !== undefined && doc.visibility !== map.visibility) {
      throw keyNotAllowed("An API key can't make a map public or private.");
    }
    if (doc.grantLayers) throw keyNotAllowed("An API key can't grant a team layers (grantLayers).");
    if (added.length === 0) return;
    const counts = await tx.execute<{ keys: number }>(
      sql`select ${activeKeys(sql`${map.id}::uuid`)} as keys`,
    );
    if ((counts.rows[0]?.keys ?? 0) > 0) {
      throw keyNotAllowed(
        "This map has a map key, which would read the layers you added. Adding them can't be done with an API key: sign in instead.",
      );
    }
    if (map.visibility !== "public") return;
    const [closed] = await tx
      .select({ id: schema.layers.id })
      .from(schema.layers)
      .where(
        and(
          inArray(
            schema.layers.id,
            added.filter((id) => !map.openedLayerIds.includes(id)),
          ),
          ne(schema.layers.visibility, "public"),
        ),
      )
      .limit(1);
    if (closed) {
      throw new ApiError(
        403,
        "key_not_allowed",
        "The map is public, and a layer you added is not. Opening it can't be done with an API key: sign in instead.",
        { layerId: closed.id },
      );
    }
  }

  /**
   * The layers with the filters to store (D-175). A new or changed one is
   * checked; one sent back as it is stays, so that a map whose layer lost an
   * attribute can still be saved. A layer hidden from the actor keeps the one
   * it has, whatever was sent: they are told of none, and other readers would
   * suddenly see every row. Its popups and its own style are kept the same way, and
   * a new or changed style is checked like a layer's (D-205). Only for the layers
   * the map has or that they may add.
   */
  async function withChecked(
    tx: Tx,
    mapId: string,
    layers: readonly MapLayerInput[],
    by: MapActor | undefined,
  ): Promise<MapLayerInput[]> {
    if (layers.length === 0) return [];
    const had = await tx
      .select({
        id: schema.layers.id,
        filter: schema.mapLayers.filter,
        interaction: schema.mapLayers.interaction,
        style: schema.mapLayers.style,
        hidden: hiddenFrom(by),
      })
      .from(schema.mapLayers)
      .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
      .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
      .where(eq(schema.mapLayers.mapId, mapId));
    const before = new Map(had.map((l) => [l.id, l]));
    const rows = await tx
      .select()
      .from(schema.layers)
      .where(
        inArray(
          schema.layers.id,
          layers.map((l) => l.layerId),
        ),
      )
      // A field being renamed or removed (D-178) holds the row: the filter is then
      // checked against the names it leaves, and a later change sees this one.
      .orderBy(asc(schema.layers.id))
      .for("key share");
    const byId = new Map(rows.map((l) => [l.id, l]));
    const out: MapLayerInput[] = [];
    for (const l of layers) {
      const stored = before.get(l.layerId);
      const layer = byId.get(l.layerId);
      if (stored?.hidden) {
        const { filter, interaction, style } = stored;
        out.push({ ...l, filter, interaction, style });
        continue;
      }
      if (l.style && layer && canonicalJson(l.style) !== canonicalJson(stored?.style ?? null)) {
        await checkStyle(tx, layer, l.style);
      }
      if (!l.filter || !layer) {
        out.push({ ...l, filter: null });
        continue;
      }
      if (!stored?.filter || !sameFilter(stored.filter, l.filter)) {
        await checkFilter(tx, l.filter, layer);
      }
      out.push(l);
    }
    return out;
  }

  async function writeLayers(tx: Tx, mapId: string, layers: readonly MapLayerInput[]) {
    await tx.delete(schema.mapLayers).where(eq(schema.mapLayers.mapId, mapId));
    if (layers.length === 0) return;
    await tx.insert(schema.mapLayers).values(
      layers.map((l, position) => ({
        mapId,
        layerId: l.layerId,
        styleId: l.styleId,
        visible: l.visible,
        opacity: l.opacity,
        groupId: l.groupId ?? null,
        filter: l.filter ?? null,
        interaction: l.interaction ?? null,
        style: l.style ?? null,
        below: l.below ?? null,
        position,
      })),
    );
  }

  /**
   * The layers of a version that the map may have now, repaired where a style is
   * gone, and those of them that it then opens (D-217). Called with the map and
   * the layers locked.
   *
   * A map that shows its layers to others, being public or having a map key, gets
   * back only what is open already or what both its owner and the actor could open.
   * Any other gets what it has now or both may read. An owner who is gone has no say.
   */
  async function restorable(
    tx: Tx,
    map: MapRow,
    doc: MapVersionDoc,
    by: MapActor,
  ): Promise<{
    layers: VersionLayer[];
    openedLayerIds: string[];
    /** The private ones that others would read through the map, and don't now. */
    opening: { id: string; title: string }[];
    leftOut: Omit<LeftOut, "basemap">;
  }> {
    const ids = doc.layers.map((l) => l.layerId);
    if (ids.length === 0) {
      return { layers: [], openedLayerIds: [], opening: [], leftOut: { layers: 0, styles: 0 } };
    }
    const both = (may: typeof mayOpenLayerSql) =>
      sql<boolean>`(${sql.join(
        [...new Set([by.id, map.ownerId ?? by.id])].map((id) => may(schema.layers.id, id)),
        sql` and `,
      )})`;
    const rows = await tx
      .select({
        layer: schema.layers,
        mayRead: both(mayReadLayerSql),
        mayOpen: both(mayOpenLayerSql),
      })
      .from(schema.layers)
      .where(inArray(schema.layers.id, ids));
    const known = new Map(rows.map((r) => [r.layer.id, r]));
    const now = await tx
      .select({
        layerId: schema.mapLayers.layerId,
        styleId: schema.mapLayers.styleId,
        filter: schema.mapLayers.filter,
        interaction: schema.mapLayers.interaction,
        style: schema.mapLayers.style,
        hidden: hiddenFrom(by),
      })
      .from(schema.mapLayers)
      .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
      .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
      .where(eq(schema.mapLayers.mapId, map.id));
    const present = new Map(now.map((l) => [l.layerId, l]));
    const isPublic = map.visibility === "public";
    const { rows: counted } = await tx.execute<{ keys: number }>(
      sql`select ${activeKeys(sql`${map.id}::uuid`)} as keys`,
    );
    const exposed = isPublic || (counted[0]?.keys ?? 0) > 0;
    const opened = new Set(map.openedLayerIds.filter((id) => present.has(id)));
    // As the tiles judge it, and as a save asks of an added layer.
    const unreadable = new Set(
      by.isAdmin ? [] : await by.unreadable(ids.filter((id) => !present.has(id))),
    );
    /** Whether others read it through the map now, by its being public or by a map key. */
    const shown = (id: string) => (isPublic ? opened.has(id) : present.has(id));
    const mayHave = (id: string): boolean => {
      const found = known.get(id);
      if (!found) return false;
      if (!exposed) return present.has(id) || (found.mayRead && !unreadable.has(id));
      return found.layer.visibility === "public" || shown(id) || found.mayOpen;
    };
    const kept = doc.layers.filter((l) => mayHave(l.layerId));
    const styleIds = kept.flatMap((l) => l.styleId ?? []);
    const styles =
      styleIds.length === 0
        ? []
        : await tx
            .select({ id: schema.styles.id, layerId: schema.styles.layerId })
            .from(schema.styles)
            .where(inArray(schema.styles.id, styleIds))
            .orderBy(asc(schema.styles.id))
            .for("key share");
    const styleOf = new Map(styles.map((s) => [s.id, s.layerId]));
    let badStyles = 0;
    const layers: VersionLayer[] = [];
    for (const l of kept) {
      const has = present.get(l.layerId);
      if (has?.hidden) {
        // As a save keeps them (`withChecked`): they are told of none.
        const { styleId, filter, interaction, style } = has;
        layers.push({ ...l, styleId, filter, interaction, style });
        continue;
      }
      const styleId = l.styleId && styleOf.get(l.styleId) === l.layerId ? l.styleId : null;
      const layer = known.get(l.layerId)?.layer;
      const style = l.style && layer && (await fits(tx, layer, l.style)) ? l.style : null;
      if (styleId !== l.styleId || (l.style && !style)) badStyles++;
      // A filter that no longer fits stays: the map then shows nothing of the layer,
      // where without it people would see more rows than its author chose (D-175).
      layers.push({ ...l, styleId, style });
    }
    return {
      layers,
      openedLayerIds: isPublic
        ? layers
            .map((l) => l.layerId)
            .filter((id) => {
              const found = known.get(id);
              return opened.has(id) || (found?.layer.visibility !== "public" && found?.mayOpen);
            })
        : [],
      opening: exposed
        ? kept.flatMap(({ layerId }) => {
            const layer = known.get(layerId)?.layer;
            return layer && layer.visibility !== "public" && !shown(layerId)
              ? [{ id: layer.id, title: layer.title }]
              : [];
          })
        : [],
      leftOut: { layers: doc.layers.length - kept.length, styles: badStyles },
    };
  }

  /** Whether the layer can still be drawn with a style it once had. */
  async function fits(tx: Tx, layer: Layer, style: LayerStyleSpec): Promise<boolean> {
    try {
      await checkStyle(tx, layer, style);
      return true;
    } catch (e) {
      if (e instanceof ApiError) return false;
      throw e;
    }
  }

  /** Inserts a map with a free slug from its title, retrying if another insert takes it first. */
  async function insertMap(
    values: WholeMap,
    layers: readonly MapLayerInput[],
    actor?: MapActor,
    { before, after }: WholeMapSteps = {},
  ): Promise<MapJson> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await transact(db, async (tx) => {
          await before?.(tx);
          const by = await lockActor(tx, actor);
          // First, so a layer hidden from them answers as a missing one.
          await checkReadable(
            by,
            layers.map((l) => l.layerId),
          );
          await checkLayers(tx, layers);
          await checkBasemap(tx, values.basemapId ?? null);
          const slug = await freeSlug(tx, values.title);
          const [row] = await tx
            .insert(schema.maps)
            .values({ ...values, slug })
            .returning({ id: schema.maps.id });
          if (!row) throw new Error("Inserting the map returned no row.");
          await writeLayers(tx, row.id, layers);
          await keepVersion(tx, row.id, by?.id ?? null);
          await notifyCatalog(tx, { entity: "map", id: row.id, action: "insert" });
          const map = await getIn(tx, row.id, by);
          await after?.(tx, map);
          return map;
        });
      } catch (e) {
        const err = pgError(e);
        if (err?.code === "23505" && err.constraint === "maps_slug_key" && attempt < 5) continue;
        foreignKeyError(e);
      }
    }
  }

  return {
    async count(actor) {
      return db.$count(schema.maps, readableBy(actor));
    },

    async list(actor) {
      const rows = await summary(db, readableBy(actor), actor);
      const counts = await db
        .select({ mapId: schema.mapLayers.mapId, n: sql<number>`count(*)::int` })
        .from(schema.mapLayers)
        .groupBy(schema.mapLayers.mapId);
      const titles = await db
        .select({
          mapId: schema.mapLayers.mapId,
          titles: sql<string[]>`(array_agg(${schema.layers.title}
            order by ${schema.mapLayers.position} desc))[1:${sql.raw(String(LISTED_TITLES))}]`,
        })
        .from(schema.mapLayers)
        .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
        .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
        .where(and(readableBy(actor), not(hiddenFrom(actor))))
        .groupBy(schema.mapLayers.mapId);
      const titlesOf = new Map(titles.map((t) => [t.mapId, t.titles]));
      const basemaps = await db
        .select({
          id: schema.basemaps.id,
          name: schema.basemaps.name,
          isDefault: schema.basemaps.isDefault,
        })
        .from(schema.basemaps);
      const countOf = new Map(counts.map((c) => [c.mapId, c.n]));
      const nameOf = new Map(basemaps.map((b) => [b.id, b.name]));
      const defaultName = basemaps.find((b) => b.isDefault)?.name ?? null;
      return rows.map((r) => ({
        ...toSummary(r),
        layerCount: countOf.get(r.id) ?? 0,
        layerTitles: titlesOf.get(r.id) ?? [],
        basemapName: r.noBasemap
          ? null
          : r.basemapId
            ? (nameOf.get(r.basemapId) ?? defaultName)
            : defaultName,
      }));
    },

    get: (id, actor) => getIn(db, id, actor),

    async thumbnailOf(id, actor) {
      if (!UUID.test(id)) throw mapNotFound(id);
      const [row] = await db
        .select({
          id: schema.maps.thumbnailId,
          type: schema.maps.thumbnailType,
          hidden: !actor || actor.isAdmin ? sql<boolean>`false` : mapPictureHiddenSql(actor.id),
        })
        .from(schema.maps)
        .where(and(eq(schema.maps.id, id), readableBy(actor)));
      if (!row) throw mapNotFound(id);
      return row.id && row.type && !row.hidden ? { id: row.id, type: row.type } : null;
    },

    async create(input, ownerId, actor) {
      const layers = (input.layerIds ?? []).map((layerId) => ({
        layerId,
        styleId: null,
        visible: true,
        opacity: 1,
      }));
      checkLayerList(layers.map((l) => l.layerId));
      // A non-admin's map is always private at first (D-085); so is everyone's.
      return insertMap(
        { title: input.title, description: input.description ?? null, ownerId },
        layers,
        actor,
      );
    },

    createWhole: (values, layers, steps) => insertMap(values, layers, undefined, steps),

    async replace(id, doc, actor) {
      checkLayerList(doc.layers.map((l) => l.layerId));
      if (doc.noBasemap && doc.basemapId !== null) {
        throw new ApiError(400, "invalid_body", "noBasemap and a basemapId cannot go together.");
      }
      checkGroups(doc.groups ?? [], doc.layers);
      try {
        return await transact(db, async (tx) => {
          const layerIds = doc.layers.map((l) => l.layerId);
          const { row: current, by } = await lockFor(tx, id, actor, {
            layers: true,
            adding: layerIds,
          });
          await checkWithdrawable(tx, current, by);
          // Of the layers it has now, one that the map doesn't open may be taken off:
          // if it stays, the check of the new layers below refuses it (D-170).
          if (current.visibility === "public" && by && !by.isAdmin) {
            await checkPublishable(tx, id, by, { opened: true });
          }
          if (current.revision !== doc.revision) {
            throw new ApiError(
              409,
              "map_changed",
              "Someone else saved this map since you opened it.",
            );
          }
          await ensureSlugFree(tx, doc.slug, id);
          await checkBasemap(tx, doc.basemapId);
          // Only the layers added: one already in the map stays, even if the teams lost it.
          const before = await tx
            .select({ layerId: schema.mapLayers.layerId })
            .from(schema.mapLayers)
            .where(eq(schema.mapLayers.mapId, id));
          const had = new Set(before.map((b) => b.layerId));
          const added = layerIds.filter((l) => !had.has(l));
          // First, so a layer hidden from them answers as a missing one.
          await checkReadable(by, added);
          await checkLayers(tx, doc.layers);
          const layers = await withChecked(tx, id, doc.layers, by);
          await refuseOpeningByKey(tx, current, doc, added, by);
          await keepVersion(tx, id, null);
          await tx
            .update(schema.maps)
            .set({
              slug: doc.slug,
              title: doc.title,
              description: doc.description,
              ...(doc.keywords !== undefined ? { keywords: doc.keywords } : {}),
              basemapId: doc.basemapId,
              noBasemap: doc.noBasemap,
              view: doc.view,
              groups: groupsInUse(doc.groups ?? [], doc.layers),
              ...(doc.design !== undefined
                ? { design: doc.design && fillClosed(doc.design, current.design) }
                : {}),
              revision: sql`${schema.maps.revision} + 1`,
              updatedAt: new Date(),
            })
            .where(eq(schema.maps.id, id));
          await writeLayers(tx, id, layers);
          // A public map must not gain a layer its owner could not make public (D-170).
          if (current.visibility === "public") {
            if (by && !by.isAdmin) await checkPublishable(tx, id, by);
            if (by?.key) {
              // What it opens stays, but for the layers taken off (D-172).
              await tx
                .update(schema.maps)
                .set({ openedLayerIds: current.openedLayerIds.filter((l) => layerIds.includes(l)) })
                .where(eq(schema.maps.id, id));
            } else await openLayers(tx, id, by);
          }
          // With such a share only admins get here (`checkEditable`).
          await updateGrants(tx, id, layerIds, added, doc.grantLayers === true, by?.key);
          await keepVersion(tx, id, by?.id ?? null);
          await notifyCatalog(tx, { entity: "map", id, action: "update" });
          return getIn(tx, id, by);
        });
      } catch (e) {
        foreignKeyError(e);
      }
    },

    async fieldWarnings(map) {
      // A hidden layer has no title here, and its owner learns nothing of it (D-170).
      const seen = map.layers.filter((l) => l.layer.title !== null && l.layer.kind === "vector");
      if (seen.length === 0) return [];
      const rows = await db
        .select({ id: schema.layers.id, attributes: schema.layers.attributes })
        .from(schema.layers)
        .where(
          and(
            inArray(
              schema.layers.id,
              seen.map((l) => l.layerId),
            ),
            // Nobody knows the fields of a remote layer.
            ne(schema.layers.sourceType, "remote"),
          ),
        );
      const attributes = new Map(rows.map((r) => [r.id, r.attributes]));
      return seen.flatMap(({ layerId, layer, style }) => {
        const known = attributes.get(layerId);
        if (!known) return [];
        const read = new Set([...styleColumns(style), ...blockFields(map.design, layerId)]);
        return unknownFieldWarnings(read, known, `“${layer.title}”`);
      });
    },

    async update(id, changes, actor) {
      try {
        return await transact(db, async (tx) => {
          const { row, by } = await lockFor(tx, id, actor);
          await checkEditable(tx, row, by);
          if (changes.slug !== undefined) await ensureSlugFree(tx, changes.slug, id);
          // Keywords are catalogue metadata, not the editor's draft: alone, no new revision.
          const draft =
            changes.title !== undefined ||
            changes.description !== undefined ||
            changes.slug !== undefined;
          await keepVersion(tx, id, null);
          await tx
            .update(schema.maps)
            .set({
              ...(changes.title !== undefined ? { title: changes.title } : {}),
              ...(changes.description !== undefined ? { description: changes.description } : {}),
              ...(changes.slug !== undefined ? { slug: changes.slug } : {}),
              ...(changes.keywords !== undefined ? { keywords: changes.keywords } : {}),
              ...(draft ? { revision: sql`${schema.maps.revision} + 1` } : {}),
              updatedAt: new Date(),
            })
            .where(eq(schema.maps.id, id));
          await keepVersion(tx, id, by?.id ?? null);
          await notifyCatalog(tx, { entity: "map", id, action: "update" });
          return getIn(tx, id, by);
        });
      } catch (e) {
        foreignKeyError(e);
      }
    },

    async restore(id, versionId, { revision, openLayers = [] }, actor) {
      refuseKey(actor);
      const { thumbnailId, ...restored } = await transact(db, async (tx) => {
        const version = await versionOf(tx, id, versionId);
        const { row: current, by = actor } = await lockFor(tx, id, actor, {
          layers: true,
          adding: version?.doc.layers.map((l) => l.layerId) ?? [],
        });
        // As for a save (`replace`).
        await checkWithdrawable(tx, current, by);
        if (current.visibility === "public" && !by.isAdmin) {
          await checkPublishable(tx, id, by, { opened: true });
        }
        if (!version) throw versionNotFound(versionId);
        if (current.revision !== revision) {
          throw new ApiError(
            409,
            "map_changed",
            "Someone else saved this map since you opened it.",
          );
        }
        const { doc } = version;
        if (!readableDesign(doc.design)) throw versionUnreadable();
        const { layers, openedLayerIds, opening, leftOut } = await restorable(tx, current, doc, by);
        if (opening.some((l) => !openLayers.includes(l.id))) throw layersWouldOpen(opening);
        const [basemap] =
          doc.basemapId === null
            ? []
            : await tx
                .select({ id: schema.basemaps.id })
                .from(schema.basemaps)
                .where(eq(schema.basemaps.id, doc.basemapId))
                .for("key share");
        await keepVersion(tx, id, null);
        await tx
          .update(schema.maps)
          .set({
            title: doc.title,
            description: doc.description,
            keywords: doc.keywords,
            basemapId: basemap?.id ?? null,
            noBasemap: doc.noBasemap,
            view: doc.view,
            groups: groupsInUse(doc.groups, layers),
            design: doc.design ?? null,
            openedLayerIds,
            // Who may see the picture is judged by the layers the map has now, and it
            // shows those it had before (`mapPictureHiddenSql`). A chosen one goes too
            // (D-230): that it was chosen is only what its sender said.
            thumbnailId: null,
            thumbnailType: null,
            thumbnailChosen: false,
            revision: sql`${schema.maps.revision} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(schema.maps.id, id));
        await writeLayers(tx, id, layers);
        // Nothing counts as added, so the shares grant no layer they didn't (D-168).
        const layerIds = layers.map((l) => l.layerId);
        await updateGrants(tx, id, layerIds, [], false, undefined);
        await keepVersion(tx, id, by.id);
        await notifyCatalog(tx, { entity: "map", id, action: "update" });
        return {
          map: await getIn(tx, id, by),
          leftOut: { ...leftOut, basemap: doc.basemapId !== null && !basemap },
          thumbnailId: current.thumbnailId,
        };
      });
      await options.dropThumbnail?.(thumbnailId);
      return restored;
    },

    async duplicate(id, title, ownerId, actor) {
      const source = await getIn(db, id, actor);
      // An owner is still told of a layer they can't read, without its title; the copy leaves it out.
      const layers = source.layers.filter(({ layer }) => layer.title !== null);
      const closed = new Set(
        source.layers.flatMap((l) => (l.layer.title === null ? l.layerId : [])),
      );
      return insertMap(
        {
          title: title ?? copyTitle(source.title),
          description: source.description,
          keywords: source.keywords,
          basemapId: source.basemapId,
          noBasemap: source.noBasemap,
          view: source.view,
          groups: groupsInUse(source.groups, layers),
          design:
            source.design &&
            designForReader(source.design, (id) => id !== CLOSED && !closed.has(id)),
          ownerId,
        },
        // A filter that no longer works is copied too: the copy looks the same.
        layers.map(({ layer, styleName, closed, filterProblem, ...own }) => own),
        actor,
      );
    },

    async shareWithTeam(id, teamId, options, teamUnreadable, actor) {
      refuseKey(actor);
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkEditable(tx, row, by);
        // Locked, so the team can't be deleted, nor given a permission, before the share is stored.
        const [team] = UUID.test(teamId) ? await lockTeams(tx, [teamId]) : [];
        if (!team || !(await maySeeTeam(tx, team.id, by))) {
          throw notThere("team", teamId);
        }
        const layers = await namedLayers(tx, id, by);
        const unreadable = new Set(
          await teamUnreadable(
            teamId,
            layers.map((l) => l.id),
          ),
        );
        const ungranted = layers
          .filter((l) => unreadable.has(l.id))
          .map(({ id, title }) => ({ id, title }));
        const grants = !by || by.isAdmin;
        if (ungranted.length > 0 && !grants) {
          throw new ApiError(
            409,
            "team_cannot_read",
            `The team can't read ${ungranted.length === 1 ? "a layer" : `${ungranted.length} layers`} on this map. Only an admin can share it with that team.`,
            { layers: ungranted },
          );
        }
        if (ungranted.length > 0 && !options.grantLayers) {
          throw new ApiError(
            409,
            "share_grants_layers",
            `The team can't read ${ungranted.length === 1 ? "a layer" : `${ungranted.length} layers`} on this map; sharing lets it read ${ungranted.length === 1 ? "that layer" : "them"} whole through the map. Send grantLayers: true to go ahead.`,
            { layers: ungranted },
          );
        }
        // The layers the team has no permission on: those confirmed above, and
        // public ones, which it keeps on this map if they become private.
        const permitted = (
          await permittedLayers(
            tx,
            [team.id],
            layers.map((l) => l.id),
          )
        ).get(team.id);
        const grantedLayerIds = grants
          ? layers
              .filter((l) => !permitted?.has(l.id))
              .filter((l) => unreadable.has(l.id) || l.visibility === "public")
              .map((l) => l.id)
          : [];
        await tx
          .insert(schema.mapTeams)
          .values({ mapId: id, teamId, grants, grantedLayerIds, createdBy: options.userId ?? null })
          .onConflictDoUpdate({
            target: [schema.mapTeams.mapId, schema.mapTeams.teamId],
            set: {
              grants,
              grantedLayerIds,
              createdBy: options.userId ?? null,
              createdAt: new Date(),
            },
          });
        await notifyCatalog(tx, { entity: "map", id, action: "update" });
        return getIn(tx, id, by);
      });
    },

    async teamChoices(id, teamUnreadable, actor) {
      if (!UUID.test(id)) throw mapNotFound(id);
      const [row] = await db.select().from(schema.maps).where(eq(schema.maps.id, id));
      if (!row) throw mapNotFound(id);
      if (actor && !actor.isAdmin && row.ownerId !== actor.id) {
        const readable = await db.transaction((tx) => readsWithoutOwning(tx, row, actor));
        throw readable ? adminRequired() : mapNotFound(id);
      }
      const layers = (await namedLayers(db, id, actor)).map(({ id, title }) => ({ id, title }));
      const teams = await db
        .select({
          id: schema.teams.id,
          name: schema.teams.name,
          grants: schema.mapTeams.grants,
          grantedLayerIds: schema.mapTeams.grantedLayerIds,
        })
        .from(schema.teams)
        .leftJoin(
          schema.mapTeams,
          and(eq(schema.mapTeams.teamId, schema.teams.id), eq(schema.mapTeams.mapId, id)),
        )
        .where(visibleTeams(actor))
        .orderBy(asc(schema.teams.name), asc(schema.teams.id));
      const ids = layers.map((l) => l.id);
      return Promise.all(
        teams.map(async (r) => {
          const unreadable = new Set(await teamUnreadable(r.id, ids));
          const granted = new Set(r.grants ? r.grantedLayerIds : []);
          return {
            id: r.id,
            name: r.name,
            shared: r.grants === null ? null : { grants: r.grants },
            unreadable: layers.filter((l) => unreadable.has(l.id) && !granted.has(l.id)),
            granted: layers.filter((l) => granted.has(l.id)),
          };
        }),
      );
    },

    async unshareTeam(id, teamId, actor) {
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        if (by && !by.isAdmin && row.ownerId !== by.id) {
          throw (await readsWithoutOwning(tx, row, by)) ? adminRequired() : mapNotFound(id);
        }
        if (UUID.test(teamId)) {
          await tx
            .delete(schema.mapTeams)
            .where(and(eq(schema.mapTeams.mapId, id), eq(schema.mapTeams.teamId, teamId)));
        }
        await notifyCatalog(tx, { entity: "map", id, action: "update" });
        return getIn(tx, id, by);
      });
    },

    async setVisibility(id, visibility, actor) {
      refuseKey(actor);
      return transact(db, async (tx) => {
        const opens = visibility === "public";
        const { row, by } = await lockFor(tx, id, actor, { layers: opens });
        await checkWithdrawable(tx, row, by);
        const isAdmin = !by || by.isAdmin;
        if (opens && !isAdmin) {
          if (row.takenDown) throw mapTakenDown();
          await checkPublishable(tx, id, by, { making: true });
        }
        const changed = visibility !== row.visibility;
        await tx
          .update(schema.maps)
          .set({
            visibility,
            updatedAt: new Date(),
            ...(opens ? {} : { openedLayerIds: [] }),
            // What an admin opens is listed at once; for the rest, one decides (D-208).
            ...(changed ? { listed: opens && isAdmin } : {}),
            // Someone else's map that an admin closes stays closed until an admin opens it.
            ...(opens
              ? { takenDown: false }
              : changed && isAdmin && row.ownerId !== null && row.ownerId !== by?.id
                ? { takenDown: true }
                : {}),
          })
          .where(eq(schema.maps.id, id));
        if (opens) await openLayers(tx, id, by);
        await notifyCatalog(tx, { entity: "map", id, action: "update" });
        return getIn(tx, id, by);
      });
    },

    async setListed(id, listed, actor) {
      refuseKey(actor);
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        if (by && !by.isAdmin) throw adminRequired();
        if (row.visibility !== "public") throw notPublic("map");
        await tx.update(schema.maps).set({ listed }).where(eq(schema.maps.id, id));
        return getIn(tx, id, by);
      });
    },

    async remove(id, actor, { within } = {}) {
      if (!UUID.test(id)) throw mapNotFound(id);
      const thumbnailId = await transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkWithdrawable(tx, row, by);
        await within?.(tx, row);
        await tx.delete(schema.maps).where(eq(schema.maps.id, id));
        await notifyCatalog(tx, { entity: "map", id, action: "delete" });
        return row.thumbnailId;
      });
      await options.dropThumbnail?.(thumbnailId);
    },

    async checkEditable(id, actor) {
      await transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkEditable(tx, row, by);
      });
    },

    async setThumbnail(id, thumbnail, actor) {
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkEditable(tx, row, by);
        if (!thumbnail.chosen && !thumbnail.replace && row.thumbnailChosen && row.thumbnailId) {
          return { kept: row.thumbnailId };
        }
        await tx
          .update(schema.maps)
          .set({
            thumbnailId: thumbnail.id,
            thumbnailType: thumbnail.type,
            thumbnailChosen: thumbnail.chosen,
          })
          .where(eq(schema.maps.id, id));
        return { before: row.thumbnailId };
      });
    },

    async clearThumbnail(id, actor) {
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkEditable(tx, row, by);
        await tx
          .update(schema.maps)
          .set({ thumbnailId: null, thumbnailType: null, thumbnailChosen: false })
          .where(eq(schema.maps.id, id));
        return row.thumbnailId;
      });
    },

    async usingLayer(layerId, actor) {
      const [layer] = UUID.test(layerId)
        ? await db
            .select({ id: schema.layers.id })
            .from(schema.layers)
            .where(
              and(
                eq(schema.layers.id, layerId),
                actor && !actor.isAdmin ? managesLayerSql(schema.layers.id, actor.id) : undefined,
              ),
            )
        : [];
      if (!layer) throw notThere("layer", layerId);
      const using = await db
        .select({
          id: schema.maps.id,
          slug: schema.maps.slug,
          title: schema.maps.title,
          ownerId: schema.maps.ownerId,
          opensLayer: sql<boolean>`${schema.maps.visibility} = 'public'
            and ${layerId}::uuid = any(${schema.maps.openedLayerIds})`,
          seen: sql<boolean>`${readableBy(actor) ?? sql`true`}`,
        })
        .from(schema.maps)
        .innerJoin(schema.mapLayers, eq(schema.mapLayers.mapId, schema.maps.id))
        .where(eq(schema.mapLayers.layerId, layerId))
        .orderBy(asc(schema.maps.title), asc(schema.maps.id));
      const maps = using
        .filter((m) => m.seen)
        .map(({ id, slug, title, ownerId, opensLayer }) => ({
          id,
          slug,
          title,
          // As the layer's delete decides (registry/layers.ts).
          blocksDelete: actor !== undefined && !actor.isAdmin && ownerId !== actor.id,
          opensLayer,
        }));
      return {
        maps,
        otherMaps: using.length - maps.length,
        otherOpening: using.filter((m) => !m.seen && m.opensLayer).length,
      };
    },
  };
}
