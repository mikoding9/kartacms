# Status

What kartaCMS does today, what is known to be missing or limited, and what is out of scope. Release `0.8.2`, December 2026. The API is not stable before 1.0.0.

The design and its reasons are in [`architecture/`](architecture/README.md) and the [decision log](decisions/decision-log.md); the plan is in the [roadmap](roadmap.md). This page is updated when a milestone ends.

In the evidence brackets, `server/` is `apps/karta-app/server/src/`, `web/` is `apps/karta-app/web/src/` and `worker/` is `apps/karta-worker/src/karta_worker/`. Line numbers are as of 0.1.0.

## Shipped

**Milestone 1: one thin slice through the system** (D-001 to D-057: the design agreed before any code, plus M1's own decisions)
- Monorepo, Compose stack with `dev` and `prod` profiles, database roles and the `karta` schema through migrations, email and password login with the first admin from the environment.
- Register an existing PostGIS table as a layer and serve live vector tiles through OGC API Tiles, with short-lived tile tokens and the in-memory catalog cache.
- The admin panel shows the layer over OpenFreeMap Liberty. The storage libraries (s3mini, obstore) were checked against RustFS.

**Milestone 2: uploads and the worker** (D-058 to D-061)
- Admins (publishers too since Milestone 28b) upload GeoPackage, GeoJSON, FlatGeobuf or zipped Shapefile straight to storage, single or multipart (CSV, KML and KMZ since Milestone 17).
- The worker loads the file into `karta_data` and registers a private live layer. Deleting the layer drops its table.
- Jobs are recorded by kartaCMS and run on Hatchet. Jobs and Files › Uploads show them, with retry and cancel.

**Milestone 3: styles, sprites and glyphs** (D-062 to D-066)
- Several MapLibre styles per layer, edited visually or as JSON with a live preview.
- Icon sets built into sprite sheets, three bundled Noto Sans fonts, and uploaded fonts built into glyphs.
- Styles, sprites and glyphs served on `/pub`; read-only styles on `/ogc` shaped like the OGC API Styles draft.

**Milestone 4: maps, basemaps and the map editor** (D-067 to D-070)
- Saved maps of several layers over a chosen basemap, with order, style, opacity, visibility and initial view.
- Each map is served as one MapLibre style at `/pub/maps/{slug}/style.json`.
- Basemaps can be added, checked and set as the default.

**Milestone 5: sharing, API keys and the public viewer** (D-071 to D-073)
- A map can be made public, shared with a map key, or shared with roles (since Milestone 22b; teams since 28a); it opens in the viewer page at `/m/{slug}`, which can be embedded.
- Personal and map API keys read tiles on `/ogc` and `/pub`, and can be exchanged for tile tokens.

**Milestone 6: cached mode** (D-074 to D-076)
- A layer's tiles can be cached in PostgreSQL and rebuilt after a maximum age.
- Old tiles are purged by the worker, on change and on a schedule. The panel shows cache size and can empty it.

**Milestone 7: published mode with PMTiles** (D-077 to D-081)
- A vector layer can be published as a PMTiles build, served by range read, with signed download URLs.
- Rebuild swaps a pointer; superseded builds are deleted after a grace period.

**Milestone 8: users, roles and permissions, with row rules** (D-082 to D-086)
- Admins invited users by link and gave roles read access to layers, whole or narrowed by a row rule compiled into the tile SQL. What a role held is held by a team since Milestone 28a.
- Non-admin users see what they may and make their own maps. Switching a layer with row rules to cached or published fails closed.

**Milestone 9: the data service and OGC API Features** (D-087 to D-090)
- Read-only features per layer on `/ogc` (Core, CRS, Queryables) and on `/api`, with paging, bbox, datetime and attribute filters, under the same access rules as tiles.
- The Data tab on Layer detail. The OGC Features conformance suite passes.

**Milestone 10: remote layers and the optional proxy** (D-091 to D-096)
- Register raster XYZ, WMS, vector tile, TileJSON and PMTiles sources as layers, style them and use them in maps.
- An optional proxy adds an encrypted secret and kartaCMS permissions, and refuses internal and private addresses.

**Milestone 11: exports** (D-097 to D-101)
- Export a layer to GeoPackage, GeoJSON, CSV, Shapefile, FlatGeobuf or KML, in a chosen coordinate system, narrowed by area, rows and attributes.
- A new `export` permission; files are made by the worker and fetched through signed URLs. Admins can download the original upload, and since Milestone 28b publishers their team's.

**Milestone 12: raster layers** (D-102 to D-107)
- Upload GeoTIFF, JPEG 2000, Erdas Imagine or ASCII grid rasters. The worker builds a Web Mercator COG and raster PMTiles.
- Imagery is served as OGC map tiles; data rasters are coloured in the browser (colour relief, hillshade) with a value readout. The COG can be downloaded.

**Milestone 13: API reference** (D-108 to D-110)
- `/api/openapi.json` and `/pub/openapi.json` are generated from the routes and checked against real responses; `/ogc/api` is hand-written.
- The `/docs/api` page in the panel (Scalar, nothing loaded from outside). One release version, `0.1.0`.

**Milestone 14: API consistency** (D-111)
- One set of error codes and response shapes on `/api` and `/pub`; every error has a stable code and a message.
- One Layer shape in every response.

**Milestone 15: access-control review fixes** (D-112, D-113)
- Switching a schedule (`cleanup`, `tile_cache_sweep`) to `off` also removes it on Hatchet's side and cancels its waiting runs.
- A map with an active map key is edited only by admins; an export is downloadable only under the access rule it was made with; callers under a row rule get no whole-table counts or extents; row-rule validation never throws; an unreadable layer looks missing when a map is saved.

**Brand** (D-114, D-139)
- The admin panel, the map viewer and the public catalogue use the Karta brand: the tiled k logo, favicon, earth colours with Moss as the primary through a shared Tailwind theme (scales `primary-*` and `neutral-*`), and self-hosted Inter and Plus Jakarta Sans. Logo files and guidelines are in [`brand/`](brand/README.md). Map drawing tools stay blue and the feature highlight orange.
- A dark theme (D-115, colours D-139): System, Light or Dark, chosen per browser on the Account page. The public viewer and catalogue stay light.
- A shorter sidebar (D-141): Users and Roles (Teams since Milestone 28a) are one People page, My exports and Uploads one Files page (each with tabs), Basemaps sits under Assets, Jobs is top level, and the theme is set on the Account page only.
- Results of actions are toasts; tables and the maps grid load as skeletons; a Klee-like mosaic decorates the main area (D-142).
- Lists are sortable, searchable, filterable and paged tables, the view kept in the URL; jobs, uploads, exports and layers page on the server, so every job is reachable (D-143).
- A dashboard home with a guided tour (driver.js), a command palette (Ctrl+K / ⌘K), page headers with breadcrumbs and a ⋯ menu, bulk actions in tables, an audit log for admins, and live job updates with a notification bell over server-sent events; Maps moved to `/maps` (D-145).
- A layer's Data tab shows the rows and the map side by side, linked both ways, with the selected feature's details under the map, rows that load as you scroll, filter chips and "Only rows in the map view" (D-153).
- The Maps page shows each map's picture, private maps included, with search, a "Show" filter, sorting, a grid or list view, bulk delete and a ⋯ menu per map (D-152).
- The public catalogue follows the theme, opens on the brand's painting with counts and keywords, shows a grid or a list, and a layer's page offers its links, QGIS steps and MapLibre code to copy (D-150).
- The sign-in, invitation and reset pages show a Klee-inspired painting beside the form, and link to the public catalogue when it is on (D-148).
- Icons are recolourable by default (built as signed distance fields), a choice per sprite set, with an icon colour in the visual style editor; the Icons page points to the Temaki icons and states the upload limit (D-149).
- Controls on Base UI (D-140): selects (searchable past 15 options), checkboxes, radios, switches, sliders, number fields with steppers, toggles, tooltips on icon buttons, confirmation dialogs and toasts, in the admin panel and the public catalogue. The map viewer keeps native controls.

**Milestone 16: replace a layer's data** (D-116 to D-118)
- Admins, and since Milestone 28b whoever manages the layer, replace an uploaded vector or raster layer's data with a new file; the layer keeps its styles, permissions, maps and URLs. Layer detail shows the files its data came from.
- A vector replace loads beside the old table and swaps in one transaction. A different geometry family is refused; row rules, the feature-id column or time attribute that no longer fit are refused unless the admin allows removing them (fail closed). Style columns that are gone are reported.
- A published layer is rebuilt automatically; the old table is dropped by cleanup after the grace period.

**Milestone 17: CSV and KML uploads** (D-119)
- CSV files with longitude and latitude (or x/y, easting/northing) columns, or a WKT column, become point (or other) layers. WGS84 by default; the uploader can choose another coordinate system, and projected-looking coordinates under the default are refused. Rows without coordinates are skipped and counted.
- KML and KMZ files from Google Earth or My Maps become one layer per folder, read with the network-free `KML` driver.

**Milestone 18: email** (D-120, D-121)
- With `KARTA_SMTP_URL` and `KARTA_MAIL_FROM` set, Karta emails invite and reset links; the admin still sees each link and whether the email went out. Without them, nothing changes.
- "Forgot password?" on the sign-in page, when email is on: the same answer for every address, and a link only for an active user.
- In-process rate limits on sign-in, the other auth endpoints and forgot password, keyed by the client address (`KARTA_TRUST_PROXY` behind a proxy); better-auth's own limiter is off.
- Mailpit in the Compose `dev` profile catches the dev server's mail.

**Milestone 19: public catalogue** (D-122 to D-124)
- `/explore` lists public maps and layers once an admin turns the catalogue on (Settings › Catalogue): search over titles, descriptions and keywords, map or layer filters, keyword chips, sort, and a page per layer with a preview, its metadata and links for developers. Off by default.
- Keywords on layers and maps, and a contact on layers. Thumbnails are captured in the browser when a map is saved, or from Layer detail, and served on `/pub/thumbnails/{id}` while the item is public; `cleanup` removes those nothing points at.
- The served pages carry titles, descriptions and link-preview tags; `robots.txt` and `sitemap.xml` follow the catalogue setting.

**Before 0.2.0: migrations folded** (D-138)
- Each object is created once, in its final form, in the migration that introduced it: 23 migrations instead of 32, building the same schema (checked once against the old chain). A 0.1.0 database is not upgraded.

**Milestone 23: deployment presets** (D-144)
- Compose is building blocks in `deploy/compose/` (postgres, storage, hatchet, worker, app, caddy, dev) combined into presets at the root: `compose.yaml` (one machine), `compose.dev.yaml`, `compose.full.yaml` (Karta against services elsewhere), `compose.utils.yaml`, `compose.hatchet.yaml` and `compose.worker.yaml`, chosen with `COMPOSE_FILE`. Profiles are gone.
- Every connection comes from the environment, defaulting to the bundled service; karta-app and the worker wait up to two minutes for their services at start. Caddy serves the storage site only for the bundled RustFS.
- `scripts/db-setup.sh` prepares a PostgreSQL someone else runs (the bundled image runs the same `setup.sql`); `scripts/storage-setup.sh` creates a bucket and its CORS rules on any S3. `.env` is what the containers see; the host's dev servers and tests also read `.env.dev`.
- CI checks every preset and runs the smoke test against a split stack: services in one Compose project, Karta in another, joined only by addresses.

**After Milestone 23: pulled images and the deploy bundle** (D-147)
- The presets moved to `deploy/` (with two more: `compose.storage.yaml` and `compose.app.yaml`). The blocks pull `karta-app` and `karta-worker` from GHCR at `KARTA_VERSION`; `deploy/compose.build.yaml` builds them from a checkout.
- Each release attaches `kartacms-deploy-X.Y.Z.tar.gz`: the presets, the files they mount, the operations scripts and an `.env.example` set to that version, so Karta runs with Docker alone. CI runs the smoke test, the backup round trip and the split stack from such a bundle.
- The bundled PostgreSQL is `imresamu/postgis` (Alpine, PostgreSQL 18.7, PostGIS 3.6.1); kartaCMS no longer publishes a PostGIS image.

**Milestone 22d: single sign-on with OpenID Connect** (D-137)
- With `KARTA_SSO_ISSUER`, `KARTA_SSO_CLIENT_ID` and `KARTA_SSO_CLIENT_SECRET`, the sign-in page offers "Sign in with <provider>" beside the password form. Authorization code with PKCE, the ID token verified against the provider's keys.
- Existing users are linked by an email the provider verified (or that the operator trusts). Accounts just in time are off by default; on, they get a default role that is never Admin.
- Optional groups-to-roles mapping, re-read at every sign-in through the provider; it never demotes the last active admin.
- An integration test signs in through a stand-in provider: linking, refusals, accounts just in time and role mapping.

**Milestone 22c: viewer search, measure and PNG** (D-134 to D-136)
- Whoever manages a layer marks its text attributes searchable (Features settings). The shared map viewer's search box finds features of a map's searchable layers, through the map and under the reader's access, row rules included, and opens the found feature's popup.
- With `KARTA_GEOCODER_URL` set (Nominatim, Photon or Pelias, answering GeoJSON), the same box finds places. karta-app calls the geocoder itself, through its outbound guard. Unset, the default, there is no place search.
- The viewer measures distances and areas, and saves the view as a PNG with the title and attribution; both in the browser.
- Search matches a substring in each searchable column with no index: on a large table the operator may add one (Karta never alters user tables). The search and place limits are per process, like the sign-in limits.

**Milestone 22b: share maps with roles** (D-133)
- A map could be shared with non-admin roles, now with teams (Milestone 28a). Members see it in their maps list and open it read-only, in the panel and in the viewer with their session. Through the map they read each layer as their permissions allow, row rules included; an admin's share also grants the layers the role had no permission on, after a confirmation, and leaves the map to admins. A non-admin owner shares only where every layer can be read already, and grants nothing.
- The prod smoke shared a map with the smoke role and read its private layer through it, and not without it.

**Milestone 22a: refresh a registered table's columns** (D-132)
- Refresh reads the table's columns, geometry type, SRID and extent again and reports what changed; a row rule, feature-id column or time attribute that uses a gone column is refused, or removed when the admin allows it (fail closed). A published layer's Rebuild refreshes first; a remote layer can't be refreshed.
- The permissions lists mark a row rule that no longer fits the table's live columns.

**Milestone 21: backup, restore and upgrade** (D-130, D-131)
- `scripts/backup.sh` dumps the `karta` database (or only kartaCMS's schemas) and copies the storage prefix and `.env`; `scripts/restore.sh` replaces the database, fills the storage prefix and starts a fresh Hatchet with a new token. [`docs/operations.md`](operations.md) describes backup, restore and upgrades.
- CI backs up, removes every volume and `.env`, restores, and checks that a published layer and a public map still serve.

**Milestone 20: feature editing** (D-125 to D-129)
- People with the `write` permission (admins always; a role per layer, limited by its row rule; since Milestone 28a an Editor or Publisher in a team that has it) edit the features of upload layers on the Data tab: attributes in a form, add and delete, and draw or reshape points, lines and polygons on the map.
- Each change is one checked SQL statement: the etag in `If-Match` refuses a stale edit, the row rule refuses new values outside it, and geometries must match the layer's type and be valid.
- A saved edit bumps the layer revision; a cached layer's old tiles become unreachable, and a published layer is rebuilt. Every edit is logged, and whoever manages the layer (admins only before Milestone 28b) sees the Edit history on Layer detail.

**Milestone 24: cleanup fixes** (D-155 to D-157)
- Jobs whose Hatchet run is lost fail with a message to retry them, and uploads left unfinished for a day are aborted, both by karta-app every 10 minutes.
- Admins (publishers too since Milestone 28b, their teams' files) delete uploaded files no layer uses, on Files › Uploads or together with the layer.
- The worker's cleanup removes the files of deleted icons, sprite sets and fonts, and replaced sprite sheets.

**Milestone 25: field settings and popups** (D-158, D-159)
- Whoever manages a layer gives its fields a label, a description, an order and a format, shows text as a link or an image, chooses what popups show and which field heads them, with a live preview, on Layer detail › Overview.
- Popups in the shared viewer and the panel use them, for clicks and search hits alike, in the reader's language and time zone. So do the Data tab, the feature panel and form, the attribute pickers, the catalogue's layer page and the OGC queryables.
- It changes presentation only: a field hidden from popups is still in tiles, the API and exports.

**Milestone 26: legend** (D-160, D-161)
- Layers show a legend read from the style that is drawn: single colours, categories, classes, gradients, colour relief and icons, with the field's label and number format. It is in the shared viewer's layer list, the map editor, the style editor and the catalogue's layer page.
- Download PNG draws the legend of the visible layers, unless the reader leaves it out.
- A style can hide its legend, or give it a title and row labels ("1" reads "Primary road").

**Milestone 27: filtering and sorting** (D-162 to D-164)
- OGC API Features takes CQL2 filters (`filter`, `filter-lang`, `filter-crs`) as text or JSON: comparisons, `AND`, `OR`, `NOT`, `IS NULL`, `LIKE`, `BETWEEN`, `IN` and `S_INTERSECTS`, always within the caller's row rule.
- The Data tab's filter chips have operators per type, "Match all" or "Match any", and the table, its count and its export use the same rule.
- Its columns can be sorted, when the column has an index or the table is not too large.

**Milestone 28a: fixed roles and teams** (D-165 to D-168)
- A person has one of four fixed roles, which says what they may do: Admin, Publisher, Editor or Viewer. Teams, made by admins, say with which layers and maps: permissions, row rules and map shares belong to them. A person can be in up to 20 teams, or none.
- Someone in several teams gets what any of them allows: the whole layer wins over a row rule, and row rules join with OR. Editing and exporting follow only the teams that grant them, so a row can be readable and not editable; the Data tab says so.
- People has the tabs Users and Teams. A team's page shows its members, layers and shared maps. Permissions, Share and "View as a team" work with teams.
- Single sign-on can set the role (`KARTA_SSO_ROLE_MAP`) and the teams (`KARTA_SSO_TEAM_MAP`).
- A 0.3.0 database is carried over: every role that was not an admin role becomes a team with the same permissions, map shares and people.
- An admin's share of a map grants named layers, so a team that loses its permission on a layer loses it on the shared map too, until an admin shares it again.

**Milestone 28b: publishing** (D-169 to D-171)
- Publishers upload into one of their teams, without an admin. The team reads, exports and edits the new layers, and its publishers manage them: details, fields, styles, thumbnail, data, serving mode, builds, files and edit history. Admins can give "Can manage" on any other layer, registered tables included.
- They delete layers made from an upload, unless someone else's map uses them, and their teams' unused files. They see, cancel and retry their own jobs and those of layers they manage.
- With a team's "Can make public" switch, off by default, its publishers make the layers it manages public, or private again, and their own maps of such layers.
- Only an admin removes a row rule, gives a team access to a layer, shares a map so that it opens layers, or makes a map key.
- The panel shows each person what they can do: Add layer is only the upload for publishers, and a layer names the teams that manage it.
- What every `/api` route needs is in one table, checked before the route runs and again when the layer is locked. A test calls every route as each kind of user.

**Milestone 29: API keys that write** (D-172, D-173)
- A personal key reads, or reads and writes, on `/api` with its user's rights: layers, styles, maps, features, uploads, exports and jobs. A write key must expire within a year.
- No key, an admin's included, manages people, teams, permissions, map shares, visibility, keys, the account or settings, or opens data through another change.
- The audit log names the key. `docs/automation.md` shows how to load and replace a layer's data with `curl`.

**Milestone 30: layer groups and map filters** (D-174, D-175)
- A map's layers can stand in titled groups that fold and switch as one, in the editor and in the shared viewer.
- A layer can have a filter on one map, so that the same layer serves several maps. It is for display: the other rows stay readable.
- Published point layers keep all their points at low zooms, as long as the tiles stay small enough.

**Milestone 31: scheduled refresh and webhooks** (D-176, D-177)
- An uploaded layer reloads from a web address on a schedule or on request; a registered table is refreshed on the same schedules. karta-app downloads through the outbound guard and runs the usual replace.
- Webhooks tell other systems of changed layers and maps and of failed jobs, signed and retried. [`webhooks.md`](webhooks.md)

**Milestone 32: fields, and layers that start empty** (D-178, D-179)
- Whoever manages an uploaded layer can add, rename and remove its fields. The worker does it in one job, with everything that names the field. A name that was freed can't be used again for 90 seconds, on every layer.
- A published layer is rebuilt afterwards; a rename waits until the layer is live or cached. A layer that reloads from an address refuses field changes.
- A layer can start empty, with a geometry type and fields.

**Milestone 33: form rules** (D-180)
- A field of an uploaded layer can be required, have a list of choices with labels, limits, a longest text and a default. The server checks a new feature against all of them, and a change only for the values that change.
- The feature form shows the same rules. The Data tab can show the rows that break one, with a count.
- Popups, tables and legends show a choice's label; exports and `/ogc` keep the stored value. People who can't edit the layer get those labels and no other rule.

**Milestone 34: restore a feature, undo while drawing** (D-181)
- Each edit in the history can be undone, for a changed, added or deleted feature. A restore is an ordinary edit: it needs `write`, follows row rules and stands in the history itself.
- A feature's own history is in its panel. `KARTA_EDIT_HISTORY_DAYS` says how long the history is kept.
- Undo and redo step through a shape's points before it is saved.

**Milestone 35: hardening** (D-182, D-183)
- Every page has a Content Security Policy: scripts only from Karta itself, and no page but the map viewer can be framed. Pictures, tiles and files may still come from any http(s) address.
- `GET /api/metrics` for Prometheus, once `KARTA_METRICS_TOKEN` is set. `docs/operations.md` has alerts to start from.
- More changes are tried again after a database deadlock.
- The edit history names the API key an edit was made with.

**Milestone 36: background work in Hatchet** (D-185)
- Schedules' downloads run in Hatchet, on replicas of karta-app with the role `background`. Webhook messages are sent and uploads cleaned up there too, on timers (D-191). `KARTA_SERVER_ROLE` takes a list; `all`, the default, still does everything.
- Replicas that answer requests hold no long work, so they can be stopped and scaled at any time. A background replica that is stopped hands its downloads to another. `deploy/compose.background.yaml` runs them apart.
- A download that broke, or whose connection failed, is tried again up to 3 times before it counts as a failure.
- Admins are warned in the panel, and Prometheus has a metric, when the background work stands still.

**Milestone 37: photos and PDFs on features, addresses and Markdown** (D-186 to D-190)
- The API adds, describes, orders, deletes and restores them on features of uploaded layers; the worker makes the versions that people see.
- In the panel they are added and changed under the feature form, and shown in the feature's panel. Popups show them on the panel's maps and in the map viewer, with a large view.
- Many can be added at once from a zip: Karta finds the field that matches the file names, shows which photo goes where before anything is added, and can take the whole import back for 30 days.
- They follow the layer's access, through maps too, or are only for signed-in people who read the layer.
- Replacing a layer's data removes them, and asks first. A layer has either attachments or a schedule that loads a file.
- A field can lead to an address made from its value, as a link or an image, and a text field can be shown as Markdown.

**Milestone 38: correcting data in registered tables** (D-192, D-193)
- An admin can unlock a registered table, once its owner has granted `UPDATE`. People with edit permission then change its existing features, and never add or delete any.
- The unlock shows which fields can change and why the others can't, the table's triggers, and who can edit straight away. It pauses when the table no longer fits, and locks again when the table was made again.
- What triggers make of a change is what people get and what is logged. A restore puts back only what Karta changed.

**Milestone 39: sign-in with GitHub and OAuth 2.0, and personal teams** (D-194, D-195)
- The one sign-in provider can be GitHub, or another that speaks plain OAuth 2.0, where it had to speak OpenID Connect. Settings are named `KARTA_SSO_*`.
- People are known by the provider's own id. Only verified email addresses link or make an account, and the provider's tokens are not kept.
- An account that sign-in makes can come with a team of its own (D-195), which admins see marked as personal.

**Milestone 40: a storage limit per person** (D-196)
- An operator can limit how much each person stores, with `KARTA_USER_STORAGE_MAX_BYTES`. It counts uploads, files that their schedules fetch, and the photos and PDFs they add. Admins have no limit.
- A file that doesn't fit is refused before it is sent. Two uploads at the same moment can't pass together.
- People see what they use where they add files, and admins see it for everyone in People.

**Milestone 40: deleting a person with their data** (D-197)
- An admin can delete a person together with the layers and files of their personal team and the maps they own. The dialog shows by name what goes and what stays, and nothing goes that was not shown.
- What another team manages too is never part of it. Maps of other people that lose layers are confirmed separately.
- A deletion that stops halfway leaves the account disabled, and goes on with the same request.

**Milestone 41: the UI pass** (D-198)
- A calmer panel: smaller corners, plain words, and the layer, file, font or icon set named wherever jobs are listed. The theme changes from the corner of every page.
- Layer detail has a shorter Overview and a Fields tab. The form of a selected feature is under the table and the map, over the whole width.
- Basemaps have pictures and a preview, icon sets are tabs with one search, and fonts show a sample of any text. Files › Uploads has Download, Delete and Abort in its rows.
- API keys show when they were last used, and the audit log is filtered by person and days.
- The shared map viewer opens folded on phones.

**Milestone 42: a catalogue that looks like its owner's** (D-199 to D-201)
- An admin gives `/explore` a name, a logo, a picture behind the heading and a colour, and sees the result beside the form before saving. Karta keeps text and buttons readable whatever the colour.
- Up to four featured maps or layers, an About text in Markdown, and links at the top and bottom.
- Descriptions of maps and layers are Markdown.

**Milestone 43: a map builder** (D-202 to D-208)
- A full-screen map editor with floating drawers, undo and redo. Unsaved changes are kept on the server, and a live preview in another tab follows them.
- Each map can have its own page: panels and blocks around the map, a look, own CSS, popup texts, saved views, an opening flight and limits.
- Each map can style its layers and recolour its basemap for itself, with a globe, sky, light and 3D terrain.
- People who sign up can make maps public, if the operator allows it. The catalogue lists what an admin lists, or everything public.

**Milestone 44: several instances beside each other** (D-209, D-210)
- `scripts/db-setup.sh --instance NAME` sets up one of several instances on one PostgreSQL server. None can connect to another's database.
- Settings for the size of the connection pool, the tasks a worker runs at once, and the memory of the containers.

**Milestone 45: numbers, charts and filters on a map's page** (D-211 to D-214)
- Three new blocks for a map's page. They follow what is in view, and count what the visitor may see.
- Six kinds of chart: bars, pie, ring, one bar in parts, histogram and line over time. A click on a part filters the map and the other numbers.
- Visitors filter by values, numbers, dates or a switch, over several layers at once, and can send the filtered map as a link.

**Milestone 46, under way: earlier versions of a map** (D-217)
- Each save of a map keeps a version. Whoever may edit the map can look at one, name it and restore it.
- They can also delete one for good, but not the map as it is now (D-228). A picture that only that version used is deleted a day later.
- A restore leaves sharing and the address as they are. It leaves out layers that are gone, or that it may not open, and says how many. It asks before it opens a private layer to others.

**Milestone 46, under way: sample data** (D-219)
- One click loads a file that comes with the image and makes a finished map of it: a legend, a number, a chart, a filter, popups and what to try.
- One click removes the map, the layers and the file. What another map uses stays, and the dialog says so before.

**Milestone 46, under way: the size of the visitor's page**
- `pnpm size` measures what a browser downloads to show a map, after gzip: the first load and what comes on demand.
- CI warns, and does not fail, when the first load is more than 5% over the committed baseline. Fonts, images, tiles and the map's style are not counted.

**Milestone 46, under way: the API before 1.0** (D-220)
- The last breaking changes to names, answers and error codes, in one table in the changelog.
- A layer's place in the database is shown only to those who manage it, and people's names only to those who see them elsewhere.

**Milestone 46, under way: accounts and sign-in after the security review** (D-223)
- Only the routes of better-auth that Karta uses are open, and a link is checked before the password.
- A changed password ends the other sessions and revokes the keys that write; the audit log shows it, and a password set through a link.
- Limits count an IPv6 /64 as one client, and slow down guessing one person's password from many.

## Known limitations and open items

Each item says what is missing and where to look. None is a known security hole; report one through [`SECURITY.md`](../SECURITY.md).

### Data and processing

- Photos from a zip find their features by name only, by one field for the whole zip; not by the place they were taken, and without captions. One import runs at a time in the whole instance; others wait. [D-190]
- The storage limit counts original files only. Tables, tiles, exports, the smaller versions of photos, and one thumbnail for each layer and map come on top: roughly, plan for 3 to 5 times the files, and more for zipped or compact ones. Files sent again after they were aborted or deleted are not in the number people see, until the clean-up removes them within about an hour and a half. With them someone can store up to 3 times the limit for that time, and is then refused new files. Several schedules of one person at once can each fill the room that is left until their last check; each is bounded by `KARTA_UPLOAD_MAX_BYTES`. A file whose person was deleted, and one of a schedule that nobody is left for, counts for nobody. A file in a team that someone has left still counts for them, though only the team or an admin can delete it. [D-196]
- A schedule keeps the present file and the one before, and both count for who set it. While a new one is fetched there must be room for a third. Someone near their limit can see a run fail although the file hasn't changed, when the server at the address sends no `ETag` or `Last-Modified`. [D-196]
- An upload or a photo that was broken off, and a photo that was refused, count until the clean-up removes them, about a day later. [D-196]
- A file whose sending began while its address worked, and that is held open for more than a day after that, could stay in storage with nothing that names it. Only a store that lets a request run that long makes this possible. [D-196]
- A scheduled reload takes the file as it is: edits made in Karta are lost when the file at the address changes. A file with several tables must be replaced by hand once, to choose the table. An address whose server gives neither a length nor chunks is refused, because a cut-off file would look complete. [D-176]
- A download that moves to another replica starts from the beginning: nothing goes on where it was cut. [D-185]
- Rules are not database constraints: a file, a scheduled reload and a restore can bring values that break them. Fields of other types (lists, JSON, times) can only be required. A choice's label is not shown for a whole number beyond ±(2^53 − 1) that arrives as a number. "Breaks a rule" reads the whole table, so on a very large one it can stop at the statement timeout, and an export doesn't follow it. [D-180]
- A map filter can't use a shape, nor compare numbers beyond ±(2^52 − 1). On whole-number columns that hold values below −2^52, "less than" and "more than" can pick wrong rows on the map. [D-175]
- A map filter with "contains" can miss text holding the Turkish "İ", which the database reads as "i" and the browser does not. In published layers it also misses rows whose number is NaN or infinite, because the build leaves such values out. [D-175]
- In a large published point layer, a low zoom's tiles hold only some of the points, and a map filter picks from those. Zoom in to see all that match. [D-175]
- A map's legend, "Fit to layers" and a start view worked out from the layers don't follow a map filter: they cover the whole layer. [D-175]
- For a view, kartaCMS checks that the chosen key column is unique at registration and at refresh only, and for at most 3 seconds: a large view is registered unchecked (`keyCheck: "not_checked"`), and values that start to repeat between refreshes are not noticed until the next one. A non-unique key gives wrong feature ids. [`server/registry/key-check.ts`]
- In a registered table, features can be changed, not added or deleted. Shapes with heights, with measures, of mixed types or without a coordinate system in the column's type stay as they are; their fields can change. A changed shape goes through WGS84 and back, so its other corners can move by a tiny amount. [D-192]
- Karta can't see what a trigger does in other tables, and a restore doesn't undo that. The database sees every change as made by `karta_app`: who it was is in Karta's history, which holds only Karta's changes, with copies of the old and new state of each changed row. [D-193]
- While another program holds rows of a registered table, saves of them each wait up to 2 seconds with a database connection, so many at once slow other requests of that replica. [D-193]
- A restore writes back what triggers had set, too. A table whose trigger checks a version number the program must count up refuses it, and says so. What a trigger changes in a column the layer doesn't know, such as a second geometry column, is neither logged nor put back. As for uploaded layers, the spacing and key order of `json`, a `jsonb` null and array bounds other than 1 don't survive a restore. [D-181, D-193]
- A view over an unlocked table shows old map tiles until its own refresh or maximum age. [D-126]
- Editing a published layer rebuilds the whole file, so many edits to a large published layer queue rebuilds one after another. An edit from before the data was replaced can't be restored, because its feature belongs to the old file. [D-126, D-128, D-181]
- A layer's extent comes from PostgreSQL statistics, so it is approximate and can go stale; it is only used to zoom to the layer.
- A re-ingest loads one table of the file; a file with several tables needs `sourceTable`, and the panel asks for the name as text, not from a list. What doesn't depend on the file's contents is refused before the file is sent (another replace or build running, photos that would be lost, a layer that isn't from an upload) and again when it has arrived; nothing looks into the file before the upload, so a replace refused for its contents fails its job, and the layer is untouched. So does a publisher's replace that would drop a row rule: it is refused in the job, not at once. [D-116, D-117, D-169]
- A CSV upload that is not UTF-8 and has no byte order mark is read as Windows-1252, and the job says so; there is no encoding option, so a file in another code page (Windows-1250, Shift JIS…) loads with wrong letters until it is saved as UTF-8. UTF-16 without a byte order mark is not recognised. The worker writes a UTF-8 copy of such a file to its temporary disk for the time of the load. Excel files (`.xlsx`) are not accepted: save them as CSV. [D-119]
- KML uploads keep only each placemark's name and description: `ExtendedData`, styles and altitudes are not read, and NetworkLinks are not followed. [D-119]
- In PMTiles builds only non-negative integer keys become feature ids, and ids above 2^53 lose precision. [`worker/tasks/vector_tile_build.py:28, 192`]
- KML exports: readers skip placemarks without geometry. Timestamps in exports are written as UTC text (GeoPackage gets text fields). [`worker/tasks/export.py:625`]
- One layer per export; a whole map in one file is not built. Remote layers cannot be exported. [D-097]
- Raster exports are the build's COG only: no clipping, reprojection or other formats. [D-105]
- Raster uploads refuse NetCDF, HDF and other subdatasets. [D-106]
- COG by URL (and raster import by URL) is deferred, because GDAL's `/vsicurl/` would bypass the outbound guard. [D-106]
- MapLibre's hillshade has no notion of nodata, so it draws a false cliff along nodata edges. [D-107]
- No scheduled rebuilds of published layers; a rebuild is started by hand.
- The tile cache has no global size limit, no eviction and no seeding of a zoom range. [D-075]
- Remote and raster layers have no cached mode. [D-074]
- A job cancelled and retried at once can briefly overlap with its old run, because the old run checks only that the job is running. If Hatchet was slow to confirm the first run, the retried job can instead stay queued until maintenance fails it, about 15 minutes later; retrying again works. [D-155]

### Serving and APIs

- Tile matrix set limits are advertised from the stored extent but only the zoom range is enforced; a tile outside the extent at a valid zoom answers 204, not 404. [`server/routes/ogc.ts:536-545`]
- The OGC API Tiles test suite has not been run against an imagery raster; the conformance fixture has no raster. [`scripts/ogc-conformance.sh`, `scripts/ogc-conformance-fixture.sql`]
- The OGC Features test suite (ETS 1.9) runs no datetime tests, because it reads `extent.temporal` in an old draft shape; datetime was checked by hand. Part 3 (Queryables) is not covered by the suite. [`scripts/ogc-conformance.sh:54-56`]
- The Features suite's `verifyBboxCrsParameter` fails for `bbox-crs` EPSG:4326: the suite sends that box longitude first, while kartaCMS follows the standard's latitude-first order. The conformance script allows exactly this failure. [`scripts/ogc-conformance.sh`; ets-ogcapi-features10 issue 249]
- CQL2 filters cover comparisons with a constant, `LIKE`, `BETWEEN`, `IN`, `IS NULL` and `S_INTERSECTS`: no functions (`CASEI` included), arithmetic, comparisons of two attributes, or temporal and array functions. There is no sorting on `/ogc`, because OGC's sorting part is a draft. [D-162, D-164]
- A filter travels in the URL, so a very long list or polygon meets the HTTP server's header limit (about 16 KB) before the filter's own limits. [D-162]
- A box or shape sent to a projected layer is cut to the area its coordinate system is made for plus 60 degrees (20 when that area is wider than 90 degrees), so data stored further outside it is missed. A row rule's area is not cut: keep it near the data. [`server/src/data`, D-162]
- `epsgUri` advertises every SRID as an EPSG code, so a layer in a custom SRID is announced wrongly. [`server/data/crs.ts:16-18`]
- Layers without a feature id page by offset (capped at 100,000), in the table's physical order, which is not guaranteed stable on large tables. [`server/data/query.ts:42-43`]
- A remote PMTiles file changed upstream is re-read only after an edit or within 10 minutes; there is no ETag check on range reads. [`server/remote/pmtiles-source.ts:39`]
- After the operator re-points an allowlisted host name, pooled proxy sockets may keep the old address for up to 30 s idle. [`server/net/safe-fetch.ts:558`]
- Unexpected errors (500) are Hono's plain text, not the JSON `{error, message}` body. [`server/errors.ts:22` rethrows]
- An unknown `/api` path answers 401 when signed out, because the session guard runs before the 404. Whoever is signed in gets 404 (D-220). [`server/routes/api.ts:88-98`, `server/app.ts:39-45`]
- An `api`-only replica's check of which layers a map may read can be up to one catalog TTL stale.
- A row rule that an admin adds to a layer doesn't close the public maps that open it: they still read the layer whole, for everyone, until they are made private or the layer is taken off. The panel names those maps before it stores the rule and offers to make them private in the same step; a script does that with `publicMaps: "makePrivate"`, and without it the maps stay public and the answer names them. A map key on a private map reads the layer whole too, as before. [D-071, D-170, D-225]
- When a publisher loses the right to make a layer on their public map public, the map stays public and still opens the layer. They can no longer change it, only make it private or delete it. [D-170]
- When a team makes its public layer private, a publisher's public map leaves the layer out, and its picture is hidden from others while the layer is on it. The map's layer count still counts it, and its owner must take it off before changing anything else. An admin's public map keeps showing the layer. [D-170]
- A tile token keeps the teams it was made with until it expires, about 5 minutes, so leaving a team reaches map tiles that late; the panel and `/api` follow at once. [D-166]
- An export can be downloaded while its owner may still export the whole layer, or by every row rule it was made with; losing or changing one of them blocks it, even if the new rule happens to allow the same rows. [D-113, D-166]
- Row rule values are constants; rules that refer to the user (such as "region = the user's region") need user attributes, which don't exist. [D-084]
- A key's access level can't be changed; make a new key. [D-172]
- Uploaded fonts cannot be used with a vector basemap, which brings its own glyphs. [D-028; roadmap "After version 1"]
- Published files are served through the tile route; styles don't read the PMTiles file directly. [D-079]
- Client SDKs are not part of version 1. [D-110]
- A deployment with no internet access serves layers without the default OpenFreeMap basemap.

### Admin panel

- A map has a globe or 3D terrain, not both. The parts of a basemap are told apart by the names of its layers, as in OpenMapTiles, Protomaps, Shortbread and Mapbox Streets; a part of another basemap may not change. Road signs keep their colours. Hiding a picture of the ground is all a colour can do to it. [D-205]
- Own CSS can hide a basemap's attribution, which most licences ask for; Karta doesn't stop it. It loads nothing but `data:` addresses and pictures of the page, and a browser without `@scope` shows the page without it (D-223). Panels stand in nine places and at the edges, not at free positions. Several people can't edit one draft together. [D-203, D-204, D-207]
- Numbers and charts are added up from the table at each new view, within 3 seconds by default: on layers of many millions of rows the larger charts are refused. Those of a published layer come from its table, which can be newer than the map. A whole number too large for a browser can't be chosen in a filter. There is no time slider yet, and no chart of two fields against each other. [D-211, D-212, D-213]
- Earlier versions of a map are deleted one at a time, not all at once. A picture that only a deleted version used can be read for about a day more by those who may edit the map and know its name. Someone else's unsaved changes may still hold what a deleted version held. Until a version goes, its pictures count in their sender's storage. There is no limit to versions with a name. [D-217, D-228]
- While another map uses a layer of the sample data, also a copy of its own map, that part stays and new sample data can't be loaded. Only what the sample came with is told from what the person changed by times and revisions, so a style that was changed and put back counts as changed. The map's texts are in English. [D-219]
- A renamed field isn't renamed in earlier versions of maps. A restored filter that names it shows nothing of its layer, and the panel says why; a style, a popup text or a chart that names it must be changed by hand. [D-178, D-217]
- The map builder was checked in Chrome only, in windows as narrow as a phone's. [D-202]
- A colour rule the legend cannot read shows as one neutral swatch, and pictures (raster images, remote WMS and raster layers) have no legend. A category that the style's own filter leaves out still has a row. A legend is the same on every map that uses the style. [D-160, D-161]
- Sorting an indexed column with few distinct values (true or false, say) still reads every row that shares the value: 0.1 to 0.2 s on a million rows, bounded by `statement_timeout`. Text in a filter chip is trimmed, and "is one of" cannot hold a value with a comma. [D-163, D-164]
- A row rule's description in words uses column names, not labels, and a field's description in a popup shows only on hover. [D-158]
- An address template has only the field's own value, and a whole number beyond ±(2^53 − 1) that arrives as a number gets no address. A map popup doesn't show a whole-number primary key, because tiles hold it as the feature id, so an address on that field shows only on the Data tab. [D-188]
- A Markdown text stays plain when it is over 20,000 characters, or holds more marks, lines or nested quotes than the parser takes without a pause (for example over 1,000 links, 300 pictures or 650 pieces of code). Bold text directly before a line to sign on, with no space between (`**Signed:**_______`), shows its asterisks. In a word of 2,000 characters or more, a bare address is not a link. [D-189; `web/fields/markdownNodes.ts`]
- The browser's Back and Forward buttons ask before unsaved changes are lost, as links do, when the step stays inside the panel. A step that loads another page (another site, the viewer, or an entry from before the address was typed) gets the browser's own question instead, and a step that changes only the query string or the fragment doesn't ask. [`web/ui/historyTraversal.ts`]
- Remote vector starting styles with several source layers are JSON-only in the style editor. [`web/styles/model.ts:554-568`]
- The remote layer Edit dialog takes WMS and vector source layer names as comma-separated text. [`web/layers/RemoteSections.tsx:229, 238`]
- A row rule's time on a column with a time zone is typed and shown in the browser's zone and stored as the moment (`…Z`); a rule stored without a zone, through the API or before 0.9.0, means UTC, and the builder shows it so. The rule's sentence in words shows the stored value, in UTC. [`web/permissions/ruleDraft.ts`]
- A person can be in at most 20 teams, only admins manage teams (there are no team leads), and the four roles are fixed: there are no custom roles. [D-165]
- A publisher cannot give another team access to a layer they manage; an admin does. They can share a map of it with teams that already read it. [D-169]
- An upload's team can't be changed afterwards. Files uploaded before 0.4.0, or by an admin without a team, are for admins only, even when a team manages the layer made from them. [D-169]
- "View as" shows what one team reads, not what a person in several teams reads. [D-084, D-166]
- A non-admin can't duplicate a map that shows a layer none of their teams reads (a public map with a private layer, or one an admin shared): the panel offers Duplicate and says why it was refused. [D-085]
- The export box map's drawing is not covered by tests (MapLibre in jsdom).
- "Last used" of an API key is up to 10 minutes behind, and counts from the upgrade to 0.6.0 on. The last uses before a replica is killed can be lost. [D-198]
- Maps draw Chinese, Japanese, Korean, and scripts from Devanagari to Khmer in the reader's own font, whatever font the label has. [D-198]
- The viewer's new look was checked in Chrome only, in windows as narrow as a phone's, and not yet on a phone, in Safari or in Firefox. [D-198]
- Files › Exports says in one line why a finished export has no Download (`downloadBlocked`). A deleted layer and one that is closed to the person read the same, on purpose (D-223). An expired export is not listed at all.

### Operations and deployment

- An install from before D-221 goes on using RustFS's root key for everything until its operator [moves it over](operations.md#move-an-existing-install-to-limited-keys). The policies for AWS were tested against RustFS only, and Cloudflare R2 can't limit a key to a prefix or to single actions. [D-221]
- Several instances can share a PostgreSQL server and a storage server: each needs its own Hatchet tenant, and its own bucket or its own prefix and keys (D-221), and nothing here creates, upgrades or backs up instances as a group. How many fit on a machine is not measured yet, and the defaults of the limits are not tuned. [D-209, D-210]
- Backup and restore script only the bundled PostgreSQL; a PostgreSQL someone else runs is backed up with their tools (D-144). [`scripts/backup-lib.sh`]
- The bundled PostgreSQL, Hatchet Lite and RustFS speak no TLS: reaching them from another machine is for a private network only (D-144).
- The secrets of remote layers, schedules and webhooks need `KARTA_SECRETS_KEY`. `scripts/fill-secrets.sh` makes it on a new installation; an installation from before 1.0 has it only if its operator set it, and answers 409 `secrets_key_missing` until then. With the example value on `localhost`, Karta starts as without a key. [`.env.example`, `server/config.ts`]
- Images and deploy bundles before 0.9.0 are not signed, and carry no SBOM. From 0.9.0 they are (D-222), but the SBOM doesn't name tippecanoe, spreet, build_pbf_glyphs or the libraries inside the panel's JavaScript. [`.github/workflows/release.yml`]
- Database passwords in `.env` take effect only when the Postgres volume is first created; changing one later needs `ALTER ROLE` as well as `.env` ([`docs/operations.md`](operations.md#restore)).
- Backups are scripted for the Compose deployment only: a database outside Compose is dumped by hand, the scripts do not upload, rotate or encrypt backups, and there is no point-in-time recovery. [`scripts/backup.sh`, D-130]
- The OGC conformance images are amd64-only; on arm64 they run under emulation. [`scripts/ogc-conformance.sh:62, 120`]
- Concurrent changes can each record a tile-cache purge or publish job (check-then-insert); the effect is one extra run.

- The catalogue lists public items only, has no machine-readable form (OGC API Records, DCAT, CSW) and offers no downloads. Its search is `ILIKE` without an index, fine for hundreds of items, not for many thousands. A thumbnail is missing when the basemap taints the canvas, and the catalogue shows a placeholder. [D-122, D-123]

### Security hardening

- Single sign-on (D-137, D-167, D-194): one provider; GitHub organisations and teams give no role or team; someone whose address is gone from the provider, or has letters beyond ASCII, cannot sign in; roles and teams from the provider are re-read only at sign-in; a team the map names must be made in Karta first, or it is skipped with a line in the log; signing out of Karta does not sign out of the provider; a user removed from the provider keeps an open Karta session until it ends, and their API keys (disable them in Karta to stop both at once). Users who also have a password can still use it.
- Rate limits (D-121) cover sign-in, the auth endpoints and forgot password only, and they are per replica: with several replicas a client gets each limit at each one. Everything else relies on what sits in front of kartaCMS. A person whose password someone guesses at from many places has 3 tries in 5 minutes meanwhile (D-223). Behind a proxy `KARTA_TRUST_PROXY` must be on, and it must be off when `karta-app` is exposed directly.
- Email is sent inline without a retry: when the mail server is down, the admin copies the link, and a forgot-password request is lost (the user asks again). Only invite and reset emails exist. [D-120]
- A tile token passed as `?token=` appears in access logs and caches; it lasts about 5 minutes, and `Authorization: Bearer` is better where the client allows it. [D-044]
- A key placed in a basemap URL is sent to every viewer's browser. [D-070]

### Project

- The CLA check is our own script (`scripts/cla/cla.mjs`, run by `.github/workflows/cla.yml`). No outside contributor has signed through it yet. It sets the commit status `CLA signed`, which is not one of `main`'s required checks yet. It does not look at `Co-authored-by` lines.
- The API is not stable before 1.0.0. [`README.md:5`; D-110]
- Changes are listed in [`CHANGELOG.md`](../CHANGELOG.md).
- The public website is in [`apps/site`](../apps/site/README.md) and is live at <https://kartacms.com>, on a Cloudflare Worker with static assets. It is deployed by hand, so a merge does not update it. Its documentation is written for 0.6.0, with screenshots; the map editor and the map viewer have none yet. The demo at demo.kartacms.com is open: visitors sign in with GitHub and work as publishers for about 3 days. [D-184]
- `main` is protected: the nine CI checks must pass and force pushes are refused. The maintainer can still push directly, and pull-request reviews aren't required while there is one maintainer. GitHub secret scanning with push protection is on, and gitleaks also scans every push and pull request, and the full history weekly. [`.github/workflows/secrets.yml`]

## Out of scope for version 1

- Listed in [`AGENTS.md`](../AGENTS.md), "Out of scope for version 1": adding or deleting rows in registered user tables, WMS and WMTS serving, server-rendered map images, grids other than Web Mercator, multi-tenancy, a Helm chart, SLD import and export. Sign-in with one provider is in: OpenID Connect, GitHub or plain OAuth 2.0 (D-137, D-194); more providers and a settings UI for them are not.
- The [roadmap](roadmap.md)'s "After version 1", "Version 2 and beyond" and "Far future, not planned" sections.
- Deferred in the decision log: client SDKs ([D-110](decisions/decision-log.md#d-110)).
