/** The editors hand a data raster's encoding step to its legend (D-104, D-160). */
import { screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { StyleLayer } from "../api/types.ts";
import { itemsFrom } from "../maps/items.ts";
import { type LayerInfo, MapLayersPanel } from "../maps/MapLayersPanel.tsx";
import { renderAt, stubFetch } from "../test/utils.tsx";
import { LegendSection } from "./LegendSection.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ramp = [0, "#ff0000", 9, "#ff0000", 10, "#0000ff"];
const layers: StyleLayer[] = [
  {
    id: "relief",
    type: "color-relief",
    paint: { "color-relief-color": ["interpolate", ["linear"], ["elevation"], ...ramp] },
  },
];
const none = () => null;

it("in the style editor", () => {
  const section = (valueStep: number) => (
    <LegendSection
      layers={layers}
      settings={null}
      valueStep={valueStep}
      getImage={none}
      disabled={false}
      onChange={vi.fn()}
    />
  );
  const { unmount } = renderAt("/", section(1));
  expect(screen.getByText("Less than 10")).toBeInTheDocument();
  unmount();
  renderAt("/", section(0.1));
  expect(screen.queryByText("Less than 10")).not.toBeInTheDocument();
});

it("in the map editor", async () => {
  const style = { id: "s", layerId: "l", name: "S", spec: { layers }, isDefault: true };
  stubFetch({});
  const info = {
    id: "l",
    slug: "dem",
    title: "Heights",
    geometryType: null,
    kind: "raster",
    extent: null,
    build: { tileEncoding: "dem", encoding: { scale: 1, offset: -1 } },
  } as unknown as LayerInfo;
  renderAt(
    "/",
    <MapLayersPanel
      mapId="m1"
      items={itemsFrom(
        [
          {
            layerId: "l",
            styleId: null,
            visible: true,
            opacity: 1,
            groupId: null,
            filter: null,
            interaction: null,
            style: null,
            below: null,
          },
        ],
        [],
      )}
      infoById={new Map([["l", info]])}
      closedIds={new Set()}
      saveOpens={false}
      allLayers={[]}
      onChange={vi.fn()}
      onZoomTo={vi.fn()}
      stylesById={{ l: [style] as never }}
      startingStyles={{}}
      getImage={none}
      openIds={new Set(["l"])}
      onOpenIds={vi.fn()}
    />,
  );
  expect(await screen.findByText("Less than 10")).toBeInTheDocument();
});
