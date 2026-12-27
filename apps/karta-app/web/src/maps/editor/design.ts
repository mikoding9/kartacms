/** Changes to a map's design (D-203), as functions from one design to the next. */

import { readChoices } from "@karta/job-types/map-data";
import type {
  BlockType,
  MapDesign,
  PageBlock,
  PageDesign,
  PagePanel,
  PanelPlace,
} from "@karta/job-types/map-page";
import { UNSEEN_LAYER } from "../layerNames.ts";
import { type DataSource, refit } from "./dataSource.ts";

export const MAX_PANELS = 20;
export const MAX_BLOCKS = 40;

export const newId = (kind: "p" | "b" | "v") =>
  `${kind}-${Array.from(crypto.getRandomValues(new Uint8Array(5)), (n) => n.toString(36).padStart(2, "0")).join("")}`;

/** The blocks that need a layer with rows. */
type DataType = "number" | "chart" | "filter";

/** Those that can be added as they are; a `closed` one only ever comes from the server. */
type PlainType = Exclude<BlockType, DataType | "closed">;

/** What a new block starts with. */
const NEW_BLOCKS: Record<PlainType, () => PageBlock> = {
  title: () => ({ id: newId("b"), type: "title", size: "l" }),
  text: () => ({ id: newId("b"), type: "text", text: "Write something about this map." }),
  picture: () => ({ id: newId("b"), type: "picture", image: null }),
  button: () => ({
    id: newId("b"),
    type: "button",
    label: "Back to the start",
    action: { type: "fit" },
  }),
  layers: () => ({ id: newId("b"), type: "layers", heading: "Layers" }),
  legend: () => ({ id: newId("b"), type: "legend" }),
  search: () => ({ id: newId("b"), type: "search" }),
  basemaps: () => ({ id: newId("b"), type: "basemaps", heading: "Basemap", basemaps: [] }),
  views: () => ({ id: newId("b"), type: "views", heading: "Places" }),
  tools: () => ({ id: newId("b"), type: "tools", tools: ["zoom", "fit"] }),
  scale: () => ({ id: newId("b"), type: "scale" }),
  divider: () => ({ id: newId("b"), type: "divider" }),
};
const isData = (type: BlockType): type is DataType =>
  type === "number" || type === "chart" || type === "filter";

/** A new block about the first layer that has a field for it; null when none has. */
export function newDataBlock(type: DataType, sources: readonly DataSource[]) {
  const start = { id: newId("b"), layer: "" };
  for (const source of sources) {
    const block =
      type === "number"
        ? refit({ ...start, type, text: "{value} in view" }, source)
        : type === "chart"
          ? refit({ ...start, type, form: "bars" as const, field: "" }, source)
          : refit({ ...start, type, form: "values" as const, field: "" }, source);
    if (block) return block;
  }
  return null;
}

/** Null for a number, a chart or a filter that no layer has a field for, and for a marker. */
export function newBlock(type: DataType, sources: readonly DataSource[]): PageBlock | null;
export function newBlock(type: PlainType): PageBlock;
export function newBlock(type: BlockType, sources: readonly DataSource[]): PageBlock | null;
export function newBlock(type: BlockType, sources: readonly DataSource[] = []): PageBlock | null {
  if (type === "closed") return null;
  return isData(type) ? newDataBlock(type, sources) : NEW_BLOCKS[type]();
}

export const BLOCK_NAMES: Record<BlockType, string> = {
  title: "Title",
  text: "Text",
  picture: "Picture",
  button: "Button",
  layers: "Layer list",
  legend: "Legend",
  search: "Search",
  basemaps: "Basemap switch",
  views: "Saved views",
  number: "Number",
  chart: "Chart",
  filter: "Filter",
  tools: "Map tools",
  scale: "Scale",
  divider: "Divider",
  closed: "Hidden block",
};

export const PLACE_NAMES: Record<PanelPlace, string> = {
  "top-left": "Top left",
  top: "Top",
  "top-right": "Top right",
  left: "Left",
  center: "Centre",
  right: "Right",
  "bottom-left": "Bottom left",
  bottom: "Bottom",
  "bottom-right": "Bottom right",
  "dock-left": "Column at the left",
  "dock-right": "Column at the right",
  "dock-top": "Bar at the top",
  "dock-bottom": "Bar at the bottom",
};

export type DesignChange = { [K in keyof MapDesign]?: MapDesign[K] | undefined };

/** A design with some of its parts set or taken off; null when nothing is left. */
export function changeDesign(design: MapDesign | null, change: DesignChange): MapDesign | null {
  const next = merge(design ?? { version: 1 as const }, change);
  return Object.keys(next).length > 1 ? next : null;
}

/** The page as it is without a design, to begin with. */
export function usualDesign(): PageDesign {
  return {
    version: 1,
    panels: [
      {
        id: newId("p"),
        place: "top-left",
        blocks: [
          { id: newId("b"), type: "title" },
          { id: newId("b"), type: "search" },
          { id: newId("b"), type: "text", heading: "Description" },
          { id: newId("b"), type: "layers", heading: "Layers" },
        ],
      },
      {
        id: newId("p"),
        place: "top-right",
        width: "auto",
        plain: true,
        blocks: [
          {
            id: newId("b"),
            type: "tools",
            tools: ["zoom", "compass", "fit", "distance", "area", "download"],
          },
        ],
      },
    ],
  };
}

export const panelName = (panel: PagePanel): string =>
  panel.name ||
  panel.heading ||
  (panel.blocks.length > 0
    ? panel.blocks
        .slice(0, 3)
        .map((block) => BLOCK_NAMES[block.type])
        .join(", ")
    : "Empty panel");

/** What tells one block from another of its type. */
export function blockHint(block: PageBlock): string | null {
  switch (block.type) {
    case "title":
      return block.text ?? "The map's title";
    case "text":
      return block.heading || (block.text === undefined ? "The map's description" : block.text);
    case "picture":
      return block.alt || (block.image ? null : "None chosen yet");
    case "button":
      return block.label;
    case "layers":
    case "legend":
    case "basemaps":
    case "views":
      return block.heading || null;
    case "number":
      return block.heading || block.text || null;
    case "chart":
    case "filter":
      return block.heading || block.field;
    case "closed":
      return `About ${UNSEEN_LAYER}`;
    default:
      return null;
  }
}

export const findPanel = (design: PageDesign, id: string | null) =>
  design.panels.find((panel) => panel.id === id);

/** A block with the panel it is in. */
export function findBlock(design: PageDesign, id: string | null) {
  for (const panel of design.panels) {
    const block = panel.blocks.find((item) => item.id === id);
    if (block) return { panel, block };
  }
  return undefined;
}

export function addPanel(
  design: PageDesign,
  place: PanelPlace,
  blocks: PageBlock[] = [],
): { design: PageDesign; id: string } {
  const id = newId("p");
  return { design: { ...design, panels: [...design.panels, { id, place, blocks }] }, id };
}

/** An undefined value takes the setting off, so that a design holds no more than was set. */
export function merge<T extends object>(item: T, change: Partial<Record<string, unknown>>): T {
  return Object.fromEntries(
    Object.entries({ ...item, ...change }).filter(([, value]) => value !== undefined),
  ) as T;
}

export type PanelChange = { [K in keyof PagePanel]?: PagePanel[K] | undefined };

export const updatePanel = (design: PageDesign, id: string, change: PanelChange): PageDesign => ({
  ...design,
  panels: design.panels.map((panel) => (panel.id === id ? merge(panel, change) : panel)),
});

export const updateBlock = (
  design: PageDesign,
  id: string,
  change: Record<string, unknown>,
): PageDesign => ({
  ...design,
  panels: design.panels.map((panel) =>
    panel.blocks.some((block) => block.id === id)
      ? {
          ...panel,
          blocks: panel.blocks.map((block) => (block.id === id ? merge(block, change) : block)),
        }
      : panel,
  ),
});

export const removePanel = (design: PageDesign, id: string): PageDesign => ({
  ...design,
  panels: design.panels.filter((panel) => panel.id !== id),
});

export const removeBlock = (design: PageDesign, id: string): PageDesign => ({
  ...design,
  panels: design.panels.map((panel) => ({
    ...panel,
    blocks: panel.blocks.filter((block) => block.id !== id),
  })),
});

/** Puts the block into a panel, before the block that is at `index` without it. */
export function placeBlock(
  design: PageDesign,
  block: PageBlock,
  panelId: string,
  index: number,
): PageDesign {
  return {
    ...design,
    panels: removeBlock(design, block.id).panels.map((panel) =>
      panel.id === panelId ? { ...panel, blocks: panel.blocks.toSpliced(index, 0, block) } : panel,
    ),
  };
}

export function copyPanel(design: PageDesign, id: string): { design: PageDesign; id: string } {
  const panel = findPanel(design, id);
  if (!panel) return { design, id };
  const copy: PagePanel = {
    ...panel,
    id: newId("p"),
    // A marker stands for one block of the saved map, by its id (D-223).
    blocks: panel.blocks.flatMap((block) =>
      block.type === "closed" ? [] : [{ ...block, id: newId("b") }],
    ),
  };
  return {
    design: {
      ...design,
      panels: design.panels.toSpliced(design.panels.indexOf(panel) + 1, 0, copy),
    },
    id: copy.id,
  };
}

/** One step up or down in the list: a panel among panels. */
export function stepPanel(design: PageDesign, id: string, by: -1 | 1): PageDesign | null {
  const from = design.panels.findIndex((panel) => panel.id === id);
  const panel = design.panels[from];
  if (!panel || !design.panels[from + by]) return null;
  return {
    ...design,
    panels: design.panels.toSpliced(from, 1).toSpliced(from + by, 0, panel),
  };
}

/** A block among its panel's, and past the last into the next panel. */
export function stepBlock(design: PageDesign, id: string, by: -1 | 1): PageDesign | null {
  const found = findBlock(design, id);
  if (!found) return null;
  const { panel, block } = found;
  const at = panel.blocks.indexOf(block) + by;
  if (at >= 0 && at < panel.blocks.length) return placeBlock(design, block, panel.id, at);
  const other = design.panels[design.panels.indexOf(panel) + by];
  if (!other || other.blocks.length >= MAX_BLOCKS) return null;
  return placeBlock(design, block, other.id, by === 1 ? 0 : other.blocks.length);
}

// ---------------------------------------------------------------- ids (D-230)

/** What an author may name a panel, a block or a saved view. */
const OWN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

const idsOf = (design: MapDesign): string[] => [
  ...(design.panels ?? []).flatMap((panel) => [panel.id, ...panel.blocks.map((b) => b.id)]),
  ...(design.views ?? []).map((view) => view.id),
];

/** Why a panel, a block or a saved view can't have this id, in words for the form; null when it can. */
export function idProblem(design: MapDesign, id: string, own: string): string | null {
  if (id === own) return null;
  if (id === "") return "It needs an id.";
  if (id.length > 40) return "At most 40 characters.";
  if (!OWN_ID.test(id)) {
    return "Use lower-case letters, digits and hyphens only, and start with a letter or a digit.";
  }
  if (idsOf(design).includes(id)) {
    return "Another panel, block or saved view of this map has this id.";
  }
  return null;
}

/** An address whose `#filter=` names the block, with its new id; any other as it is. */
function renameInAddress(address: string, from: string, to: string): string {
  const at = address.indexOf("#");
  if (at === -1) return address;
  const params = new URLSearchParams(address.slice(at + 1));
  const choices = readChoices(params.get("filter"));
  if (!choices || !Object.hasOwn(choices, from)) return address;
  params.set(
    "filter",
    JSON.stringify(
      Object.fromEntries(Object.entries(choices).map(([id, c]) => [id === from ? to : id, c])),
    ),
  );
  return `${address.slice(0, at)}#${params}`;
}

/** The addresses in a text that filter the map. */
const FILTER_LINK = /[^\s()<>"']*#[^\s()<>"']*filter=[^\s()<>"']*/g;

/** Own CSS with `[data-id="from"]` naming the new id. */
function renameInCss(css: string, from: string, to: string): string {
  const named = new RegExp(
    `(\\[\\s*data-id\\s*=\\s*)(?:"${from}"|'${from}'|${from})(?=\\s*\\])`,
    "g",
  );
  return css.replace(named, `$1"${to}"`);
}

/**
 * The design with another id for one of its panels, blocks or saved views, and with
 * all in it that names the old one: buttons to a view, lists of views, links with
 * `#filter=` in buttons, pictures and texts, and `[data-id=…]` in the own CSS.
 * What is outside the design, such as a layer's popup text, a text that is the map's
 * description or a link on another page, can't be followed.
 */
export function renameId<D extends MapDesign>(
  design: D,
  kind: "panel" | "block" | "view",
  from: string,
  to: string,
): D {
  if (from === to) return design;
  const block = (item: PageBlock): PageBlock => {
    const next = kind === "block" && item.id === from ? { ...item, id: to } : item;
    if (kind === "view") {
      if (next.type === "button" && next.action.type === "view" && next.action.view === from) {
        return { ...next, action: { ...next.action, view: to } };
      }
      if (next.type === "views" && next.only?.includes(from)) {
        return { ...next, only: next.only.map((id) => (id === from ? to : id)) };
      }
      return next;
    }
    if (kind !== "block") return next;
    if (next.type === "button" && next.action.type === "link") {
      const href = renameInAddress(next.action.href, from, to);
      return href === next.action.href ? next : { ...next, action: { ...next.action, href } };
    }
    if (next.type === "picture" && next.href) {
      const href = renameInAddress(next.href, from, to);
      return href === next.href ? next : { ...next, href };
    }
    if (next.type === "text" && next.text) {
      const text = next.text.replace(FILTER_LINK, (address) => renameInAddress(address, from, to));
      return text === next.text ? next : { ...next, text };
    }
    return next;
  };
  return {
    ...design,
    ...(design.panels && {
      panels: design.panels.map((panel) => ({
        ...panel,
        id: kind === "panel" && panel.id === from ? to : panel.id,
        blocks: panel.blocks.map(block),
      })),
    }),
    ...(design.views &&
      kind === "view" && {
        views: design.views.map((view) => (view.id === from ? { ...view, id: to } : view)),
      }),
    ...(design.css && { css: renameInCss(design.css, from, to) }),
  };
}
