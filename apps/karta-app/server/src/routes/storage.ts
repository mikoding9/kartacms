import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import { countedBytes, type StorageUse } from "../stats/storage.js";

export interface StorageDeps {
  /** What the installation stores now (D-263). */
  use(): Promise<StorageUse>;
  /** KARTA_STORAGE_MAX_BYTES; undefined: no limit. */
  limit(): number | undefined;
}

/** `karta_storage_counted_bytes{kind="map_pictures"}` is `counted.mapPictures` here. */
const camel = (bytes: Record<string, number>): Record<string, number> =>
  Object.fromEntries(
    Object.entries(bytes).map(([kind, value]) => [
      kind.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase()),
      value,
    ]),
  );

/** `GET /api/storage` (D-263), for admins: the figures of `/api/metrics`, read now. */
export function storageRoutes(deps: StorageDeps | undefined): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  if (!deps) return routes;
  routes.get("/storage", async (c) => {
    const use = await deps.use();
    return c.json({
      limit: deps.limit() ?? null,
      used: countedBytes(use),
      counted: camel(use.counted),
      database: use.database,
      objects: camel(use.objects),
    });
  });
  return routes;
}

const Bytes = z.number().int().nonnegative();

export const storageDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/storage",
    operationId: "getStorageUse",
    tag: "Service",
    summary: "What the installation stores",
    description:
      "For the admin panel's dashboard (D-263): what counts against the installation's storage limit, the size of its database, and what the records say lies in object storage. `/api/metrics` has the same figures for a monitor.",
    auth: "admin",
    stability: "internal",
    responses: {
      200: {
        description: "The figures, in bytes.",
        schema: z.strictObject({
          limit: Bytes.nullable().meta({
            description: "`KARTA_STORAGE_MAX_BYTES`. `null`: the installation has no limit.",
          }),
          used: Bytes.meta({
            description:
              "Exact. What counts against the limit: the sum of `counted`. It counts everyone's files, admins' too, and those of people who were deleted.",
          }),
          counted: z
            .strictObject({
              uploads: Bytes.meta({
                description:
                  "Uploaded files that still exist, those under way by their announced size, and files that schedules fetched.",
              }),
              attachments: Bytes.meta({
                description: "Photos and PDFs on features, as they were sent.",
              }),
              mapPictures: Bytes.meta({ description: "Pictures on maps' pages." }),
              madeLayers: Bytes.meta({
                description: "The tables of layers made from other layers (D-253).",
              }),
            })
            .meta({ description: "`used`, by what it is." }),
          database: Bytes.meta({
            description:
              "Exact. The size of the database as PostgreSQL gives it, with indexes, the tile cache and the tables of loaded data. It is not part of `used`.",
          }),
          objects: z
            .strictObject({
              uploads: Bytes,
              builds: Bytes.meta({ description: "Tiles and prepared images in use." }),
              replacedBuilds: Bytes.meta({
                description: "Those that were replaced and wait for the clean-up.",
              }),
              exports: Bytes,
              attachments: Bytes,
              attachmentVersions: Bytes.meta({ description: "The smaller versions of photos." }),
              mapPictures: Bytes,
            })
            .meta({
              description:
                "An estimate. What lies in object storage as the records say; the bucket is not listed. Files without a record, parts of uploads that were not completed, thumbnails, sprites and fonts are not in it.",
            }),
        }),
      },
    },
  },
];
