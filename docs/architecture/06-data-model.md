# Data model: the karta schema

A first draft of the tables kartaCMS owns. They all live in the `karta` schema and are declared with Drizzle (D-039). The user's PostGIS tables are registered, never altered. Field lists show the columns that carry the design, not every column.

`layers` is the hub: almost everything else points to it.

## Schemas and roles

| Schema | Holds | Owner |
|---|---|---|
| `karta` | kartaCMS's own records: the tables below | `karta_owner` |
| `karta_data` (name configurable) | Tables created from uploaded files (D-048) | `karta_owner`; only `karta_worker` may create tables in it |
| `workhorse` | The job queue: tables and functions of the library Workhorse (D-279). Never changed by hand, and not in a backup | `karta_owner`; `karta_app` and `karta_worker` read and write rows (D-280) |
| The user's schemas (`public` and others) | The user's own tables, registered as layers | The user. kartaCMS reads only what the database owner has granted to `karta_app` and `karta_worker` (D-047), and changes rows only in a table that the owner granted `UPDATE` on and an admin unlocked (D-192) |

Introspection lists tables in every schema the app's role can read, and skips `karta` and the data schema (see the schema registry in [02-karta-app](02-karta-app.md)). `workhorse` has no table with a geometry, so nothing of it is listed.

## Access

| Table | Key columns |
|---|---|
| `users`, `sessions`, `accounts`, `verifications` | Managed by better-auth (D-045); the exact table set follows its schema and plugins. `users` adds kartaCMS's own columns: role (`admin`, `publisher`, `editor`, `viewer`; D-165), status, and `must_change_password` (D-259) |
| `teams` | id, name (unique, regardless of case), description, can_make_public (off by default: its publishers may make public what the team manages, D-170), created_at (D-165) |
| `team_members` | team_id → teams, user_id → users (together the key; both cascade), added_by → users (set null; empty when single sign-on or the upgrade added them), created_at. At most 20 teams per user |
| `permissions` | id, team_id → teams, layer_id → layers, action (read; export or write, each needing the team's read and using its rule (D-099, D-125); write only on upload layers and registered tables that were unlocked (D-192); manage, D-169, needing the team's read of the whole layer), row_filter (JSONB in the row-rule language of D-084, live mode only, never on a public layer); one per team, layer and action. When the read goes, the team's export, write and manage on the layer go with it (D-168) |
| `invitations` | id, user_id → users, kind (invite, reset), token_hash (SHA-256), expires_at, used_at, created_by → users. One-time links an admin hands over (D-082) |
| `api_keys` | id, name, kind (map, personal), access (read, write; D-172), map_id → maps (map keys), user_id → users (who made it; a personal key reads as this user), prefix, key_hash (SHA-256 of the whole key), expires_at, revoked_at. kartaCMS's own table, resolved from the catalog cache (D-072) |

- A user has one of four fixed roles, which says what they may do, and any number of teams up to 20, which say with which layers and maps (D-165). Roles are code (`src/auth/roles.ts`), not a table. Admins need no team, and a new install has none.
- A user in several teams has the union of what the teams allow (D-166). Nothing about the union is stored, except the rule an export was made with.
- **`manage`** lets the team's Publishers manage the layer; for its Editors and Viewers it changes nothing (D-169). Admins give it on any layer, registered tables included, but never beside a row rule of the same team: setting a rule removes it. The worker inserts it, with `read`, `export` and, for vectors, `write`, for the team of an upload on the layers it creates.
- The first admin is created at first start from env variables, only if no user exists.
- `row_filter` can be set only while the layer is in live mode and no build of it is queued or running. Switching the layer to cached, or publishing it, fails closed (D-055, D-086): each permission with a row filter is deleted, so the team loses access to the layer, unless the admin explicitly grants that team whole-layer read in the same step (the row filter is then cleared instead). Only an admin can do either (D-169).

## Catalog

| Table | Key columns |
|---|---|
| `layers` | id, slug, kind (vector, raster), source type (PostGIS table, upload, remote), source (schema, table, geometry column, geometry type, SRID, primary key), attributes (the columns put in tiles and features, captured at registration), fields and popup title (how attributes are shown, D-158, and each field's rules for editing, D-180), feature_id_column (empty: the single-column primary key, D-089), editing (a registered table an admin unlocked: when, by whom, the table's OID and the triggers they saw, D-192; empty: never), time_attribute (optional date or timestamp column for `datetime`, D-088), search_attributes (text columns the viewer searches, empty by default, D-134), mode (live, cached, published; new layers start live), revision, cache_max_age (cached mode), listed (public: in the catalogue, D-208), visibility (public, private; private by default), metadata (title, description, attribution, licence, extent, zoom range), current_build_id → builds (nullable), default_style_id → styles (nullable), raster (uploaded rasters: inspection, settings, proposal, statistics and tile format, written by the worker, D-102) |
| `builds` | id, layer_id → layers (set to null when the layer is deleted; the build is then superseded, D-081), format (pmtiles, cog), storage_key (never reused: `builds/<layer id>/<build id>.pmtiles`, or `.tif` for a raster's COG), size, for rasters tiles_key, tiles_size, tile_encoding (image, dem) and encoding (dem: scale and offset, D-103), min_zoom, max_zoom, bounds, the job that made it, created_at, superseded_at (deleted after the grace period of D-052, D-081). The worker inserts a row only for a finished build (D-078) |
| `styles` | id, layer_id → layers, name, spec (JSONB, MapLibre style rules for this layer) |
| `remote_sources` | layer_id → layers (one row per remote layer), protocol (xyz, wms, vector_xyz, tilejson, pmtiles), url (as entered), url_template (derived), options (tile size, WMS layers and styles, version, source layers, zoom range, bounds, attribution), proxy (off by default), header_rules and query_rules (may use `{secret}`), secret_ciphertext (AES-256-GCM, write-only, D-093), secret_updated_at |

- A registered table needs a single-column primary key and a geometry column with an SRID in its type. A view has no primary key: the admin names a column with unique values. Views are read-only.
- A layer from an upload points at its table in `karta_data`. The worker inserts that layer and its starting style in the same transaction that completes the ingest job (D-049). Deleting such a layer may drop the table, through a worker task. Deleting the layer of a registered user table never touches the table.
- A layer made from others (D-253) is an upload layer without an upload too, with a row in `recipes`.
- A layer that started empty (D-179) is an upload layer without an upload: `upload_id` is empty until a file replaces its data, and `extent` until it has a feature.
- A new layer gets the starting style for its geometry type. The starting styles are JSON files in the shared schemas package, read by both `karta-app` and `karta-worker`.
- `revision` is bumped, in the same transaction as the change, by exactly four things: a re-ingest, a change to layer configuration that alters tile contents (an added, renamed or removed field too, D-178), the refresh action (D-042, D-051), and a saved feature edit (D-126). The refresh action also captures a table's columns, geometry type, SRID and extent again (D-132).
- `default_style_id` and `current_build_id` are both nullable, with no deferrable constraints. A layer is created first, then its default style, then the pointer is set, all in one transaction.
- Remote protocols in version 1: raster XYZ tiles, WMS, vector tiles by URL or TileJSON, and PMTiles by URL (D-091); COG by URL is deferred (D-106).
- With the proxy off, a URL template may not contain a secret.
- Only admins can create or edit a proxied remote layer.

## Maps

| Table | Key columns |
|---|---|
| `maps` | id, slug (unique), title, description, owner_id → users, basemap_id → basemaps (empty: the instance default), no_basemap, listed (public: in the catalogue, D-208), taken_down (an admin made it private, D-208), visibility (public, private; private by default; a public map's layers are readable through it, D-071), opened_layer_ids (the layers a public map reads whole for everyone though they aren't public, D-170; empty while private), view (centre, zoom, bearing, pitch; empty: fit to the layers), groups (the titles of its layer groups, D-174), design (its page: panels and blocks, look, own CSS, saved views and limits, D-202 to D-204, D-206; null: as without one), revision (for whole-map saves, D-069), sample_upload_id → uploads (set null, unique; the sample data this map came with, D-219) |
| `map_layers` | map_id → maps, layer_id → layers (a layer at most once per map), style_id → styles (empty: the layer's default), position, visible, opacity (D-068), group_id (which of the map's groups it is in, D-174), filter (a rule for the rows this map shows, D-175), interaction (what a click and the pointer over a feature do, D-206; empty: a popup with the fields), style (the map's own style of it, instead of style_id, D-205), below (`names` or `buildings`: under those of the basemap) |
| `map_teams` | map_id → maps, team_id → teams (once per map), grants (an admin made it, so only admins change the map), granted_layer_ids (the layers the team reads whole through the map (D-168); empty for an owner's share), created_by → users, created_at (D-133) |
| `map_images` | name (`<uuid>.<png, jpg or webp>`, stored under `map-images/`), map_id → maps (null once it is deleted), who sent it and its size (for D-196), created_at. A picture that no saved design, no draft and no version names is deleted after a day (D-203) |
| `map_drafts` | id (in the preview's address), map_id → maps, user_id → users (one per map and person), base_revision (the map's revision it started from), doc (the unsaved map; null when nothing is unsaved), version (a write names the one it follows), created_at, updated_at. Never in the catalog; deleted after 30 days without a change (D-207) |
| `map_versions` | id (in the preview's address), map_id → maps, revision (the map's then), user_id → users (who saved it; empty for a change outside the editor, or once they are deleted), name (one with a name is kept), doc (the map without its slug, visibility, owner and shares), pictures (the names in its design), created_at. Never in the catalog; the newest 50 of a map and those of 30 days are kept, at most 500 without a name (D-217); a person can delete one (D-228) |
| `basemaps` | id, name, type (vector style, raster tiles), url, attribution, is_default |

- A map is a first-class entity with an owner, like a project, and is what people share.
- A style belongs to a layer. Each layer has a default. `map_layers` picks which style a map uses.
- **Permission follows the map**: sharing a map grants read access to its layers, for requests made through that map only. `maps.visibility` and `opened_layer_ids` cover public maps, and an API key's scope can name a map. A map-scoped tile token names the map, and the tile engine checks the layer belongs to it (D-044).
- **A share with a team grants layers by name** (D-168). `granted_layer_ids` gets the map's layers the team has no permission on when an admin shares the map, and those an admin adds to the map later. A layer leaves it when it leaves the map or when the team is given a permission on it, and does not come back when that permission goes: losing a permission never widens access. Sharing again fills it again. Giving a permission and granting a layer lock the team's row, so they take turns.
- A default basemap must always exist. The install seeds OpenFreeMap Liberty (the default), Positron and Dark from a small JSON file (D-046). An env variable can point at a replacement file. Seeding happens only when the `basemaps` table is empty.

### How a map's style document is assembled

`karta-app` builds the full MapLibre style for a map and serves it on `/pub` (D-053):

- A **vector basemap** is a remote style. It is fetched, cached, and used as the base document, so its glyph address and fonts are used, and the kartaCMS sprite is added beside its own.
- A **raster basemap** is a tile URL placed at the bottom of the document.
- The map's own sources and drawing rules are appended in `map_layers` order.
- With a vector basemap, the style editor offers the fonts that basemap's style uses. With a raster basemap or none, it offers kartaCMS's bundled and uploaded fonts.
- Uploaded fonts cannot be combined with a vector basemap yet.

The layer preview uses the same assembly with the default basemap and one layer. It needs a basemap, but not a saved map.

## Map assets

| Table | Key columns |
|---|---|
| `sprite_sets` | id, name, slug, storage_prefix of the current build (nullable), revision (bumped by each build), created time. "Default" is seeded (D-063) |
| `icons` | id, sprite_set_id → sprite_sets, name (unique in its set), storage_key (the checked SVG, never served publicly) |
| `fonts` | id, name (the font-stack name, from the file; unique), status (pending, ready, failed), error, source_key (the uploaded TTF or OTF), storage_prefix of the built glyphs. Uploaded fonts only: the three bundled fonts ship with the image (D-064) |

## Operations

| Table | Key columns |
|---|---|
| `jobs` | id, type, status (queued, running, succeeded, failed, cancelled), progress, layer_id → layers (optional), upload_id → uploads (optional), payload and result (JSONB), error, attempts, run_id (its run in the job queue), created_by → users, created, started and finished times. The row and the run are written in one transaction (D-279) |
| `uploads` | id, storage_key, filename, size, content type, status (pending, uploaded, processing, done, failed, aborted), multipart upload id, uploaded_by → users, team_id → teams (set null; the team that gets the layers made from it, D-169; empty: admins only), schedule_layer_id (the layer whose schedule fetched it, no foreign key; empty: a person uploaded it, D-176), for_attachments (a zip of photos, D-190: not a file to load, and deleted after its import), counts_for → users (set null; whose storage limit it counts for, D-196), sample (loading, ready, removing; empty: not sample data; at most one for each uploaded_by that isn't aborted, D-219), created time. The original file is kept after ingest (D-060) |
| `send_addresses` | storage_key (primary key), counts_for → users (set null), size, ends_at, cleaned_at. The addresses given out to send one file to; kept after the upload or attachment is gone, until what may still come was deleted (D-196) |
| `exports` | id, layer_id → layers (set null on delete), job_id → jobs, requested_by → users (set null on delete), format, crs, filters (a row rule, JSONB), attributes, layer_revision, storage_key (new for every export), filename, size_bytes, feature_count, expires_at, created_at (D-097, D-100) |
| `feature_edits` | id, layer_id (cascade), feature_id (text), action (`insert`, `update`, `delete`), user_id (set null), key_name and key_prefix (the API key it was made with, as in `audit_events`), before and after (GeoJSON Features in WGS84, jsonb, with numbers exactly as PostgreSQL holds them), before_geometry and after_geometry (EWKB in the column's own SRID, for a restore and for judging area rules), source_table (the table the edit was made in, for a registered one with `@` and its OID: a re-ingest makes another, with other ids), created_at. One row per saved edit, written in the edit's transaction (D-128), and deleted by the worker after `KARTA_EDIT_HISTORY_DAYS` (D-181). |
| `attachments` | id, layer_id (empty once the layer is deleted, until the clean-up removes the files and the row), source_table and id_column (with the layer, which data feature_id is of: a re-ingest makes another table, D-186), feature_id (text), filename, content_type, size, caption, position, status (`pending`, `processing`, `ready`, `failed`), error, kind (`image`, `pdf`), width, height, original_key, large_key, small_key, versions_size, created_by → users (set null), created_at, deleted_at, deleted_by, deleted_with_feature (hidden because its feature was deleted, so restoring that brings it back), content_hash (SHA-256; empty for one added before D-190), import_id → attachment_imports (set null; the import that added it). Deleted ones go after 30 days, with their files (D-186, D-187) |
| `attachment_imports` | id, layer_id (cascade), source_table and id_column (which data it is of, as in `attachments`), upload_id → uploads (set null; the zip, whose file is gone once the upload is `aborted`), filename, status (`uploading`, `reading`, `preview`, `importing`, `done`, `stopped`, `failed`, `undone`), field and way (`name_has_value`, `folder_has_value`, `field_has_name`; empty until the start), error, created_by → users (set null), finished_at, undone_at, undone_by. One active import for each layer, by a unique index. Deleted 30 days after its end (D-190) |
| `attachment_import_files` | import_id (cascade) and n (together the key; its place in the zip), path, size, content_hash, value_names (its own name), folder_names (nearest first) and file_names (text[], what a field may say of it, as written, best first), status (`found`, `unusable`, `matched`, `unmatched`, `added`, `skipped`, `refused`), reason (`no_feature`, `several`, `over_limit`, `existing`, `repeated`: why it was left out at the start or skipped by the worker), problem, feature_id (set at the start). Written by the worker, but for the start (D-190) |
| `audit_events` | id, at, actor_id → users (set null), actor_label (email at the time), key_name and key_prefix (the API key it was made with, kept after the key is gone; D-173), action, entity_type, entity_id, title, method, route (pattern), status, details (jsonb). Indexes on at, (entity_type, at), (actor_id, at). Append-only for `karta_app` (insert and select); `karta_worker` deletes old rows (D-145). |
| `layer_schedules` | layer_id (key, cascade), url (null for a registered table and for a layer made by a recipe), header_name, secret_ciphertext, address_by_admin (an admin saved the address), every (`hour`, `day`, `week`; null: only on request), at_minute, at_hour, on_weekday (UTC), enabled, next_run_at, run_requested_at, run_id and run_seen_at (the run under way, by its id in the job queue, and when its process last spoke for it), run_token and run_attempt (whoever works on it now, and which attempt that is), run_by_hand (D-185), last_run_at, last_ended_at, last_status (`running`, `ok`, `unchanged`, `failed`, `cancelled`), last_error, failures (in a row), job_id, etag, last_modified, content_sha256 and file_upload_id (the last file fetched), set_by → users (set null). D-176 |
| `recipes` | layer_id (key, cascade; the layer it makes), recipe (jsonb), follow (make it again when a source changes), owner_id → users (set null; whose rights a run uses, and whose storage it counts for), source_state (the revision of each source at the last run), step_counts (features after each step), bytes (what the table takes), made_at, stopped (`row_rule`, `source_gone`, `no_access`, `tool_gone`, `tool_changed`; empty: it goes on), last_run (the custom tools that made the present data, with version, image, manifest hash, settings, layers and what they reported, D-260), created and updated times (D-253) |
| `recipe_sources` | layer_id (cascade) and source_layer_id (no foreign key, so that a deleted source is still named), title (as it was at the last save or run) (D-253) |
| `kept_layers` | layer_id (key, cascade), owner_id → users (cascade), bytes. Made layers whose recipe was taken off: they go on counting for the storage limit (D-253) |
| `tools` | name (key), manifest (the last good one), manifest_hash, state (`ok`, `unreachable`, `invalid`), message, seen_at, created and updated times. The custom tools of `KARTA_TOOLS`, written by the worker (D-260) |
| `background_status` | id (always 1: one row), last_round_at (when the background work last ran; empty: never), worker_seen_at (when the job queue last had a karta-worker, D-239), started_at (when a replica began the work, for the first time since then), created_at (D-185) |
| `webhooks` | id, name, url, secret_ciphertext, events (text[]), layer_ids (uuid[], no foreign key; empty: every layer), enabled, failing_since, stopped_at (when Karta turned it off), created_by → users (set null), created and updated times. At most 50 (D-177) |
| `webhook_deliveries` | id (the message's `webhook-id`), webhook_id (cascade), event, subject_id (the layer, map or job, no foreign key), payload (the message, jsonb), status (`pending`, `delivered`, `failed`), attempts, next_attempt_at, last_attempt_at, response_status, error, created_at. Written by triggers, sent by karta-app, deleted by the worker's cleanup after 30 days. One `layer.data_changed` at most waits for each webhook and layer (D-177) |
| `instance_settings` | key (primary key), value (jsonb), updated_at. Settings an admin changes in the panel; `catalogue` holds whether it is on, its title and intro (D-122), and its look: `name`, `logo`, `logoDark`, `hero`, `heroImage`, `heroShade`, `accent` (D-199); and its content: `about`, `featured` (`{type, id}`), `headerLinks`, `footerLinks`, `signIn` (D-200). A picture is the object `catalogue/<name>`; the worker reads this value to keep those in use. `person_deletion:<user id>` holds the approval of a deletion with the data until it is finished (D-197). |
| `retired_tables` | schema_name, table_name (together the key), layer_id, job_id (no foreign keys), retired_at. Data-schema tables a re-ingest replaced; `cleanup` drops each once it is older than the grace period, or 10 minutes for a layer with a recipe (D-253), and no layer points at it (D-117). |
| `tile_cache` (unlogged) | layer_id, revision, z, x, y (together the key), gzipped (the tile, gzipped; no bytes for an empty one, D-249), etag (hash of the plain bytes), created_at. No foreign key to `layers` (D-075): the purge removes a deleted layer's tiles |

A trigger on `jobs` (`jobs_notify_change`) sends a `karta_jobs` notification on insert and on changes to status, progress, error or finished time, for the live job events (D-145). The `webhook_*` triggers on `layers`, `styles`, `maps`, `map_layers`, `jobs`, `attachments` and `attachment_imports` write webhook messages (D-177). Triggers on `webhook_deliveries` and `webhooks` send an empty `karta_webhooks` notification when the sender may have something to do (D-274). Triggers on `layer_schedules` and `webhooks` send `karta_notices` with `schedules` or `webhooks` when the bell may have something new (D-278).

The tile cache is unlogged because tiles can always be regenerated. It is emptied after a crash, which is acceptable for a cache. drizzle-kit cannot declare an unlogged table, so it is created in a hand-written SQL migration. A tile older than its layer's `cache_max_age_seconds` is rebuilt on its next request. A cached layer must have one, from 60 seconds to 30 days (D-074). The table has no size limit (D-075).

## Diagram: relationships

```mermaid
erDiagram
  teams ||--o{ team_members : "has"
  users ||--o{ team_members : "is in teams through"
  teams ||--o{ permissions : "is given"
  teams ||--o{ map_teams : "is shared maps through"
  maps ||--o{ map_teams : "is shared through"
  maps ||--o{ map_images : "has on its page"
  maps ||--o{ map_drafts : "has unsaved changes in"
  users ||--o{ map_drafts : "is changing maps in"
  maps ||--o{ map_versions : "was before"
  uploads |o--o| maps : "is the sample data of"
  users ||--o{ map_versions : "saved"
  teams ||--o{ uploads : "owns"
  layers ||--o{ permissions : "is protected by"
  users ||--o{ api_keys : "owns"
  users ||--o{ sessions : "has"
  users ||--o{ accounts : "has"
  layers ||--o{ builds : "has"
  layers ||--o| recipes : "may be made by"
  recipes ||--o{ recipe_sources : "reads"
  users ||--o{ recipes : "lends rights to"
  layers ||--o{ styles : "has"
  layers |o--o| builds : "current build (nullable)"
  layers |o--o| styles : "default style (nullable)"
  layers ||--o| remote_sources : "may have"
  maps ||--o{ map_layers : "contains"
  layers ||--o{ map_layers : "appears in"
  styles ||--o{ map_layers : "is chosen by"
  basemaps ||--o{ maps : "is used by"
  users ||--o{ maps : "owns"
  sprite_sets ||--o{ icons : "contains"
  layers ||--o{ jobs : "is the subject of"
  users ||--o{ jobs : "created"
  users ||--o{ uploads : "uploaded"
  layers ||--o{ exports : "has"
  layers ||--o{ tile_cache : "has"
  fonts
  verifications
```


Since Milestone 19, `layers` and `maps` have `keywords` (text array) and a thumbnail (`thumbnail_id`, `thumbnail_type`; the object is `thumbnails/<id>`, D-123), and `layers` has `contact` (D-122). `maps.thumbnail_chosen` says that someone chose the picture, which a save in the editor then keeps (D-230).
