/**
 * Attachments on `/pub` (D-186): for visitors, map keys and people, by the
 * access that the tiles and the map's search have. The caller's rights come
 * from the catalog; the layer itself is read from the database, so that what
 * was just turned off, made private or replaced is so at once.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { eq, sql } from "drizzle-orm";
import type { CachedLayer, CachedMap, CatalogSnapshot } from "../catalog/cache.js";
import { featureIdInfo, keyParam, keyText, parseKey, source } from "../data/query.js";
import { ruleSql } from "../data/write.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { RowRuleCompileError } from "../permissions/compile.js";
import type { Storage } from "../storage/types.js";
import type { TileCaller } from "../tiles/types.js";
import { attachmentAccess } from "./access.js";
import { dataToken, layerData } from "./data.js";
import { type AttachmentJson, attachmentJson, findAttachments, shownSql } from "./list.js";

/**
 * For this long after a layer's tiles changed to other data, nothing is given: a
 * replica whose catalog is behind (at most its TTL, 60 s) may still draw a tile
 * of the old data beside a style that names the new. They change when the data
 * is replaced and, of a published layer, when the build of it takes over: then
 * the build before it was of another table, or of one it doesn't say.
 */
const AFTER_REPLACE_SECONDS = 120;

export interface PublicAttachments {
  /** The feature's ready attachments; none for whatever the caller may not know of. */
  list(ask: {
    who: TileCaller;
    layer: CachedLayer;
    /** The map the layer is read through: its filter of the layer counts, as in search. */
    via: CachedMap | undefined;
    snapshot: CatalogSnapshot;
    fid: string;
    data: string;
  }): Promise<AttachmentJson[]>;
}

export function createPublicAttachments(
  db: Db,
  options: { storage: Pick<Storage, "presignGet">; signedUrlTtlSeconds: number },
): PublicAttachments {
  /** Whether the feature is there, within the caller's rule and what the map shows. */
  async function isThere(
    layer: CachedLayer,
    key: ReturnType<typeof keyParam>,
    column: string,
    rules: (RowRule | null)[],
  ): Promise<boolean> {
    try {
      const within = sql.join(
        rules.map((rule) => ruleSql(rule, layer)),
        sql` and `,
      );
      const { rows } = await db.execute(sql`
        select 1 from ${source(layer).table} t
        where t.${sql.identifier(column)} = ${key} and ${within}`);
      return rows.length > 0;
    } catch (e) {
      // A rule of the catalog on a field that is gone since: fail closed.
      if (e instanceof RowRuleCompileError) return false;
      throw e;
    }
  }

  return {
    async list({ who, layer: cached, via, snapshot, fid, data: token }) {
      const [found] = await db
        .select({
          layer: schema.layers,
          // `layers.` as text: in a query of one table Drizzle leaves the table's name out,
          // and in here a bare `id` would be the build's own.
          replaced: sql<boolean>`exists (select 1 from ${schema.retiredTables} r
              where r.layer_id = layers.id
                and r.retired_at > now() - make_interval(secs => ${AFTER_REPLACE_SECONDS}))
            or exists (select 1 from ${schema.builds} b
              where b.layer_id = layers.id
                and b.superseded_at > now() - make_interval(secs => ${AFTER_REPLACE_SECONDS})
                and b.source_table is distinct from layers.source_table)`,
        })
        .from(schema.layers)
        .where(eq(schema.layers.id, cached.id));
      if (!found || found.replaced) return [];
      const layer: CachedLayer = { ...cached, ...found.layer };
      const access = attachmentAccess(who, layer, via, snapshot);
      if (!access.read) return [];
      const id = featureIdInfo(layer);
      const data = layerData(layer);
      if (!id || !data || dataToken(data) !== token) return [];
      const key = parseKey(id.kind, fid);
      const shown = via?.layers.find((l) => l.layerId === layer.id)?.filter;
      if (key === undefined || shown === "invalid") return [];
      const rules = [access.rowFilter, shown?.rule ?? null];
      if (!(await isThere(layer, keyParam(id.kind, key), id.column, rules))) return [];
      const rows = await findAttachments(
        db,
        shownSql(layer.id, data, keyText(id.kind, key), "ready"),
      );
      const { storage, signedUrlTtlSeconds: seconds } = options;
      return Promise.all(
        rows.map((row) => attachmentJson(row, { editor: false, storage, seconds })),
      );
    },
  };
}
