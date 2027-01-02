/**
 * Who may call what (D-169 to D-171): every operation of the admin API, called
 * for real as seven people, against one written table. A route without a row
 * fails. Each call gets its own layer, map, upload and so on, so that a change
 * by one person is never seen by the next. What an answer below 400 says is
 * checked too: nothing in one to the outsider is of the things made for others.
 * Then all of it again with a read key and a write key of each person (D-172):
 * what a key gets follows from this table and the guard's, so a new route is
 * covered by itself.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataToken } from "../attachments/data.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import type { KeyAccess } from "../keys/use.js";
import { API_GROUP } from "../openapi/groups.js";
import type { RouteDoc } from "../openapi/types.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { requirementFor } from "./requirements.js";

/**
 * - `viewer`, `editor`: read the layer and see the map through the team Readers.
 * - `manager`: a publisher in Planners, which manages the layer.
 * - `outsider`: a publisher whose team manages another layer and doesn't read this one.
 * - `ruled`: a publisher in Planners too, but on the layer they ask for
 *   Planners has a row rule (and a stray `manage` beside it).
 */
const PEOPLE = ["viewer", "editor", "manager", "outsider", "ruled", "admin"] as const;
type Person = (typeof PEOPLE)[number];

/**
 * What each gets, in the order of PEOPLE: `2xx` for an answer below 400, else
 * the error's code, whose status is in STATUS. Someone signed out gets 401 everywhere but on public routes.
 */
const EXPECTED: Record<string, string> = {
  // One's own account.
  getMe: "2xx 2xx 2xx 2xx 2xx 2xx",
  getMyStorage: "2xx 2xx 2xx 2xx 2xx 2xx",
  updateMe: "2xx 2xx 2xx 2xx 2xx 2xx",
  getStats: "2xx 2xx 2xx 2xx 2xx 2xx",
  streamEvents: "2xx 2xx 2xx 2xx 2xx 2xx",
  createTileToken: "2xx 2xx 2xx 2xx 2xx 2xx",
  // With a key only (D-245).
  mcp: Array(6).fill("api_key_required").join(" "),
  listApiKeys: "2xx 2xx 2xx 2xx 2xx 2xx",
  createPersonalApiKey: "2xx 2xx 2xx 2xx 2xx 2xx",
  // Someone else's.
  revokeApiKey:
    "api_key_not_found api_key_not_found api_key_not_found api_key_not_found api_key_not_found 2xx",
  createMapApiKey: "admin_required admin_required admin_required admin_required admin_required 2xx",

  // Layers: reading.
  listLayers: "2xx 2xx 2xx 2xx 2xx 2xx",
  getLayer: "2xx 2xx 2xx layer_not_found 2xx 2xx",
  listStyles: "2xx 2xx 2xx layer_not_found 2xx 2xx",
  getStyle: "2xx 2xx 2xx layer_not_found 2xx 2xx",
  listLayerItems: "2xx 2xx 2xx layer_not_found 2xx 2xx",
  countLayerItems: "2xx 2xx 2xx layer_not_found 2xx 2xx",
  getLayerItem: "2xx 2xx 2xx layer_not_found 2xx 2xx",
  // Layers: managing.
  updateLayer: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  deleteLayer: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  // The catalogue's listing (D-208).
  setLayerListing: "admin_required admin_required admin_required admin_required admin_required 2xx",
  setMapListing: "admin_required admin_required admin_required admin_required admin_required 2xx",
  addLayerField: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  renameLayerField: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  removeLayerField: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  getLayerFieldUsage: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  getLayerFeatureSettings:
    "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  refreshLayer: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  getLayerCache: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  emptyLayerCache: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  publishLayer: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  listLayerBuilds: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  listLayerFiles: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  getLayerSchedule: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  setLayerSchedule: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  deleteLayerSchedule: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  runLayerSchedule: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  // Made from another layer (D-253), which Planners may export and nobody else.
  checkRecipe: "ability_required ability_required 2xx 2xx 2xx 2xx",
  listTools: "ability_required ability_required 2xx 2xx 2xx 2xx",
  createRecipe: "ability_required ability_required 2xx not_in_team 2xx 2xx",
  getLayerRecipe: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  changeLayerRecipe: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  runLayerRecipe: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  deleteLayerRecipe: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  listMadeLayers: "2xx 2xx 2xx layer_not_found 2xx 2xx",
  // Of the layers they manage.
  listScheduleFailures: "ability_required ability_required 2xx 2xx 2xx 2xx",
  // Not a raster: 409 to those who may ask.
  reprocessRaster:
    "manage_required manage_required layer_not_raster layer_not_found manage_required layer_not_raster",
  listLayerEdits: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  listLayerMaps: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  downloadLayerUpload: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  setLayerThumbnail: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  createStyle: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  updateStyle: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  deleteStyle: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  setDefaultStyle: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  getAttributeStats: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  // Layers: admins.
  listPostgisSources:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  registerLayer: "admin_required admin_required admin_required admin_required admin_required 2xx",
  // Let through, and refused for its address.
  probeRemoteSource:
    "admin_required admin_required admin_required admin_required admin_required invalid_url",
  createRemoteLayer:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  // Not a remote layer: 409 to an admin.
  updateRemoteSource:
    "admin_required admin_required admin_required admin_required admin_required layer_not_remote",
  // Who may let a registered table be changed (D-192).
  getLayerEditing: "admin_required admin_required admin_required admin_required admin_required 2xx",
  setLayerEditing: "admin_required admin_required admin_required admin_required admin_required 2xx",
  listLayerPermissions:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  putLayerPermission:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  deleteLayerPermission:
    "admin_required admin_required admin_required admin_required admin_required 2xx",

  // Features: Planners may also edit and export, Readers only read.
  createLayerItem: "write_required write_required 2xx layer_not_found 2xx 2xx",
  updateLayerItem: "write_required write_required 2xx layer_not_found 2xx 2xx",
  deleteLayerItem: "write_required write_required 2xx layer_not_found 2xx 2xx",
  listLayerItemEdits: "write_required write_required 2xx layer_not_found 2xx 2xx",
  getLayerEditRestore: "write_required write_required 2xx layer_not_found 2xx 2xx",
  restoreLayerEdit: "write_required write_required 2xx layer_not_found 2xx 2xx",
  // Their photos and PDFs: as the feature itself.
  getAttachmentSettings: "2xx 2xx 2xx 2xx 2xx 2xx",
  listAttachments: "2xx 2xx 2xx layer_not_found 2xx 2xx",
  createAttachment: "write_required write_required 2xx layer_not_found 2xx 2xx",
  orderAttachments: "write_required write_required 2xx layer_not_found 2xx 2xx",
  completeAttachment: "write_required write_required 2xx layer_not_found 2xx 2xx",
  updateAttachment: "write_required write_required 2xx layer_not_found 2xx 2xx",
  deleteAttachment: "write_required write_required 2xx layer_not_found 2xx 2xx",
  restoreAttachment: "write_required write_required 2xx layer_not_found 2xx 2xx",
  getAttachmentOriginal: "write_required write_required 2xx layer_not_found 2xx 2xx",
  getAttachmentSummary: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  // Many of them from a zip: who manages the layer.
  listAttachmentImports: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  createAttachmentImport: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  getAttachmentImport: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  completeAttachmentImport:
    "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  previewAttachmentImport:
    "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  listAttachmentImportFiles:
    "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  // Let through, and refused for a preview that is none.
  startAttachmentImport:
    "manage_required manage_required preview_changed layer_not_found manage_required preview_changed",
  stopAttachmentImport: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  undoAttachmentImport: "manage_required manage_required 2xx layer_not_found manage_required 2xx",
  estimateExport: "export_not_allowed export_not_allowed 2xx layer_not_found 2xx 2xx",
  createExport: "export_not_allowed export_not_allowed 2xx layer_not_found 2xx 2xx",
  // Not a raster.
  downloadRasterCog:
    "cog_not_found cog_not_found cog_not_found layer_not_found cog_not_found cog_not_found",
  // Someone else's export.
  listExports: "2xx 2xx 2xx 2xx 2xx 2xx",
  getExport:
    "export_not_found export_not_found export_not_found export_not_found export_not_found 2xx",
  // Finished: 409 to an admin.
  cancelExport:
    "export_not_found export_not_found export_not_found export_not_found export_not_found export_not_cancellable",
  deleteExport:
    "export_not_found export_not_found export_not_found export_not_found export_not_found 2xx",
  downloadExport:
    "export_not_found export_not_found export_not_found export_not_found export_not_found 2xx",

  // Someone else's map, shared with Readers and Planners.
  listMaps: "2xx 2xx 2xx 2xx 2xx 2xx",
  createMap: "2xx 2xx 2xx 2xx 2xx 2xx",
  getMap: "2xx 2xx 2xx map_not_found 2xx 2xx",
  duplicateMap: "2xx 2xx 2xx map_not_found 2xx 2xx",
  getMapThumbnail: "2xx 2xx 2xx map_not_found thumbnail_not_found 2xx",
  saveMap: "admin_required admin_required admin_required map_not_found admin_required 2xx",
  updateMap: "admin_required admin_required admin_required map_not_found admin_required 2xx",
  deleteMap: "admin_required admin_required admin_required map_not_found admin_required 2xx",
  setMapThumbnail: "admin_required admin_required admin_required map_not_found admin_required 2xx",
  deleteMapThumbnail:
    "admin_required admin_required admin_required map_not_found admin_required 2xx",
  listMapTeamChoices:
    "admin_required admin_required admin_required map_not_found admin_required 2xx",
  shareMapWithTeam: "admin_required admin_required admin_required map_not_found admin_required 2xx",
  unshareMapWithTeam:
    "admin_required admin_required admin_required map_not_found admin_required 2xx",
  setMapVisibility: "admin_required admin_required admin_required map_not_found admin_required 2xx",

  // Drafts (D-207): for whoever may edit the map. The draft asked for is the admin's.
  getMapDraft:
    "map_not_editable map_not_editable map_not_editable map_not_found map_not_editable 2xx",
  putMapDraft:
    "map_not_editable map_not_editable map_not_editable map_not_found map_not_editable 2xx",
  // Earlier versions (D-217): as drafts.
  listMapVersions:
    "map_not_editable map_not_editable map_not_editable map_not_found map_not_editable 2xx",
  renameMapVersion:
    "map_not_editable map_not_editable map_not_editable map_not_found map_not_editable 2xx",
  deleteMapVersion:
    "map_not_editable map_not_editable map_not_editable map_not_found map_not_editable 2xx",
  restoreMapVersion:
    "map_not_editable map_not_editable map_not_editable map_not_found map_not_editable 2xx",
  // Pictures on its page (D-203): read with the map, sent by whoever may edit it.
  getMapImage: "2xx 2xx 2xx map_not_found 2xx 2xx",
  addMapImage:
    "map_not_editable map_not_editable map_not_editable map_not_found map_not_editable 2xx",
  getMapDraftStyle:
    "draft_not_found draft_not_found draft_not_found draft_not_found draft_not_found 2xx",
  getMapDraftBlockData:
    "draft_not_found draft_not_found draft_not_found draft_not_found draft_not_found 2xx",
  // What a block would show, before it is saved (D-211).
  askMapBlockData:
    "map_not_editable map_not_editable map_not_editable map_not_found map_not_editable 2xx",
  streamMapDraft:
    "draft_not_found draft_not_found draft_not_found draft_not_found draft_not_found 2xx",
  sendMapDraftCamera:
    "draft_not_found draft_not_found draft_not_found draft_not_found draft_not_found 2xx",

  // Uploads of Planners, started by someone else, and a job of a managed layer.
  createEmptyLayer: "ability_required ability_required 2xx not_in_team 2xx 2xx",
  getUploadSettings: "ability_required ability_required 2xx 2xx 2xx 2xx",
  listUploads: "ability_required ability_required 2xx 2xx 2xx 2xx",
  createUpload: "ability_required ability_required 2xx not_in_team 2xx 2xx",
  getUpload: "ability_required ability_required 2xx upload_not_found 2xx 2xx",
  // Sent whole, so it has no parts: 409 to an admin.
  signUploadParts:
    "ability_required ability_required not_your_upload upload_not_found not_your_upload upload_not_multipart",
  completeUpload:
    "ability_required ability_required not_your_upload upload_not_found not_your_upload 2xx",
  downloadUpload: "ability_required ability_required 2xx upload_not_found 2xx 2xx",
  abortUpload: "ability_required ability_required 2xx upload_not_found 2xx 2xx",
  deleteUpload: "ability_required ability_required 2xx upload_not_found 2xx 2xx",
  // One's own sample data (D-219), loaded for the team Planners.
  getSample: "ability_required ability_required 2xx 2xx 2xx 2xx",
  loadSample: "ability_required ability_required 2xx not_in_team 2xx 2xx",
  getSampleRemoval: "ability_required ability_required 2xx 2xx 2xx 2xx",
  removeSample: "ability_required ability_required 2xx 2xx 2xx 2xx",
  searchCoordinateSystems: "2xx 2xx 2xx 2xx 2xx 2xx",
  listJobs: "ability_required ability_required 2xx 2xx 2xx 2xx",
  getJob: "ability_required ability_required 2xx job_not_found job_not_found 2xx",
  cancelJob: "ability_required ability_required 2xx job_not_found job_not_found 2xx",
  retryJob: "ability_required ability_required 2xx job_not_found job_not_found 2xx",

  // What maps are made with: anyone picks, admins change.
  listBasemaps: "2xx 2xx 2xx 2xx 2xx 2xx",
  checkBasemap: "admin_required admin_required admin_required admin_required admin_required 2xx",
  createBasemap: "admin_required admin_required admin_required admin_required admin_required 2xx",
  updateBasemap: "admin_required admin_required admin_required admin_required admin_required 2xx",
  setDefaultBasemap:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  getBasemapThumbnail: "2xx 2xx 2xx 2xx 2xx 2xx",
  setBasemapThumbnail:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  deleteBasemap: "admin_required admin_required admin_required admin_required admin_required 2xx",
  listSpriteSets: "2xx 2xx 2xx 2xx 2xx 2xx",
  getSpriteIconSvg: "2xx 2xx 2xx 2xx 2xx 2xx",
  createSpriteSet: "admin_required admin_required admin_required admin_required admin_required 2xx",
  updateSpriteSet: "admin_required admin_required admin_required admin_required admin_required 2xx",
  deleteSpriteSet: "admin_required admin_required admin_required admin_required admin_required 2xx",
  addSpriteIcons: "admin_required admin_required admin_required admin_required admin_required 2xx",
  renameSpriteIcon:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  deleteSpriteIcon:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  listFonts: "2xx 2xx 2xx 2xx 2xx 2xx",
  getFontFile: "2xx 2xx 2xx 2xx 2xx 2xx",
  uploadFont: "admin_required admin_required admin_required admin_required admin_required 2xx",
  deleteFont: "admin_required admin_required admin_required admin_required admin_required 2xx",

  // People, teams, settings, the audit log.
  listUsers: "admin_required admin_required admin_required admin_required admin_required 2xx",
  createUser: "admin_required admin_required admin_required admin_required admin_required 2xx",
  updateUser: "admin_required admin_required admin_required admin_required admin_required 2xx",
  createUserLink: "admin_required admin_required admin_required admin_required admin_required 2xx",
  deleteUser: "admin_required admin_required admin_required admin_required admin_required 2xx",
  getUserData: "admin_required admin_required admin_required admin_required admin_required 2xx",
  listTeams: "admin_required admin_required admin_required admin_required admin_required 2xx",
  createTeam: "admin_required admin_required admin_required admin_required admin_required 2xx",
  getTeam: "admin_required admin_required admin_required admin_required admin_required 2xx",
  updateTeam: "admin_required admin_required admin_required admin_required admin_required 2xx",
  deleteTeam: "admin_required admin_required admin_required admin_required admin_required 2xx",
  listTeamPermissions:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  addTeamMember: "admin_required admin_required admin_required admin_required admin_required 2xx",
  removeTeamMember:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  listWebhooks: "admin_required admin_required admin_required admin_required admin_required 2xx",
  createWebhook: "admin_required admin_required admin_required admin_required admin_required 2xx",
  updateWebhook: "admin_required admin_required admin_required admin_required admin_required 2xx",
  deleteWebhook: "admin_required admin_required admin_required admin_required admin_required 2xx",
  rotateWebhookSecret:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  testWebhook: "admin_required admin_required admin_required admin_required admin_required 2xx",
  listWebhookDeliveries:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  resendWebhookDelivery:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  getCatalogueSettings:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  updateCatalogueSettings:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  previewCatalogueItems:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  addCatalogueLogo:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  addCatalogueHero:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  getCatalogueSettingsImage:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  getBackgroundStatus:
    "admin_required admin_required admin_required admin_required admin_required 2xx",
  getStorageUse: "admin_required admin_required admin_required admin_required admin_required 2xx",
  listAuditEvents: "admin_required admin_required admin_required admin_required admin_required 2xx",
};

/**
 * All of `/api` but the metrics, which are mounted before it and take a token of
 * their own instead of a person (D-183): `metrics/metrics.test.ts`.
 */
const ROUTES = API_GROUP.routes.filter((r) => r.operationId !== "metrics");

/** Routes that ask for no session: the same for everyone, signed out too. */
const PUBLIC: Record<string, number> = {
  apiHealth: 200,
  apiOpenApi: 200,
  getAgentGuide: 200,
  getAgentOpenApi: 200,
  // better-auth answers these; a stand-in does here.
  signIn: 200,
  signInSso: 200,
  signOut: 200,
  getSession: 200,
  // An unknown link.
  getInvitation: 404,
  acceptInvitation: 404,
  // Email is off in this app.
  requestPasswordReset: 404,
};

/** The same operations on what the person owns: their team's upload that they started, their own map. */
const OWN: Record<string, string> = {
  completeUpload: "ability_required ability_required 2xx 2xx 2xx 2xx",
  // With a layer their team manages, and the team's public switch on.
  setMapVisibility: "make_public_required make_public_required 2xx 2xx make_public_required 2xx",
};

/** The status of each code in the tables; every use of a code has the same one. */
const STATUS: Record<string, number> = {
  invalid_url: 400,
  api_key_required: 401,
  ability_required: 403,
  admin_required: 403,
  export_not_allowed: 403,
  make_public_required: 403,
  manage_required: 403,
  map_not_editable: 403,
  not_in_team: 403,
  not_your_upload: 403,
  write_required: 403,
  api_key_not_found: 404,
  cog_not_found: 404,
  draft_not_found: 404,
  export_not_found: 404,
  job_not_found: 404,
  layer_not_found: 404,
  map_not_found: 404,
  thumbnail_not_found: 404,
  upload_not_found: 404,
  export_not_cancellable: 409,
  preview_changed: 409,
  layer_not_raster: 409,
  layer_not_remote: 409,
  upload_not_multipart: 409,
};

/** What an API key adds: the answers before the person's own. */
const KEY_STATUS: Record<string, number> = { key_not_allowed: 403, key_read_only: 403 };

const ACCESS = ["read", "write"] as const satisfies readonly KeyAccess[];

/** What someone gets with a key, given what they get with a session. */
function withKey(route: RouteDoc, access: KeyAccess, session: string): string {
  const path = `/api${route.path.replace(/:([A-Za-z0-9_]+)/g, "x")}`;
  const rule = requirementFor(route.method.toUpperCase(), path)?.key;
  if (!rule) return "key_not_allowed";
  if (route.operationId === "mcp") return "2xx";
  return rule === "write" && access === "read" ? "key_read_only" : session;
}

/**
 * The lists a person who isn't an admin gets, with ways of asking, and what of
 * the things made for others an admin finds there: `all` is a query that asks
 * for as much as an admin may see.
 */
const LISTS: Record<
  string,
  { queries: string[]; all: string; shows: (keyof Things)[]; titled: boolean }
> = {
  listLayers: { queries: [""], all: "", shows: ["layer"], titled: true },
  listMaps: { queries: [""], all: "", shows: ["map"], titled: true },
  listUploads: {
    queries: ["", "?q=$q", "?status=uploaded"],
    all: "",
    shows: ["upload"],
    titled: true,
  },
  listJobs: {
    queries: ["", "?maintenance=true", "?type=tile_cache_purge", "?q=$q", "?mine=true"],
    all: "?maintenance=true",
    shows: ["job"],
    titled: true,
  },
  listScheduleFailures: { queries: [""], all: "", shows: ["layer"], titled: true },
  listExports: {
    queries: ["", "?all=true", "?q=$q"],
    all: "?all=true",
    shows: ["export"],
    titled: true,
  },
  listApiKeys: {
    queries: ["", "?kind=personal", "?status=active"],
    all: "",
    shows: ["key"],
    titled: true,
  },
};
/** Lists of what everyone may use. */
const SHARED_LISTS = ["listBasemaps", "listSpriteSets", "listFonts", "listTools"];

/** One of each kind of thing, made for others; `title` is in the name of each. */
interface Things {
  title: string;
  layer: string;
  map: string;
  upload: string;
  job: string;
  export: string;
  key: string;
}

const PUBLIC_BODIES: Record<string, unknown> = {
  signIn: { email: "a@example.test", password: "x" },
  acceptInvitation: { password: "a long enough password" },
  requestPasswordReset: { email: "a@example.test" },
};

const MAP_PICTURE = "5b0a4c1e-2f3d-4a5b-8c6d-7e8f9a0b1c2d.png";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1z"/></svg>';
const TILES = "https://tiles.example/{z}/{x}/{y}.png";

describe("the table", () => {
  it("has a row for every operation, and no other", () => {
    const operations = ROUTES.map((r) => r.operationId).sort();
    expect([...Object.keys(EXPECTED), ...Object.keys(PUBLIC)].sort()).toEqual(operations);
    for (const [id, row] of Object.entries(EXPECTED)) {
      expect(row, id).toMatch(/^([a-z0-9_]+ ){5}[a-z0-9_]+$/);
    }
    const codes = [...Object.values(EXPECTED), ...Object.values(OWN)].flatMap((r) => r.split(" "));
    expect(Object.keys(STATUS).sort()).toEqual(
      [...new Set(codes.filter((c) => c !== "2xx"))].sort(),
    );
  });

  it("looks into every list that the outsider gets", () => {
    const lists = ROUTES.map((r) => r.operationId).filter(
      (id) => id.startsWith("list") && EXPECTED[id]?.split(" ")[3] === "2xx",
    );
    expect([...Object.keys(LISTS), ...SHARED_LISTS].sort()).toEqual(lists.sort());
  });
});

describe.skipIf(!adminUrl)("who may call what (integration, D-171)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let readers: TestTeam;
  let planners: TestTeam;
  let others: TestTeam;
  /** Owns the maps, exports and keys, and started the uploads: nobody who asks. */
  let owner: string;
  const people = {} as Record<Person, string>;
  const secrets = {} as Record<KeyAccess, Record<Person, string>>;

  const sql = async (text: string, params?: unknown[]) =>
    (await testDb.query("superuser", text, params)).rows;
  /** Ids and titles of what was made for others: never in an answer to the outsider. */
  const hidden = new Set<string>();
  const hide = <T extends string>(value: T): T => {
    hidden.add(value);
    return value;
  };
  const found = (text: string) => [...hidden].filter((h) => text.includes(h));

  const idOf = async (text: string, params?: unknown[]): Promise<string> =>
    (await sql(`${text} returning id`, params))[0].id;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await sql(`create schema city;
      grant usage on schema city to karta_app;
      alter default privileges in schema city grant select on tables to karta_app;`);
    readers = await addTeam(testDb, "Readers");
    planners = await addTeam(testDb, "Planners");
    others = await addTeam(testDb, "Others");
    owner = (await addPerson(testDb, "Olive", "publisher", [planners])).id;
    people.viewer = (await addPerson(testDb, "Vic", "viewer", [readers])).id;
    people.editor = (await addPerson(testDb, "Ed", "editor", [readers])).id;
    people.manager = (await addPerson(testDb, "Mia", "publisher", [planners])).id;
    people.outsider = (await addPerson(testDb, "Otto", "publisher", [others])).id;
    people.ruled = (await addPerson(testDb, "Rui", "publisher", [planners])).id;
    people.admin = (await addPerson(testDb, "Ada", "admin")).id;
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db);
    for (const access of ACCESS) {
      secrets[access] = {} as Record<Person, string>;
      for (const person of PEOPLE) {
        const { secret } = await api.apiKeys.createPersonalKey(
          { name: access, access, expiresAt: new Date(Date.now() + 86_400_000) },
          people[person],
        );
        secrets[access][person] = secret;
      }
    }
    const elsewhere = await addUploadLayer(testDb);
    await givePermission(testDb, others.id, elsewhere.id, ["read", "manage"]);
    await sql("update karta.teams set can_make_public = true where id = any($1)", [
      [planners.id, others.id],
    ]);
    for (const value of [owner, planners.id, planners.name, readers.id, readers.name]) hide(value);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  // --- What each call asks for, made for it alone. ---

  async function newUpload(
    status = "uploaded",
    { by = owner, team = planners.id as string | null, title = `points ${randomUUID()}` } = {},
  ): Promise<string> {
    const id = randomUUID();
    const key = `uploads/${id}/points.geojson`;
    if (by === owner) for (const value of [id, title]) hide(value);
    await sql(
      `insert into karta.uploads (id, storage_key, filename, size, content_type, status, uploaded_by, team_id)
       values ($1, $2, $6, 10, 'application/geo+json', $3::karta.upload_status, $4, $5)`,
      [id, key, status, by, team, `${title}.geojson`],
    );
    api.storage.objects.set(key, 10);
    return id;
  }

  async function newLayer(person: Person | null): Promise<string> {
    const { id, table } = await addUploadLayer(testDb, { id: await newUpload() });
    // The title is made from the table's name, which is unique.
    const title = `Layer ${table}`;
    await sql("update karta.layers set title = $1 where id = $2", [title, id]);
    for (const value of [id, table, title]) hide(value);
    await givePermission(testDb, readers.id, id, ["read"]);
    await givePermission(
      testDb,
      planners.id,
      id,
      ["read", "export", "write", "manage"],
      person === "ruled" ? { attr: "region", op: "eq", value: "West" } : null,
    );
    return id;
  }

  /** The number on a map that `newMap` made. */
  async function blockOf(id: string | undefined) {
    const [map] = await sql("select design from karta.maps where id = $1", [id]);
    return map.design.panels[0].blocks[1];
  }

  async function newMap(person: Person | null): Promise<string> {
    const id = await idOf(
      `insert into karta.maps (slug, title, owner_id, thumbnail_id, thumbnail_type)
       values ($1, $3, $2, gen_random_uuid(), 'image/png')`,
      [hide(`plan-${randomUUID()}`), owner, hide(`Plan ${randomUUID()}`)],
    );
    hide(id);
    const [map] = await sql("select thumbnail_id from karta.maps where id = $1", [id]);
    const picture = { id: "b", type: "picture", image: MAP_PICTURE };
    const layer = await newLayer(person);
    const count = { id: "n", type: "number", layer };
    const design = { version: 1, panels: [{ id: "p", place: "top", blocks: [picture, count] }] };
    await sql("update karta.maps set design = $2 where id = $1", [id, JSON.stringify(design)]);
    await api.storage.put(`map-images/${MAP_PICTURE}`, PNG);
    await api.storage.put(`thumbnails/${map.thumbnail_id}`, PNG);
    await sql("insert into karta.map_layers (map_id, layer_id, position) values ($1, $2, 0)", [
      id,
      layer,
    ]);
    for (const team of [readers, planners]) {
      await sql("insert into karta.map_teams (map_id, team_id, grants) values ($1, $2, false)", [
        id,
        team.id,
      ]);
    }
    return id;
  }

  async function newExport(title = `export ${randomUUID()}`): Promise<string> {
    const id = hide(randomUUID());
    const done = await idOf(
      `insert into karta.jobs (type, status, payload, created_by, finished_at)
       values ('export', 'succeeded', '{}', $1, now())`,
      [owner],
    );
    await sql(
      `insert into karta.exports (id, layer_id, job_id, requested_by, format, crs, layer_revision,
         storage_key, filename, expires_at, size_bytes)
       values ($1, $2, $3, $4, 'geojson', 'EPSG:4326', 1, $5, $6, now() + interval '1 day', 9)`,
      [id, await newLayer(null), done, owner, `exports/${id}`, `${title}.geojson`],
    );
    hide(done);
    hide(title);
    api.storage.objects.set(`exports/${id}`, 9);
    return id;
  }

  const newJob = async (status: string, person: Person | null, error: string | null = null) => {
    const layer = await newLayer(person);
    const id = await idOf(
      `insert into karta.jobs (type, status, layer_id, payload, created_by, error)
       values ('tile_cache_purge', $1::karta.job_status, $2, $3, $4, $5)`,
      [status, layer, JSON.stringify({ layer_id: layer, scope: "all" }), owner, error],
    );
    return hide(id);
  };

  const newKey = async (name = `key ${randomUUID()}`) =>
    hide(
      await idOf(
        `insert into karta.api_keys (name, kind, user_id, prefix, key_hash)
         values ($3, 'personal', $1, $2, $2)`,
        [owner, randomUUID(), hide(name)],
      ),
    );

  const newSchedule = (layer: string) =>
    sql(
      `insert into karta.layer_schedules
         (layer_id, url, every, last_run_at, last_ended_at, last_status, last_error)
       values ($1, $2, 'day', now(), now(), 'failed', $3)`,
      [layer, `https://data.example/${hide(randomUUID())}.geojson`, hide(`broken ${randomUUID()}`)],
    );

  /** Makes the first layer one that is made from the other. */
  async function makeFrom(layer: string, source: string): Promise<void> {
    await sql(`insert into karta.recipes (layer_id, recipe, owner_id) values ($1, $2, $3)`, [
      layer,
      JSON.stringify({ version: 1, source, steps: [] }),
      owner,
    ]);
    await sql(
      "insert into karta.recipe_sources (layer_id, source_layer_id, title) values ($1, $2, 'Source')",
      [layer, source],
    );
    await sql("insert into karta.layer_schedules (layer_id) values ($1)", [layer]);
  }

  /** One of everything, that the outsider sees nothing of. */
  async function newThings(): Promise<Things> {
    const title = hide(`secret ${randomUUID()}`);
    const layer = await newLayer(null);
    await sql("update karta.layers set title = $1 where id = $2", [title, layer]);
    await newSchedule(layer);
    const map = await newMap(null);
    await sql("update karta.maps set title = $1 where id = $2", [title, map]);
    return {
      title,
      layer,
      map,
      upload: await newUpload("uploaded", { title }),
      job: await newJob("failed", null, title),
      export: await newExport(title),
      key: await newKey(title),
    };
  }

  const teamOf = (person: Person): string | null =>
    person === "admin"
      ? null
      : person === "outsider"
        ? others.id
        : person === "viewer" || person === "editor"
          ? readers.id
          : planners.id;

  /** A map of the person's own, with a layer their team manages, or, of `ruled`, with a row rule. */
  async function ownMap(person: Person): Promise<string> {
    const { id: layer } = await addUploadLayer(testDb);
    const team = teamOf(person);
    if (team) {
      const rule = person === "ruled" ? { attr: "region", op: "eq", value: "West" } : null;
      await givePermission(testDb, team, layer, ["read", "manage"], rule);
    }
    const id = await idOf(
      "insert into karta.maps (slug, title, owner_id) values ($1, 'Mine', $2)",
      [`mine-${randomUUID()}`, people[person]],
    );
    await sql("insert into karta.map_layers (map_id, layer_id, position) values ($1, $2, 0)", [
      id,
      layer,
    ]);
    return id;
  }

  async function newIcon() {
    const name = randomUUID().slice(0, 13);
    const set = await idOf("insert into karta.sprite_sets (name, slug) values ($1, $1)", [name]);
    const key = `sprites/${name}/pin.svg`;
    await api.storage.put(key, SVG);
    const icon = await idOf(
      "insert into karta.icons (sprite_set_id, name, storage_key) values ($1, 'pin', $2)",
      [set, key],
    );
    return { set, icon };
  }

  /** On the layer's feature 1, which gets attachments with it. */
  async function newAttachment(layerId: string): Promise<{ aid: string; data: string }> {
    const [layer] = await sql(
      `update karta.layers set attachments_enabled = true where id = $1
       returning source_table, coalesce(feature_id_column, primary_key) as id_column`,
      [layerId],
    );
    const data = { sourceTable: layer.source_table, idColumn: layer.id_column };
    const aid = await idOf(
      `insert into karta.attachments
         (layer_id, source_table, id_column, feature_id, filename, content_type, size, original_key, kind, status, position)
       values ($1, $2, $3, '1', 'a.jpg', 'image/jpeg', 9, $4, 'pdf', 'ready', 0)`,
      [layerId, data.sourceTable, data.idColumn, randomUUID()],
    );
    return { aid, data: dataToken(data) };
  }

  /** An import of the layer's present data, at the step the route needs. */
  async function newImport(layerId: string, operationId: string): Promise<string> {
    // It turns attachments on, and says of which data they are.
    const { aid } = await newAttachment(layerId);
    const status = operationId === "undoAttachmentImport" ? "done" : "preview";
    return idOf(
      `insert into karta.attachment_imports (layer_id, source_table, id_column, filename, status, finished_at)
       select layer_id, source_table, id_column, 'a.zip', $2::karta.attachment_import_status,
         case when $2::text = 'done' then now() end
       from karta.attachments where id = $1`,
      [aid, status],
    );
  }

  const newPerson = async () => (await addPerson(testDb, `P${randomUUID()}`, "viewer")).id;
  const newTeam = async () => (await addTeam(testDb, `T${randomUUID()}`)).id;

  /** The path's parameters. */
  async function params(
    route: RouteDoc,
    person: Person | null,
    own: boolean,
  ): Promise<Record<string, string>> {
    if (own && person) {
      return route.operationId === "setMapVisibility"
        ? { id: await ownMap(person) }
        : { id: await newUpload("pending", { by: people[person], team: teamOf(person) }) };
    }
    const [, group] = route.path.split("/");
    switch (group) {
      case "sample":
        // Whoever asks has some of their own, but to load it.
        if (!person) return {};
        await sql("update karta.uploads set sample = null where uploaded_by = $1", [
          people[person],
        ]);
        if (route.operationId !== "loadSample") {
          const id = await newUpload("done", { by: people[person], team: teamOf(person) });
          await sql("update karta.uploads set sample = 'ready' where id = $1", [id]);
        }
        return {};
      case "layers": {
        if (!route.path.includes(":id")) return {};
        const id = await newLayer(person);
        if (route.path.includes("/schedule")) await newSchedule(id);
        if (route.path.includes("/recipe")) await makeFrom(id, await newLayer(null));
        if (route.path.endsWith("/made-layers")) await makeFrom(await newLayer(null), id);
        if (route.path.endsWith("/listing")) {
          await sql("update karta.layers set visibility = 'public' where id = $1", [id]);
        }
        if (route.path.endsWith("/editing")) {
          await sql(
            "update karta.layers set source_type = 'postgis_table', source_schema = 'elsewhere' where id = $1",
            [id],
          );
        }
        const styleId = await idOf(
          "insert into karta.styles (layer_id, name, spec) values ($1, 'Second', '{\"layers\":[]}')",
          [id],
        );
        const editId = route.path.includes("/edits")
          ? await idOf(
              `insert into karta.feature_edits
                 (layer_id, feature_id, action, before, after, before_geometry, source_table)
               select id, '1', 'update', $2, $2, ST_AsEWKB('SRID=4326;POINT(1 2)'::geometry), source_table
               from karta.layers where id = $1`,
              [
                id,
                JSON.stringify({
                  type: "Feature",
                  id: 1,
                  properties: { karta_fid: 1, name: "Before", region: "West" },
                  geometry: { type: "Point", coordinates: [1, 2] },
                }),
              ],
            )
          : "";
        const attachment = /\/attachments|\/attachment-imports$/.test(route.path)
          ? await newAttachment(id)
          : {};
        const iid = route.path.includes(":iid") ? await newImport(id, route.operationId) : "";
        const ids = { styleId, teamId: readers.id, fid: "1", editId, iid, ...attachment };
        return { id, name: "name", ...ids };
      }
      case "maps": {
        if (!route.path.includes(":id")) return {};
        const id = await newMap(person);
        if (route.path.endsWith("/listing")) {
          await sql("update karta.maps set visibility = 'public' where id = $1", [id]);
        }
        const versionId = route.path.includes(":versionId")
          ? await idOf(
              `insert into karta.map_versions (map_id, revision, doc) values ($1, 1, $2)`,
              [
                id,
                JSON.stringify({
                  title: "Before",
                  description: null,
                  keywords: [],
                  basemapId: null,
                  noBasemap: false,
                  view: null,
                  groups: [],
                  design: null,
                  layers: [],
                }),
              ],
            )
          : "";
        return { id, teamId: readers.id, name: MAP_PICTURE, versionId };
      }
      case "map-drafts":
        return {
          id: await idOf(
            "insert into karta.map_drafts (map_id, user_id, base_revision) values ($1, $2, 1)",
            [await newMap(person), people.admin],
          ),
          block: "n",
        };
      case "uploads": {
        const status = ["signUploadParts", "completeUpload", "abortUpload"].includes(
          route.operationId,
        )
          ? "pending"
          : "uploaded";
        return { id: await newUpload(status) };
      }
      case "jobs":
        return { id: await newJob(route.operationId === "retryJob" ? "failed" : "queued", person) };
      case "exports":
        return { id: await newExport() };
      case "api-keys":
        return {
          id: await newKey(),
        };
      case "settings": {
        const name = `${randomUUID()}.png`;
        await api.storage.put(`catalogue/${name}`, PNG);
        return { name };
      }
      case "basemaps": {
        const thumbnail = randomUUID();
        await api.storage.put(`thumbnails/${thumbnail}`, PNG);
        return {
          id: await idOf(
            `insert into karta.basemaps (name, type, url, thumbnail_id, thumbnail_type)
             values ($1, 'raster_tiles', $2, $3, 'image/png')`,
            [randomUUID(), TILES, thumbnail],
          ),
        };
      }
      case "sprite-sets": {
        const { set, icon } = await newIcon();
        return { id: set, iconId: icon };
      }
      case "fonts":
        await api.storage.put("fonts/a.ttf", PNG);
        return {
          id: await idOf(
            "insert into karta.fonts (filename, source_key, name, status) values ('a.ttf', 'fonts/a.ttf', $1, 'ready')",
            [randomUUID()],
          ),
        };
      case "users":
        return { id: await newPerson() };
      case "teams":
        return { id: await newTeam(), userId: await newPerson() };
      case "webhooks": {
        // There can't be many of them.
        await sql("delete from karta.webhooks");
        if (!route.path.includes(":id")) return {};
        const id = await idOf(
          `insert into karta.webhooks (name, url, secret_ciphertext, events)
           values ('Hook', 'https://hooks.example/a', '', '{job.failed}')`,
        );
        const deliveryId = await idOf(
          `insert into karta.webhook_deliveries (webhook_id, event, payload, status, attempts)
           values ($1, 'job.failed', '{}', 'delivered', 1)`,
          [id],
        );
        return { id, deliveryId };
      }
      default:
        return { token: "nope" };
    }
  }

  /** The body, where the route takes one. */
  async function body(
    route: RouteDoc,
    p: Record<string, string>,
    own: boolean,
  ): Promise<{ json: unknown } | { form: FormData } | { png: true } | undefined> {
    const file = (name: string, content: string | Uint8Array<ArrayBuffer>) => {
      const form = new FormData();
      form.append("file", new File([content], name));
      return { form };
    };
    const [map] =
      route.operationId === "saveMap"
        ? await sql("select * from karta.maps where id = $1", [p.id])
        : [];
    const point = { type: "Point", coordinates: [13.4, 52.5] };
    const recipe = /^(check|create)Recipe$/.test(route.operationId) && {
      version: 1,
      source: await newLayer(null),
      steps: [],
    };
    const bodies: Record<string, unknown> = {
      checkRecipe: { recipe },
      createRecipe: { title: "Made", teamId: planners.id, recipe },
      changeLayerRecipe: { follow: false },
      updateMe: { name: "New name" },
      createTileToken: {},
      mcp: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      createPersonalApiKey: { name: "Mine" },
      createMapApiKey: { name: "Site" },
      updateLayer: { title: "New title" },
      setLayerListing: { listed: true },
      setMapListing: { listed: true },
      addLayerField: { name: "height", type: "decimal" },
      renameLayerField: { name: "label" },
      createEmptyLayer: {
        title: "Trees",
        teamId: planners.id,
        geometryType: "point",
        fields: [{ name: "species", type: "text" }],
      },
      refreshLayer: {},
      publishLayer: {},
      setLayerSchedule: { every: "day", atHour: 3 },
      setLayerEditing: { unlocked: false },
      reprocessRaster: { settings: { kind: "imagery" } },
      createStyle: { name: "Third" },
      updateStyle: { name: "Renamed" },
      registerLayer: { schema: "city", table: p.table },
      probeRemoteSource: { protocol: "xyz", url: "https://tiles.example/no-placeholders" },
      createRemoteLayer: { title: "Aerial", protocol: "xyz", url: TILES },
      updateRemoteSource: { url: TILES },
      putLayerPermission: { rowFilter: null },
      createAttachment: {
        data: p.data,
        filename: "b.jpg",
        size: 9,
        contentType: "image/jpeg",
      },
      createAttachmentImport: {
        data: p.data,
        filename: "photos.zip",
        size: 9,
        contentType: "application/zip",
      },
      startAttachmentImport: { field: "name", way: "name_has_value", fingerprint: "none" },
      orderAttachments: { data: p.data, ids: [p.aid] },
      updateAttachment: { caption: "Changed" },
      createLayerItem: { properties: { name: "C", region: "West" }, geometry: point },
      updateLayerItem: { properties: { name: "B" } },
      estimateExport: {},
      createExport: { format: "geojson" },
      createMap: { title: "New map" },
      saveMap: map && {
        revision: map.revision,
        slug: map.slug,
        title: "Saved",
        basemapId: null,
        noBasemap: false,
        view: null,
        layers: [],
      },
      updateMap: { title: "Patched" },
      duplicateMap: {},
      putMapDraft: { version: null, baseRevision: 1, doc: null },
      renameMapVersion: { name: "Kept" },
      restoreMapVersion: { revision: 1 },
      askMapBlockData: route.operationId === "askMapBlockData" && {
        block: await blockOf(p.id),
      },
      sendMapDraftCamera: { view: { center: [1, 2], zoom: 3, bearing: 0, pitch: 0 } },
      shareMapWithTeam: {},
      setMapVisibility: { visibility: own ? "public" : "private" },
      createUpload: {
        filename: "new.geojson",
        size: 10,
        contentType: "application/geo+json",
        teamId: planners.id,
      },
      loadSample: { teamId: planners.id },
      signUploadParts: { partNumbers: [1] },
      completeUpload: {},
      checkBasemap: { type: "raster_tiles", url: TILES },
      createBasemap: { name: randomUUID(), type: "raster_tiles", url: TILES },
      updateBasemap: { attribution: "Someone" },
      createSpriteSet: { name: randomUUID() },
      updateSpriteSet: { name: randomUUID() },
      renameSpriteIcon: { name: "marker" },
      createUser: { name: "New", email: `${randomUUID()}@example.test`, role: "viewer" },
      updateUser: { name: "Renamed" },
      createTeam: { name: randomUUID() },
      updateTeam: { description: "Changed" },
      createWebhook: { name: "Hook", url: "https://hooks.example/b", events: ["map.created"] },
      updateWebhook: { name: "Renamed" },
      updateCatalogueSettings: { enabled: false },
    };
    if (
      /^(set(Layer|Map|Basemap)Thumbnail|addCatalogue(Logo|Hero)|addMapImage)$/.test(
        route.operationId,
      )
    ) {
      return { png: true };
    }
    if (route.operationId === "addSpriteIcons") return file("star.svg", SVG);
    if (route.operationId === "uploadFont") {
      return file("a.ttf", new Uint8Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    }
    const json = bodies[route.operationId];
    return json === undefined ? undefined : { json };
  }

  /** One request, as someone, with what it answers. */
  async function ask(method: string, path: string, person: Person | null, json?: unknown) {
    const headers = new Headers({ origin: TEST_APP_URL });
    if (person) headers.set("x-test-user", people[person]);
    if (method !== "get") headers.set("content-type", "application/json");
    const res = await api.app.request(`/api${path}`, {
      method: method.toUpperCase(),
      headers,
      ...(method === "get" ? {} : { body: JSON.stringify(json) }),
    });
    return { status: res.status, text: await res.text() };
  }

  /** With `access`, through the person's key of that kind, and no session. */
  async function call(
    route: RouteDoc,
    person: Person | null,
    own = false,
    access?: KeyAccess,
  ): Promise<string> {
    const p = await params(route, person, own);
    if (route.operationId === "registerLayer") {
      p.table = `t_${randomUUID().slice(0, 8)}`;
      await sql(
        `create table city.${p.table} (id integer primary key, geom geometry(Point, 4326));
         grant select on city.${p.table} to karta_app`,
      );
    }
    const headers = new Headers();
    if (person && access) headers.set("authorization", `Bearer ${secrets[access][person]}`);
    else {
      headers.set("origin", TEST_APP_URL);
      if (person) headers.set("x-test-user", people[person]);
    }
    if (["updateLayerItem", "deleteLayerItem", "restoreLayerEdit"].includes(route.operationId)) {
      const res = await api.app.request(`/api/layers/${p.id}/items/${p.fid}`, {
        headers: { "x-test-user": people.admin },
      });
      headers.set("if-match", `"${((await res.json()) as { item: { etag: string } }).item.etag}"`);
    }
    const sent = await body(route, p, own);
    if (sent && "json" in sent) headers.set("content-type", "application/json");
    if (sent && "png" in sent) headers.set("content-type", "image/png");
    if (route.operationId === "mcp") {
      headers.set("accept", "application/json, text/event-stream");
    }
    const path = route.path.replace(/:([A-Za-z0-9_]+)/g, (_, name: string) => {
      if (!p[name]) throw new Error(`${route.operationId}: nothing for :${name}`);
      return p[name];
    });
    const query = route.operationId === "listAttachments" ? `?data=${p.data}` : "";
    const controller = new AbortController();
    const res = await api.app.request(`/api${path}${query}`, {
      method: route.method.toUpperCase(),
      headers,
      signal: controller.signal,
      ...(sent
        ? { body: "json" in sent ? JSON.stringify(sent.json) : "form" in sent ? sent.form : PNG }
        : {}),
    });
    if (["streamEvents", "streamMapDraft"].includes(route.operationId) && res.status < 400) {
      // Never ends by itself; what it sends has its own test below.
      await res.body?.cancel();
      controller.abort();
      return "2xx";
    }
    const text = await res.text();
    if (route.path.endsWith("/listing")) {
      // `params` made it public: hidden again from what is asked next.
      const table = route.path.startsWith("/maps") ? "maps" : "layers";
      await sql(`update karta.${table} set visibility = 'private' where id = $1`, [p.id]);
    }
    if (person === "outsider") {
      // An error may repeat what the path or the body named.
      const asked = `${path} ${sent && "json" in sent ? JSON.stringify(sent.json) : ""}`;
      const told = found(text).filter((h) => res.status < 400 || !asked.includes(h));
      expect(told, `${route.operationId} tells the outsider`).toEqual([]);
    }
    if (res.status < 400) return "2xx";
    const code = (JSON.parse(text) as { error: string }).error;
    const status = STATUS[code] ?? KEY_STATUS[code];
    if (person) expect(res.status, `${route.operationId} ${person}: ${code}`).toBe(status);
    return person ? code : String(res.status);
  }

  for (const route of ROUTES) {
    const row = EXPECTED[route.operationId];
    const open = PUBLIC[route.operationId];
    it(`${route.method.toUpperCase()} ${route.path}`, async () => {
      if (open !== undefined) {
        for (const person of [null, ...PEOPLE]) {
          const { status } = await ask(
            route.method,
            route.path.replace(":token", "nope"),
            person,
            PUBLIC_BODIES[route.operationId],
          );
          expect(status < 400 ? 200 : status, `${person}`).toBe(open);
        }
        return;
      }
      const got: string[] = [];
      expect(await call(route, null), "signed out").toBe("401");
      for (const person of PEOPLE) got.push(await call(route, person));
      expect(got.join(" ")).toBe(row);
    });
  }

  for (const [operationId, row] of Object.entries(OWN)) {
    it(`${operationId}, of their own`, async () => {
      const route = ROUTES.find((r) => r.operationId === operationId);
      if (!route) throw new Error(`no route ${operationId}`);
      const got: string[] = [];
      for (const person of PEOPLE) got.push(await call(route, person, true));
      expect(got.join(" ")).toBe(row);
    });
  }

  describe.each(ACCESS)("with a %s key (D-172)", (access) => {
    for (const route of ROUTES) {
      it(`${route.method.toUpperCase()} ${route.path}`, async () => {
        if (PUBLIC[route.operationId] !== undefined) {
          const res = await api.app.request(`/api${route.path.replace(":token", "nope")}`, {
            method: route.method.toUpperCase(),
            headers: {
              authorization: `Bearer ${secrets[access].admin}`,
              "content-type": "application/json",
            },
            ...(route.method === "get"
              ? {}
              : { body: JSON.stringify(PUBLIC_BODIES[route.operationId] ?? {}) }),
          });
          const open = /^\/(health|openapi\.json|agents\/.+)$/.test(route.path);
          expect(res.status).toBe(open ? 200 : 403);
          if (!open) expect(await res.json()).toMatchObject({ error: "key_not_allowed" });
          return;
        }
        const got: string[] = [];
        for (const person of PEOPLE) got.push(await call(route, person, false, access));
        const session = EXPECTED[route.operationId]?.split(" ") ?? [];
        expect(got).toEqual(session.map((s) => withKey(route, access, s)));
      });
    }

    for (const [operationId, row] of Object.entries(OWN)) {
      it(`${operationId}, of their own`, async () => {
        const route = ROUTES.find((r) => r.operationId === operationId);
        if (!route) throw new Error(`no route ${operationId}`);
        const got: string[] = [];
        for (const person of PEOPLE) got.push(await call(route, person, true, access));
        expect(got).toEqual(row.split(" ").map((s) => withKey(route, access, s)));
      });
    }
  });

  it("lets a publisher make their own map public only with the team's switch", async () => {
    await sql("update karta.teams set can_make_public = false where id = $1", [planners.id]);
    try {
      const { status } = await ask(
        "post",
        `/maps/${await ownMap("manager")}/visibility`,
        "manager",
        { visibility: "public" },
      );
      expect(status).toBe(403);
    } finally {
      await sql("update karta.teams set can_make_public = true where id = $1", [planners.id]);
    }
  });

  it("lets every owner make their own map private again (D-170)", async () => {
    for (const person of PEOPLE) {
      const id = await ownMap(person);
      await sql("update karta.maps set visibility = 'public' where id = $1", [id]);
      const path = `/maps/${id}/visibility`;
      const { status } = await ask("post", path, person, { visibility: "private" });
      expect(status, person).toBe(200);
    }
  });

  describe("what the outsider's answers hold", () => {
    for (const [operationId, { queries, all, shows, titled }] of Object.entries(LISTS)) {
      it(`${operationId}: nothing of others, which an admin finds there`, async () => {
        const route = ROUTES.find((r) => r.operationId === operationId);
        const totals: number[] = [];
        for (const query of queries) {
          const { text } = await ask("get", `${route?.path}${query}`, "outsider");
          totals.push(query.includes("$q") ? 0 : (JSON.parse(text).total ?? 0));
        }
        const things = await newThings();
        for (const [i, query] of queries.entries()) {
          const path = `${route?.path}${query.replace("$q", encodeURIComponent(things.title))}`;
          const { status, text } = await ask("get", path, "outsider");
          expect(status, path).toBe(200);
          expect(found(text), path).toEqual([]);
          // Nor counts them.
          expect(JSON.parse(text).total ?? 0, path).toBe(totals[i]);
        }
        const { text } = await ask("get", `${route?.path}${all}`, "admin");
        for (const kind of shows) expect(text).toContain(things[kind]);
        if (titled) expect(text).toContain(things.title);
      });
    }

    it("getStats: counts only what they see", async () => {
      const stats = async (person: Person) =>
        JSON.parse((await ask("get", "/stats", person)).text) as Record<string, number | null>;
      const [before, all] = [await stats("outsider"), await stats("admin")];
      await newThings();
      expect(await stats("outsider")).toEqual(before);
      expect(before).toMatchObject({ users: null, jobs: null });
      const after = await stats("admin");
      for (const figure of ["layers", "maps", "styles"]) {
        expect(after[figure], figure).toBeGreaterThan(all[figure] as number);
      }
    });

    it("streamEvents: sends only their own jobs and those of layers they manage", async () => {
      const things = await newThings();
      const event = (id: string, createdBy: string, layerId: string | null) =>
        api.events.publish({
          id,
          type: "export",
          status: "running",
          progress: 0,
          createdBy,
          layerId,
          uploadId: things.upload,
          finishedAt: null,
          routine: false,
        });
      const stream = async (person: Person) => {
        const controller = new AbortController();
        const res = await api.app.request("/api/events", {
          headers: { "x-test-user": people[person] },
          signal: controller.signal,
        });
        const reader = res.body?.pipeThrough(new TextDecoderStream()).getReader();
        let text = "";
        const until = async (needle: string) => {
          while (!text.includes(needle)) {
            const part = await reader?.read();
            if (!part || part.done) throw new Error(`the stream ended before ${needle}`);
            text += part.value;
          }
          return text;
        };
        await until("retry:");
        return { until, close: () => controller.abort() };
      };
      const [outsider, manager] = [await stream("outsider"), await stream("manager")];
      event(things.job, owner, things.layer);
      event(things.export, owner, null);
      api.events.publish({
        id: "their-own",
        type: "export",
        status: "running",
        progress: 0,
        createdBy: people.outsider,
        layerId: null,
        uploadId: null,
        finishedAt: null,
        routine: false,
      });
      expect(found(await outsider.until("id: their-own"))).toEqual([]);
      expect(await manager.until(`id: ${things.job}`)).not.toContain("their-own");
      outsider.close();
      manager.close();
    });

    it("searchMap: finds nothing in a layer they can't read, on a map shared with them", async () => {
      const things = await newThings();
      await sql("update karta.layers set search_attributes = '{name}' where id = $1", [
        things.layer,
      ]);
      const [layer] = await sql("select source_table from karta.layers where id = $1", [
        things.layer,
      ]);
      await sql(`update karta_data.${layer.source_table} set name = '${things.title}'`);
      const map = await idOf(
        "insert into karta.maps (slug, title, owner_id) values ($1, 'Open to both', $2)",
        [`both-${randomUUID()}`, owner],
      );
      await sql("insert into karta.map_layers (map_id, layer_id, position) values ($1, $2, 0)", [
        map,
        things.layer,
      ]);
      for (const team of [planners, others]) {
        await sql("insert into karta.map_teams (map_id, team_id, grants) values ($1, $2, false)", [
          map,
          team.id,
        ]);
      }
      const [{ slug }] = await sql("select slug from karta.maps where id = $1", [map]);
      const search = async (person: Person) => {
        const { token } = JSON.parse((await ask("post", "/tile-tokens", person, {})).text);
        const res = await api.app.request(
          `/pub/maps/${slug}/search?q=${encodeURIComponent(things.title)}`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        expect(res.status, person).toBe(200);
        return res.text();
      };
      expect(await search("manager")).toContain(things.title);
      const text = await search("outsider");
      expect(JSON.parse(text)).toEqual({ results: [] });
      expect(found(text)).toEqual([]);
    });

    it("searchCatalogue: finds only what is public", async () => {
      const things = await newThings();
      expect((await ask("patch", "/settings/catalogue", "admin", { enabled: true })).status).toBe(
        200,
      );
      const search = async () => {
        const res = await api.app.request(`/pub/catalogue?q=${encodeURIComponent(things.title)}`);
        expect(res.status).toBe(200);
        return res.text();
      };
      expect(found(await search())).toEqual([]);
      await sql("update karta.layers set visibility = 'public' where id = $1", [things.layer]);
      // Public isn't listed yet (D-208).
      expect(found(await search())).toEqual([]);
      await sql("update karta.layers set listed = true where id = $1", [things.layer]);
      const text = await search();
      expect(text).toContain(things.title);
      expect(text).not.toContain(things.map);
      await sql("update karta.layers set visibility = 'private' where id = $1", [things.layer]);
    });
  });
});
