/**
 * What the map service takes and gives, and how much a map may hold. service.ts
 * gives all of it out again: other folders import it from there.
 */
import type { LayerInteraction, MapDesign } from "@karta/job-types/map-design";
import type { Below } from "@karta/job-types/map-scene";
import type { RowRule } from "@karta/job-types/row-rule";
import type { Db } from "../db/client.js";
import type * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";
import type { RequestKey } from "../keys/use.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type MapRow = typeof schema.maps.$inferSelect;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export interface MapOptions {
  /** Deletes the picture of a map that is gone, best effort. */
  dropThumbnail?: ((id: string | null) => Promise<void>) | undefined;
  /** Public URL of /pub, for the sprites and glyphs a style is checked with. */
  pubBaseUrl?: string | undefined;
}
