import {
  type LayerInteraction,
  type MapDesign,
  type PagePanel,
  showsOn,
} from "@karta/job-types/map-page";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseOption } from "../../ui/testing.ts";
import type { MapDraft } from "../draft.ts";
import type { LayerInfo } from "../MapLayersPanel.tsx";
import { BasemapDrawer } from "./BasemapDrawer.tsx";
import { AboutDrawer } from "./BasicDrawers.tsx";
import { copyDesign, forLayers } from "./copyDesign.ts";
import { changeDesign } from "./design.ts";
import { InteractionDrawer } from "./InteractionDrawer.tsx";
import { insideRule, LookDrawer } from "./LookDrawer.tsx";
import { ShowOn } from "./PanelSettings.tsx";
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

function OneLayer({ info, heat = false }: { info: LayerInfo; heat?: boolean }) {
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
      onlyHeat={() => heat}
      onChange={(_, next) => setInteraction(next)}
    />
  );
}

describe("the Look drawer (D-204)", () => {
  it("starts from a look, changes a colour and goes back to none", async () => {
    render(<Holder draw={(design, set) => <LookDrawer design={design} onChange={set} />} />);
    await userEvent.click(screen.getByRole("button", { name: "Night" }));
    expect(now.design?.look).toMatchObject({ background: "#0f172a" });
    const text = screen.getByLabelText("Text colour");
    await userEvent.clear(text);
    await userEvent.type(text, "#111111");
    expect(now.design?.look?.text).toBe("#111111");
    expect(screen.getByText(/hard to read/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Text colour: karta's own" }));
    expect(now.design?.look).not.toHaveProperty("text");
    await userEvent.click(screen.getByRole("button", { name: "Karta" }));
    expect(now.design).toBeNull();
  });

  it("writes a rule for a part, once, with the cursor inside", async () => {
    render(<Holder draw={(design, set) => <LookDrawer design={design} onChange={set} />} />);
    await userEvent.click(screen.getByRole("button", { name: "Names of the parts" }));
    await userEvent.click(screen.getByRole("button", { name: ".karta-panel" }));
    await userEvent.keyboard("color: red;");
    const panel = ".karta-panel {\n  color: red;\n}\n";
    expect(now.design?.css).toBe(panel);
    await userEvent.click(screen.getByRole("button", { name: ".karta-tool" }));
    expect(now.design?.css).toBe(`${panel}\n.karta-tool {\n  \n}\n`);
    // It has one: the cursor goes there.
    await userEvent.click(screen.getByRole("button", { name: ".karta-panel" }));
    await userEvent.keyboard("top: 0; ");
    expect(now.design?.css).toBe(
      `${panel.replace("color", "top: 0; color")}\n.karta-tool {\n  \n}\n`,
    );
  });

  it("finds the rule for exactly that part", () => {
    const css =
      ".karta-panel-plain { a: b }\n.karta-page .karta-panel {}\n/* x */ .karta-panel{c: d}";
    expect(css.slice(insideRule(css, ".karta-panel"))).toBe("c: d}");
    expect(insideRule(css, ".karta-block")).toBe(-1);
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

describe("the Interaction drawer's first words", () => {
  const parks = {
    id: "l1",
    title: "Parks",
    kind: "vector",
    attributes: ["code", "name"].map((name) => ({ name, type: "text" })),
  };
  const label = async (info: object) => {
    render(<OneLayer info={info as LayerInfo} />);
    await chooseOption(
      screen.getByRole("combobox", { name: "The pointer over a feature" }),
      "Shows a label",
    );
    return screen.getByRole("textbox", { name: "Label" });
  };

  it("are the popup title, which the viewer uses", async () => {
    expect(await label({ ...parks, popupTitle: "name" })).toHaveAttribute("placeholder", "{name}");
    await userEvent.click(screen.getByRole("checkbox", { name: /Its own text/ }));
    expect(now.interaction?.text).toBe("**{name}**");
  });

  it.each([null, "gone"])(
    "are the layer's title for the label with %s as popup title",
    async (popupTitle) => {
      const field = await label({ ...parks, popupTitle });
      expect(field).toHaveAttribute("placeholder", "Parks");
      expect(field).toHaveAccessibleDescription(/the layer's title/);
    },
  );
});

type Show = PagePanel["show"];
const held: { show: Show } = { show: undefined };
function Boxes({ start }: { start?: Show }) {
  const [show, setShow] = useState<Show>(start);
  held.show = show;
  return <ShowOn show={show} onChange={setShow} />;
}

describe("where a part of the page shows (D-203)", () => {
  const box = (name: string) => screen.getByRole("checkbox", { name });
  const on = (screenOf: { phone: boolean; embed: boolean }) =>
    showsOn({ show: held.show }, screenOf);

  it("may be embeds only, on every width", async () => {
    render(<Boxes />);
    await userEvent.click(box("Wide screens"));
    expect(held.show).toEqual({ desktop: false });
    await userEvent.click(box("Phones"));
    expect(held.show).toEqual({ desktop: false, phone: false, embed: true });
    expect(screen.getByText(/In embeds of any width/)).toBeInTheDocument();
    for (const phone of [true, false]) {
      expect(on({ phone, embed: true })).toBe(true);
      expect(on({ phone, embed: false })).toBe(false);
    }
    await userEvent.click(box("Embedded in other pages"));
    expect(held.show).toEqual({ desktop: false, phone: false, embed: false });
    expect(screen.getByText(/shows nowhere/)).toBeInTheDocument();
    for (const name of ["Embedded in other pages", "Phones", "Wide screens"])
      await userEvent.click(box(name));
    expect(held.show).toBeUndefined();
  });

  it("stays nowhere for a design saved before, and says so", async () => {
    render(<Boxes start={{ desktop: false, phone: false }} />);
    expect(on({ phone: false, embed: true })).toBe(false);
    expect(box("Embedded in other pages")).not.toBeChecked();
    expect(screen.getByText(/shows nowhere/)).toBeInTheDocument();
    await userEvent.click(box("Embedded in other pages"));
    expect(on({ phone: false, embed: true })).toBe(true);
  });
});

describe("the Interaction drawer of a heat map (D-234)", () => {
  it("says that it answers no click", () => {
    const info = { id: "l1", title: "Finds", kind: "vector" } as unknown as LayerInfo;
    const { rerender } = render(<OneLayer info={info} heat />);
    expect(screen.getByText(/A heat map answers no click/)).toBeInTheDocument();
    rerender(<OneLayer info={info} />);
    expect(screen.queryByText(/A heat map answers no click/)).toBeNull();
  });
});

const at = { center: [1, 2] as [number, number], zoom: 3, bearing: 0, pitch: 0 };
const views = ["a", "b", "c"].map((name) => ({ id: `v-${name}`, name, ...at }));
function Views() {
  const [design, setDesign] = useState<MapDesign | null>({ version: 1, views });
  now.design = design;
  return (
    <ViewSettings
      design={design}
      onChange={(change) => setDesign((before) => changeDesign(before, change))}
      getView={() => null}
      getArea={() => null}
      onGo={() => {}}
      visible={[]}
    />
  );
}

describe("the order of saved views (D-206)", () => {
  it("goes up and down", async () => {
    const order = () => (now.design?.views ?? []).map(({ name }) => name).join("");
    render(<Views />);
    await userEvent.click(screen.getByRole("button", { name: "Move a down" }));
    expect(order()).toBe("bac");
    await userEvent.click(screen.getByRole("button", { name: "Move c up" }));
    expect(order()).toBe("bca");
    expect(screen.getByRole("button", { name: "Move a down" })).toBeDisabled();
  });
});

describe("saved views and limits (D-206)", () => {
  it("saves, names and deletes views, and keeps visitors in an area", async () => {
    const go = vi.fn();
    let area: [number, number, number, number] = [0, 0, 1, 1];
    const view = { center: [1, 2] as [number, number], zoom: 3, bearing: 0, pitch: 0 };
    render(
      <Holder
        draw={(design, set) => (
          <ViewSettings
            design={design}
            onChange={set}
            getView={() => view}
            getArea={() => area}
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
    const where = within(screen.getByRole("group", { name: "Visitors can go" }));
    expect(where.getByRole("button", { name: "Anywhere", pressed: true })).toBeInTheDocument();
    await userEvent.click(where.getByRole("button", { name: "In one area" }));
    expect(now.design?.limits).toEqual({ area });
    // A click on what is chosen changes nothing; the map may have moved meanwhile.
    area = [2, 2, 3, 3];
    await userEvent.click(where.getByRole("button", { name: "In one area", pressed: true }));
    expect(now.design?.limits).toEqual({ area: [0, 0, 1, 1] });
    await userEvent.click(
      await screen.findByRole("button", { name: "Use the area shown now" }, { timeout: 3000 }),
    );
    expect(now.design?.limits).toEqual({ area });
    // It says for a moment that it did something.
    expect(screen.getByRole("button", { name: "Area set" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Area set");
    await userEvent.click(where.getByRole("button", { name: "Anywhere" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete Old town" }));
    expect(now.design).toBeNull();
  });
});

describe("the colour behind the map (D-230)", () => {
  it("sets it where the basemap is chosen, and takes it off again", async () => {
    const { container } = render(
      <Holder
        draw={(design, set) => (
          <BasemapDrawer
            draft={{ design, noBasemap: true, basemapId: null } as MapDraft}
            basemaps={[]}
            elevation={[]}
            readOnly={false}
            onBasemap={() => {}}
            onChange={set}
          />
        )}
      />,
    );
    const field = screen.getByRole("textbox", { name: "Colour behind the map" });
    // Nothing is chosen: no colour is shown as if it were.
    expect(field).toHaveValue("");
    expect(screen.getByText(/Not set: the page's colour shows/)).toBeInTheDocument();
    expect(container.querySelector("[data-unset]")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Remove the colour" })).not.toBeInTheDocument();

    await userEvent.type(field, "purple");
    expect(screen.getByText("Use the form #rrggbb.")).toBeInTheDocument();
    expect(now.design).toBeNull();
    await userEvent.clear(field);
    await userEvent.type(field, "#101820");
    expect(now.design).toEqual({ version: 1, scene: { background: "#101820" } });
    expect(container.querySelector("[data-unset]")).toBeNull();
    expect(screen.queryByText(/Not set/)).not.toBeInTheDocument();
    // Beside the scene's other parts.
    await userEvent.click(screen.getByRole("checkbox", { name: "Globe" }));
    expect(now.design?.scene).toEqual({ background: "#101820", globe: true });
    await userEvent.click(screen.getByRole("checkbox", { name: "Globe" }));

    // The short form counts once the field is left.
    await userEvent.clear(field);
    expect(now.design).toBeNull();
    await userEvent.type(field, "#Ab");
    expect(screen.getByText("Use the form #rrggbb.")).toBeInTheDocument();
    await userEvent.type(field, "C");
    expect(screen.queryByText("Use the form #rrggbb.")).not.toBeInTheDocument();
    expect(now.design).toBeNull();
    await userEvent.tab();
    expect(now.design?.scene).toEqual({ background: "#aabbcc" });

    // The button takes it off, and the keyboard stays at the field.
    await userEvent.click(screen.getByRole("button", { name: "Remove the colour" }));
    expect(now.design).toBeNull();
    expect(field).toHaveFocus();
    expect(field).toHaveValue("");
    // And so does an emptied field.
    await userEvent.type(field, "#000000");
    expect(now.design?.scene).toEqual({ background: "#000000" });
    await userEvent.clear(field);
    expect(now.design).toBeNull();
    expect(screen.queryByText("Use the form #rrggbb.")).not.toBeInTheDocument();
  });
});

describe("the ids of saved views (D-230)", () => {
  it("shows a view's id, copies it, renames it and says why a name is refused", async () => {
    const user = userEvent.setup();
    const view = { center: [1, 2] as [number, number], zoom: 3, bearing: 0, pitch: 0 };
    render(
      <Holder
        draw={(design, set) => (
          <ViewSettings
            design={design}
            onChange={set}
            getView={() => view}
            getArea={() => null}
            onGo={() => {}}
            visible={[]}
          />
        )}
      />,
    );
    expect(screen.queryByText(/Each view has an id/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save the current view" }));
    await user.click(screen.getByRole("button", { name: "Save the current view" }));
    const [first, second] = now.design?.views ?? [];
    if (!first || !second) throw new Error("two views");
    // Said once, and each id is folded away until it is asked for.
    expect(screen.getAllByText(/Each view has an id/)).toHaveLength(1);
    expect(screen.queryByRole("textbox", { name: "Id" })).not.toBeInTheDocument();
    const [open] = screen.getAllByRole("button", { name: "Id for buttons and your own CSS" });
    await user.click(open as HTMLElement);
    const field = screen.getByRole("textbox", { name: "Id" });
    expect(field).toHaveValue(first.id);
    const copy = screen.getByRole("button", { name: "Copy the id" });
    await user.click(copy);
    expect(await navigator.clipboard.readText()).toBe(first.id);
    expect(screen.getByText(`Copied “${first.id}”.`)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename" })).not.toBeInTheDocument();

    // Capitals, spaces and underscores are turned into what an id may have.
    await user.clear(field);
    await user.type(field, "Old Town_Hall");
    expect(field).toHaveValue("old-town-hall");
    // The next key takes the note away: it isn't about the name being typed.
    expect(screen.queryByText(/^Copied/)).not.toBeInTheDocument();
    expect(screen.getByText(/Press Enter or Rename to use it/)).toBeInTheDocument();
    // Copy still copies the id in use, and the typed name is not applied by the way.
    await user.click(copy);
    expect(await navigator.clipboard.readText()).toBe(first.id);
    expect(now.design?.views?.[0]?.id).toBe(first.id);
    expect(field).toHaveValue("old-town-hall");
    // Left without a rename: the id in use is back.
    await user.click(screen.getByRole("button", { name: "Save the current view" }));
    expect(field).toHaveValue(first.id);
    expect(now.design?.views?.[0]?.id).toBe(first.id);

    await user.clear(field);
    expect(screen.getByText("It needs an id.")).toBeInTheDocument();
    await user.type(field, "old!");
    expect(screen.getByText(/lower-case letters, digits and hyphens/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(now.design?.views?.[0]?.id).toBe(first.id);
    // The caret stays behind what is typed or pasted in the middle.
    const input = field as HTMLInputElement;
    await user.clear(field);
    await user.type(field, "abcdef");
    await user.type(field, "X_ Y", { initialSelectionStart: 3 });
    expect(field).toHaveValue("abcx--ydef");
    expect(input.selectionStart).toBe(7);
    input.setSelectionRange(1, 1);
    await user.paste("Q  R");
    expect(field).toHaveValue("aq-rbcx--ydef");
    expect(input.selectionStart).toBe(4);
    await user.clear(field);
    await user.type(field, "a".repeat(41));
    expect(screen.getByText("At most 40 characters.")).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, second.id);
    expect(screen.getByText(/Another panel, block or saved view/)).toBeInTheDocument();

    await user.clear(field);
    await user.type(field, "old-town");
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(now.design?.views?.map((v) => v.id).slice(0, 2)).toEqual(["old-town", second.id]);
    // Its id stays open, with the keyboard in it.
    const again = screen.getByRole("textbox", { name: "Id" });
    expect(again).toHaveValue("old-town");
    expect(again).toHaveFocus();
    // Escape puts the id in use back.
    await user.type(again, "-x");
    await user.keyboard("{Escape}");
    expect(again).toHaveValue("old-town");
  });
});

describe("a thumbnail of one's own (D-230)", () => {
  const draft = { title: "City", slug: "city", description: "", keywords: [] } as never;
  const drawer = (props: Partial<Parameters<typeof AboutDrawer>[0]>) => (
    <AboutDrawer
      draft={draft}
      savedSlug="city"
      errors={{}}
      slugTaken={null}
      thumbnail={null}
      readOnly={false}
      onChange={() => {}}
      {...props}
    />
  );

  it("takes a picture, and says why one can't be used", async () => {
    const use = vi.fn(async (file: File) => {
      if (file.name === "bad.png") throw new Error("This picture is too small.");
    });
    render(drawer({ onUsePicture: use, onAutomaticPicture: () => {} }));
    expect(screen.getByText(/Taken from the map each time you save/)).toBeInTheDocument();
    expect(screen.getByText(/at least 320 by 200 pixels/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /automatic picture/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use a picture" })).toBeInTheDocument();
    const input = screen.getByLabelText("A picture for the thumbnail");
    const file = new File(["x"], "mine.png", { type: "image/png" });
    await userEvent.upload(input, file);
    expect(use).toHaveBeenCalledWith(file);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await userEvent.upload(input, new File(["x"], "bad.png", { type: "image/png" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This picture is too small.");
  });

  it("offers the automatic picture again for one that was chosen", async () => {
    const automatic = vi.fn();
    const keep = vi.fn();
    const chosen = {
      thumbnail: "/api/maps/m1/thumbnail?v=t1",
      thumbnailChosen: true,
      onUsePicture: async () => {},
      onAutomaticPicture: automatic,
      onKeepPicture: keep,
    };
    const { rerender } = render(drawer(chosen));
    // Whoever chose it: another admin reads this too.
    expect(screen.getByText(/A chosen picture. Saving the map doesn't change it/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Back to the automatic picture" }));
    expect(automatic).toHaveBeenCalledTimes(1);
    // The keyboard stays with the button that remains.
    expect(screen.getByRole("button", { name: "Use another picture" })).toHaveFocus();

    // With unsaved changes the chosen picture stays until the save.
    rerender(drawer({ ...chosen, automatic: "save" }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "A new picture is taken at your next save.",
    );
    expect(screen.getByRole("img", { name: "Thumbnail of the map" })).toBeInTheDocument();
    expect(screen.queryByText(/Saving the map doesn't change it/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /automatic picture/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use another picture" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Keep this picture" }));
    expect(keep).toHaveBeenCalledTimes(1);
    expect(automatic).toHaveBeenCalledTimes(1);
    rerender(drawer(chosen));
    expect(screen.getByRole("button", { name: "Back to the automatic picture" })).toHaveFocus();
  });

  it("only shows the picture to someone who can't change the map", () => {
    render(drawer({ thumbnail: "/x.webp", thumbnailChosen: true, readOnly: true }));
    expect(screen.getByRole("img", { name: "Thumbnail of the map" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /picture/ })).not.toBeInTheDocument();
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
