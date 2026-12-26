import type { LayerInteraction, MapDesign } from "@karta/job-types/map-page";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LayerInfo } from "../MapLayersPanel.tsx";
import { copyDesign, forLayers } from "./copyDesign.ts";
import { changeDesign } from "./design.ts";
import { InteractionDrawer } from "./InteractionDrawer.tsx";
import { LookDrawer } from "./LookDrawer.tsx";
import { ViewSettings } from "./ViewSettings.tsx";

afterEach(() => vi.unstubAllGlobals());

type Change = (change: Parameters<typeof changeDesign>[1]) => void;

/** What the drawers made of the design and of a layer's interaction. */
const now: { design: MapDesign | null; interaction: LayerInteraction | null } = {
  design: null,
  interaction: null,
};

/** Keeps the design while a drawer is used, as the editor does. */
function Holder({ draw }: { draw: (design: MapDesign | null, set: Change) => React.ReactNode }) {
  const [design, setDesign] = useState<MapDesign | null>(null);
  now.design = design;
  return (
    <SWRConfig value={{ provider: () => new Map(), fetcher: async () => ({ fonts: [] }) }}>
      {draw(design, (change) => setDesign((before) => changeDesign(before, change)))}
    </SWRConfig>
  );
}

function OneLayer({ info }: { info: LayerInfo }) {
  const [interaction, setInteraction] = useState<LayerInteraction | null>(null);
  now.interaction = interaction;
  const layer = {
    layerId: "l1",
    styleId: null,
    visible: true,
    opacity: 1,
    groupId: null,
    filter: null,
    interaction,
    style: null,
    below: null,
  };
  return (
    <InteractionDrawer
      layers={[layer]}
      infoById={new Map([["l1", info]])}
      onChange={(_, next) => setInteraction(next)}
    />
  );
}

describe("the Look drawer (D-204)", () => {
  it("starts from a look, changes a colour and goes back to none", async () => {
    render(<Holder draw={(design, set) => <LookDrawer design={design} onChange={set} />} />);
    await userEvent.click(screen.getByRole("button", { name: "Night" }));
    expect(now.design?.look).toMatchObject({ background: "#0f172a" });
    const text = screen.getByLabelText("Text");
    await userEvent.clear(text);
    await userEvent.type(text, "#111111");
    expect(now.design?.look?.text).toBe("#111111");
    expect(screen.getByText(/hard to read/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Text: karta's own" }));
    expect(now.design?.look).not.toHaveProperty("text");
    await userEvent.click(screen.getByRole("button", { name: "Karta" }));
    expect(now.design).toBeNull();
  });
});

describe("the Interaction drawer (D-206)", () => {
  it("sets a layer's own text and label, and names fields the layer lacks", async () => {
    const info = {
      id: "l1",
      title: "Parks",
      kind: "vector",
      geometryColumn: "geom",
      attributes: ["karta_fid", "name", "geom"].map((name) => ({ name, type: "text" })),
    } as unknown as LayerInfo;
    render(<OneLayer info={info} />);
    const own = screen.getByRole("checkbox", { name: /Its own text/ });
    await userEvent.click(own);
    expect(now.interaction).toEqual({ text: "**{name}**" });
    expect(screen.queryByRole("button", { name: "Add geom" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add karta_fid" }));
    expect(now.interaction).toEqual({ text: "**{name}**{karta_fid}" });
    await userEvent.type(screen.getByRole("textbox", { name: /Text/ }), "{{gone}");
    expect(screen.getByRole("status")).toHaveTextContent("The layer has no field “gone”");
    await userEvent.click(own);
    expect(now.interaction).toBeNull();
  });
});

describe("saved views and limits (D-206)", () => {
  it("saves, names and deletes views, and keeps visitors in an area", async () => {
    const go = vi.fn();
    const view = { center: [1, 2] as [number, number], zoom: 3, bearing: 0, pitch: 0 };
    render(
      <Holder
        draw={(design, set) => (
          <ViewSettings
            design={design}
            onChange={set}
            getView={() => view}
            getArea={() => [0, 0, 1, 1]}
            onGo={go}
            visible={["l1"]}
          />
        )}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Save the current view" }));
    const name = screen.getByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Old town");
    await userEvent.click(screen.getByRole("checkbox", { name: /Shows the layers/ }));
    expect(now.design?.views).toEqual([
      { id: expect.any(String), name: "Old town", ...view, layers: ["l1"] },
    ]);
    await userEvent.click(screen.getByRole("button", { name: "Go to Old town" }));
    expect(go).toHaveBeenCalledWith(expect.objectContaining({ name: "Old town" }));
    await userEvent.click(screen.getByRole("button", { name: "Keep visitors in this area" }));
    expect(now.design?.limits).toEqual({ area: [0, 0, 1, 1] });
    await userEvent.click(screen.getByRole("button", { name: "Let them go anywhere" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete Old town" }));
    expect(now.design).toBeNull();
  });
});

describe("another map's design", () => {
  const design: MapDesign = {
    version: 1,
    views: [{ id: "v", name: "There", center: [0, 0], zoom: 1 }],
    panels: [
      {
        id: "p",
        place: "top",
        blocks: [
          { id: "a", type: "layers", only: ["l1", "l2"] },
          { id: "b", type: "legend", only: ["l2"] },
          { id: "c", type: "picture", image: "old.png" },
          { id: "d", type: "button", label: "Go", action: { type: "view", view: "v" } },
        ],
      },
    ],
  };

  it("keeps only this map's layers, and none of the other's places", () => {
    const copy = forLayers(design, new Set(["l1"]));
    expect(copy.views).toBeUndefined();
    expect(copy.panels?.[0]?.blocks[0]).toEqual({ id: "a", type: "layers", only: ["l1"] });
    expect(copy.panels?.[0]?.blocks[1]).toEqual({ id: "b", type: "legend" });
  });

  it("leaves out what stands for layers that are hidden there (D-223)", () => {
    const hidden: MapDesign = {
      version: 1,
      panels: [{ id: "p", place: "top", blocks: [{ id: "x", type: "closed" }] }],
      scene: { globe: true, terrain: { layer: "closed" } },
    };
    expect(forLayers(hidden, new Set(["l1"]))).toEqual({
      version: 1,
      panels: [{ id: "p", place: "top", blocks: [] }],
      scene: { globe: true },
    });
  });

  it("brings its pictures along", async () => {
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        sent.push(`${init?.method ?? "GET"} ${url}`);
        if (init?.method === "POST") return Response.json({ image: "new.png" }, { status: 201 });
        if (url.endsWith("old.png")) return new Response(new Blob(["x"], { type: "image/png" }));
        return Response.json({ map: { design } });
      }),
    );
    const copy = await copyDesign("m1", "m2", new Set());
    expect(sent).toContain("POST /api/maps/m2/images");
    expect(copy?.panels?.[0]?.blocks[2]).toMatchObject({ image: "new.png" });
    expect(copy?.panels?.[0]?.blocks[3]).toMatchObject({ action: { type: "fit" } });
  });
});
