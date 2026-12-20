/** Shapes of the /api responses the admin panel uses (see apps/karta-app/server/src). */

export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  roleId: string;
  roleName: string;
  isAdmin: boolean;
}

export interface LayerAttribute {
  name: string;
  type: string;
}

export interface Layer {
  id: string;
  slug: string;
  kind: "vector" | "raster";
  sourceType: "postgis_table" | "upload" | "remote";
  sourceSchema: string | null;
  sourceTable: string | null;
  geometryColumn: string | null;
  geometryType: string | null;
  srid: number | null;
  primaryKey: string | null;
  attributes: LayerAttribute[];
  mode: "live" | "cached" | "published";
  revision: number;
  visibility: "public" | "private";
  title: string;
  description: string | null;
  attribution: string | null;
  licence: string | null;
  /** [west, south, east, north] in WGS84. */
  extent: [number, number, number, number] | null;
  minZoom: number;
  maxZoom: number;
  defaultStyleId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SourceTable {
  schema: string;
  table: string;
  kind: "table" | "partitioned_table" | "view" | "materialized_view" | "foreign_table";
  geometryColumns: { name: string; type: string; srid: number }[];
  primaryKey: string[];
  attributes: LayerAttribute[];
  estimatedRows: number;
}

export interface Basemap {
  id: string;
  name: string;
  type: "vector_style" | "raster_tiles";
  url: string;
  attribution: string | null;
  isDefault: boolean;
}

export interface RegisterLayerInput {
  schema: string;
  table: string;
  geometryColumn?: string;
  primaryKey?: string;
  title?: string;
}

export interface LayerUpdate {
  title?: string;
  description?: string | null;
  attribution?: string | null;
  licence?: string | null;
  visibility?: "public" | "private";
  minZoom?: number;
  maxZoom?: number;
}

export interface TileToken {
  token: string;
  expiresAt: string;
  expiresIn: number;
}
