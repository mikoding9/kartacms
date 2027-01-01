/** Layer detail › Overview › Layers made from this one (D-253); nothing where there are none. */
import { Fragment } from "react";
import useSWR from "swr";
import { Link } from "wouter";
import type { ApiError } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { Card } from "../layers/shared.tsx";
import { type MadeLayer, madeLayersKey } from "./api.ts";

export function MadeLayersSection({ layer }: { layer: Layer }) {
  const { data } = useSWR<{ layers: MadeLayer[] }, ApiError>(madeLayersKey(layer.id));
  if (!data?.layers.length) return null;
  return (
    <Card
      title="Layers made from this one"
      description="They can be made again when this layer changes."
    >
      <ul aria-label="Layers made from this one" className="space-y-1 text-sm">
        {data.layers.map((made) => (
          <li key={made.id}>
            <LayerLink layer={made} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

const LayerLink = ({ layer }: { layer: MadeLayer }) => (
  <Link href={`/layers/${layer.id}`} className="text-link hover:underline">
    {layer.title}
  </Link>
);

/** In a sentence: "Schools, Roads". */
export function LayerLinks({ layers }: { layers: readonly MadeLayer[] }) {
  return layers.map((layer, index) => (
    <Fragment key={layer.id}>
      {index > 0 && ", "}
      <LayerLink layer={layer} />
    </Fragment>
  ));
}

/** In the dialog that deletes the layer: what is made from it keeps its data, and stops. */
export function MadeLayersNotice({ layerId }: { layerId: string }) {
  const { data } = useSWR<{ layers: MadeLayer[] }, ApiError>(madeLayersKey(layerId));
  const layers = data?.layers ?? [];
  if (layers.length === 0) return null;
  return (
    <p className="mt-3">
      {layers.length === 1
        ? "This layer is made from it. It keeps its data, and is no longer made again: "
        : "These layers are made from it. They keep their data, and are no longer made again: "}
      <LayerLinks layers={layers} />.
    </p>
  );
}
