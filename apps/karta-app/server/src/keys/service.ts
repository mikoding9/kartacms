/**
 * API keys (D-072): map keys share one map, personal keys read as their
 * user, with that user's teams (D-085, D-166). Every write sends the catalog NOTIFY (entity `api_key`) in its
 * transaction, so the tile path's key cache follows within seconds (D-044).
 * The whole key is returned once, at creation; only its hash is stored.
 */
import { and, desc, eq, gt, isNotNull, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import { can } from "../auth/roles.js";
import { teamsOfUser } from "../auth/teams.js";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import { generateKey, type KeyStatus, keyStatus, parseKey } from "./key.js";
import type { KeyAccess } from "./use.js";

export type ApiKeyKind = "map" | "personal";

export interface ApiKeyJson {
  id: string;
  name: string;
  kind: ApiKeyKind;
  map: { id: string; slug: string; title: string } | null;
  user: { id: string; name: string; email: string } | null;
  /** The user's name, for the list; null once the user is deleted. */
  prefix: string;
  access: KeyAccess;
  status: KeyStatus;
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
}

export interface NewApiKey {
  name: string;
  expiresAt?: Date | null | undefined;
}

export interface NewPersonalKey extends NewApiKey {
  /** `read` by default; a `write` key needs an expiry within MAX_WRITE_KEY_DAYS (D-172). */
  access?: KeyAccess | undefined;
}

/** The longest life of a key that writes: a year, leap years included (D-172). */
export const MAX_WRITE_KEY_DAYS = 366;

export interface ApiKeyFilter {
  kind?: ApiKeyKind | undefined;
  mapId?: string | undefined;
  status?: KeyStatus | undefined;
  /** Only this user's personal keys: what a non-admin lists (D-085). */
  ownerId?: string | undefined;
}

/** A presented key that is known, not revoked and not expired. */
export interface ResolvedApiKey {
  id: string;
  name: string;
  prefix: string;
  access: KeyAccess;
  kind: ApiKeyKind;
  mapId: string | null;
  expiresAt: Date | null;
  /** The key's user as they are now, whom a personal key acts for; null once deleted. */
  user: (Omit<CurrentUser, "key"> & { active: boolean }) | null;
}

export interface ApiKeyService {
  list(filter?: ApiKeyFilter): Promise<ApiKeyJson[]>;
  createMapKey(
    mapId: string,
    input: NewApiKey,
    issuerId: string | null,
  ): Promise<{ key: ApiKeyJson; secret: string }>;
  /** 422 expiry_required or expiry_too_late for a key that writes (D-172). */
  createPersonalKey(
    input: NewPersonalKey,
    userId: string,
  ): Promise<{ key: ApiKeyJson; secret: string }>;
  /** With `ownerId`, only that user's personal key; any other is 404 (D-085). */
  revoke(id: string, ownerId?: string): Promise<ApiKeyJson>;
  /**
   * The key behind a presented string, if it is well formed, known, not
   * revoked and not expired: for /api, which may look it up on each request
   * (D-044 item 4, D-172). Undefined otherwise.
   */
  resolve(presented: string): Promise<ResolvedApiKey | undefined>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const keyNotFound = (id: string) =>
  new ApiError(404, "api_key_not_found", `No API key with id ${id}.`);
const mapNotFound = (id: string) => notThere("map", id);

export function createApiKeyService(
  db: Db,
  now: () => Date = () => new Date(),
  /** Told of each key that `resolve` accepts. */
  onUsed: (id: string) => void = () => {},
): ApiKeyService {
  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

  async function select(tx: Db | Tx, where: SQL | undefined): Promise<ApiKeyJson[]> {
    const rows = await tx
      .select({
        id: schema.apiKeys.id,
        name: schema.apiKeys.name,
        kind: schema.apiKeys.kind,
        mapId: schema.maps.id,
        mapSlug: schema.maps.slug,
        mapTitle: schema.maps.title,
        userId: schema.users.id,
        userName: schema.users.name,
        userEmail: schema.users.email,
        prefix: schema.apiKeys.prefix,
        access: schema.apiKeys.access,
        createdAt: schema.apiKeys.createdAt,
        expiresAt: schema.apiKeys.expiresAt,
        revokedAt: schema.apiKeys.revokedAt,
        lastUsedAt: schema.apiKeys.lastUsedAt,
      })
      .from(schema.apiKeys)
      .leftJoin(schema.maps, eq(schema.maps.id, schema.apiKeys.mapId))
      .leftJoin(schema.users, eq(schema.users.id, schema.apiKeys.userId))
      .where(where)
      .orderBy(desc(schema.apiKeys.createdAt), desc(schema.apiKeys.id));
    const at = now();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      map:
        r.mapId && r.mapSlug !== null && r.mapTitle !== null
          ? { id: r.mapId, slug: r.mapSlug, title: r.mapTitle }
          : null,
      user:
        r.userId && r.userName !== null && r.userEmail !== null
          ? { id: r.userId, name: r.userName, email: r.userEmail }
          : null,
      prefix: r.prefix,
      access: r.access,
      status: keyStatus(r, at),
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      revokedAt: r.revokedAt,
      lastUsedAt: r.lastUsedAt,
    }));
  }

  async function one(tx: Db | Tx, id: string): Promise<ApiKeyJson> {
    const [key] = await select(tx, eq(schema.apiKeys.id, id));
    if (!key) throw keyNotFound(id);
    return key;
  }

  function statusWhere(status: KeyStatus): SQL | undefined {
    const at = now();
    const k = schema.apiKeys;
    if (status === "revoked") return isNotNull(k.revokedAt);
    if (status === "expired") return and(isNull(k.revokedAt), lte(k.expiresAt, at));
    return and(isNull(k.revokedAt), or(isNull(k.expiresAt), gt(k.expiresAt, at)));
  }

  /** Inserts a key with a fresh prefix, retrying on the rare prefix clash. */
  async function insert(
    values: Omit<typeof schema.apiKeys.$inferInsert, "prefix" | "keyHash">,
  ): Promise<{ key: ApiKeyJson; secret: string }> {
    for (let attempt = 0; ; attempt++) {
      const generated = generateKey();
      try {
        return await transact(db, async (tx) => {
          if (values.mapId) {
            // The person before the map, as every change of a map locks them.
            if (values.userId) {
              await tx
                .select({ id: schema.users.id })
                .from(schema.users)
                .where(eq(schema.users.id, values.userId))
                .for("share");
            }
            // Held until the key commits: a save by the map's owner, which locks
            // the row FOR UPDATE and then counts the active keys, waits for it
            // and sees the key (D-113). The foreign key alone would take only
            // FOR KEY SHARE, which conflicts too, but this says so.
            const [map] = await tx
              .select({ id: schema.maps.id })
              .from(schema.maps)
              .where(eq(schema.maps.id, values.mapId))
              .for("share");
            if (!map) throw mapNotFound(values.mapId);
          }
          const [row] = await tx
            .insert(schema.apiKeys)
            .values({ ...values, prefix: generated.prefix, keyHash: generated.hash })
            .returning({ id: schema.apiKeys.id });
          if (!row) throw new Error("Inserting the API key returned no row.");
          await notifyCatalog(tx, { entity: "api_key", id: row.id, action: "insert" });
          return { key: await one(tx, row.id), secret: generated.key };
        });
      } catch (e) {
        const err = pgError(e);
        const clash =
          err?.code === "23505" &&
          (err.constraint === "api_keys_prefix_key" || err.constraint === "api_keys_key_hash_key");
        if (clash && attempt < 5) continue;
        if (err?.code === "23503" && err.constraint === "api_keys_map_id_maps_id_fk") {
          throw mapNotFound(values.mapId ?? "");
        }
        throw e;
      }
    }
  }

  return {
    async list(filter = {}) {
      const conditions: (SQL | undefined)[] = [];
      if (filter.kind) conditions.push(eq(schema.apiKeys.kind, filter.kind));
      if (filter.mapId !== undefined) {
        if (!UUID.test(filter.mapId)) return [];
        conditions.push(eq(schema.apiKeys.mapId, filter.mapId));
      }
      if (filter.status) conditions.push(statusWhere(filter.status));
      if (filter.ownerId !== undefined) {
        conditions.push(
          eq(schema.apiKeys.kind, "personal"),
          eq(schema.apiKeys.userId, filter.ownerId),
        );
      }
      return select(db, conditions.length > 0 ? and(...conditions) : undefined);
    },

    async createMapKey(mapId, input, issuerId) {
      if (!UUID.test(mapId)) throw mapNotFound(mapId);
      // `insert` locks the map row and checks it exists (D-113).
      return insert({
        name: input.name,
        kind: "map",
        mapId,
        userId: issuerId,
        expiresAt: input.expiresAt ?? null,
      });
    },

    async createPersonalKey(input, userId) {
      const access = input.access ?? "read";
      if (access === "write") {
        if (!input.expiresAt) {
          throw new ApiError(422, "expiry_required", "A key that writes needs an expiry date.");
        }
        if (input.expiresAt.getTime() > now().getTime() + MAX_WRITE_KEY_DAYS * 86_400_000) {
          throw new ApiError(
            422,
            "expiry_too_late",
            "A key that writes must expire at most a year from now.",
          );
        }
      }
      return insert({
        name: input.name,
        kind: "personal",
        access,
        mapId: null,
        userId,
        expiresAt: input.expiresAt ?? null,
      });
    },

    async revoke(id, ownerId) {
      if (!UUID.test(id)) throw keyNotFound(id);
      const own =
        ownerId === undefined
          ? undefined
          : and(eq(schema.apiKeys.kind, "personal"), eq(schema.apiKeys.userId, ownerId));
      return transact(db, async (tx) => {
        // Revoking twice keeps the first time.
        const [row] = await tx
          .update(schema.apiKeys)
          .set({
            revokedAt: sql`coalesce(${schema.apiKeys.revokedAt}, now())`,
            updatedAt: new Date(),
          })
          .where(and(eq(schema.apiKeys.id, id), own))
          .returning({ id: schema.apiKeys.id });
        if (!row) throw keyNotFound(id);
        await notifyCatalog(tx, { entity: "api_key", id, action: "update" });
        return one(tx, id);
      });
    },

    async resolve(presented) {
      const parsed = parseKey(presented);
      if (!parsed) return undefined;
      const [row] = await db
        .select({
          id: schema.apiKeys.id,
          name: schema.apiKeys.name,
          prefix: schema.apiKeys.prefix,
          access: schema.apiKeys.access,
          kind: schema.apiKeys.kind,
          mapId: schema.apiKeys.mapId,
          expiresAt: schema.apiKeys.expiresAt,
          revokedAt: schema.apiKeys.revokedAt,
          userId: schema.users.id,
          userName: schema.users.name,
          email: schema.users.email,
          role: schema.users.role,
          status: schema.users.status,
          mustChangePassword: schema.users.mustChangePassword,
          teams: teamsOfUser,
        })
        .from(schema.apiKeys)
        .leftJoin(schema.users, eq(schema.users.id, schema.apiKeys.userId))
        .where(eq(schema.apiKeys.keyHash, parsed.hash));
      if (!row || keyStatus(row, now()) !== "active") return undefined;
      onUsed(row.id);
      return {
        id: row.id,
        name: row.name,
        prefix: row.prefix,
        access: row.access,
        kind: row.kind,
        mapId: row.mapId,
        expiresAt: row.expiresAt,
        user:
          row.userId && row.role && row.userName !== null && row.email !== null
            ? {
                id: row.userId,
                email: row.email,
                name: row.userName,
                role: row.role,
                isAdmin: can({ role: row.role }, "administer"),
                teams: row.teams,
                active: row.status === "active",
                mustChangePassword: row.mustChangePassword === true,
              }
            : null,
      };
    },
  };
}
