/** The style object of /api, apart from its routes: the list of layers carries it too (D-226). */
import { z } from "zod";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";

/** A style as the API returns it (`StyleJson`). */
export const StyleSchema = named(
  "Style",
  "One of a layer's styles: the MapLibre style layers that draw it (D-062).",
  z.strictObject({
    id: Uuid,
    layerId: Uuid,
    name: z.string(),
    spec: z.unknown().meta({
      description:
        'The style: MapLibre style layers for this layer\'s source, checked against the assembled style when saved. `metadata["karta:legend"]` holds its legend settings: `title`, `hidden`, and `labels` by row key: `value:<value>`, `other`, `class:<start>`, `nodata`, `layer:<style layer id>` (D-161).',
    }),
    isDefault: z.boolean(),
    usedBy: z.number().int().meta({
      description:
        "How many maps chose this style; they fall back to the default if it is deleted.",
    }),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  }),
);
