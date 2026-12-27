# Roadmap

## Milestone 1: one thin slice through every layer of the system

Prove introspection, the tile path, auth and the development setup before adding breadth.

1. Monorepo scaffold, CI, and the Compose file with its `dev` and `prod` profiles (D-040, since replaced by presets, D-144). Images run on arm64 (Apple Silicon) and amd64.
2. Database roles and the `karta` schema through Drizzle migrations (D-039, D-047). `karta-app` checks for PostGIS at start.
3. Login with better-auth, and the first admin created from env variables (D-045).
4. `karta-app` registers one existing PostGIS table as a layer (private, live, with its starting style).
5. Live tiles for that layer through the OGC Tiles endpoint, with tile tokens and the catalog cache (D-044). The OGC API Tiles conformance suite runs in CI.
6. The admin panel shows that layer over the default basemap, OpenFreeMap Liberty (D-046).
7. The storage smoke test against RustFS, for both s3mini (`karta-app`) and obstore (`karta-worker`): range GET, multipart upload, and pre-signed GET and PUT URLs signed for the public storage URL (D-056). Also bucket CORS, and the `Range` header kept across a redirect. If either library fails, stop and decide before switching.

## Milestone 2: uploads and the worker

Signed uploads, the job record, Hatchet, and the vector ingest task into `karta_data` (D-048), so a file becomes a layer (D-058 to D-061).

1. Pre-signed part uploads checked against RustFS, as for D-056.
2. The `uploads` and `jobs` tables, and the job payload schemas.
3. The job service in `karta-app`: record, enqueue on Hatchet, list, retry, cancel.
4. The upload API: pre-signed single and multipart uploads straight to storage, with a size limit.
5. The worker's database access and the shared job-record code.
6. Vector ingest: GeoPackage, GeoJSON, FlatGeobuf and zipped Shapefile into `karta_data`, registered as private live layers in the transaction that completes the job, through the shared registration function (D-058).
7. Dropping an uploaded layer's table through the worker.
8. Admin panel: upload a file, and Activity › Jobs and Uploads.
9. Ingest tests inside the worker image in CI; the prod smoke test covers an upload.

## Milestone 3: styles, sprites and glyphs

Style a layer with a live preview, and serve the styles, icons and fonts to any MapLibre client (D-062 to D-066).

1. The style API: several styles per layer, checked against the MapLibre style spec; attribute values and class breaks for the editor.
2. Sprite sets and SVG icons, built into sheets by the worker with spreet.
3. Glyphs: three bundled Noto Sans fonts, and uploaded fonts built by the worker.
4. Sprites and glyphs in the assembled styles, streamed through `/pub`.
5. Read-only styles on `/ogc`, shaped like the OGC API Styles draft.
6. Admin panel: the visual and JSON style editor with live preview; Assets › Icons and Fonts.
7. CI and the prod smoke test cover sprites and glyphs.

## Milestone 4: maps, basemaps and the map editor

Compose layers into saved maps over a chosen basemap, and serve each map as one MapLibre style (D-067 to D-070). Maps stay private and admin-only until sharing.

1. Maps and map layers in the schema and the catalog cache.
2. The basemaps API: add, edit, delete, choose the default, with a check of vector style URLs.
3. The maps API, with whole-map saves checked against a revision.
4. The assembled map style on `/pub/maps/{slug}/style.json`: order, chosen styles, opacity, visibility and the initial view.
5. Admin panel: the Maps home screen, the map editor with live preview, and Settings › Basemaps.
6. CI and the prod smoke test cover maps.

## Milestone 5: sharing, API keys and the public viewer

Share a map publicly or by key, open it in a viewer page, and read tiles with API keys (D-071 to D-073). Permissions for non-admin users came with Milestone 8.

1. API keys in the schema and the catalog cache; maps may be public.
2. The keys API, and the tile-token exchange with a key.
3. The tile path: requests through a map (`?map=`), keys on `/ogc` and `/pub`.
4. The viewer page at `/m/{slug}`.
5. Admin panel: the Share dialog, badges on the Maps home, Access › API keys.
6. CI and the prod smoke test cover sharing.

## Milestone 6: cached mode and the tile-cache purge

Cache a layer's tiles in PostgreSQL, rebuilt after the layer's maximum age, and purge old tiles in the worker (D-074 to D-076).

1. The unlogged tile cache table and its grants.
2. The cached tile engine: lookup and store in the same statement as the revision; 304 from the stored ETag.
3. The layer API: mode and maximum age, cache statistics, emptying the cache, purges enqueued after changes.
4. The worker's purge task and its scheduled sweep.
5. Admin panel: the Publishing tab, the mode in the Layers list, maintenance jobs hidden in Jobs.
6. CI and the prod smoke test cover the cache.

## Milestone 7: published mode with PMTiles

Publish a vector layer as a PMTiles build, serve its tiles by range read, hand out signed URLs, and clean up superseded builds after a grace period (D-077 to D-081).

1. The `builds` table, `layers.current_build_id`, grants, and the job schemas.
2. The worker's `vector_tile_build` (export, tippecanoe, upload, pointer swap) and the scheduled `cleanup`.
3. The publish API, the PMTiles tile engine with its directory cache, and the signed-URL redirect.
4. Admin panel: Publish and Rebuild, the build history, the "Published" badge.
5. CI and the prod smoke test cover publishing, republishing and cleanup.

## Milestone 8: users, roles and permissions, with row rules

Admins invite users and grant roles read on layers, whole or by a row rule compiled into the tile SQL; non-admin users read what they may and make their own maps (D-082 to D-086).

1. Users with invite and reset links; roles; the last-admin guard; account settings.
2. Layer read permissions in the catalog and on the tile path; non-admin access across the admin API.
3. Row rules: the JSON language, its validator and SQL compiler, live tiles narrowed by role, preview as a role.
4. Failing closed on the switch to cached and on publish (D-086).
5. Admin panel: Access › Users and Roles, Layer detail › Permissions, the confirmation dialogs, Account, and the non-admin views.
6. CI and the prod smoke test cover a non-admin user and a row rule.

## Milestone 9: the data service and OGC API Features

A read-only data service behind OGC API Features on `/ogc` and the item API on `/api`, with the same access rules as tiles, row rules included, and a data table in the admin panel (D-087 to D-090).

1. The feature id column and the time attribute on layers.
2. The data service: one SQL statement per page, keyset paging, bbox, datetime, attribute filters, CRS, row rules.
3. OGC API Features (Part 1 Core, GeoJSON, OpenAPI; Part 2 CRS; Part 3 Queryables), with its conformance suite.
4. The item API and the Data tab on Layer detail.
5. CI and the prod smoke test cover features.

## Milestone 10: remote layers and the optional proxy

Register raster XYZ, WMS, vector tile, TileJSON and PMTiles sources as layers; style them and use them in maps; optionally proxy them with an encrypted secret and kartaCMS permissions (D-091 to D-096).

1. `remote_sources`, the raster starting style, and encrypted secrets.
2. The outbound guard for the proxy: pooled connections, streaming, ranges, the operator's private allowlist.
3. Probes and Test connection; the remote layer API; the proxy on `/pub`; raster and remote sources in assembled styles.
4. Admin panel: Add layer › Remote, the proxy settings, the raster style editor, raster and remote layers in maps and the viewer.
5. CI and the prod smoke test cover remote layers and the proxy against a stub upstream.

## Milestone 11: exports

A layer to a download file, in a format and coordinate system the user picks, narrowed by area, rows and attributes, made by the worker and fetched through a signed URL (D-097 to D-101).

1. `exports`, the `export` permission action, the export job schema, and shared row-rule fixtures.
2. The worker's row-rule compiler and `export` task; cleanup of expired exports.
3. The export API, permissions and limits; the original-upload download.
4. Admin panel: the Export dialog, My exports, the Export column on permissions.
5. CI and the prod smoke test cover exports.

## Milestone 12: raster layers

Upload rasters; process them into a Web Mercator COG and display tiles; style imagery and data rasters in the browser; serve and download them like published layers (D-102 to D-106).

1. Raster build columns, the raster jobs' schemas, and the data and elevation starting styles.
2. The worker's raster inspection and `raster_build`: COG, MBTiles, PMTiles, value encoding; cleanup of both files.
3. Server: raster uploads, inspect and reprocess, the catalog, raster tiles on `/ogc` and `/pub`, the COG download, styles with colour relief and hillshade.
4. Admin panel: the raster upload flow, the raster layer page, the colour-ramp and hillshade editors, the value readout.
5. CI, the prod smoke test and OGC conformance cover rasters.

## Milestone 13: API reference

Publish what integrators can call, generated from the code and shown in the panel (D-108 to D-110).

1. A route description registry, with JSON Schema from the existing zod schemas.
2. Descriptions for every `/api` and `/pub` route; `/api/openapi.json` and `/pub/openapi.json`.
3. Coverage, validity and snapshot tests; CI checks the committed specs.
4. One release version (`0.1.0`), in the specs, `/api/health` and the image.
5. The `/docs/api` page with Scalar: lazy-loaded, nothing external, "Try it" with the session or a tile token.

## Milestone 14: API consistency

One set of rules for error codes and response shapes on `/api` and `/pub` (D-111), applied everywhere before the API is promised stable.

## Milestone 15: access-control review fixes

A review of the access-control model (Milestone 8 and what builds on it) found no privilege escalation or SQL injection, and five smaller gaps, all fixed (D-113). Before it, switching a schedule off was made to stop it on Hatchet's side too (D-112).

## Milestone 16: replace a layer's data (re-ingest)

An admin uploads a new file for an uploaded vector or raster layer. The layer keeps its styles, permissions, maps and URLs (D-116 to D-118).

1. `karta.describe_source`, shared by `register_layer` and the worker; `karta.retired_tables`; the worker's grants.
2. The upload completion with `replaceLayerId` and `sourceTable`; the jobs' payload schemas.
3. The worker's vector re-ingest: a new table, the checks, the swap, the retired table; the raster replace; the rebuild of a published layer.
4. `cleanup` drops retired tables after the grace period.
5. Admin panel: Replace data on Layer detail, the job's result, and the layer's earlier files.
6. CI and the prod smoke test cover a replace.

## Milestone 17: CSV and KML uploads

Spreadsheets with coordinates and KML or KMZ files from Google Earth become layers like any other upload (D-119).

1. The upload accepts `.csv`, `.kml` and `.kmz`; the completion takes `sourceSrid` for a CSV.
2. The worker reads them with the `CSV` and `KML` drivers only, finds the coordinate columns, skips rows without coordinates, and refuses projected-looking coordinates under the default WGS84.
3. Admin panel: the new extensions, a hint for CSV columns, and the coordinate-system choice, for a new upload and for a replace.
4. Worker ingest tests and the prod smoke test cover a CSV and a KML upload.

## Milestone 18: email for invites, resets and forgotten passwords

With a mail server configured, Karta emails invite and reset links and users can reset a forgotten password themselves; without one, nothing changes (D-120, D-121).

1. `KARTA_SMTP_URL` and `KARTA_MAIL_FROM`; the mail module; `/api/health` says whether email is on.
2. Invites and reset links are emailed after commit; the admin still gets the link and sees the delivery.
3. `POST /api/password-resets`, with the same answer for every address.
4. The client address (`KARTA_TRUST_PROXY`) and in-process rate limits on sign-in, the auth endpoints and forgot password; better-auth's limiter off.
5. Admin panel: "Forgot password?" on the sign-in page when email is on, and the delivery on the Users page.
6. Mailpit in the Compose `dev` profile; the prod smoke test runs against a stub SMTP server.

## Milestone 19: public catalogue

Visitors find what an organisation publishes at `/explore`, and search engines can index it, once an admin turns the catalogue on (D-122 to D-124).

1. Keywords on layers and maps, a contact on layers, thumbnails, and the instance settings table.
2. `GET /pub/catalogue` and `GET /pub/catalogue/layers/{slug}`; the catalogue setting.
3. Thumbnails captured in the browser on map save and from Layer detail, stored under new keys, served on `/pub/thumbnails/{id}`, and swept by `cleanup`.
4. The `/explore` pages in the public viewer bundle.
5. Titles, descriptions and preview tags in the served HTML; `robots.txt` and `sitemap.xml`.
6. Admin panel: keywords and contact, Settings › Catalogue.
7. The prod smoke test lists the smoke test's public map.

## Milestone 20: feature editing

People with the `write` permission fix and maintain the data of upload layers in the panel (D-125 to D-129).

1. The `write` action, `karta.feature_edits`, and the worker's grants on the tables it creates.
2. Write routes on the item API, with conflict checks, row rules on the new values, and geometry checks.
3. A saved edit bumps the revision; a published layer is rebuilt.
4. Data tab: a feature form, an edit mode on the map with terra-draw, and real geometry for the selected row.
5. Permissions: "Can edit" per role; Edit history on Layer detail.
6. The prod smoke test edits an attribute and reads it back from the feature and the tile.

## Milestone 23: deployment presets

An operator chooses what runs where: everything on one machine, or Karta against managed PostgreSQL, S3 or Hatchet, or workers on more machines (D-144).

1. Compose building blocks in `deploy/compose/` and presets at the root, combined with `COMPOSE_FILE`; no profiles.
2. Every connection from the environment; karta-app and the worker wait for their services at start.
3. Caddy serves the storage site only for the bundled RustFS.
4. `scripts/db-setup.sh` and `scripts/storage-setup.sh` for services someone else runs; `.env` for containers, `.env.dev` for the host.
5. CI checks every preset and runs a split stack: backing services in one Compose project, Karta in another.
6. The presets in `deploy/`, the images pulled from GHCR, and a deploy bundle with each release, so Karta runs without the repository; PostgreSQL + PostGIS from `imresamu/postgis` (D-147).

## Milestone 22d: single sign-on with OpenID Connect

An operator can let people sign in with the organisation's accounts (D-137).

1. `KARTA_OIDC_*` settings; better-auth's generic OAuth plugin with PKCE and verified ID tokens; existing users linked by verified email.
2. Optional accounts just in time with a non-admin default role, and optional groups-to-roles mapping re-read at each sign-in.
3. The sign-in page offers "Sign in with <provider>" beside the password form, and explains a refusal.
4. An integration test signs in through a stand-in provider: linking, refusal, just-in-time accounts and role mapping.

## Milestone 22c: viewer search, measure and PNG

Readers find features and places, measure, and save the view (D-134 to D-136).

1. Layers get searchable text attributes, chosen in Features settings; `GET /pub/maps/{slug}/search` searches them through the map under the reader's access.
2. `KARTA_GEOCODER_URL` turns on place search, through `GET /pub/geocode`.
3. The viewer: one search box for features and places, distance and area tools, and Download PNG.
4. The prod smoke marks an attribute searchable and finds a feature through a map, and not through a map the caller can't read.

## Milestone 22b: share maps with roles

A map can be shared with roles, so a team opens it with their own accounts (D-133).

1. `karta.map_roles`, in the catalog cache; the tile path, features and the viewer honour it through `?map=`.
2. API: share with a role and stop sharing; an admin's share that grants layers asks first; a non-admin shares only with roles that read every layer.
3. Share dialog: a Roles section; the maps list shows maps shared with the user's role; the viewer opens a private shared map with the session.
4. The prod smoke shares a map with the smoke role and reads it as that user.

## Milestone 22a: refresh a registered table's columns

Refresh reads a table's columns again, so a column the owner adds later reaches the layer (D-132).

1. Refresh captures columns, geometry type, SRID and extent through `karta.describe_source`; a row rule, feature-id column or time attribute that no longer fits is refused unless the admin allows removing it.
2. The Refresh button reports what changed and asks before removing anything; Rebuild refreshes first.
3. The permissions lists mark rules that no longer fit.

## Milestone 21: backup, restore and upgrade

Operators can back up, restore onto a fresh machine and upgrade, following [`docs/operations.md`](operations.md) (D-130, D-131).

1. `scripts/backup.sh` and `scripts/restore.sh`, with rclone in a pinned container for storage.
2. CI: back up, remove every volume and `.env`, restore, and check a published layer and a public map.
3. An upgrade from 0.1.0 done once by hand, following the page word for word. (0.2.0 then rewrote the migrations, D-138: 0.1.0 databases are not upgraded.)

## Milestone 24: cleanup fixes

Nothing waits for ever and nothing stays in storage by accident (D-155 to D-157). The first milestone of 0.4.0.

1. karta-app fails jobs whose run is lost, and aborts abandoned uploads.
2. Deleting an uploaded file, alone or with its layer.
3. Cleanup covers icon, sprite and font files.
4. `status.md` and this page say what is true again.

## Milestone 25: field settings and popups

A reader understands a map without knowing the table behind it (D-158, D-159).

1. Per field: label, description, order, in the popup or not, format, link or image; and a popup title.
2. One popup for the viewer and the panel, for clicks and search hits.
3. The labels on the Data tab, in the feature panel and form, pickers, the catalogue and the OGC queryables.

## Milestone 26: legend

A reader sees what the colours mean (D-160, D-161).

1. The legend worked out from the style layers that are drawn, for visual and JSON styles alike.
2. A title, row labels, or no legend, per style.
3. In the shared viewer, the map and style editors, the catalogue's layer page and the downloaded picture.

## Milestone 27: filtering and sorting

People and programs ask for exactly the rows they need (D-162 to D-164).

1. CQL2 filters on OGC API Features, as text or JSON.
2. Filter chips with operators per type, matching all or any, on the Data tab and in exports.
3. Sortable columns on the Data tab, where sorting is cheap.

## Milestone 28a: fixed roles and teams

A person's role says what they may do, their teams with which layers and maps (D-165 to D-167).

1. Four fixed roles: Admin, Publisher, Editor and Viewer. Every check asks for an ability, not a role.
2. Teams with members, layer permissions, row rules and map shares. The roles of 0.3.0 become teams.
3. Someone in several teams gets what any of them allows, on tiles, features, search, edits and exports.
4. Groups of the single sign-on provider set the role and the teams.
5. Admin panel: People with Users and Teams, team pages, and Permissions, Share and "View as" by team.

## Milestone 28b: publishing

Publishers upload data into a team and manage its layers, without being admins (D-169 to D-171).

1. `manage`, a fourth permission per team and layer. The team an upload belongs to gets it on the new layers.
2. Publishers change, serve and delete those layers. Only an admin removes a row rule or gives a team access.
3. "Can make public" per team, off by default, for its layers and its publishers' maps.
4. One table of what every `/api` route needs, checked again under the layer's lock, and a test of every route as each kind of user.
5. Admin panel: uploads with a team, "Can manage" and "Can make public", and only the actions each person can do.
6. The prod smoke, as a publisher, uploads a layer, makes it and a map of it public, and deletes them.

## Milestone 29: API keys that write

Scripts load and change data with a personal key instead of a password (D-172, D-173).

1. An access level per personal key, read or read and write. A write key expires within a year.
2. Keys go through the same table and checks as the panel. No key manages people, teams, permissions, sharing or what is public.
3. The audit log names the key.
4. [`automation.md`](automation.md), a worked example that the prod smoke runs.

## Milestone 30: layer groups and map filters

Readers find their way in a map with many layers, and one layer serves several maps (D-174, D-175).

1. Titled groups in the map editor and the shared viewer.
2. A display filter per layer on a map, drawn by the client and followed by the map's search.

## Milestone 31: scheduled refresh and webhooks

Published data stays fresh without anyone reloading it, and other systems hear of changes (D-176, D-177).

1. A schedule per layer: reload from an address, or refresh a registered table.
2. Webhooks with signed messages, retries and a list of deliveries.

## Milestone 32: fields, and layers that start empty

A missing column does not need a new file, and a short list of places does not need a desktop GIS (D-178, D-179).

1. Add, rename and remove the fields of an uploaded layer.
2. A layer can start empty.

## Milestone 33: form rules

People who edit get a form that knows what a field takes (D-180).

1. Rules per field: required, choices with labels, limits, a default.
2. The server checks them, and the form shows them.
3. The Data tab finds the rows that break one.

## Milestone 34: restore a feature, undo while drawing

A mistake in one feature is easy to put right (D-181).

1. Restore from the edit history, and a history per feature.
2. How long the history is kept.
3. Undo and redo while drawing.

## Milestone 35: hardening

What an operator needs before trusting an instance with more people (D-182, D-183).

1. A Content Security Policy.
2. Metrics for Prometheus.
3. Retries after a deadlock, and the API key in the edit history.

## Milestone 36: background work in Hatchet

Replicas that answer requests can come and go, because nothing long runs in them (D-185).

1. The role `background`, and roles as a list.
2. The runs of schedules as Hatchet tasks, each belonging to whoever claimed it last. Finding what is due and the clean-up of uploads are timers (D-191).
3. A warning for admins, a metric, and Hatchet's dashboard explained.
4. A Compose preset for background work apart from requests, and a CI test that stops a replica in the middle of a download.

## Milestone 37: attachments, pictures by address and Markdown

A feature's record can hold what was seen there (D-186, D-187), and its fields can show pictures by address and Markdown (D-188, D-189). Many photos can be added at once, from a zip (D-190).

1. Photos and PDFs on the features of uploaded layers: data and files.
2. Their screens: in the feature form, in popups, and in the layer's settings.
3. Address templates for link and image fields, and Markdown in text fields.
4. Many photos at once, from a zip.

## Milestone 38: correcting data in registered tables

A name or a boundary can be corrected where people see it, also in a table that belongs to someone else (D-192, D-193).

1. What a table allows, read from PostgreSQL's catalogs.
2. The unlock by an admin, beside the owner's grant.
3. Changing existing features, where triggers and other programs have their say, and a restore that leaves their changes alone.
4. The screens for both.

## Milestone 39: sign-in with GitHub and OAuth 2.0

People can sign in with an account they have already, also where the provider speaks no OpenID Connect (D-194).

1. Three kinds of provider behind one set of settings, still one at a time.
2. Verified addresses only, and people known by the provider's own id.
3. A team of one's own with an account that sign-in makes (D-195).

## Milestone 40: a storage limit, and deleting a person with their data

One person can't fill the disk for everyone (D-196), and someone who leaves can be deleted together with what is theirs alone (D-197).

1. One limit for each person, over what they upload, attach and have fetched by schedules.
2. What is used, shown where people add files and to admins in People.
3. What would go with a person, worked out in one place for the dialog and the deletion.
4. The deletion, which can stop at any point and go on.
5. The dialog that shows what goes and what stays.

## Milestone 43: a map builder

Every map becomes a page of its own that its author designs (D-202 to D-208). Built in five parts:

1. The editor as a full-screen map with drawers, and undo (43a).
2. Drafts on the server and a live preview address (43b).
3. Panels, blocks and pictures; phones and embeds (43c).
4. Look, fonts, own CSS, ready-made layouts, popups, hover and saved views (43d).
5. Styles for one map, basemap colours, globe, sky and terrain (43e).

With it, people who sign up can publish their maps, and an admin decides what the catalogue lists (D-208).

## Milestone 44: several instances beside each other

Groundwork for running many instances, each a whole kartaCMS (D-209, D-210):

1. Separate logins for each instance on one PostgreSQL server.
2. Limits for one instance: connections, tasks at once, memory.
3. Measurements of one instance, idle and at work, and two instances side by side on a server like the ones we would rent.

## Milestone 45: numbers, charts and filters on a map's page

A map's page says how many there are and of what (D-211 to D-214):

1. Totals of a layer's rows, exact, bounded in time and kept for a minute.
2. Blocks for numbers, six kinds of chart, and filters for visitors, on the page and in the editor.

A time slider can come later.

## Milestone 46: quality before 1.0

No big feature. What removes a risk or a stumbling block:

1. The main journeys in three browsers, on every change (D-216).
2. An earlier version of a map can be looked at and brought back.
3. The first ten minutes: sample data, a list of first steps, and error messages that say what to do.
4. The API read once from start to end, then promised.
5. A security review by area, signed images, and separate storage keys for the app and the worker.
6. Speed and size measured, an upgrade from 0.6.0 tested, the documentation followed as a newcomer.

Then four weeks without features, and 1.0.0.

## Milestone 47: maps made by hand

A person makes most of the showcase maps in the style form, without the JSON editor:

1. Several drawings in one style, each with its own filter, zooms and place in the legend (D-229).
2. Labels: where they stand, capitals, a second line, and which label wins.
3. Lines that are dashed, blurred or offset, and the order features are drawn in.
4. Colours: class edges typed by hand, more categories, a smooth ramp, and a chart's own colours.
5. Two new kinds of drawing: raised buildings and a heat map.
6. Outside the style form: the colour behind the map, ids that can be seen and named, and a thumbnail of one's own.

## Then

Milestone 12 completes the version 1 scope in `01-overview.md`, and Milestone 13 documents its API. What remains is hardening and release work. `status.md` lists what is known to be missing or limited.

## After version 1

- Adding and deleting rows in registered user tables, if people ask for it.
- SLD import and export.
- Uploaded fonts together with vector basemaps (a glyph endpoint that falls back to the basemap provider).
- A Helm chart.

## Version 2 and beyond

A direction, not a commitment: nothing here is designed or scheduled, and each part needs its own decisions first. Version 1 publishes spatial data. The later versions walk back up the path the data came from, and one idea runs through them all: **provenance**. Every map should be able to answer "where did this come from, and is it still current?"

### Version 2: derive

New layers made from existing ones, by **recipes**. A recipe is a saved chain of tools with its parameters. The layer it makes remembers its recipe and sources, and is made again when a source changes, so the maps that use it stay current.

- **Built-in tools** on PostGIS (buffer, clip, dissolve, spatial join) and GDAL (slope, contours, zonal statistics).
- **Recipes** that publishers build from tools, save, run again and share.
- **Custom tools**, added by the operator or an admin: a container image and a manifest that describes its inputs and outputs in JSON Schema. The form, the validation and an OGC API Processes endpoint come from the manifest. Existing programs (PDAL, GRASS, WhiteboxTools, QGIS Processing) are wrapped, not rewritten.
- **Toolbox packs** for a field of work, such as hydrology, energy or forestry: recipes, tools, styles and documentation in one Git repository.

Start small: a few built-in tools, saved recipes and running again on change, tried on one real field of work, before custom tools. That first trial is **energy siting**: finding suitable places for solar, wind and grid projects from layers such as slope, land use, protected areas and distance to the grid.

To settle before any code:

- Custom tools get no database credentials. They receive files and return files, and the normal ingest loads the result, so the user's tables are never altered.
- Who may see a layer derived from data that has row rules. Without an answer, a recipe can leak rows its reader was never allowed to see.

### Version 3: collect

- **Connectors** that bring data in on a schedule or as it arrives: WFS, STAC, KoboToolbox and ODK, sensors (SensorThings, MQTT) and GNSS files.
- **Field collection**: forms, offline maps, photos, GPS tracks, and a review before the data goes live. It starts as an installable web app on top of feature editing and attachments, and works with QField for survey work. A native app only if the web app meets limits it cannot pass, such as GPS in the background or external GNSS receivers.

### Version 4: collaborate

The least certain part: ideas to explore.

- **Proposed changes**: branches, differences and reviews on a layer. A field team proposes edits, and a reviewer sees them on the map and accepts them.
- **Time**: a map as it was on a date, and what changed between two dates.
- **Federation**: instances that subscribe to each other's layers, so each organisation keeps its own data and they share one map.
- **Questions in plain language** that produce a recipe a person can read, correct and run again, not only an answer.
- **Drone photos to a map**: OpenDroneMap as a custom tool, producing an orthophoto and terrain.
- **Living reports**: text, maps and numbers that follow the data, each number traceable to its recipe and sources.
- **Classrooms**: a teacher shares a dataset and a recipe with a step missing, and students complete it.

## Far future, not planned

- Serving WMS and WMTS. Both need a server-side renderer, which would be an optional extra container. Until then, clients that need WMS can run GeoServer or QGIS Server on the same database.
