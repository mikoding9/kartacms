/** The OpenAPI description of a block's data (D-211), for the saved map and its draft. */
import { z } from "zod";
import { named } from "../openapi/schemas.js";

const Value = z.union([z.string(), z.number(), z.boolean()]).nullable();
const Rows = {
  rows: z.number().meta({ description: "How many rows it was worked out from." }),
  published: z.literal(true).optional().meta({
    description: "The map draws a published file; these rows are the table's, which can be newer.",
  }),
};
const Parts = z.strictObject({
  kind: z.literal("parts"),
  ...Rows,
  parts: z.array(
    z.strictObject({
      value: Value.meta({ description: "Null: the rows without a value." }),
      y: z.number().nullable(),
      inexact: z.literal(true).optional().meta({
        description: "The value was shortened, or is a whole number too large for JSON's numbers.",
      }),
    }),
  ),
  rest: z
    .strictObject({ values: z.number().int(), y: z.number().nullable() })
    .nullable()
    .meta({ description: "The values without a part of their own, taken together." }),
});

export const BlockDataBody = named(
  "MapBlockData",
  "What a number, chart or filter on a map's page shows (D-211).",
  z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("number"),
      ...Rows,
      value: z.union([z.number(), z.string()]).nullable().meta({
        description: "A date as text; null where no row has a value.",
      }),
    }),
    Parts,
    z.strictObject({
      kind: z.literal("histogram"),
      ...Rows,
      from: z.number(),
      step: z.number(),
      counts: z.array(z.number()).meta({
        description: "The rows from `from + i × step` up to, not including, the next step.",
      }),
    }),
    z.strictObject({
      kind: z.literal("line"),
      ...Rows,
      every: z.enum(["day", "week", "month", "year"]),
      lines: z.array(
        z.strictObject({
          value: Value,
          rest: z.literal(true).optional(),
          points: z.array(z.tuple([z.string(), z.number().nullable()])).meta({
            description: "The first day of each step that has rows, and the measure.",
          }),
        }),
      ),
    }),
    z.strictObject({
      kind: z.literal("range"),
      ...Rows,
      min: z.number().nullable(),
      max: z.number().nullable(),
    }),
    z.strictObject({
      kind: z.literal("dates"),
      ...Rows,
      min: z.string().nullable(),
      max: z.string().nullable(),
    }),
  ]),
);

export const blockDataQuery = {
  bbox: z.string().optional().meta({
    description:
      "west,south,east,north in degrees: what is in view. Not used by a block of the whole layer.",
  }),
  filters: z.string().optional().meta({
    description:
      'What is chosen, as JSON by the id of the filter or the clicked chart: `{"kind":{"in":["Park",null]},"area":{"from":10,"to":90},"open":{"on":true}}`.',
  }),
};
