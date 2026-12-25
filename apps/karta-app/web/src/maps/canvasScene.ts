/**
 * What the draft changes in the basemap and the scene (D-205), on the editor's
 * canvas: in place, from the style as it came, so that nothing is loaded again
 * and taking a change back shows the basemap's own.
 */
import type { BasemapLook, MapScene } from "@karta/job-types/map-page";
import { type BasemapLayer, maxPitch, sceneStyle, styleBasemap } from "@karta/job-types/map-scene";
import type { StyleSpecification } from "maplibre-gl";
import { canonicalJson } from "../styles/spec.ts";
import { KARTA_PREFIX } from "./overlay.ts";

type Values = Record<string, unknown>;
type Layer = BasemapLayer & { paint?: Values | undefined; layout?: Values | undefined };

export interface PlainStyle {
  /** The basemap's layers as they came. */
  base: Layer[];
  /** As they are drawn now. */
  drawn: Layer[];
  projection: unknown;
  sky: unknown;
  light: unknown;
}

export function plainStyle(style: StyleSpecification): PlainStyle {
  const base = structuredClone(
    style.layers.filter((layer) => !layer.id.startsWith(KARTA_PREFIX)),
  ) as Layer[];
  const { projection, sky, light } = style;
  return { base, drawn: base, projection, sky, light };
}

/** The part of a MapLibre map this needs. */
export interface SceneTarget {
  getLayer(id: string): unknown;
  setPaintProperty(id: string, name: string, value: never): unknown;
  setLayoutProperty(id: string, name: string, value: never): unknown;
  setMaxPitch(pitch: number): unknown;
  setProjection(projection: never): unknown;
  setSky(sky: never): unknown;
  setLight(light: never): unknown;
}

const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

export function applyBasemapLook(
  map: SceneTarget,
  plain: PlainStyle,
  look: BasemapLook | undefined,
): void {
  const next = styleBasemap(plain.base, look);
  for (const [index, layer] of next.entries()) {
    const before = plain.drawn[index];
    if (!before || layer === before || !map.getLayer(layer.id)) continue;
    for (const name of new Set([
      ...Object.keys(before.paint ?? {}),
      ...Object.keys(layer.paint ?? {}),
    ])) {
      const value = layer.paint?.[name];
      if (!same(before.paint?.[name], value)) map.setPaintProperty(layer.id, name, value as never);
    }
    const shown = layer.layout?.visibility ?? "visible";
    if ((before.layout?.visibility ?? "visible") !== shown) {
      map.setLayoutProperty(layer.id, "visibility", shown as never);
    }
  }
  plain.drawn = next;
}

/** MapLibre changes only the parts of a light it is given. */
const USUAL_LIGHT = {
  anchor: "viewport",
  color: "#ffffff",
  intensity: 0.5,
  position: [1.15, 210, 30],
};

export function applyScene(
  map: SceneTarget,
  plain: Pick<PlainStyle, "projection" | "sky" | "light">,
  scene: MapScene | undefined,
): void {
  const { projection, sky, light } = sceneStyle(scene);
  map.setMaxPitch(maxPitch(scene));
  map.setProjection((projection ?? plain.projection ?? { type: "mercator" }) as never);
  map.setSky((sky ?? plain.sky) as never);
  map.setLight({ ...USUAL_LIGHT, ...((light ?? plain.light) as Values | undefined) } as never);
}
