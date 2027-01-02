# Status

What kartaCMS does today, and what is known to be missing or limited, sorted by what happens to it: fixed before 1.0, done after 1.0, or staying as it is. Release `0.18.0`, January 2027. The API is not stable before 1.0.0.

The design and its reasons are in [`architecture/`](architecture/README.md) and the [decision log](decisions/decision-log.md). What each release changed is in the [changelog](../CHANGELOG.md), and what comes next in the [roadmap](roadmap.md). This page is updated when a milestone ends.

The limitations were checked against the code in December 2026, before 0.9.0 (Milestone 46). In the evidence brackets, `server/` is `apps/karta-app/server/src/`, `web/` is `apps/karta-app/web/src/` and `worker/` is `apps/karta-worker/src/karta_worker/`.

## What Karta does today

**Data in**
- Register an existing PostGIS table or view as a layer, without changing it. Refresh reads its columns again (D-132). A view whose key repeats is refused at registration.
- Upload GeoPackage, GeoJSON, FlatGeobuf, zipped Shapefile, CSV with coordinates or WKT, KML and KMZ, straight to storage, in parts (D-058, D-119). A CSV that is not UTF-8 is read as Windows-1252, and the job says so. A layer can also start empty (D-179).
- Upload rasters: GeoTIFF, JPEG 2000, Erdas Imagine, ASCII grid. The worker builds a Web Mercator COG and raster tiles (D-102 to D-107).
- Replace a layer's data with a new file; styles, permissions, maps and addresses stay (D-116). Reload it from a web address on a schedule, and refresh registered tables on the same schedules (D-176).
- Remote layers: raster XYZ, WMS, vector tiles, TileJSON and PMTiles, as they are or through a guarded proxy with an encrypted secret (D-091 to D-096).
- Make a layer from other layers with a recipe of up to 10 steps: filter, select by place, join, buffer, clip, erase, dissolve. Karta makes it again when a source changes. Its API is experimental (D-253, D-254).
- Start a recipe from a raster of values: work out the slope, draw areas or lines at certain values, and add numbers from a raster to areas (D-261). Save a recipe as a file and open it in another Karta (D-262).
- Custom tools: an operator can add calculations of their own as steps of a recipe. Karta has an example and a template for them. The first real one, `available-land`, is in [karta-energy](https://github.com/mikoding9/karta-energy) (D-260, D-268).
- Sample data: one click makes a finished map, one click removes it (D-219).

**Layers and their fields**
- Three ways to serve a vector layer: live tiles from PostGIS, tiles cached in PostgreSQL, or a published PMTiles file (D-074 to D-081). A large live layer says why its map is slow or empty, and offers to publish it.
- Fields have labels, descriptions, an order and a format; they can show as links, images or Markdown (D-158, D-188, D-189). Fields of uploaded layers can be added, renamed and removed (D-178), and can have form rules (D-180).
- Photos and PDFs on features of uploaded layers, one by one or many from a zip (D-186 to D-190).
- Exports to GeoPackage, GeoJSON, CSV, Shapefile, FlatGeobuf and KML, in a chosen coordinate system, narrowed by area, rows and attributes; rasters as COG (D-097 to D-101, D-105).

**Editing**
- People with write permission edit features of uploaded layers: attributes, add, delete, draw and reshape, with a check against stale edits (D-125 to D-129).
- An edit history, and a restore for each edit (D-181).
- In a registered table that an admin unlocked and whose owner granted `UPDATE`, existing features can be corrected (D-192, D-193).

**Styling and maps**
- Several MapLibre styles per layer, edited visually or as JSON, with icon sets, bundled and uploaded fonts, colour relief and hillshade (D-062 to D-066, D-107, D-149).
- The style form (Milestone 47): up to 8 drawings in one style, each with its own filter, zooms and place in the legend (D-229). Colours by category (50) or by class with typed edges, hand-picked or smooth colours (D-233); sizes from a field that grow with the zoom; dashed, soft and offset lines, and a draw order (D-232); labels with a place, a second line and an order of who wins (D-231); raised shapes and heat maps (D-234).
- Legends read from the style (D-160, D-161).
- Maps of several layers over a basemap, with groups and a display filter per layer (D-067, D-174, D-175). Everyone can duplicate a map they see.
- A full-screen map builder: a page around the map with panels, texts, pictures, a look, own CSS, saved views, a globe or 3D terrain (D-202 to D-208).
- Numbers, charts and filters on a map's page (D-211 to D-214). A chart takes the map's colours or its own (D-233).
- A map's picture is taken by the editor or chosen, also by a script with an API key (D-230, D-235).
- Earlier versions of a map can be looked at, named, restored and deleted (D-217, D-228).

**Sharing and delivery**
- A map is private, public, shared with teams, or shared with a map key. It opens in the viewer at `/m/{slug}`, which can be embedded (D-071 to D-073, D-133).
- The viewer searches features and, with a geocoder, places; it measures and saves a PNG (D-134 to D-136).
- OGC API Tiles and OGC API Features with CQL2 filters, TileJSON, MapLibre styles, sprites and glyphs (D-087 to D-090, D-162). The official OGC test suites run in CI.
- A public catalogue at `/explore`, off by default, with the owner's name, logo and colour (D-122 to D-124, D-199 to D-201).
- Webhooks tell other systems of changed layers and maps and of failed jobs ([`webhooks.md`](webhooks.md), D-177).

**People and access**
- Four fixed roles (Admin, Publisher, Editor, Viewer) and any number of teams. Teams hold layer permissions, row rules and map shares (D-165 to D-168).
- Row rules are compiled into the tile and data SQL, in live mode (D-043, D-084). Before a rule is stored, the panel names the public maps that show the layer whole and offers to make them private (D-225).
- Publishers upload into their teams and manage those layers without being admins (D-169 to D-171).
- Personal API keys read, or read and write, with their person's rights ([`automation.md`](automation.md), D-172, D-173). Map keys open one map.
- AI agents work with a personal API key over MCP at `/api/mcp`: they read layers, write styles, upload, make layers from other layers, and make and check private maps. They delete nothing, open nothing and change nothing that is public (D-245). Sign-in is with a key in a header only, so ChatGPT's app can't connect yet.
- Sign-in with email and password, and with one provider: OpenID Connect, GitHub or plain OAuth 2.0 (D-137, D-194). Invitations and reset links, by email when SMTP is set (D-120). The first admin's password can be temporary: they must choose their own at their first sign-in (D-259).
- A storage limit per person, and deleting a person with their data (D-196, D-197).
- A storage limit for the whole installation, admins included, and figures for what it stores: in `/api/metrics`, and on the dashboard for admins (D-263).
- An audit log for admins.

**The panel**
- A dashboard with first steps, a command palette, sortable and paged tables, live job updates, a dark theme, and controls on Base UI (D-140 to D-145, D-198). The list of maps comes in pages (D-226).
- Links, and the browser's Back and Forward buttons, ask before unsaved changes are lost.
- An API reference at `/docs/api`, generated from the routes (D-108 to D-110).

**Running it**
- Two images, `karta-app` and `karta-worker` (a third, for a custom tool, is optional), on PostgreSQL with PostGIS and an S3-compatible store. The job queue, Workhorse, is in the same PostgreSQL (D-279). Compose presets for one machine or for services elsewhere, and a deploy bundle with each release (D-144, D-147).
- `KARTA_SERVER_ROLE` splits tiles, API and background work over replicas (D-185).
- Backup, restore and upgrade scripts ([`operations.md`](operations.md), D-130, D-131). Metrics for Prometheus (D-183).
- Several instances can share one PostgreSQL server (D-209, D-210), and one can be removed from it (D-255). Each has its own job queue, in its own database (D-279).
- Images and deploy bundles are signed from 0.9.0, and the storage keys of the app, the worker and the backup can be separate (D-221, D-222).
- How much memory it needs is measured in [`benchmarks.md`](benchmarks.md), and how fast it is in [`speed.md`](speed.md). CI upgrades a 0.13.0 database, the oldest that can be upgraded (D-270), to the current version for every change.
- A new installation gets its `KARTA_SECRETS_KEY` from `scripts/fill-secrets.sh`.

## Known limitations and open items

Each item says what is missing and where to look. None is a known security hole; report one through [`SECURITY.md`](../SECURITY.md).

The three groups:

- **Fix before 1.0:** it hurts many people, makes a first-time user fail, or is a trap that loses work or opens data; and it is small.
- **After 1.0:** worth doing, and not needed to promise stability.
- **Stays so:** by design, with the reason.

### Fix before 1.0

Nothing is on this list now.

The viewer was opened by hand on real phones with the release candidate of 0.9.0. That found two things, both fixed in 0.9.0: a tap opened the hover label under the popup, and the opened sheet made the map smaller. The journeys go on running in Chromium, Firefox and WebKit at phone sizes, emulated (D-216).

Twelve more were on this list in December 2026 and are done in 0.9.0: the Back button, the secrets key of a new installation, a row rule and public maps, the large live layer, a CSV that is not UTF-8, Duplicate for everyone, the reason an export has no Download, the check before a replace is sent, a row rule's time zone, a view's key, deleting a version of a map, and errors under `/ogc`. What each of them left open is in the two groups below.

### After 1.0

**Data and processing**
- Excel files (`.xlsx`) are not accepted: save them as CSV. [D-119]
- A CSV upload has no encoding option. One that is not UTF-8 and has no byte order mark is read as Windows-1252, so a file in another code page (Windows-1250, Shift JIS…) loads with wrong letters until it is saved as UTF-8. UTF-16 without a byte order mark is not recognised. [D-119; `worker/tasks/vector_ingest.py`]
- KML uploads keep only each placemark's name, description and shape: `ExtendedData`, styles and altitudes are not read, and NetworkLinks are not followed. [D-119]
- A file with several tables needs the table's name when it replaces a layer's data, and the panel asks for it as text, not from a list. What doesn't depend on the file's contents is refused before the file is sent. Nothing looks into the file before the upload, so a replace refused for its contents fails its job, and the layer is untouched. So does a publisher's replace that would drop a row rule. [D-116, D-117, D-169]
- A recipe shows no preview of its result: only the fields and the kind of shape, before it runs. [D-253]
- A recipe can't end in a raster, so the slope can't be a layer of its own, and a custom tool can't give one back. [D-260, D-261]
- When a raster has no unit for its heights, slope takes them for metres. When areas are too small to hold the centre of a cell, they get no number. Both are in the job's result, and the panel doesn't show them. [D-261]
- An optional list setting of a custom tool that has a default can't be made empty in the panel: left empty, it takes the default. [D-260; `web/recipes/ToolForm.tsx`]
- "Made from" shows the version of a custom tool that made the data, and doesn't say when a newer one is installed. A new version doesn't make the layer again. [D-260]
- One layer per export; a whole map in one file is not built. [D-097]
- Raster exports are the build's COG only: no clipping, reprojection or other formats. [D-105]
- Raster uploads refuse NetCDF, HDF and other subdatasets. [D-106]
- A new raster layer can't be made from a web address, and a COG is not served from where it lies, because GDAL's `/vsicurl/` would bypass the outbound guard. An uploaded raster can be reloaded from an address by a schedule. [D-106, D-176]
- The tile cache has no global size limit, no eviction and no seeding of a zoom range. It empties by age and revision. [D-075]
- An export doesn't follow the Data tab's "Breaks a rule". [D-180]
- A map filter can't use a shape. [D-175]
- A map's legend, "Fit to layers" and a start view worked out from the layers don't follow a map filter: they cover the whole layer. [D-175]
- A view over an unlocked table shows old map tiles until its own refresh or maximum age. [D-126]
- An upload's team can't be changed afterwards. [D-169]
- A view's key is checked for at most 3 seconds, at registration and at refresh only: a large view is registered unchecked (`keyCheck: "not_checked"`), and values that start to repeat between refreshes are not noticed until the next one. [`server/registry/key-check.ts`]

**Serving and APIs**
- CQL2 filters cover comparisons with a constant, `LIKE`, `BETWEEN`, `IN`, `IS NULL` and `S_INTERSECTS`: no functions (`CASEI` included), arithmetic, comparisons of two attributes, or temporal and array functions. There is no sorting on `/ogc`, because OGC's sorting part is a draft. [D-162, D-164]
- Row rule values are constants; rules that refer to the user (such as "region = the user's region") need user attributes, which don't exist. [D-084]
- Uploaded fonts cannot be used with a vector basemap, which brings its own glyphs. Every basemap that comes with Karta is one. [D-028; roadmap "After version 1"]
- `epsgUri` advertises every SRID as an EPSG code, so a layer in a custom SRID is announced wrongly. [`server/data/crs.ts`]
- A remote PMTiles file changed upstream is re-read only after an edit or within 10 minutes; there is no ETag check on range reads. [`server/remote/pmtiles-source.ts`]
- The OGC API Tiles test suite has not been run against an imagery raster; the conformance fixture has no raster. [`scripts/ogc-conformance.sh`, `scripts/ogc-conformance-fixture.sql`]
- Client SDKs are not part of version 1. [D-110]
- The first map on a slow phone: first paint in 3.8 s and data in 6.5 s, against goals of 1.8 s and 4 s. Two thirds of what is downloaded is MapLibre. [[`speed.md`](speed.md#first-map-on-a-slow-phone)]

**Admin panel and viewer**
- There is no time slider, and no chart of two fields against each other. [D-211, D-212]
- Several people can't edit one draft of a map together. [D-207]
- Pictures (raster images, remote WMS and raster layers) have no legend, and a colour rule the legend cannot read shows as one neutral swatch. A category that the style's own filter leaves out still has a row. [D-160, D-161]
- A row rule's description in words uses column names, not labels, and shows a time as it is stored, in UTC, where the builder shows it in the browser's zone. A field's description in a popup shows only on hover. [D-158; `web/permissions/ruleDraft.ts`]
- The dashboard asks twice for `/api/stats` and for the failed jobs. [`web/dashboard`]
- Remote vector starting styles with several source layers are JSON-only in the style editor. [`web/styles/model.ts`]
- The style form can't choose an icon by a field, or write a number in a label with separators. A style with colours or sizes by a field can't be read back from edited JSON. [D-229, D-231, D-233]
- The legend shows neither what the height of raised shapes means nor a line's blur and offset. The downloaded picture names 20 rows of a legend at most. [D-232, D-234]
- On a layer's Data tab, an offset line's selection is marked at its own place, not where it is drawn. [D-232]
- The remote layer Edit dialog takes WMS and vector source layer names as comma-separated text. The Add dialog has a list for WMS. [`web/layers/RemoteSections.tsx`]
- "View as" shows what one team reads, not what a person in several teams reads. [D-084, D-166]
- The map builder's journeys run in three browsers; building a map at a phone's width is not among them. [D-216; `apps/karta-app/browser-tests`]
- The export box map's drawing is not covered by tests, and no browser journey makes an export. [`web/exports/BoxMap.tsx`]
- The catalogue lists public items only, has no machine-readable form (OGC API Records, DCAT, CSW) and offers no downloads. Its search is `ILIKE` without an index, fine for hundreds of items, not for many thousands. [D-122, D-123]

**Operations and deployment**
- Backup and restore script only the bundled PostgreSQL; a PostgreSQL someone else runs is backed up with their tools, and the script says so and stops. The scripts do not upload, rotate or encrypt backups, and there is no point-in-time recovery. [D-130, D-144; `scripts/backup-lib.sh`]
- Nothing looks for objects under `uploads/` that have no record. A crash between two steps of an upload or a delete can leave one, and it stays until someone removes it in the bucket. The other prefixes are swept by the worker's clean-up. [D-258; `worker/tasks/cleanup.py`]
- Rate limits are per replica: with several replicas a client gets each limit at each one. [D-121; `server/net/rate-limit.ts`]
- Email is sent inline without a retry: when the mail server is down, the admin copies the link, and a forgot-password request is lost (the user asks again). Only invite and reset emails exist. [D-120]
- Several instances can share a PostgreSQL server and a storage server: nothing here creates, upgrades or backs up instances as a group. One instance's database and logins are removed with `scripts/db-setup.sh --remove-instance`; its files in storage are removed by hand. No figure for how many fit on a machine is published here, and the defaults of the limits are not tuned. [D-209, D-210, D-255]
- The job queue has no page of its own: the panel shows the jobs, and the queue is read with SQL ([`operations.md`](operations.md#look-into-the-job-queue)). [D-279]
- The memory figures in [`benchmarks.md`](benchmarks.md) and the figures in [`speed.md`](speed.md) are from versions with Hatchet, and have not been measured again without it. The smallest Amazon RDS has not been tried again either. [D-279]
- The SBOM doesn't name tippecanoe, spreet, build_pbf_glyphs or the libraries inside the panel's JavaScript. Images and deploy bundles before 0.9.0 are not signed. [D-222; `.github/workflows/release.yml`]
- A download for a schedule that moves to another replica starts from the beginning. [D-185]

### Stays so

By design. The reason is at the end of each item.

**Data and processing**
- In a registered table, features can be changed, not added or deleted. Shapes with heights, with measures, of mixed types or without a coordinate system in the column's type stay as they are; their fields can change. A changed shape goes through WGS84 and back, so its other corners can move by a tiny amount. *The table belongs to its owner (rule 1, D-192).*
- Karta can't see what a trigger does in other tables, and a restore doesn't undo that. The database sees every change as made by `karta_app`: who it was is in Karta's history. *Karta logs only its own changes (D-193).*
- A restore writes back what triggers had set, too. A table whose trigger checks a version number the program must count up refuses it, and says so. What a trigger changes in a column the layer doesn't know is neither logged nor put back. The spacing and key order of `json`, a `jsonb` null and array bounds other than 1 don't survive a restore. *The history keeps rows as JSON (D-181, D-193).*
- While another program holds rows of a registered table, saves of them each wait up to 2 seconds with a database connection. *Karta never waits long on someone else's lock (D-193).*
- A scheduled reload takes the file as it is: edits made in Karta are lost when the file at the address changes, and the panel warns of it. A file with several tables must be replaced by hand once, to choose the table. An address whose server gives neither a length nor chunks is refused. *The file is the source; a cut-off file would look complete (D-176).*
- Replacing or reloading a layer's data removes its photos and PDFs, after asking. A layer has either attachments or a schedule that loads a file. *They belong to features of the old table (D-186).*
- A layer made from others keeps every row when a source gets a row rule later. The admin is told before saving, with the names of the layers. The recipes that read the source stop, and the layers stay as they are until someone deletes them or changes who may see them. *Karta doesn't empty a layer that maps may show (D-253).*
- A layer with a row rule for any team can't be the source of a recipe, for admins either. *The copy has no rule, and would show the rows to others (D-253).*
- A field that is renamed or removed in a source stops the recipe that names it: the run fails with the step, and after ten failures in a row Karta tries no more. The layer keeps its data. *Guessing which field was meant could give wrong numbers (D-253).*
- A made layer follows changes made in Karta. A change that another program makes in a registered table is seen after the source was refreshed, by hand or on its schedule. *Karta puts no triggers in the user's tables (rule 1, D-253).*
- A made layer's features can't be edited, and its fields can't be changed, until its recipe is taken off. *The next run would overwrite them (D-253).*
- Areas made from a raster have stepped edges, which follow its cells. Lines are smooth. *Smooth areas take minutes on a raster of 2,000 by 2,000 cells (D-261).*
- A raster of classes, such as land cover, has no slope, contours or averages in a recipe, and one that is wider or higher than 20 degrees has no slope. *Classes are no measurements, and directions are stretched too much over such a width (D-261).*
- Karta can't tell whether the numbers of a custom tool are right. It checks only the form of the result. *The operator chooses what to trust (D-260).*
- Photos from a zip find their features by name only, by one field for the whole zip; not by the place they were taken, and without captions. One import runs at a time in the whole instance. *Kept simple, and bounded in memory (D-190).*
- Form rules are not database constraints: a file, a scheduled reload and a restore can bring values that break them. Fields of other types (lists, JSON, times) can only be required. "Breaks a rule" reads the whole table, so on a very large one it can stop at the statement timeout. *Rules guide the form; they never change the table (D-180).*
- Editing a published layer rebuilds the whole file; one build runs and at most one more waits. An edit from before the data was replaced can't be restored. *A PMTiles file is written whole (D-126, D-128, D-181).*
- In a large published point layer, a low zoom's tiles hold only some of the points, and a map filter picks from those. Zoom in to see all that match. *Tiles must stay small (D-175).*
- In PMTiles builds only non-negative integer keys become feature ids, and ids above 2^53 lose precision. *The vector tile format's limit.* [`worker/tasks/vector_tile_build.py`]
- Whole numbers beyond what a browser holds exactly: a map filter can't compare beyond ±(2^52 − 1), and on columns with values below −2^52 "less than" and "more than" can pick wrong rows; a choice's label, an address template and a page filter don't work beyond ±(2^53 − 1). *JavaScript's numbers (D-175, D-180, D-188, D-213).*
- A map filter with "contains" can miss text holding the Turkish "İ". In published layers it also misses rows whose number is NaN or infinite. *The browser and the database fold case differently; the build leaves such values out (D-175).*
- The extent of a layer whose table is over 64 MB comes from PostgreSQL statistics, so it is approximate and can go stale. Any layer's is measured when it is loaded, replaced or refreshed, and only grows with edits in between. *It is only used to zoom to the layer, and an exact one reads the whole table (D-237).*
- Remote and raster layers have no cached mode, and remote layers cannot be exported. *Their data is not in PostgreSQL (D-074, D-097).*
- KML exports: readers skip placemarks without geometry. Timestamps in exports are written as UTC text. *What the formats hold.* [`worker/tasks/export.py`]
- MapLibre's hillshade has no notion of nodata, so it draws a false cliff along nodata edges. *MapLibre's (D-107).*
- The storage limits count what people send: uploads, files their schedules fetch, photos, PDFs and pictures on maps' pages. The tables of layers made from others count too (D-253). Other tables, tiles, exports, the smaller versions of photos and thumbnails come on top: roughly, plan for 3 to 5 times the files. That holds for the limit per person and for the limit of the whole installation, which counts the same files of everyone, admins too. *Only what a person chooses is counted (D-196, D-263).*
- The limit of a whole installation is not a limit on the disk, and it can be passed. Files sent again after they were aborted or deleted can take up to 3 times the limit in the bucket, with what is used, for about an hour and a half. Layers made from other layers for several people at the same moment can each take the room that was left when they began, so the limit is passed by at most that much for each run beyond the first. An upload under way is refused at its end when the room has gone meanwhile, and waits until some is made. *One lock for everyone guards uploads, and a made layer's size is known only at its end (D-263).*
- The figure for object storage in the metrics and on the dashboard is an estimate from kartaCMS's records. A file without a record, the parts of an upload that was never completed, files that came late, thumbnails, sprites and fonts are not in it. *The bucket is never listed (rule 6, D-263).*
- A file that no layer uses is kept for ever, and counts against its person's limit, until someone deletes it: the file of a layer deleted without it, and a file whose load failed. The file before the present one after a replace is kept on purpose while its layer is there, and is not one of them. `KARTA_UNUSED_UPLOAD_DAYS` deletes them after so many days, and is off by default. Files › Uploads lists them. *An upgrade must not delete what people stored, so the operator turns it on (D-258).*
- Around the limit: files sent again after they were aborted or deleted are not in the number people see until the clean-up removes them, within about an hour and a half, and with them someone can store up to 3 times the limit for that time. A schedule keeps the present file and the one before, and needs room for a third while it fetches; near the limit a run can fail although the file hasn't changed, when the server sends no `ETag` or `Last-Modified`. A broken-off upload or refused photo counts for about a day. A file whose person was deleted counts for nobody, and a file in a team that someone has left still counts for them. *The limit is checked without locking storage (D-196).*
- A person with a storage limit can pass it once, by at most one made layer. *A run may take the room that was left when it began, whatever is sent meanwhile (D-253).*
- A file held open for more than a day after its sending began could stay in storage with nothing that names it. *Only a store that lets a request run that long makes it possible (D-196).*
- Live tiles are queries: with the default of 10 database connections, about 150 a second on a fast laptop, whatever the load. *Cached and published modes are the answer, and `KARTA_DB_POOL_MAX` the setting.* [[`speed.md`](speed.md#tiles-under-load)]
- A large live layer seen whole is slow, and from about a million features its low-zoom tiles are stopped after 15 seconds and the map stays empty there. From 32 MB of table the panel says so and offers Publish; nothing changes without a click. *A live tile is read from the table each time.* [[`speed.md`](speed.md#an-upload-of-1-gb); `KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS`]
- After a dump and restore of the database, an unlocked registered table is locked again, and an admin unlocks it again. *The unlock is for one table (`pg_class.oid`); one made again under its name is another (D-192).* [`server/registry/table-check.ts`]

**Serving and APIs**
- Row rules apply in live mode only. *A cached tile is shared, and a signed URL grants the whole file (rule 12, D-043).*
- A tile token keeps the teams it was made with until it expires, about 5 minutes, so leaving a team reaches map tiles that late; the panel and `/api` follow at once. An `api`-only replica's check of which layers a map may read can be up to one catalog TTL stale. *No database round trip per tile (rule 2, D-044, D-166).*
- A tile token passed as `?token=` appears in access logs and caches; it lasts about 5 minutes, and `Authorization: Bearer` is better where the client allows it. *Map libraries can't always send headers (D-044).*
- A key placed in a basemap URL is sent to every viewer's browser. *The browser fetches the basemap itself (D-070).*
- A row rule that an admin adds to a layer doesn't close the public maps that open it by itself. The panel names them before it stores the rule and offers to make them private in the same step; a script does that with `publicMaps: "makePrivate"`, and without it the maps stay public and the answer names them. A map key on a private map reads the layer whole too. *Karta never makes a map private by itself (D-071, D-170, D-225).*
- When a publisher loses the right to make a layer on their public map public, the map stays public and still opens the layer. They can no longer change it, only make it private or delete it. [D-170] *A team's change never silently breaks someone's public map.*
- When a team makes its public layer private, a publisher's public map leaves the layer out. The map's layer count still counts it, and its owner must take it off before changing anything else. An admin's public map keeps showing the layer. *A map opens only what its owner may open (D-170).*
- An export can be downloaded while its owner may still export the whole layer, or by every row rule it was made with; losing or changing one of them blocks it. *It fails closed (D-113, D-166).*
- A non-admin can't duplicate a map that shows a layer none of their teams reads (a public map with a private layer, or one an admin shared); the panel says why. *A copy never opens more than its owner reads (D-085).*
- Files › Exports says why a finished export has no Download, and a deleted layer and one that is closed to the person read the same. An expired export is not listed at all. *Nobody learns whether a layer still exists (D-223).*
- A key's access level can't be changed; make a new key. *A key that reads never quietly becomes one that writes (D-172).*
- A tile outside the layer's extent at a valid zoom answers 204, not 404. *The stored extent can be stale, and a 404 would hide real tiles.* [`server/routes/ogc.ts`]
- An unknown `/api` path answers 401 when signed out; whoever is signed in gets 404. *Nobody signed out learns which paths exist (D-220).*
- Layers without a feature id page by offset (capped at 100,000), in the table's physical order. *Set a feature id for stable paging.* [`server/data/query.ts`]
- A filter travels in the URL, so a very long list or polygon meets the HTTP server's header limit (about 16 KB). *OGC API Features reads with GET (D-162).*
- A box or shape sent to a projected layer is cut to the area its coordinate system is made for plus 60 degrees (20 when that area is wider than 90 degrees). A row rule's area is not cut: keep it near the data. *Outside it the projection's numbers mean nothing (D-162).*
- The OGC Features test suite (ETS 1.9) runs no datetime tests and has none for Queryables; datetime was checked by hand. Its `verifyBboxCrsParameter` fails for `bbox-crs` EPSG:4326, because the suite sends that box longitude first while kartaCMS follows the standard's latitude-first order; the conformance script allows exactly this failure. *The suite's defects.* [`scripts/ogc-conformance.sh`; ets-ogcapi-features10 issue 249]
- Published files are served through the tile route; styles don't read the PMTiles file directly. *Permissions are checked on every tile (D-079).*
- After the operator re-points an allowlisted host name, pooled proxy sockets may keep the old address for up to 30 s idle. *Connections are reused.* [`server/net/safe-fetch.ts`]
- A deployment with no internet access serves layers without the default OpenFreeMap basemap: the data shows on an empty background until the operator adds a basemap of their own. *Karta bundles no basemap.*
- Concurrent changes can each record a tile-cache purge or publish job; the effect is one extra run. *Harmless, and cheaper than a lock.*

**Admin panel and viewer**
- A person can be in at most 20 teams, only admins manage teams (there are no team leads), and the four roles are fixed: there are no custom roles. *Few fixed roles are easier to reason about (D-165).*
- A publisher cannot give another team access to a layer they manage; an admin does. They can share a map of it with teams that already read it. *Only admins open data to others (D-169).*
- Files uploaded before 0.4.0, or by an admin without a team, are for admins only, even when a team manages the layer made from them. [D-169]
- A map has a globe or 3D terrain, not both. The parts of a basemap are told apart by the names of its layers, as in OpenMapTiles, Protomaps, Shortbread and Mapbox Streets; a part of another basemap may not change. Road signs keep their colours. *MapLibre's limits, and basemaps have no common schema (D-205).*
- Own CSS can hide a basemap's attribution, which most licences ask for; Karta doesn't stop it. It loads nothing but `data:` addresses and pictures of the page, and a browser without `@scope` shows the page without it. Panels stand in nine places and at the edges, not at free positions. *The author answers for their CSS; the rest keeps pages safe and readable (D-203, D-204, D-223).*
- Numbers and charts are added up from the table at each new view, within 3 seconds by default: on layers of many millions of rows the larger charts are refused. Those of a published layer come from its table, which can be newer than the map. *They count what the visitor may see, now (D-211).*
- The browser's Back and Forward buttons ask before unsaved changes are lost when the step stays inside the panel. A step that loads another page (another site, the viewer, or an entry from before the address was typed) gets the browser's own question, and a step that changes only the query string or the fragment doesn't ask. *The browser allows no own dialog there.* [`web/ui/historyTraversal.ts`]
- A row rule's time on a column with a time zone is typed and shown in the browser's zone and stored as the moment (`…Z`); a rule stored without a zone, through the API or before 0.9.0, means UTC, and the builder shows it so. *A stored rule keeps its meaning.* [`web/permissions/ruleDraft.ts`]
- Earlier versions of a map are deleted one at a time. A picture that only a deleted version used can be read for about a day more by those who may edit the map and know its name, and someone else's unsaved changes may still hold what a deleted version held. *Files go after a grace period, as everywhere (D-228).*
- There is no limit to versions of a map with a name, and a version's pictures count in their sender's storage. A renamed field isn't renamed in earlier versions: a restored filter that names it shows nothing of its layer, and the panel says why; a style, a popup text or a chart that names it must be changed by hand. *A version is what was saved, unchanged (D-178, D-217).*
- While another map uses a layer of the sample data, that part stays and new sample data can't be loaded. A style that was changed and put back counts as changed. The sample map's texts are in English. [D-219]
- A legend is the same on every map that uses the style. *It is read from the style (D-160).*
- A heat map answers no click or pointer on a map, and it is empty when the field of its weight is gone. *MapLibre has no single feature there (D-234).*
- Raised shapes cover flat drawings, while labels and drawings above them are painted at the height of the ground. On 3D terrain, long ones stand in steps. *MapLibre's (D-234).*
- Lines offset by more than about 8 px can be cut where two tiles meet, and dashes grow and start again at each whole zoom. The form says both. *Tiles hold little beyond their edge, and MapLibre fixes dashes at whole zooms (D-232).*
- A label doesn't follow a line's offset, and doesn't move when another drawing's circle is made larger. *Each drawing knows only itself (D-231, D-232).*
- Sorting an indexed column with few distinct values still reads every row that shares the value: 0.1 to 0.2 s on a million rows. Text in a filter chip is trimmed, and "is one of" cannot hold a value with a comma. [D-163, D-164]
- A map popup doesn't show a whole-number primary key, because tiles hold it as the feature id, so an address on that field shows only on the Data tab. An address template has only the field's own value. [D-188]
- A Markdown text stays plain when it is over 20,000 characters, or holds more marks, lines or nested quotes than the parser takes without a pause. Bold text directly before a line to sign on (`**Signed:**_______`) shows its asterisks. In a word of 2,000 characters or more, a bare address is not a link. *The parser must never hang a page (D-189).*
- "Last used" of an API key is up to 10 minutes behind, and the last uses before a replica is killed can be lost. *No write per request (D-198).*
- Maps draw Chinese, Japanese, Korean, and scripts from Devanagari to Khmer in the reader's own font, whatever font the label has. *Glyphs for them would be very large (D-198).*
- A thumbnail is missing when the basemap taints the canvas, and the catalogue shows a placeholder. A map can be given a picture of one's own instead (D-230). *The browser refuses to read such a picture (D-123).*

**Operations, deployment and sign-in**
- The job queue depends on Workhorse, a young library: its first release was in September 2026, and most of it is the work of one person. *It does what Karta needs without a service of its own. One module in each of the two parts knows it, and the version is pinned (D-279).*
- The job queue shares PostgreSQL with maps and layers, and can't be moved to another server alone. *That is what lets a job and its record be written together (D-279).*
- `KARTA_WORKER_DATABASE_URL` and `KARTA_LISTEN_DATABASE_URL` must reach PostgreSQL directly, not through a pooler in transaction mode. Otherwise jobs start up to half a minute late. *A notification needs a connection that stays (D-279).*
- When only the network between a worker and PostgreSQL is gone for more than a minute, two workers may do the same job for a while. One result is kept. *Nobody can tell a dead worker from one that can't be reached (D-246, D-279).*
- For a failure that must not be tried again, Karta calls a function of Workhorse in a way that its documentation doesn't promise. Each new version is checked for it. *There is no public way yet; one is [asked for](https://github.com/stablemates/workhorse/issues/1587) (D-279).*
- An upgrade from 0.18.0 or older needs everything stopped, and jobs that were not finished are marked as failed. *The old queue's jobs are not carried over (D-279).* [`operations.md`](operations.md#from-hatchet-to-the-queue-in-postgresql)
- The bundled PostgreSQL and RustFS speak no TLS: reaching them from another machine is for a private network only. [D-144]
- An installation from before 0.9.0 has a `KARTA_SECRETS_KEY` only if its operator set it, and answers 409 `secrets_key_missing` for remote layers with a secret, schedules with a header and webhooks until then. *Karta never writes `.env` of a running installation.* [`.env.example`, `server/config.ts`]
- Database passwords in `.env` take effect only when the Postgres volume is first created; changing one later needs `ALTER ROLE` as well as `.env` ([`operations.md`](operations.md#replace-a-secret)). *PostgreSQL's way.*
- An install from before D-221 goes on using RustFS's root key for everything until its operator [moves it over](operations.md#move-an-existing-install-to-limited-keys). Cloudflare R2 can't limit a key to a prefix or to single actions. *Karta never changes keys by itself (D-221).*
- A custom tool can fill the disk of its machine: Docker sets no limit on its volume. *The operator chooses which tools to run (D-260).*
- A worker started without `KARTA_TOOLS` beside one that has it empties the list of tools, and stops the recipes it runs that need one. *Each worker writes down what it knows; give all of them the same setting (D-260).*
- A custom tool must be able to reach the worker, because it fetches its files there. Behind a firewall or an address translation between the two it can't, and there is no setting for it. *They belong in one network (D-266).*
- Custom tools need Docker 28, and don't run beside the development worker with the Compose file that comes with Karta. *Before it, a closed network still reached the machine itself (D-260).*
- Each of several instances needs its own bucket, or its own prefix and keys. [D-209, D-221]
- Over HTTPS the sign-in cookies are bound to the exact host, so a site under the same parent domain cannot replace a session. It can still fill the browser's cookie jar and sign people out, unless the parent domain is on the Public Suffix List. *No cookie name stops that.* [D-257, [`operations.md`](operations.md#several-installations-under-one-parent-domain)]
- A temporary first password is known to whoever set Karta up until the admin signs in and chooses their own, and its value stays in `.env` until it is removed. Only the first admin can be given one. *An account made without a password needs email (D-259).* [`operations.md`](operations.md#replace-a-secret)
- Limits exist where guessing or load is cheap: sign-in, the other auth endpoints, wrong passwords for one person, bad API keys, invitations, forgotten passwords, and on `/pub` the viewer's search, place search, attachment lists and a map's numbers. Tiles, `/ogc` and the rest of `/api` rely on what sits in front of kartaCMS. Behind a proxy `KARTA_TRUST_PROXY` must be on, and it must be off when `karta-app` is exposed directly. [D-121, D-223]
- Single sign-on: one provider; GitHub organisations and teams give no role or team; someone whose address is gone from the provider, or has letters beyond ASCII, cannot sign in; roles and teams from the provider are re-read only at sign-in; a team the map names must be made in Karta first, or it is skipped with a line in the log; signing out of Karta does not sign out of the provider; a user removed from the provider keeps an open Karta session until it ends, and their API keys (disable them in Karta to stop both at once). Users who also have a password can still use it. *One provider is version 1's scope (D-137, D-167, D-194).*
- The OGC conformance images are amd64-only; on arm64 they run under emulation. *They are OGC's.* [`scripts/ogc-conformance.sh`]

## Project

- The API is not stable before 1.0.0. The last breaking changes before it are in one table in the [changelog](../CHANGELOG.md) (D-220). [D-110]
- The CLA check is our own script (`scripts/cla/cla.mjs`, run by `.github/workflows/cla.yml`). No outside contributor has signed through it yet. It sets the commit status `CLA signed`, which is not one of `main`'s required checks yet. It does not look at `Co-authored-by` lines.
- `main` is protected: ten CI checks must pass and force pushes are refused. The browser tests, the website's build and the API's promise check run and are not required. The maintainer can still push directly, and pull-request reviews aren't required while there is one maintainer. GitHub secret scanning with push protection is on, and gitleaks also scans every push and pull request, and the full history weekly. [`.github/workflows/secrets.yml`]
- The public website is in [`apps/site`](../apps/site/README.md) and is live at <https://kartacms.com>, on a Cloudflare Worker with static assets. It is deployed by hand, so a merge does not update it. The demo at demo.kartacms.com is open: visitors sign in with GitHub and work as publishers for about 3 days. [D-184]

## Out of scope for version 1

- Listed in [`AGENTS.md`](../AGENTS.md), "Out of scope for version 1": adding or deleting rows in registered user tables, WMS and WMTS serving, server-rendered map images, grids other than Web Mercator, multi-tenancy, a Helm chart, SLD import and export. Sign-in with one provider is in: OpenID Connect, GitHub or plain OAuth 2.0 (D-137, D-194); more providers and a settings UI for them are not.
- The [roadmap](roadmap.md)'s "After version 1", "Version 2 and beyond" and "Far future, not planned" sections.
- Deferred in the decision log: client SDKs ([D-110](decisions/decision-log.md#d-110)).
