/**
 * Geometry editing on a layer preview (D-129): terra-draw with its MapLibre
 * adapter, loaded only when edit mode opens.
 *
 * - The layer's geometry type gives its family: points, lines, polygons, or any of
 *   the three for a generic `Geometry` column. Only that family is drawn.
 * - terra-draw holds simple geometries only, so a multi-geometry is split into
 *   parts (one terra-draw feature each) and joined again on the way out. A
 *   multi column (or a generic column that held a multi-geometry) collects every
 *   part drawn; any other column keeps the latest drawing only.
 * - Reshaping is terra-draw's select mode: drag a vertex to move it, drag a
 *   midpoint to add one, or drag the whole shape.
 * - What comes out is GeoJSON in WGS84; a single part is sent as a single
 *   geometry and the server makes it multi when the column is (D-125).
 * - Undo and redo (D-181) are terra-draw's: point by point while a line or
 *   polygon is drawn, then by finished change. `load` starts a new history. The
 *   keys are EditableMap's, because terra-draw hears them only on the map itself.
 * - A geometry terra-draw refuses (3D coordinates, an invalid ring, a nested
 *   collection) cannot be reshaped: `load` says so and the editor stays empty.
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import type { TerraDrawSessionUndoRedo as SessionUndoRedo } from "terra-draw";
import type { Geometry, Position } from "../api/types.ts";
import { MAP_HIGHLIGHT } from "../brand/colors.ts";
import type { BBox } from "./highlight.ts";

export type GeometryFamily = "point" | "line" | "polygon" | "any";

/** terra-draw's mode names for the three drawing tools. */
export type DrawMode = "point" | "linestring" | "polygon";
export type EditorMode = "select" | DrawMode;

export const DRAW_MODES: readonly DrawMode[] = ["point", "linestring", "polygon"];

type SimpleGeometry = Extract<Geometry, { type: "Point" | "LineString" | "Polygon" }>;

export interface Part {
  mode: DrawMode;
  geometry: SimpleGeometry;
}

/** `MULTIPOLYGON Z`, `MultiPolygonZM`, `geometry(Point,4326)` → `multipolygon`, `point`. */
function baseType(geometryType: string | null | undefined): string | null {
  if (!geometryType) return null;
  let type = geometryType.trim().toLowerCase();
  const inner = /^geometry\(\s*([a-z]+)/.exec(type);
  if (inner?.[1]) type = inner[1];
  type = type.replace(/\s+/g, "");
  if (/^(multi)?(point|linestring|polygon|curve|surface)(zm|z|m)$/.test(type)) {
    type = type.replace(/(zm|z|m)$/, "");
  }
  return type;
}

/** The family a layer's features belong to; null when the layer has no geometry it can draw. */
export function geometryFamily(geometryType: string | null | undefined): GeometryFamily | null {
  switch (baseType(geometryType)) {
    case "point":
    case "multipoint":
      return "point";
    case "linestring":
    case "multilinestring":
      return "line";
    case "polygon":
    case "multipolygon":
      return "polygon";
    case "geometry":
    case "geometrycollection":
      return "any";
    default:
      return null;
  }
}

/** Whether the column holds multi-geometries (then every drawn part is kept). */
export function isMultiType(geometryType: string | null | undefined): boolean {
  return baseType(geometryType)?.startsWith("multi") ?? false;
}

/** The drawing tools a family offers, in toolbar order. */
export function drawModes(family: GeometryFamily | null): DrawMode[] {
  switch (family) {
    case "point":
      return ["point"];
    case "line":
      return ["linestring"];
    case "polygon":
      return ["polygon"];
    case "any":
      return [...DRAW_MODES];
    default:
      return [];
  }
}

const MODE_OF: Record<SimpleGeometry["type"], DrawMode> = {
  Point: "point",
  LineString: "linestring",
  Polygon: "polygon",
};

/** A geometry as terra-draw parts; null when one part is of a kind terra-draw cannot hold. */
export function toParts(geometry: Geometry | null): Part[] | null {
  if (!geometry) return [];
  switch (geometry.type) {
    case "Point":
    case "LineString":
    case "Polygon":
      return [{ mode: MODE_OF[geometry.type], geometry }];
    case "MultiPoint":
      return geometry.coordinates.map((coordinates) => ({
        mode: "point",
        geometry: { type: "Point", coordinates },
      }));
    case "MultiLineString":
      return geometry.coordinates.map((coordinates) => ({
        mode: "linestring",
        geometry: { type: "LineString", coordinates },
      }));
    case "MultiPolygon":
      return geometry.coordinates.map((coordinates) => ({
        mode: "polygon",
        geometry: { type: "Polygon", coordinates },
      }));
    case "GeometryCollection": {
      const parts: Part[] = [];
      for (const member of geometry.geometries) {
        if (member.type === "GeometryCollection") return null;
        const inner = toParts(member);
        if (!inner) return null;
        parts.push(...inner);
      }
      return parts;
    }
    default:
      return null;
  }
}

/**
 * The parts as one geometry: null for none, the part itself for one, the multi
 * of their kind for several, a collection when kinds are mixed.
 */
export function fromParts(parts: readonly SimpleGeometry[]): Geometry | null {
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0] as SimpleGeometry;
  const types = new Set(parts.map((part) => part.type));
  if (types.size > 1) return { type: "GeometryCollection", geometries: [...parts] };
  const [first] = parts as [SimpleGeometry];
  switch (first.type) {
    case "Point":
      return {
        type: "MultiPoint",
        coordinates: parts.map((part) => part.coordinates as Position),
      };
    case "LineString":
      return {
        type: "MultiLineString",
        coordinates: parts.map((part) => part.coordinates as Position[]),
      };
    default:
      return {
        type: "MultiPolygon",
        coordinates: parts.map((part) => part.coordinates as Position[][]),
      };
  }
}

/** [west, south, east, north] of a geometry; null without coordinates. */
export function geometryBBox(geometry: Geometry | null): BBox | null {
  if (!geometry) return null;
  const box: BBox = [Infinity, Infinity, -Infinity, -Infinity];
  const visit = (value: unknown) => {
    if (!Array.isArray(value)) return;
    if (typeof value[0] === "number") {
      const [x, y] = value as number[];
      if (x === undefined || y === undefined) return;
      box[0] = Math.min(box[0], x);
      box[1] = Math.min(box[1], y);
      box[2] = Math.max(box[2], x);
      box[3] = Math.max(box[3], y);
      return;
    }
    for (const item of value) visit(item);
  };
  const walk = (item: Geometry) => {
    if (item.type === "GeometryCollection") item.geometries.forEach(walk);
    else visit(item.coordinates);
  };
  walk(geometry);
  return Number.isFinite(box[0]) ? box : null;
}

/** Properties terra-draw puts on its own guide features (vertices, midpoints, snapping). */
const GUIDES = [
  "currentlyDrawing",
  "selectionPoint",
  "midPoint",
  "closingPoint",
  "snappingPoint",
  "coordinatePoint",
];

interface StoreFeature {
  id?: string | number;
  geometry: { type: string; coordinates: unknown };
  properties: Record<string, unknown>;
}

/** The drawn shapes among terra-draw's features, without its guide features. */
export function drawnParts(features: readonly StoreFeature[]): SimpleGeometry[] {
  return features
    .filter((feature) => {
      const mode = feature.properties.mode;
      return (
        typeof mode === "string" &&
        (DRAW_MODES as readonly string[]).includes(mode) &&
        !GUIDES.some((key) => feature.properties[key])
      );
    })
    .map((feature) => feature.geometry as SimpleGeometry);
}

export interface Editor {
  setMode(mode: EditorMode): void;
  mode(): EditorMode;
  /** Replaces what is drawn with the geometry; false when terra-draw cannot hold it. */
  load(geometry: Geometry | null): boolean;
  /** What is drawn now, joined into one geometry (null when nothing is). */
  geometry(): Geometry | null;
  /** Removes the selected shape; false when none is selected. */
  removeSelected(): boolean;
  /** One step back or forward; false when there is none. */
  undo(): boolean;
  redo(): boolean;
  stop(): void;
}

export interface EditorState {
  mode: EditorMode;
  selected: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export interface EditorOptions {
  /** The layer's geometry type, e.g. `MultiPolygon` or `Geometry`. */
  geometryType: string | null;
  /**
   * After every change the user makes, with the geometry as it is now, and
   * whether it differs from the one loaded (not when all is undone).
   */
  onChange: (geometry: Geometry | null, changed: boolean) => void;
  /** When the mode, the selection or what can be undone changes. */
  onState?: (state: EditorState) => void;
}

/** What terra-draw's session undo uses of the drawing. */
type SessionUses =
  | "on"
  | "off"
  | "getModeState"
  | "hasFeature"
  | "getSnapshot"
  | "getSnapshotFeature"
  | "removeFeatures"
  | "addFeatures";

const COLOR = MAP_HIGHLIGHT as `#${string}`;
const WHITE = "#ffffff" as const;

/**
 * Starts terra-draw on a map whose style has loaded. Imports terra-draw and its
 * adapter on first use, so the bundle without edit mode does not carry them.
 */
export async function startEditor(map: MapLibreMap, options: EditorOptions): Promise<Editor> {
  const [terra, adapterModule] = await Promise.all([
    import("terra-draw"),
    import("terra-draw-maplibre-gl-adapter"),
  ]);
  const {
    TerraDraw,
    TerraDrawLineStringMode,
    TerraDrawPointMode,
    TerraDrawPolygonMode,
    TerraDrawSelectMode,
    TerraDrawModeUndoRedo,
    TerraDrawSessionUndoRedo,
  } = terra;
  /**
   * The steps within the line or polygon being drawn. terra-draw redoes one only
   * while drawing, but undoing the first point ends that; its points can still
   * come back.
   */
  class DrawingSteps extends TerraDrawModeUndoRedo {
    override canRedo() {
      return this.redoSize() > 0;
    }
  }
  const drawing = new DrawingSteps();
  /**
   * The finished changes. terra-draw keeps shapes as they were, also whether they
   * were selected; one put back like that only looks selected, and taking it away
   * again ends the drawing in progress. So they are kept unselected, and `step`
   * selects the one put back.
   */
  class FinishedChanges extends TerraDrawSessionUndoRedo {
    /** The shape the last step put back. */
    restored: string | number | null = null;
    override register(options: Parameters<SessionUndoRedo["register"]>[0]) {
      const { draw: target } = options;
      const view: Pick<typeof target, SessionUses> = {
        on: (event, callback) => target.on(event, callback),
        off: (event, callback) => target.off(event, callback),
        getModeState: () => target.getModeState(),
        hasFeature: (id) => target.hasFeature(id),
        getSnapshot: () => target.getSnapshot(),
        getSnapshotFeature: (id) => {
          const feature = target.getSnapshotFeature(id);
          if (feature) delete feature.properties.selected;
          return feature;
        },
        removeFeatures: (ids) => target.removeFeatures(ids),
        addFeatures: (features) => {
          this.restored = features[0]?.id ?? null;
          return target.addFeatures(features);
        },
      };
      super.register({ ...options, draw: view as typeof target });
    }
  }
  const finished = new FinishedChanges();
  const reshape = {
    feature: {
      draggable: true,
      coordinates: { draggable: true, midpoints: true, deletable: true },
    },
  };
  const draw = new TerraDraw({
    adapter: new adapterModule.TerraDrawMapLibreGLAdapter({ map, prefixId: "karta-edit" }),
    undoRedo: { modeLevel: drawing, sessionLevel: finished },
    modes: [
      new TerraDrawSelectMode({
        flags: {
          point: { feature: { draggable: true } },
          linestring: reshape,
          polygon: reshape,
        },
        styles: {
          selectedPointColor: COLOR,
          selectedLineStringColor: COLOR,
          selectedPolygonColor: COLOR,
          selectedPolygonOutlineColor: COLOR,
          selectionPointColor: WHITE,
          selectionPointOutlineColor: COLOR,
          midPointColor: COLOR,
          midPointOutlineColor: WHITE,
        },
      }),
      new TerraDrawPointMode({
        editable: true,
        styles: { pointColor: COLOR, pointOutlineColor: WHITE, pointWidth: 6 },
      }),
      new TerraDrawLineStringMode({
        styles: { lineStringColor: COLOR, lineStringWidth: 3 },
      }),
      new TerraDrawPolygonMode({
        styles: { fillColor: COLOR, fillOpacity: 0.2, outlineColor: COLOR, outlineWidth: 2 },
      }),
    ],
  });

  // A generic column keeps every part only when it already held several.
  let collect = isMultiType(options.geometryType);
  const columnCollects = collect;
  let loading = false;
  let selected: string | number | null = null;
  let stopped = false;

  const snapshot = () => draw.getSnapshot() as unknown as StoreFeature[];
  const shapes = () =>
    snapshot().filter((feature) => drawnParts([feature]).length === 1) as StoreFeature[];
  const current = () => fromParts(drawnParts(snapshot()));
  let told = "";
  const state = () => {
    if (stopped || loading) return;
    const now: EditorState = {
      mode: draw.getMode() as EditorMode,
      selected: selected !== null,
      canUndo: draw.canUndo(),
      canRedo: drawing.canRedo() || draw.canRedo(),
    };
    const key = JSON.stringify(now);
    if (key === told) return;
    told = key;
    options.onState?.(now);
  };
  // terra-draw reports its guide features too (selecting adds vertex handles): pass on
  // only changes to the shapes themselves.
  let last = "null";
  let loaded = "null";
  const emit = () => {
    const geometry = current();
    const key = JSON.stringify(geometry);
    if (key === last) return;
    last = key;
    options.onChange(geometry, key !== loaded);
  };

  /**
   * terra-draw keeps the points of a drawing and the finished changes apart, and
   * undoes the points first. This counts the finished changes undone after all
   * points of a drawing were: they come back before the points do.
   */
  let undoneSince = 0;
  const undo = (): boolean => {
    const points = drawing.canUndo();
    const pending = drawing.canRedo();
    if (!draw.undo()) return false;
    undoneSince = points || !pending ? 0 : undoneSince + 1;
    return true;
  };
  const redo = (): boolean => {
    if (drawing.canRedo() && !(undoneSince > 0 && finished.canRedo())) return drawing.redo();
    undoneSince = Math.max(0, undoneSince - 1);
    return finished.redo();
  };

  /** Undoes or redoes one step, and leaves the shape it changed selected as before. */
  const step = (move: () => boolean): boolean => {
    if (stopped) return false;
    const before = selected;
    let moved = false;
    finished.restored = null;
    // terra-draw takes a shape away and puts it back: only the result is told.
    loading = true;
    try {
      moved = move();
      // A drawing that replaced the old shape is two steps for terra-draw, one here.
      if (moved && !collect && shapes().length > 1) move();
      // Another mode would forget the points that can still come back.
      const now = drawing.canRedo() ? [] : shapes();
      let target = now.find((s) => s.id === finished.restored)?.id;
      if (target === undefined && selected === null && draw.getMode() === "select") {
        target = (now.length === 1 ? now[0] : now.find((s) => s.id === before))?.id;
      }
      if (target !== undefined) {
        if (draw.getMode() !== "select") draw.setMode("select");
        draw.selectFeature(target);
      }
    } finally {
      loading = false;
    }
    if (moved) emit();
    state();
    return moved;
  };

  draw.start();
  draw.setMode("select");

  draw.on("select", (id) => {
    selected = id;
    state();
  });
  draw.on("deselect", () => {
    selected = null;
    state();
  });
  draw.on("change", (_ids, type) => {
    if (loading || stopped || type === "styling") return;
    emit();
    state();
  });
  // Each point placed, moved back or brought back.
  draw.on("history", state);
  draw.on("finish", (id, context) => {
    if (stopped || context.action !== "draw") return;
    // One shape per feature unless the column collects parts: a new drawing replaces the old.
    if (!collect) {
      const others = shapes()
        .map((feature) => feature.id)
        .filter((other): other is string | number => other !== undefined && other !== id);
      if (others.length > 0) draw.removeFeatures(others);
    }
    // Points are placed one per click; lines and polygons go to reshaping once done.
    if (draw.getMode() !== "point") {
      draw.setMode("select");
      draw.selectFeature(id);
    }
    emit();
    state();
  });

  return {
    setMode(mode) {
      draw.setMode(mode);
      if (mode !== "select") selected = null;
      state();
    },
    mode: () => draw.getMode() as EditorMode,
    load(geometry) {
      loading = true;
      try {
        draw.clear();
        selected = null;
        const parts = toParts(geometry);
        if (!parts) return false;
        collect = columnCollects || (geometry !== null && parts.length > 1);
        if (parts.length === 0) return true;
        const results = draw.addFeatures(
          parts.map((part) => ({
            id: draw.getFeatureId(),
            type: "Feature" as const,
            geometry: part.geometry as never,
            properties: { mode: part.mode },
          })),
        );
        if (results.some((result) => !result.valid)) {
          draw.clear();
          return false;
        }
        return true;
      } finally {
        loading = false;
        // The geometry as loaded is where undo ends.
        draw.clearUndoRedoHistory();
        undoneSince = 0;
        last = JSON.stringify(current());
        loaded = last;
        state();
      }
    },
    geometry: current,
    removeSelected() {
      if (selected === null || !draw.hasFeature(selected)) return false;
      const id = selected;
      draw.deselectFeature(id);
      draw.removeFeatures([id]);
      selected = null;
      emit();
      state();
      return true;
    },
    undo: () => step(undo),
    redo: () => step(redo),
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        draw.stop();
      } catch {
        // The map was removed first: its layers went with it.
      }
    },
  };
}
