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

export const DESIGN_LIMITS = {
  panels: 20,
  blocks: 40,
  pictures: 30,
  /** Characters of a heading or a label, and of a text. */
  label: 200,
  text: 20_000,
  address: 2000,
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
  .meta({ description: "Where it shows; everywhere by default." });

const base = { id, show: Show.optional() };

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
  description: "`https:`, `http:`, `mailto:`, `tel:` or a path such as `/explore`.",
});

const Action = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("link"), href: Address, newTab: z.boolean().optional() }),
  z.strictObject({ type: z.literal("fit") }).meta({ description: "Back to the opening view." }),
]);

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

const px = (max: number) => z.int().min(0).max(max);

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

const unique = (values: readonly string[]) => new Set(values).size === values.length;

export const MapDesignSchema = z
  .strictObject({
    version: z.literal(1),
    panels: z.array(Panel).max(DESIGN_LIMITS.panels).meta({
      description: "Those at the same place stand one after the other, in this order.",
    }),
  })
  .refine(
    ({ panels }) => unique(panels.flatMap((p) => [p.id, ...p.blocks.map((b) => b.id)])),
    "Two panels or blocks have the same id.",
  )
  .refine(
    ({ panels }) =>
      new Set(
        panels.flatMap((p) => p.blocks.flatMap((b) => (b.type === "picture" ? [b.image] : []))),
      ).size <= DESIGN_LIMITS.pictures,
    `At most ${DESIGN_LIMITS.pictures} pictures.`,
  );

export type MapDesign = z.infer<typeof MapDesignSchema>;
export type PagePanel = MapDesign["panels"][number];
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
