/** The design of another map for this one (D-203), with its pictures. */
import { CLOSED, designForReader, keepDataBlocks } from "@karta/job-types/map-data";
import { type MapDesign, picturesOf } from "@karta/job-types/map-page";
import { api } from "../../api/client.ts";
import type { KartaMap } from "../../api/types.ts";

const images = (mapId: string) => `/api/maps/${encodeURIComponent(mapId)}/images`;

/** Only layers of this map: a list without one of them would show nothing. */
export function forLayers(from: MapDesign, layerIds: ReadonlySet<string>): MapDesign {
  // Without what stands for the other map's hidden layers (D-223).
  const seen = designForReader(from, (id) => id !== CLOSED);
  const design = keepDataBlocks(seen, (id) => layerIds.has(id));
  const kept = (only: readonly string[] | undefined) => {
    const left = only?.filter((id) => layerIds.has(id));
    return left && left.length > 0 ? left : undefined;
  };
  // Through JSON, which leaves out what is undefined.
  return JSON.parse(
    JSON.stringify({
      ...design,
      panels: design.panels?.map((panel) => ({
        ...panel,
        blocks: panel.blocks.map((block) =>
          block.type === "layers" || block.type === "legend"
            ? { ...block, only: kept(block.only) }
            : block,
        ),
      })),
      // Where the other map's places are says nothing here.
      views: undefined,
      limits: undefined,
    }),
  );
}

export async function copyDesign(
  fromId: string,
  toId: string,
  layerIds: ReadonlySet<string>,
): Promise<MapDesign | null> {
  const { map } = await api<{ map: KartaMap }>(`/api/maps/${encodeURIComponent(fromId)}`);
  if (!map.design) return null;
  const names = new Map<string, string>();
  for (const name of picturesOf(map.design)) {
    const picture = await fetch(`${images(fromId)}/${name}`, { credentials: "same-origin" });
    if (!picture.ok) continue;
    const body = await picture.blob();
    const { image } = await api<{ image: string }>(images(toId), { method: "POST", body });
    names.set(name, image);
  }
  const design = forLayers(map.design, layerIds);
  return {
    ...design,
    ...(design.panels && {
      panels: design.panels.map((panel) => ({
        ...panel,
        blocks: panel.blocks.map((block) =>
          block.type === "picture"
            ? { ...block, image: (block.image && names.get(block.image)) || null }
            : block.type === "button" && block.action.type === "view"
              ? { ...block, action: { type: "fit" as const } }
              : block,
        ),
      })),
    }),
  };
}
