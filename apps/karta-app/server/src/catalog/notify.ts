import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

/**
 * The channel for catalog changes. karta-app and karta-worker both send on it
 * in the same transaction as the catalog write (D-049), so the notification is
 * delivered only if the write commits.
 */
export const CATALOG_CHANNEL = "karta_catalog";

export interface CatalogChange {
  entity:
    | "layer"
    | "style"
    | "basemap"
    | "permission"
    | "map"
    | "api_key"
    | "user"
    | "team"
    | "sprite_set"
    | "font";
  id: string;
  action: "insert" | "update" | "delete";
}

// biome-ignore lint/suspicious/noExplicitAny: works with the db and with a transaction.
export async function notifyCatalog(tx: NodePgDatabase<any>, change: CatalogChange): Promise<void> {
  await tx.execute(sql`select pg_notify(${CATALOG_CHANNEL}, ${JSON.stringify(change)})`);
}
