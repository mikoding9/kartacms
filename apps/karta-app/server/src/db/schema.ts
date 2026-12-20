/**
 * kartaCMS's own tables, all in the `karta` schema (D-039). See
 * docs/architecture/06-data-model.md. Only the tables Milestone 1 needs are
 * declared so far; the others arrive with the features that use them.
 *
 * After changing this file: `pnpm --filter @karta/server db:generate`.
 * Grants to the runtime roles are written by hand in the same migration
 * sequence (see migrations/README.md).
 */

import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const karta = pgSchema("karta");

/** A source column that becomes a feature property in tiles. */
export interface LayerAttribute {
  name: string;
  /** PostgreSQL type, as format_type() gives it. */
  type: string;
}

export const layerKind = karta.enum("layer_kind", ["vector", "raster"]);
export const layerSourceType = karta.enum("layer_source_type", [
  "postgis_table",
  "upload",
  "remote",
]);
export const layerMode = karta.enum("layer_mode", ["live", "cached", "published"]);
export const visibility = karta.enum("visibility", ["public", "private"]);
export const basemapType = karta.enum("basemap_type", ["vector_style", "raster_tiles"]);
export const userStatus = karta.enum("user_status", ["active", "disabled"]);

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const layers = karta.table(
  "layers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    kind: layerKind("kind").notNull(),
    sourceType: layerSourceType("source_type").notNull(),
    // Source table, for postgis_table and upload layers. Never altered (rule 1).
    sourceSchema: text("source_schema"),
    sourceTable: text("source_table"),
    geometryColumn: text("geometry_column"),
    // From the column's type modifier: Point, MultiPolygon, Geometry (any), ...
    geometryType: text("geometry_type"),
    srid: integer("srid"),
    primaryKey: text("primary_key"),
    // Columns put in tiles as feature properties, captured at registration, so
    // the tile path never introspects the source table (D-044).
    attributes: jsonb("attributes").$type<LayerAttribute[]>().notNull().default([]),
    // New layers start live and private (D-013, D-054).
    mode: layerMode("mode").notNull().default("live"),
    // Bumped by a re-ingest, a tile-altering configuration change, or refresh (D-051).
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
    // Cached mode only: tiles older than this are rebuilt (D-042).
    cacheMaxAgeSeconds: integer("cache_max_age_seconds"),
    visibility: visibility("visibility").notNull().default("private"),
    title: text("title").notNull(),
    description: text("description"),
    attribution: text("attribution"),
    licence: text("licence"),
    // [west, south, east, north] in WGS84.
    extent: doublePrecision("extent").array(4),
    minZoom: smallint("min_zoom").notNull().default(0),
    maxZoom: smallint("max_zoom").notNull().default(22),
    // Nullable pointer, set in the same transaction that creates the style (06-data-model).
    defaultStyleId: uuid("default_style_id").references((): AnyPgColumn => styles.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("layers_slug_key").on(t.slug),
    // A source table is registered at most once.
    uniqueIndex("layers_source_table_key")
      .on(t.sourceSchema, t.sourceTable)
      .where(sql`${t.sourceTable} is not null`),
  ],
);

export const styles = karta.table(
  "styles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    layerId: uuid("layer_id")
      .notNull()
      .references(() => layers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // MapLibre style rules for this layer (D-023).
    spec: jsonb("spec").notNull(),
    ...timestamps,
  },
  (t) => [index("styles_layer_id_idx").on(t.layerId)],
);

export const basemaps = karta.table(
  "basemaps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    type: basemapType("type").notNull(),
    url: text("url").notNull(),
    attribution: text("attribution"),
    isDefault: boolean("is_default").notNull().default(false),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("basemaps_name_key").on(t.name),
    // At most one default; that one always exists is enforced by the app (D-031).
    uniqueIndex("basemaps_one_default").on(t.isDefault).where(sql`${t.isDefault}`),
  ],
);

// --- Access ---------------------------------------------------------------
// roles is kartaCMS's own; users, sessions, accounts and verifications follow
// better-auth's schema (D-045), in the karta schema with plural names.

export const roles = karta.table(
  "roles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    isAdmin: boolean("is_admin").notNull().default(false),
    ...timestamps,
  },
  (t) => [uniqueIndex("roles_name_key").on(t.name)],
);

export const users = karta.table(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    // One role per user (D-032). A role in use cannot be deleted.
    roleId: uuid("role_id")
      .notNull()
      .references(() => roles.id, { onDelete: "restrict" }),
    status: userStatus("status").notNull().default("active"),
    ...timestamps,
  },
  (t) => [uniqueIndex("users_email_key").on(t.email), index("users_role_id_idx").on(t.roleId)],
);

export const sessions = karta.table(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("sessions_token_key").on(t.token),
    index("sessions_user_id_idx").on(t.userId),
  ],
);

export const accounts = karta.table(
  "accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    // Password hash for the email-and-password provider.
    password: text("password"),
    ...timestamps,
  },
  (t) => [index("accounts_user_id_idx").on(t.userId)],
);

export const verifications = karta.table(
  "verifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);
