import { and, count, desc, eq, gte, inArray, lt, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";
import { containsPattern, DEFAULT_LIST_LIMIT, type Sort } from "../routes/list-query.js";

/** One change, as the middleware or the sign-in hook records it (D-145). */
export interface AuditEntry {
  actorId: string | null;
  actorLabel: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  title: string | null;
  method: string;
  route: string;
  status: number;
  details: Record<string, unknown> | null;
  /** The API key it was made with (D-173). */
  key?: AuditKey | undefined;
}

/** An API key as it was when it was used: kept after the key is gone (D-173). */
export interface AuditKey {
  name: string;
  prefix: string;
}

/** An audit event as the API returns it. */
export interface AuditEventJson {
  id: string;
  at: string;
  actor: { id: string | null; label: string | null } | null;
  /** Null when it was made with a session. */
  key: AuditKey | null;
  action: string;
  entityType: string;
  entityId: string | null;
  title: string | null;
  method: string;
  route: string;
  status: number;
  details: Record<string, unknown> | null;
}

export const AUDIT_SORTS = ["at"] as const;

export interface AuditFilter {
  q?: string | undefined;
  action?: readonly string[] | undefined;
  entityType?: readonly string[] | undefined;
  actor?: readonly string[] | undefined;
  /** At or after, and before. */
  from?: Date | undefined;
  to?: Date | undefined;
  sort?: Sort<(typeof AUDIT_SORTS)[number]> | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface AuditService {
  /** In the caller's transaction, when given. */
  record(entry: AuditEntry, tx?: DbOrTx): Promise<void>;
  /** A sign-in through better-auth: password or single sign-on. */
  recordSignIn(userId: string, route: string): Promise<void>;
  /** A password they set through an invite or reset link, or changed (D-223). */
  recordPassword(
    userId: string,
    action: "set_password" | "change_password",
    route: string,
    link?: "invite" | "reset",
  ): Promise<void>;
  /**
   * What single sign-on did to someone (D-167): made their account, or changed
   * their role or teams. The actor is the provider, not a person.
   */
  recordSignOnChange(
    userId: string,
    action: "create" | "update",
    details: Record<string, unknown>,
  ): Promise<void>;
  /** The name people know an entity by, where one is cheap to read; null otherwise. */
  titleOf(entityType: string, id: string): Promise<string | null>;
  list(filter?: AuditFilter): Promise<{ events: AuditEventJson[]; total: number }>;
}

/** The actor of changes the identity provider makes, not a person. */
const SIGN_ON_ACTOR = "Single sign-on";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where each entity's title lives, for the types that have one. */
const TITLES = {
  layer: { table: schema.layers, id: schema.layers.id, title: schema.layers.title },
  map: { table: schema.maps, id: schema.maps.id, title: schema.maps.title },
  map_version: {
    table: schema.mapVersions,
    id: schema.mapVersions.id,
    title: schema.mapVersions.name,
  },
  style: { table: schema.styles, id: schema.styles.id, title: schema.styles.name },
  user: { table: schema.users, id: schema.users.id, title: schema.users.email },
  team: { table: schema.teams, id: schema.teams.id, title: schema.teams.name },
  api_key: { table: schema.apiKeys, id: schema.apiKeys.id, title: schema.apiKeys.name },
  basemap: { table: schema.basemaps, id: schema.basemaps.id, title: schema.basemaps.name },
  sprite_set: { table: schema.spriteSets, id: schema.spriteSets.id, title: schema.spriteSets.name },
  font: { table: schema.fonts, id: schema.fonts.id, title: schema.fonts.name },
  upload: { table: schema.uploads, id: schema.uploads.id, title: schema.uploads.filename },
  webhook: { table: schema.webhooks, id: schema.webhooks.id, title: schema.webhooks.name },
  attachment: {
    table: schema.attachments,
    id: schema.attachments.id,
    title: schema.attachments.filename,
  },
  attachment_import: {
    table: schema.attachmentImports,
    id: schema.attachmentImports.id,
    title: schema.attachmentImports.filename,
  },
} as const;

type Row = typeof schema.auditEvents.$inferSelect;

const toJson = (row: Row): AuditEventJson => ({
  id: row.id,
  at: row.at.toISOString(),
  actor: row.actorId || row.actorLabel ? { id: row.actorId, label: row.actorLabel } : null,
  key: row.keyPrefix !== null ? { name: row.keyName ?? "", prefix: row.keyPrefix } : null,
  action: row.action,
  entityType: row.entityType,
  entityId: row.entityId,
  title: row.title,
  method: row.method,
  route: row.route,
  status: row.status,
  details: (row.details as Record<string, unknown> | null) ?? null,
});

/** The audit log (D-145): append-only for karta-app; the worker deletes old rows. */
export function createAuditService(db: Db): AuditService {
  /** What someone did with their own account, outside the routes the trail sees. */
  async function recordOwn(
    userId: string,
    entry: Pick<AuditEntry, "action" | "route" | "status" | "details">,
  ) {
    const [user] = await db
      .select({ email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    const email = user?.email ?? null;
    await service.record({
      ...entry,
      actorId: userId,
      actorLabel: email,
      entityType: "user",
      entityId: userId,
      title: email,
      method: "POST",
    });
  }

  const service: AuditService = {
    async record(entry, tx = db) {
      await tx.insert(schema.auditEvents).values({
        actorId: entry.actorId,
        actorLabel: entry.actorLabel,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        title: entry.title,
        method: entry.method,
        route: entry.route,
        status: entry.status,
        details: entry.details,
        keyName: entry.key?.name ?? null,
        keyPrefix: entry.key?.prefix ?? null,
      });
    },

    recordSignIn: (userId, route) =>
      recordOwn(userId, { action: "sign_in", route, status: 200, details: null }),

    recordPassword: (userId, action, route, link) =>
      recordOwn(userId, {
        action,
        route,
        status: link ? 204 : 200,
        details: link ? { via: `${link}_link` } : null,
      }),

    async recordSignOnChange(userId, action, details) {
      const [user] = await db
        .select({ name: schema.users.name, email: schema.users.email })
        .from(schema.users)
        .where(eq(schema.users.id, userId));
      await service.record({
        actorId: null,
        actorLabel: SIGN_ON_ACTOR,
        action,
        entityType: "user",
        entityId: userId,
        title: user ? user.name || user.email : null,
        method: "GET",
        route: "/api/auth/callback/:id",
        status: 200,
        details: { via: "single_sign_on", ...details },
      });
    },

    async titleOf(entityType, id) {
      const source = TITLES[entityType as keyof typeof TITLES];
      if (!source || !UUID.test(id)) return null;
      const [row] = await db
        .select({ title: source.title })
        .from(source.table)
        .where(eq(source.id, id))
        .limit(1);
      return row?.title ?? null;
    },

    async list(filter = {}) {
      const t = schema.auditEvents;
      const where: SQL[] = [];
      if (filter.action?.length) where.push(inArray(t.action, [...filter.action]));
      if (filter.entityType?.length) where.push(inArray(t.entityType, [...filter.entityType]));
      if (filter.actor?.length) where.push(inArray(t.actorId, [...filter.actor]));
      if (filter.from) where.push(gte(t.at, filter.from));
      if (filter.to) where.push(lt(t.at, filter.to));
      if (filter.q) {
        const pattern = containsPattern(filter.q);
        const match = or(
          sql`${t.title} ilike ${pattern}`,
          sql`${t.actorLabel} ilike ${pattern}`,
          sql`${t.route} ilike ${pattern}`,
        );
        if (match) where.push(match);
      }
      const condition = where.length ? and(...where) : undefined;
      const descending = filter.sort?.descending ?? true;
      const [rows, [counted]] = await Promise.all([
        db
          .select()
          .from(t)
          .where(condition)
          .orderBy(descending ? desc(t.at) : t.at, descending ? desc(t.id) : t.id)
          .limit(filter.limit ?? DEFAULT_LIST_LIMIT)
          .offset(filter.offset ?? 0),
        db.select({ total: count() }).from(t).where(condition),
      ]);
      return { events: rows.map(toJson), total: counted?.total ?? 0 };
    },
  };
  return service;
}
