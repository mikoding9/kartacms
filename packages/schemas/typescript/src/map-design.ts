/**
 * A map's design (D-202, D-203): how its page looks, as one document. Shared by
 * karta-app's server, which checks it at each save, and the map editor, for
 * "Edit as JSON". The visitor's page takes the types only, through map-page.ts.
 *
 * What is absent has a default, so a design stays small and a later version can
 * add to it. An unknown key is refused, so that a slip in the JSON is noticed.
 *
 * Licensed MIT, like the rest of this package.
 */
import { z } from "zod";
import { CHART_COLORS } from "./map-data.ts";
import { BASEMAP_GROUPS, type BasemapGroup } from "./map-scene.ts";

export const DESIGN_LIMITS = {
  panels: 20,
  blocks: 40,
  pictures: 30,
  /** Characters of a heading or a label, and of a text. */
  label: 200,
  text: 20_000,
  address: 2000,
  css: 50_000,
  views: 50,
} as const;

/** A picture's name, as the server gave it when it was sent. */
export const PICTURE_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/;

const label = z.string().max(DESIGN_LIMITS.label);
const id = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/, "letters, digits and dashes, at most 40")
  .meta({ description: "Unique within the design; own CSS can name it as `data-id`." });
const layerIds = z.array(z.string().max(100)).max(100);

const Show = z
  .strictObject({
    desktop: z.boolean().optional(),
    phone: z.boolean().optional(),
    embed: z.boolean().optional(),
  })
  .meta({
    description:
      "Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.",
  });

const Colour = z.string().regex(/^#[0-9a-f]{6}$/i, "a colour such as #3f4a2a");
const Font = z
  .string()
  .regex(/^(?:[a-z0-9-]{1,40}|upload:[0-9a-f-]{36})$/)
  .meta({
    description:
      "The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.",
  });
const px = (max: number, min = 0) => z.int().min(min).max(max);

/** Each setting goes on from the page to its panels, and from a panel to its blocks. */
const Look = z
  .strictObject({
    background: Colour.optional(),
    text: Colour.optional().meta({ description: "By default what reads well on `background`." }),
    accent: Colour.optional().meta({ description: "Of buttons, links and what is chosen." }),
    border: Colour.optional(),
    borderWidth: px(8).optional(),
    radius: px(40).optional(),
    shadow: z.enum(["none", "s", "m", "l"]).optional(),
    opacity: z.int().min(0).max(100).optional().meta({
      description: "Of the background, in percent; less lets the map through.",
    }),
    blur: px(40).optional().meta({ description: "How much the map behind is blurred." }),
    padding: px(60).optional(),
    gap: px(60).optional().meta({ description: "Between the blocks of a panel." }),
    font: Font.optional(),
    headingFont: Font.optional(),
    fontSize: px(28, 10).optional(),
  })
  .meta({ description: "How it looks (D-204). What is absent is as in the panel, or the page." });

const base = { id, show: Show.optional(), look: Look.optional() };

const align = z.enum(["start", "center", "end"]);

export const TOOLS = [
  "zoom",
  "compass",
  "fit",
  "locate",
  "fullscreen",
  "distance",
  "area",
  "download",
] as const;

const Address = z.string().max(DESIGN_LIMITS.address).meta({
  description:
    "`https:`, `http:`, `mailto:`, `tel:`, a path such as `/explore`, or `#filter=…` for the same map with other filters.",
});

const Action = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("link"), href: Address, newTab: z.boolean().optional() }),
  z.strictObject({ type: z.literal("fit") }).meta({ description: "Back to the opening view." }),
  z.strictObject({ type: z.literal("view"), view: z.string().max(40) }).meta({
    description: "To one of the saved `views`, by its id.",
  }),
]);

const heading = label.optional().meta({ description: "Makes it a section that folds." });
const folded = z.boolean().optional();
const layerId = z.string().max(100).meta({
  description: "The id of a vector layer on the map; its rows are read as its tiles are.",
});
const field = z.string().min(1).max(200).meta({ description: "One of the layer's fields." });
const rows = z.enum(["view", "all"]).optional().meta({
  description: "What is in view, by default, or the whole layer.",
});
const Measure = z
  .strictObject({
    of: z.enum(["count", "sum", "avg", "min", "max"]),
    field: field.optional(),
  })
  .refine((m) => (m.of === "count") === (m.field === undefined), {
    message: "Name a field, but not for `count`.",
    path: ["field"],
  })
  .optional()
  .meta({ description: "The number of rows, by default, or something of a field." });

/** Two values of one field are the same when they read the same, as a style compares them. */
const valueKey = (value: unknown) => (value === null ? "null" : `=${String(value)}`);
const chartColors = z
  .array(
    z.strictObject({
      value: z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]).meta({
        description: "As the chart has it; null: the rows without a value.",
      }),
      color: Colour,
    }),
  )
  .max(CHART_COLORS)
  .refine((list) => new Set(list.map(({ value }) => valueKey(value))).size === list.length, {
    message: "Name each value once.",
  });

const Block = z.discriminatedUnion("type", [
  z.strictObject({
    ...base,
    type: z.literal("title"),
    text: label.optional().meta({ description: "Absent: the map's title." }),
    size: z.enum(["s", "m", "l", "xl"]).optional(),
    align: align.optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("text"),
    text: z.string().max(DESIGN_LIMITS.text).optional().meta({
      description: "Markdown; absent: the map's description. HTML in it is shown as text.",
    }),
    heading: label.optional().meta({ description: "Makes it a section that folds." }),
    folded: z.boolean().optional(),
    align: align.optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("picture"),
    image: z.string().regex(PICTURE_NAME).nullable().meta({
      description: "As `POST /maps/{id}/images` named it; null until one is chosen.",
    }),
    alt: label.optional().meta({ description: "What it shows, for those who can't see it." }),
    height: z.int().min(16).max(600).optional().meta({
      description: "The most it is high, in pixels.",
    }),
    href: Address.optional(),
    align: align.optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("button"),
    label,
    action: Action,
    variant: z.enum(["filled", "outline", "link"]).optional(),
    wide: z.boolean().optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("layers"),
    heading: label.optional().meta({ description: "Makes it a section that folds." }),
    folded: z.boolean().optional(),
    legend: z.boolean().optional().meta({ description: "With each layer's legend, by default." }),
    switches: z.boolean().optional().meta({
      description: "Visitors may show and hide the layers, by default.",
    }),
    only: layerIds.optional().meta({ description: "The ids of the layers in it; absent: all." }),
  }),
  z.strictObject({
    ...base,
    type: z.literal("legend"),
    heading: label.optional(),
    folded: z.boolean().optional(),
    only: layerIds.optional().meta({ description: "The ids of the layers in it; absent: all." }),
  }),
  z.strictObject({ ...base, type: z.literal("search"), placeholder: label.optional() }),
  z.strictObject({
    ...base,
    type: z.literal("basemaps"),
    heading: label.optional(),
    basemaps: z.array(z.string().max(100)).max(20).meta({
      description: "Ids of the basemaps to choose from; the map's own is always one of them.",
    }),
  }),
  z.strictObject({
    ...base,
    type: z.literal("views"),
    heading: label.optional(),
    only: z.array(z.string().max(40)).max(DESIGN_LIMITS.views).optional().meta({
      description: "The ids of the saved views in it; absent: all.",
    }),
    direction: z.enum(["column", "row"]).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("tools"),
    tools: z
      .array(z.enum(TOOLS))
      .max(TOOLS.length)
      .refine((tools) => new Set(tools).size === tools.length, "Name each once."),
    direction: z.enum(["column", "row"]).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("scale"),
    unit: z.enum(["metric", "imperial"]).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("divider"),
    line: z.boolean().optional().meta({ description: "A line, by default; false: only space." }),
    space: z.int().min(0).max(200).optional().meta({ description: "In pixels." }),
  }),
  z
    .strictObject({
      ...base,
      type: z.literal("number"),
      heading,
      folded,
      layer: layerId,
      measure: Measure,
      rows,
      text: label.optional().meta({
        description: "With `{value}` where the number goes, such as `{value} parks in view`.",
      }),
      decimals: z.int().min(0).max(6).optional(),
      size: z.enum(["s", "m", "l", "xl"]).optional(),
      align: align.optional(),
    })
    .meta({ description: "One number, worked out from the layer's rows (D-211)." }),
  z
    .strictObject({
      ...base,
      type: z.literal("chart"),
      heading,
      folded,
      layer: layerId,
      form: z.enum(["bars", "pie", "ring", "stack", "histogram", "line"]).meta({
        description:
          "`bars`, `pie`, `ring` and `stack` have a part for each value of `field`; `histogram` equal steps of a number; `line` a date.",
      }),
      field,
      measure: Measure,
      rows,
      limit: z.int().min(2).max(20).optional().meta({
        description:
          "The most values that get a part, the largest first; the rest is one part. 10 for bars, else 6.",
      }),
      sort: z.enum(["size", "value"]).optional().meta({
        description: "The order of the bars: the largest first, by default, or by their value.",
      }),
      steps: z.int().min(5).max(30).optional().meta({
        description:
          "About how many steps a histogram has, 15 by default: they end at round numbers.",
      }),
      every: z.enum(["day", "week", "month", "year"]).optional().meta({
        description: "The step of a line; by default what suits the dates.",
      }),
      by: field.optional().meta({
        description: "A line for each value of this field, 5 at most, and one for the rest.",
      }),
      decimals: z.int().min(0).max(6).optional(),
      clicks: z.boolean().optional().meta({
        description: "A click on a part filters the map by its value, by default.",
      }),
      color: Colour.optional().meta({
        description:
          "Of all bars, of a histogram, or of a line without `by` (D-233). Absent: Karta's own; for bars, the map's where it gives the values colours.",
      }),
      colors: chartColors.optional().meta({
        description:
          "Colours for values of `field`, or of `by` in a line (D-233). A value that isn't here has the colour that the map gives it, else one of Karta's own.",
      }),
    })
    .refine((c) => !["pie", "ring", "stack"].includes(c.form) || c.measure?.of !== "avg", {
      message: "Averages don't add up to a whole; use bars.",
      path: ["measure"],
    })
    .refine(
      (c) =>
        !["pie", "ring", "stack"].includes(c.form) || !["min", "max"].includes(c.measure?.of ?? ""),
      { message: "They don't add up to a whole; use bars.", path: ["measure"] },
    )
    .refine((c) => c.form !== "histogram" || c.measure === undefined || c.measure.of === "count", {
      message: "A histogram counts rows.",
      path: ["measure"],
    })
    .meta({ description: "A chart of the layer's rows (D-211)." }),
  z
    .strictObject({
      ...base,
      type: z.literal("filter"),
      heading,
      folded,
      layer: layerId,
      field,
      form: z.enum(["values", "range", "dates", "switch"]).meta({
        description:
          "A list of the field's values, two numbers, two dates, or a switch that leaves the rows where the field is true.",
      }),
      label: label.optional().meta({ description: "Beside the switch; absent: the field's name." }),
      also: z
        .array(z.strictObject({ layer: layerId, field }))
        .max(10)
        .optional()
        .meta({ description: "Other layers that it filters as well, each by a field of its own." }),
    })
    .meta({ description: "Lets visitors choose which rows they see (D-213)." }),
  z.strictObject({ ...base, type: z.literal("closed") }).meta({
    description:
      "In an answer, stands for a block about a layer that the caller can't see (D-223). A save that sends it back keeps that block as it is, where the marker is now; one without it takes the block off. A marker that stands for nothing is left out.",
  }),
]);

export const PLACES = [
  "top-left",
  "top",
  "top-right",
  "left",
  "center",
  "right",
  "bottom-left",
  "bottom",
  "bottom-right",
  "dock-left",
  "dock-right",
  "dock-top",
  "dock-bottom",
] as const;

/** One block, for the editor, which asks what it shows before it is saved (D-211). */
export const PageBlockSchema = Block;

const Panel = z.strictObject({
  ...base,
  name: label.optional().meta({ description: "For the author, in the editor." }),
  place: z.enum(PLACES),
  offset: z
    .tuple([px(600), px(600)])
    .optional()
    .meta({ description: "Pixels from the edges it stands at, across and down; 10 by default." }),
  width: z
    .union([z.int().min(80).max(1000), z.literal("auto")])
    .optional()
    .meta({
      description: "In pixels, 320 by default; `auto`: as its content.",
    }),
  maxHeight: z.int().min(10).max(100).optional().meta({
    description: "In percent of the map's height; its content scrolls beyond it.",
  }),
  heading: label.optional().meta({ description: "Above its blocks; lets visitors fold it." }),
  folded: z.boolean().optional().meta({ description: "Starts folded; needs a heading." }),
  plain: z.boolean().optional().meta({
    description: "No background, border or shadow: its blocks stand freely on the map.",
  }),
  phone: z.enum(["sheet", "place"]).optional().meta({
    description:
      "On a phone: in the sheet from below, or at its place. By default the sheet, but at its place when it only has map tools or a scale.",
  }),
  phoneOrder: z.int().min(0).max(100).optional().meta({
    description: "Its order in the sheet, the smallest first; by default as in `panels`.",
  }),
  blocks: z.array(Block).max(DESIGN_LIMITS.blocks),
});

const Position = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const Zoom = z.number().min(0).max(24);

const SavedView = z.strictObject({
  id,
  name: label,
  center: Position,
  zoom: Zoom,
  bearing: z.number().min(-180).max(180).optional(),
  pitch: z.number().min(0).max(85).optional(),
  layers: layerIds.optional().meta({
    description:
      "The ids of the layers it shows, and it hides the others; absent: it changes none.",
  }),
});

/** What a click on a layer's feature and the pointer over it do on one map (D-206). */
export const LayerInteractionSchema = z.strictObject({
  click: z.enum(["popup", "side", "none"]).optional().meta({
    description: "A popup, by default, a panel at the side of the map, or nothing.",
  }),
  text: z.string().max(DESIGN_LIMITS.text).optional().meta({
    description:
      "Markdown with the feature's values, such as `**{name}**`, instead of the list of its fields.",
  }),
  hover: z.enum(["none", "label", "highlight", "both"]).optional().meta({
    description: "A label, the feature highlighted, both, or nothing, by default.",
  }),
  label: label.optional().meta({
    description: "The label's text with the feature's values; absent: as the popup's title.",
  }),
});
export type LayerInteraction = z.infer<typeof LayerInteractionSchema>;

const Group = z.strictObject({
  color: Colour.optional().meta({
    description: "What is lighter or darker than the rest of the group stays so.",
  }),
  hidden: z.boolean().optional(),
});
const amount = z.int().min(-100).max(100).optional();

const BasemapLook = z.strictObject({
  groups: z.strictObject(
    Object.fromEntries(BASEMAP_GROUPS.map((group) => [group, Group.optional()])) as Record<
      BasemapGroup,
      z.ZodOptional<typeof Group>
    >,
  ),
  picture: z
    .strictObject({
      brightness: amount,
      contrast: amount,
      saturation: amount,
      hue: z.int().min(0).max(360).optional(),
    })
    .optional()
    .meta({ description: "For a basemap of pictures; 0 is as it comes." }),
});

const Scene = z.strictObject({
  background: Colour.optional().meta({
    description:
      "The colour behind the map (D-230): where no basemap covers it, around a globe, and while tiles load. Absent: the page's own.",
  }),
  globe: z.boolean().optional().meta({
    description:
      "A globe when zoomed out, instead of a flat map. Not together with terrain, which keeps it flat.",
  }),
  sky: z
    .strictObject({
      color: Colour.optional(),
      horizon: Colour.optional(),
      haze: z.int().min(0).max(100).optional().meta({
        description: "How much the distance fades into the horizon, in percent.",
      }),
    })
    .optional()
    .meta({ description: "Seen when the map is tilted, and around the globe." }),
  light: z
    .strictObject({
      direction: z.int().min(0).max(360).optional().meta({
        description: "Where it comes from, in degrees from north, clockwise.",
      }),
      height: z.int().min(0).max(90).optional().meta({
        description: "Degrees above the horizon.",
      }),
      strength: z.int().min(0).max(100).optional(),
      color: Colour.optional(),
    })
    .optional()
    .meta({ description: "On buildings and other raised shapes." }),
  terrain: z
    .strictObject({
      layer: z.string().max(100).meta({
        description:
          "The id of an elevation layer on the map: a data raster in metres. Without it, or for someone who may not read it, the ground is flat. `closed` in an answer stands for a layer that the caller can't see; sent back, the terrain stays as it is.",
      }),
      exaggeration: z.number().min(0.1).max(10).optional(),
    })
    .optional(),
});

const unique = (values: readonly string[]) => new Set(values).size === values.length;

export const MapDesignSchema = z
  .strictObject({
    version: z.literal(1),
    panels: z.array(Panel).max(DESIGN_LIMITS.panels).optional().meta({
      description:
        "Those at the same place stand one after the other, in this order. Absent: Karta's usual page.",
    }),
    look: Look.optional(),
    css: z.string().max(DESIGN_LIMITS.css).optional().meta({
      description:
        "Own CSS for the page and its preview (D-204). It reaches nothing outside the page, and loads only `data:` addresses and pictures that the design's picture blocks show.",
    }),
    basemap: BasemapLook.partial().optional().meta({
      description: "Changes the map's own basemap (D-205), not one that a visitor chooses instead.",
    }),
    scene: Scene.optional().meta({
      description: "Globe, sky, light and 3D terrain (D-205), and the colour behind the map.",
    }),
    views: z.array(SavedView).max(DESIGN_LIMITS.views).optional(),
    flight: z.boolean().optional().meta({
      description: "The map opens with a flight, though not for those who ask for less motion.",
    }),
    limits: z
      .strictObject({
        minZoom: Zoom.optional(),
        maxZoom: Zoom.optional(),
        area: z
          .tuple([z.number(), z.number(), z.number(), z.number()])
          .refine(([w, s, e, n]) => w < e && s < n && s >= -90 && n <= 90 && w >= -180 && e <= 180)
          .optional()
          .meta({ description: "West, south, east, north: visitors can't leave it." }),
      })
      .refine(
        (l) => (l.minZoom ?? 0) <= (l.maxZoom ?? 24),
        "The smallest zoom is above the largest.",
      )
      .optional(),
  })
  .refine(
    ({ panels = [] }) => unique(panels.flatMap((p) => [p.id, ...p.blocks.map((b) => b.id)])),
    "Two panels or blocks have the same id.",
  )
  .refine(
    ({ views = [] }) => unique(views.map((view) => view.id)),
    "Two saved views have the same id.",
  )
  .refine(
    ({ panels = [] }) =>
      new Set(
        panels.flatMap((p) => p.blocks.flatMap((b) => (b.type === "picture" ? [b.image] : []))),
      ).size <= DESIGN_LIMITS.pictures,
    `At most ${DESIGN_LIMITS.pictures} pictures.`,
  );

export type MapDesign = z.infer<typeof MapDesignSchema>;
/** One with a page of its own; without, the page is the usual one. */
export type PageDesign = MapDesign & { panels: NonNullable<MapDesign["panels"]> };
export type PagePanel = PageDesign["panels"][number];
export type PageLook = NonNullable<MapDesign["look"]>;
export type SavedView = NonNullable<MapDesign["views"]>[number];
export type BasemapLook = NonNullable<MapDesign["basemap"]>;
export type MapScene = NonNullable<MapDesign["scene"]>;
export type PageBlock = PagePanel["blocks"][number];
export type BlockType = PageBlock["type"];
export type BlockOf<T extends BlockType> = Extract<PageBlock, { type: T }>;
export type PanelPlace = PagePanel["place"];
export type MapTool = (typeof TOOLS)[number];
export type ButtonAction = BlockOf<"button">["action"];

export type DesignCheck = { ok: true; design: MapDesign } | { ok: false; problem: string };

/** Checks a design from outside; the problem names where it is. */
export function checkDesign(value: unknown): DesignCheck {
  const result = MapDesignSchema.safeParse(value);
  if (result.success) return { ok: true, design: result.data };
  const [issue] = result.error.issues;
  const path = issue?.path.map((part, at) =>
    typeof part === "number" ? `[${part}]` : `${at > 0 ? "." : ""}${String(part)}`,
  );
  return {
    ok: false,
    problem: `${path?.length ? `${path.join("")}: ` : ""}${issue?.message ?? "not a design"}`,
  };
}
