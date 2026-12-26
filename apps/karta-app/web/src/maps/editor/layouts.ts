/** Ready-made pages to start from (D-203). */
import type { PageBlock, PageLook, PagePanel } from "@karta/job-types/map-page";
import { newBlock, newId, usualDesign } from "./design.ts";

export interface ReadyLayout {
  panels: PagePanel[];
  look?: PageLook;
}

const tools = (direction: "column" | "row" = "column"): PageBlock => ({
  id: newId("b"),
  type: "tools",
  tools: ["zoom", "fit", "locate", "fullscreen"],
  direction,
});
const description = (): PageBlock => ({ id: newId("b"), type: "text" });
const panel = (rest: Omit<PagePanel, "id">): PagePanel => ({ id: newId("p"), ...rest });
const corner = (block: PageBlock): PagePanel =>
  panel({ place: "top-right", width: "auto", plain: true, blocks: [block] });

export const LAYOUTS: readonly { name: string; hint: string; make: () => ReadyLayout }[] = [
  {
    name: "Usual",
    hint: "One panel at the top left, tools at the right",
    make: () => ({ panels: usualDesign().panels }),
  },
  {
    name: "Sidebar",
    hint: "A column with everything, beside the map",
    make: () => ({
      panels: [
        panel({
          place: "dock-left",
          width: 340,
          blocks: [
            { ...newBlock("title"), size: "xl" } as PageBlock,
            newBlock("search"),
            description(),
            newBlock("divider"),
            newBlock("layers"),
          ],
        }),
        corner(tools()),
      ],
    }),
  },
  {
    name: "Story",
    hint: "A wide column to read, the map beside it",
    make: () => ({
      look: {
        background: "#faf3e3",
        text: "#3b2a20",
        accent: "#8c4a26",
        font: "source-serif-4",
        headingFont: "playfair-display",
        fontSize: 17,
        padding: 32,
        gap: 18,
      },
      panels: [
        panel({
          place: "dock-right",
          width: 460,
          blocks: [
            { ...newBlock("title"), size: "xl" } as PageBlock,
            description(),
            { id: newId("b"), type: "text", text: "## A second part\n\nTell more here." },
            newBlock("legend"),
          ],
        }),
        panel({ place: "top-left", width: "auto", plain: true, blocks: [tools()] }),
      ],
    }),
  },
  {
    name: "Dashboard",
    hint: "A bar at the top, layers and legend at the sides",
    make: () => ({
      look: {
        background: "#0f172a",
        text: "#e2e8f0",
        accent: "#38bdf8",
        border: "#1e293b",
        font: "space-grotesk",
      },
      panels: [
        panel({ place: "dock-top", blocks: [newBlock("title"), newBlock("search")] }),
        panel({ place: "dock-left", width: 280, blocks: [newBlock("layers")] }),
        corner(tools()),
        panel({
          place: "bottom-right",
          width: "auto",
          blocks: [{ id: newId("b"), type: "legend", heading: "Legend" }],
        }),
      ],
    }),
  },
  {
    name: "Minimal",
    hint: "The map alone, with a title and a legend",
    make: () => ({
      panels: [
        // With a background: the map below can be dark or light.
        panel({ place: "top-left", width: "auto", blocks: [newBlock("title")] }),
        corner(tools()),
        panel({ place: "bottom-left", width: "auto", blocks: [newBlock("legend")] }),
      ],
    }),
  },
  {
    name: "Poster",
    hint: "A big title below, as on a printed map",
    make: () => ({
      look: { background: "#ffffff", text: "#111111", accent: "#111111", headingFont: "outfit" },
      panels: [
        panel({
          place: "dock-bottom",
          look: { padding: 28 },
          blocks: [
            { ...newBlock("title"), size: "xl", look: { fontSize: 20 } } as PageBlock,
            description(),
            newBlock("scale"),
          ],
        }),
        corner(tools()),
      ],
    }),
  },
];
