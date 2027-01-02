# Decision log

Each entry is a decision made during design, with its reason. Add new entries at the end; when one is reversed, mark it superseded and link the entry that replaces it, do not delete it.

Status of every entry: **accepted**, December 2026, unless the entry says it is superseded.

## Product and licence

<a id="d-001"></a>
**D-001. kartaCMS is an open-source geospatial CMS; version 1 is about publishing spatial data.**
Reason: a narrow first version that does one job well. Editing and analysis come later.

<a id="d-002"></a>
**D-002. The server is AGPL-3.0. Client SDKs and JSON Schemas are MIT.**
Reason: AGPL keeps the project open source while requiring anyone who hosts a modified version to publish their changes, which protects a future hosted service. Geospatial users are used to copyleft. MIT on SDKs and schemas means integrating never raises a licence question.

<a id="d-003"></a>
**D-003. Outside contributors sign a CLA (licence grant), through a bot on their first pull request. The core will stay under an OSI-approved licence.**
Reason: a CLA keeps open the option of selling a commercial licence to organisations that cannot use AGPL, and it is close to impossible to add later. The public commitment answers the trust concern a CLA raises.
*See also [D-057](#d-057): who holds the copyright and receives the CLA grant.*

## System shape

<a id="d-004"></a>
**D-004. Two deployables in one monorepo: `karta-app` (Hono backend that also serves the React + Vite admin SPA) and `karta-worker` (Python).**
Reason: the fewest moving parts that still keep heavy geospatial processing out of the request path.

<a id="d-005"></a>
**D-005. PostgreSQL + PostGIS is a hard dependency.**

<a id="d-006"></a>
**D-006. The S3 protocol is a hard dependency; RustFS is the default store.**
Reason: RustFS is Apache-2.0 and reached general availability in September 2026. kartaCMS depends only on a small S3 feature set (range GET, multipart upload, pre-signed URLs, CORS, ETags), so the default stays cheap to change. Test against more than one store.
*See also [D-056](#d-056): the S3 client libraries.*

<a id="d-007"></a>
**D-007. Hatchet is a hard dependency, with Hatchet Lite as the default. There is no orchestrator abstraction.**
Reason: it suits a TypeScript API handing jobs to Python workers and can run on Postgres alone. An abstraction layer brought no real benefit. Temporal was rejected as too heavy a model for this kind of job.
*Superseded by [D-279](#d-279): Workhorse, a library on Karta's own PostgreSQL, is the job queue. There is still no orchestrator abstraction.*

<a id="d-008"></a>
**D-008. kartaCMS keeps its own `jobs` table as the record of what happened; Hatchet runs the work.**
Reason: the admin panel needs job history tied to layers, users and permissions, and Hatchet's own run history is retention-limited.
*Partly superseded by [D-279](#d-279): Workhorse hands out the work. The `jobs` table stays the record.*

<a id="d-009"></a>
**D-009. The tile path is built into `karta-app`, not delegated to a separate tile server.**
Reason: injecting per-role and per-row permissions into the tile query is the CMS's real value. Benchmark against Martin as a baseline.

<a id="d-010"></a>
**D-010. Routes: `/api` for the CMS API, `/ogc` for standards endpoints, SPA fallback mounted last. A role flag (`all`, `api`, `tiles`; default `all`) allows tiles-only replicas later.**
*Partly superseded by [D-053](#d-053): there are three prefixes, `/api`, `/ogc` and `/pub`, and D-053 defines what each role-flag value serves.*

<a id="d-011"></a>
**D-011. Job payloads are defined once as JSON Schema; TypeScript and Python types are generated from it.**
Reason: it is the one place the two languages meet, and hand-written copies drift.

## Data and serving

<a id="d-012"></a>
**D-012. Introspection from day one. kartaCMS registers existing PostGIS tables and never alters them; its own data lives in the `karta` schema.**
Reason: teams that already have data in PostGIS are the strongest draw. A registered table needs a primary key and a geometry column with a known SRID; views are read-only.
*See also [D-048](#d-048): datasets loaded from uploads live in a separate `karta_data` schema.*

<a id="d-013"></a>
**D-013. Three layer modes, chosen per layer: live (`ST_AsMVT`), cached, and published (PMTiles or COG). A new layer starts in live mode.**
Reason: most datasets are edited for a while and then go quiet. Live needs no build, so a new layer is visible at once.

<a id="d-014"></a>
**D-014. The tile cache is an unlogged PostgreSQL table keyed by layer revision. A write bumps the revision in the same transaction.**
Reason: no extra cache service. Stale tiles become unreachable immediately, so purging is only about reclaiming space.
*See also [D-042](#d-042): edits made outside kartaCMS, the refresh action, and the maximum age of cached tiles.*
*Partly superseded by [D-051](#d-051): kartaCMS does not write to user tables in version 1. The revision is bumped by a re-ingest, a layer configuration change that alters tile contents, or the refresh action.*

<a id="d-015"></a>
**D-015. Tile-cache purge is a worker task with two triggers: `karta-app` after a write, and a Hatchet schedule as a sweep. Cleanup of old builds and expired exports runs on the same schedule and finds files by query.**
*Partly superseded by [D-051](#d-051): the purge follows a revision bump, not a write. See [D-052](#d-052) for the grace period before superseded builds are deleted.*

<a id="d-016"></a>
**D-016. Published builds get a storage key that is never reused; publishing swaps a pointer in Postgres.**
Reason: no dependence on bucket versioning, and safe caching.

<a id="d-017"></a>
**D-017. Rasters are COG, read directly by the browser through a MapLibre COG protocol. The worker writes a Web Mercator COG and keeps the original upload. Raster PMTiles are optional.**
Reason: no server-side raster tiling is needed.
*Partly superseded by [D-102](#d-102): browsers read display tiles made from the COG, served through the tile routes, not the COG through a COG protocol. The Web Mercator COG and the kept original stand.*

<a id="d-018"></a>
**D-018. Private PMTiles and COG are read through short-lived S3 pre-signed URLs, reached through a redirect endpoint: the style holds a stable `karta-app` address that checks permission and redirects to a fresh signed URL. A layer with row-level rules cannot be published as PMTiles.**
Reason: signed URLs keep the app out of the data path. A signed URL grants the whole file, so row rules can only apply to the live modes. The redirect means a long-lived style never contains an expired URL, and it works in third-party clients, which cannot refresh a URL themselves. Test early that the PMTiles and COG protocols keep their `Range` header across the redirect.
*Partly superseded by [D-043](#d-043): the last sentence of the decision, and "the live modes" in the reason, no longer hold. Row rules apply in live mode only, and a layer with row rules can be published: the switch removes its rules. The rest of D-018 stands.*

<a id="d-019"></a>
**D-019. Projections: any coordinate system in; Web Mercator tiles out; features in WGS84 by default with others on request; exports in a system the user picks.**

<a id="d-020"></a>
**D-020. Auth is in-house from the start: sessions for admins, stateless tokens or signed URLs on the tile path. OAuth/OIDC comes later.**
Reason: tile requests must be verifiable without a database lookup.
*Superseded by [D-045](#d-045) (auth with better-auth) and [D-044](#d-044) (what "without a database lookup" means on the tile path).*

## Worker

<a id="d-021"></a>
**D-021. The worker image is based on the GDAL image, with tippecanoe, spreet and build_pbf_glyphs added.**
Reason: per-format Python libraries wrap GDAL anyway and conflict with each other; a CMS cannot choose its input formats. Tippecanoe generalises vector tiles better at low zooms.

<a id="d-022"></a>
**D-022. Eight worker tasks in version 1: vector ingest, vector tile build, raster processing, export, tile-cache purge, cleanup, sprite build, glyph build.**
*Partly superseded by [D-049](#d-049): dropping a `karta_data` table is a ninth task.*

## Styling, maps and sharing

<a id="d-023"></a>
**D-023. The MapLibre style specification is the native styling format, stored as JSONB and edited in the admin panel. SLD import and export come later.**
Reason: it is what vector tile clients consume. The OGC styling standards that would replace SLD are still drafts.

<a id="d-024"></a>
**D-024. Sprites are built with spreet from SVG icons uploaded in the admin panel, and stored in object storage.**

<a id="d-025"></a>
**D-025. Glyphs are self-hosted: a default set of open fonts ships with `karta-app`, and a worker task builds glyphs from uploaded fonts.**
Reason: a fresh install renders labels with no third-party key.
*Reason partly superseded by [D-046](#d-046): labels need no third-party key only for maps with a raster basemap or none. A vector basemap brings its provider's glyphs. The decision itself stands.*

<a id="d-026"></a>
**D-026. A map is a first-class entity with an owner, and is the unit of sharing. Permission follows the map: sharing a map grants read access to its layers, for requests made through that map only.**
Reason: owners manage permissions in one place.

<a id="d-027"></a>
**D-027. A style belongs to a layer; each layer has a default; `map_layers` picks which style a map uses. A new layer gets a starting style automatically.**
Reason: follows GeoServer and GeoNode. The default serves the layer preview and single-layer clients; two maps can reuse one style.

<a id="d-028"></a>
**D-028. Basemaps have their own table. A vector basemap is a remote style used as the base of the map's style document, so its fonts are used; a raster basemap is a tile URL at the bottom. Uploaded fonts cannot be combined with a vector basemap yet.**
Reason: this matches how people already use free basemaps. A MapLibre style has one glyph address, so fonts follow the basemap.

<a id="d-029"></a>
**D-029. Remote layers are described in `remote_sources`. Version 1 accepts raster XYZ tiles, WMS, vector tiles by URL or TileJSON, and PMTiles or COG by URL.**

<a id="d-030"></a>
**D-030. Proxying remote layers through `karta-app` is off by default and switched on per layer. The proxy can rewrite headers, the URL path or the query string, fills in an encrypted secret, applies kartaCMS permissions, and refuses internal addresses. Only admins can create or edit a proxied remote layer.**
Reason: it hides keys, removes cross-origin problems and puts remote layers under kartaCMS permissions, at the cost of bandwidth and a server-side request forgery risk that must be guarded.

<a id="d-031"></a>
**D-031. The layer preview draws the layer over the default basemap; it needs a basemap but not a saved map. A default basemap must always exist.**

<a id="d-032"></a>
**D-032. Version 1 includes a public viewer page for shared maps. Maps is the home screen of the admin panel. One role per user.**

*Partly superseded by [D-165](#d-165): the one role per user is one of four fixed roles, and what they work with comes from teams.*

## Scope

<a id="d-033"></a>
**D-033. Out of version 1: geometry editing in the browser, serving WMS and WMTS, server-rendered map images, tiles in grids other than Web Mercator.**
Reason: all of the WMS and WMTS work hinges on a server-side renderer, which is a large addition. Clients that need WMS can run GeoServer or QGIS Server on the same database. A renderer is far-future work and is not planned.

<a id="d-034"></a>
**D-034. Single-tenant: one install per organisation and database. A hosted service starts as one install per customer.**
Reason: kartaCMS registers tables the user already owns, so a tenant is naturally a database, not a column.

## Deployment

<a id="d-035"></a>
**D-035. Version 1 ships one Compose file with profiles, and no Helm chart. Production uses Caddy for TLS with two hostnames, one for the app and one for storage.**
Reason: early adopters will find their own way onto other platforms; a Helm chart is a maintenance commitment.

<a id="d-036"></a>
**D-036. Local development uses plain HTTP. By default Compose runs the dependencies and the worker, and the `karta-app` dev servers run on the host with Vite's dev proxy. An app profile adds the `karta-app` container and Caddy for a production-like check.**
Reason: running a stale `karta-app` container beside the dev server puts two versions of the app on one database.
*Superseded by [D-040](#d-040): there is no app profile. The production-like check is the `prod` profile with a localhost env file. Plain HTTP and the dev servers on the host still hold.*

## Tooling

<a id="d-037"></a>
**D-037. The monorepo uses pnpm workspaces for TypeScript and uv for Python.**
Reason: both are fast and need little configuration; a heavier monorepo tool is not needed yet.

<a id="d-038"></a>
**D-038. Graphify is used from day one to give coding agents a knowledge graph of the repository.**
Reason: an agent that can query how files, schemas and documents connect spends less effort searching. The design documents are part of the graph's input.

## Decisions from the Milestone 1 plan review

<a id="d-039"></a>
**D-039. Drizzle is used for all database access from TypeScript, and drizzle-kit for migrations.**
- All kartaCMS tables are declared in the `karta` schema.
- Tile SQL stays hand-written and runs through Drizzle's raw SQL.
- What drizzle-kit cannot generate (the unlogged `tile_cache` table, roles and grants, extensions) goes in hand-written SQL migration files in the same migration sequence.
- The migration run holds a PostgreSQL advisory lock, so several replicas can start at once.

Reason: one TypeScript declaration of the schema gives typed queries and generated migrations, and better-auth's Drizzle adapter ([D-045](#d-045)) keeps its tables in the same schema and migration sequence. Tile SQL is performance-critical and PostGIS-specific, so it is written by hand.

<a id="d-040"></a>
**D-040. One Compose file with two profiles, `dev` and `prod`. Supersedes [D-036](#d-036).**
- No profile (always start): PostgreSQL + PostGIS, RustFS and Hatchet Lite. Their ports are published on a bind address taken from an env variable, `127.0.0.1` by default.
- `dev`: `karta-worker-dev`, built from the worker's dev target with the source mounted and auto-reload. The `karta-app` dev servers run on the host with Vite's proxy.
- `prod`: `karta-app` and `karta-worker` from built images, and Caddy. Only Caddy publishes 80 and 443 publicly.
- `karta-worker-dev` and `karta-worker` share their common configuration (a YAML anchor or `extends`), so they cannot drift.
- The production-like local check is the `prod` profile with a localhost env file. Caddy serves `http://app.localhost` and `http://storage.localhost` over plain HTTP, and the two public-URL settings point at those. There is no third mode.
- Never start both profiles together.

Reason: Compose profiles can only add services; they cannot remove ports or mounts. Localhost-only ports are harmless in production on one machine, so each dependency needs only one definition. The pre-release check runs the built images, which are what gets released. Two workers with different code must never pull from the same queue.
*Superseded by [D-144](#d-144): Compose building blocks and presets instead of profiles. Each part still has one definition, the dev servers still run on the host, and the dev worker still never runs beside another worker on the same Hatchet.*

<a id="d-041"></a>
**D-041. The admin SPA uses React, Tailwind CSS, Base UI, react-icons, Zustand, SWR, wouter and MapLibre GL JS.**
"Base UI" is the unstyled component library at base-ui.com, styled with Tailwind. It is not the npm package `baseui`, which is Uber's Base Web. Check the current package name in the Base UI docs before installing.
Reason: small libraries that each do one job. Base UI provides accessible components without imposing a look, and Tailwind supplies the look. Zustand, SWR and wouter cover client state, server data and routing without a framework. MapLibre GL JS is the client the style format targets ([D-023](#d-023)).

<a id="d-042"></a>
**D-042. Edits made outside kartaCMS reach clients within a bounded time. Extends [D-014](#d-014).**
- Live mode: the ETag is a hash of the tile bytes, not the layer revision.
- A "refresh" action bumps a layer's revision. It is a button in the layer detail and an API endpoint, so a user's own load script can call it after changing data.
- Cached mode: each cached layer has a maximum age. A cached tile older than that is rebuilt on its next request.
- A change to layer configuration that alters tile contents bumps the revision, as a write does.
- No triggers on user tables: rule 1 stands.

Reason: kartaCMS registers tables that people keep editing with their own tools, and it cannot see those writes without altering the tables. A revision-based ETag or a cache that never expires would hide such edits indefinitely.
*Partly superseded by [D-051](#d-051): "as a write does" no longer applies, because the data service is read-only in version 1.*

<a id="d-043"></a>
**D-043. Row-level rules apply in live mode only. Partly supersedes [D-018](#d-018).**
- Cached and published layers support layer-level permission only. The tile cache key stays layer + revision + z/y/x.
- A layer with row rules can be switched to cached or published, and the switch removes its row rules:
  - Only admins can make the switch.
  - The admin panel lists the rules that will be removed and asks for confirmation.
  - The API refuses the switch unless the request says explicitly that the rules may be dropped.
- A row rule cannot be added to a layer while it is cached or published; the admin panel says why.
- Switching back to live does not restore the removed rules.

Reason: a cached tile is shared by every caller, and a signed URL grants the whole file, so neither can respect row rules. Removing the rules widens who can see which rows, so it has to be an explicit choice.
*Partly superseded by [D-055](#d-055): removing a row rule takes the role's access to the layer away. It does not widen the role to the whole layer.*

<a id="d-044"></a>
**D-044. The tile path makes no extra database round trip for auth or catalog data. Refines [D-020](#d-020).**
1. Token verification is cryptographic only: signature and expiry, no lookup.
2. Catalog data (layer configuration and mode, role permissions and row filters, map membership, visibility) comes from an in-memory cache. It is invalidated by LISTEN/NOTIFY on catalog changes, with a short TTL (about 60 s) as a safety net for missed notifications. LISTEN needs its own direct connection; it does not work through a transaction-mode pooler.
3. The layer revision does not come from the cache where correctness depends on it. Live and cached modes already query PostgreSQL for the tile, so the revision is resolved in that same statement (a join to `karta.layers`).
4. Tile tokens are short-lived signed tokens (about 5 minutes) carrying subject, role, scope (a map id or layer ids) and expiry. An exchange endpoint under `/api` turns an admin session or an API key into a tile token; that is where the database lookup happens. First-party clients (the admin SPA, the shared map viewer) refresh the token before it expires.
5. API keys are also accepted directly on the tile path, for third-party clients such as QGIS that cannot do the exchange. They are resolved through an in-memory cache of key hash → grants with a short TTL (about 60 s), invalidated by NOTIFY on revoke.
6. Admin sessions never go on the tile path. The SPA always uses an exchanged tile token.
7. Revocation is bounded, not instant. A revoked key or changed permission takes effect within the token lifetime at worst (about 5 minutes), and usually within seconds through NOTIFY. The admin panel states this where keys are revoked.
8. Public maps and layers need no token; visibility comes from the catalog cache.
9. Map-scoped access: the token names the map, and the tile engine checks that the requested layer belongs to it using cached map membership.

Reason: rule 2 means no extra database round trip per tile request for auth or catalog resolution, not that the tile path never uses catalog data. Tile requests arrive by the hundred per map view, so a lookup per request would dominate the cost of serving them.

<a id="d-045"></a>
**D-045. Auth uses better-auth with its Drizzle adapter, from Milestone 1. Supersedes [D-020](#d-020).**
- It is still self-hosted, with no outside service; this changes the wording of D-020, not its intent.
- Milestone 1 scope: email and password login, sessions, and an admin check on every `/api` route that changes anything. The tile path stays public for public layers.
- The first admin is created at first start from two env variables (email and password), and only if no user exists.
- better-auth's tables (users, sessions and the others it needs) live in the `karta` schema. Roles and permissions stay kartaCMS tables. One role per user.
- Tile tokens follow [D-044](#d-044). better-auth's JWT and API-key plugins are used if they fit that design; otherwise kartaCMS signs tokens itself. No session lookup on the tile path.
- OAuth/OIDC stays out of version 1. Lifted by [D-137](#d-137): one OpenID Connect provider, from the environment.

Reason: login, sessions and password storage are well solved and are not where kartaCMS adds value. better-auth runs inside `karta-app` with no outside service, and its Drizzle adapter fits [D-039](#d-039).

<a id="d-046"></a>
**D-046. The install seeds OpenFreeMap basemaps: Liberty as the default, plus Positron and Dark. Partly supersedes the reason of [D-025](#d-025).**
- The seed list is data, not code: a small JSON file that an installer can replace.
- Users add other basemaps, including ones that need a key, in the Basemaps screen.
- Correction to D-025: "labels with no third-party key" holds for maps with a raster basemap or none. A vector basemap brings its provider's glyphs.

Reason: OpenFreeMap needs no key and allows commercial use. Other candidates were rejected: the CartoCDN styles now need an API key, the ArcGIS and OpenStreetMap styles that were considered are style files in a personal GitHub repository, and the ICGC styles are regional.

<a id="d-047"></a>
**D-047. kartaCMS connects to PostgreSQL through separate, non-superuser roles, and never grants itself access to user tables.**

| Role | Used by | Rights |
|---|---|---|
| `karta_owner` | The migration step only | Owns the `karta` and `karta_data` schemas; runs migrations |
| `karta_app` | `karta-app` at runtime | Read/write on tables in `karta`, no DDL. SELECT on registered user tables. A `statement_timeout` so one heavy tile query cannot hold a connection for long |
| `karta_worker` | `karta-worker` at runtime | Read/write on the `karta` tables it touches (jobs, builds, exports, tile_cache). SELECT on registered user tables. DDL only in `karta_data` |
| `hatchet` | Hatchet | Its own database; no access to the `karta` database |

- The separate roles are a deployment choice, not a requirement. kartaCMS takes a database URL for the app, and optional separate URLs for migrations and for the worker, which default to the first. The Compose setup creates and uses the separate roles. A user who brings one URL can run everything on it, provided that role may create the `karta` and `karta_data` schemas.
- The database owner grants USAGE on a schema and SELECT on its tables to `karta_app` and `karta_worker`. The "add layer from a PostGIS table" screen lists only what those roles can read, and says so when it finds nothing.
- Write access to user tables is out of version 1. When it comes, the database owner grants it per table.
- kartaCMS never needs superuser at runtime. PostGIS must already be enabled. The Compose setup creates the roles, the two databases and the extension in an init script. On a database someone else manages, `karta-app` checks for PostGIS at start and fails with a clear message.
- Table, schema and column names from introspection are always quoted as identifiers, never interpolated into SQL as text.
- Application-level groups are the `roles` table: one role per user, as in Directus ([D-032](#d-032)). There are no separate teams in version 1.

Reason: each process gets only the rights it needs. The tables belong to the user, so access to them is the user's decision.
*Partly superseded by [D-049](#d-049) (the worker also writes `layers`, `styles` and `uploads`) and [D-050](#d-050) (`statement_timeout` is set per connection; grants go only to roles that exist).*
*Partly superseded by [D-279](#d-279): there is no role and no database for Hatchet. Refined by [D-280](#d-280): who owns the job queue.*

<a id="d-048"></a>
**D-048. Datasets loaded from uploads go into their own schema, `karta_data`, in the same database. The name is configurable.**
- Vector ingest creates tables there. It may not create them in the user's schemas or in `karta`. Only the worker has CREATE in `karta_data`.
- One PostgreSQL URL still reaches it: a schema is a namespace inside a database.
- Introspection lists tables in every schema the app's role can read, which usually includes `public`, and skips `karta`.
- Tables created from uploads are registered as layers automatically.
- Deleting a layer made from an upload may drop its table. Deleting the layer of a registered user table never touches the table.

Reason: ingest has to create tables. Rule 1 keeps it out of the user's schemas, and `karta` holds only kartaCMS's own records, so uploaded data needs a schema of its own.

<a id="d-049"></a>
**D-049. The worker writes catalog rows itself when ingest and builds complete. Extends [D-047](#d-047); partly supersedes [D-022](#d-022).**
- `karta_worker` also gets INSERT and UPDATE on `layers`, `styles` and `uploads`.
- Ingest: in the same transaction that completes the job, the worker inserts the layer and its starting style and marks the upload done.
- Build: in the same transaction that completes the job, the worker inserts the `builds` row and swaps `layers.current_build_id`.
- Dropping a `karta_data` table is a worker task. This makes nine worker tasks in version 1, not the eight in D-022.
- The starting styles, one per geometry type, are JSON data files in the shared schemas package. `karta-app` and `karta-worker` both read them; neither generates them in code.
- A layer the worker creates has the same defaults as a table registered through `karta-app`: private ([D-054](#d-054)) and in live mode.
- Catalog writes from either side send the NOTIFY that invalidates the catalog cache ([D-044](#d-044)), in the same transaction.

Reason: completing the job, creating the layer and swapping the build in one transaction leaves no window where a job is done but its layer or build is missing. Only the table owner can drop a table, and the worker owns the tables in `karta_data`. Shared data files keep the two languages from drifting, as with job payloads ([D-011](#d-011)).

<a id="d-050"></a>
**D-050. Database settings and grants work the same with or without separate roles. Partly supersedes [D-047](#d-047).**
- `statement_timeout` is set per connection from configuration in every setup, not with `ALTER ROLE`. There is one code path.
- Grants to the named roles in migrations run only if the role exists.
- After the worker creates a table in `karta_data`, it grants SELECT on it to `karta_app` if that role exists. The Compose init script also sets `ALTER DEFAULT PRIVILEGES` for the same effect.

Reason: someone who brings one PostgreSQL URL has none of the named roles, and `ALTER ROLE` and `ALTER DEFAULT PRIVILEGES FOR ROLE` need rights kartaCMS does not have at runtime.

<a id="d-051"></a>
**D-051. The data service is read-only in version 1. Partly supersedes [D-014](#d-014) and [D-042](#d-042).**
- The `write` permission action is reserved for after version 1.
- The layer revision is bumped by exactly three things: a re-ingest, a change to layer configuration that alters tile contents, and the refresh action. Wording about "a write" bumping the revision no longer applies.
- In cached mode, the ETag is a hash of the tile bytes, stored with the tile, as in live mode.

Reason: version 1 is about publishing (D-001), and write access to user tables would have to be granted per table by the database owner ([D-047](#d-047)). A cached tile can be rebuilt after its maximum age with the same revision but different content, so a revision-based ETag would be wrong.

<a id="d-052"></a>
**D-052. Superseded builds are deleted only after a grace period. Extends [D-015](#d-015).**
The default is 24 hours, and it is configurable. It is never shorter than the catalog-cache TTL or the signed-URL lifetime.
Reason: after a publish, a `karta-app` replica may still serve the previous build until its catalog cache is invalidated, and a signed URL issued before the swap stays valid for its lifetime.

<a id="d-053"></a>
**D-053. Three route prefixes: `/api`, `/ogc` and `/pub`. Partly supersedes [D-010](#d-010).**
- `/api`: the admin API and the tile-token exchange. Session auth.
- `/ogc`: only what the OGC standards define: Tiles, Features, TileJSON beside them, and styles shaped like the OGC API Styles draft.
- `/pub`: kartaCMS's own public delivery endpoints: assembled map styles, sprites, glyphs, the signed-URL redirect and the remote-layer proxy.
- The SPA fallback is still mounted last on `/*`.
- Role flag: `tiles` serves `/ogc` and `/pub`; `api` serves `/api` and the SPA; `all` (the default) serves everything.

Reason: `/ogc` stays a clean standards surface that conformance tests can cover as a whole, and everything a map client needs sits under two prefixes that tiles-only replicas serve.

<a id="d-054"></a>
**D-054. New layers and new maps are private by default.**
This applies however the layer was created: registered by `karta-app` or created by the worker from an upload.
Reason: making data public should be a deliberate act.

<a id="d-055"></a>
**D-055. Removing row rules fails closed. Partly supersedes [D-043](#d-043).**
- When a switch to cached or published removes a row rule, the affected role loses its access to that layer. It does not keep layer-level read.
- The confirmation dialog lists the affected roles and lets the admin grant each one whole-layer read instead, explicitly.
- The API takes the same choice: the request must allow dropping the rules, and may name the roles that get whole-layer read.

Reason: a row rule exists because the role must not see the whole layer. Silently widening it to the whole layer would expose exactly the rows the rule was hiding.

<a id="d-056"></a>
**D-056. S3 access uses s3mini in `karta-app` and obstore in `karta-worker`, not the AWS SDKs. Extends [D-006](#d-006).**
- Each library sits behind one small storage module; nothing else imports it directly.
- Before kartaCMS relies on them, the Milestone 1 storage smoke test must pass against RustFS for: range GET, multipart upload, and pre-signed GET and PUT URLs signed for the public storage URL.
- In the worker, GDAL accesses storage itself for datasets (`/vsis3/`); obstore handles everything else. Both read the same storage settings.
- If either library fails the smoke test, the switch to another library is decided by the maintainers, not made silently.
- *Result, Milestone 1 step 11: both pass against RustFS 1.1.0 (s3mini 1.0.3, obstore 0.12.1), and GDAL `/vsis3/` reads and writes with the same settings. The test also shows that RustFS refuses a signed URL sent to another host, so signing for the public URL is required, not optional. CI repeats the test (`storage-smoke`).*

Reason: both are small and fast, and kartaCMS uses only a small S3 feature set ([D-006](#d-006)).

<a id="d-057"></a>
**D-057. The copyright holder of the kartaCMS core, and the party that receives the CLA grant, is Jatmiko Herjati personally. Refines [D-003](#d-003).**
- Contributors keep the copyright in their own contributions; the CLA grants a licence to Jatmiko Herjati.
- No company is named for now. The rights can be assigned to a company later.
- Copyright notices read "Copyright (c) 2026 Jatmiko Herjati and kartaCMS contributors".
- The repository starts on a personal GitHub account; it can move to an organisation later.

Reason: keep the start simple and leave open the choice of where, and in which country, a company might later hold the rights and sell commercial licences.

## Decisions from the Milestone 2 plan

<a id="d-058"></a>
**D-058. Building a layer row from a table is one SQL function, created by a migration and used by both `karta-app` and `karta-worker`. Extends [D-049](#d-049).**
- The function reads only the system catalogs and the table's extent. It captures the attributes, the geometry type and the extent, and picks a free slug. It inserts the layer (private, live) and its starting style, and sends the catalog NOTIFY.
- The starting styles stay JSON files in the schemas package ([D-049](#d-049)). The caller passes all four, by family, and the function picks the one for the layer's geometry type.
- Registering a PostGIS table in `karta-app` and completing an ingest in the worker both call it, so the worker can do it inside the transaction that completes the job.

Reason: the logic existed only in TypeScript. Reimplementing it in Python would let the two drift; a SQL function is one implementation, tested once, and runs in whichever transaction calls it.

<a id="d-059"></a>
**D-059. Vector ingest accepts an allow-list of formats and treats every upload as untrusted input to GDAL.**
- Accepted in Milestone 2: GeoPackage, GeoJSON, FlatGeobuf and zipped Shapefile. KML and CSV with coordinates may follow.
- Only the allowed GDAL drivers may open an upload. VRT and other drivers that can reference other files or URLs are refused, network access is off for these runs, and each run has a timeout.
- A file with several vector tables becomes one layer per table, from one job.
- The source SRID is kept; the tile engine transforms the tile envelope. A table without a CRS fails the job with a clear error, except GeoJSON, which is WGS84 by definition.
- Tables in `karta_data` are named from the cleaned file or table name plus a suffix of 12 hex characters, for example `rivers_3f9a51c07be2`. No name is used twice, so the edit history can tell a table by it ([D-181](#d-181)).

Reason: GDAL opens almost anything, including formats that read other local files or fetch URLs. Users who query the database directly should still recognise the tables.

<a id="d-060"></a>
**D-060. Browsers upload straight to storage through pre-signed URLs, with a size limit, and kartaCMS keeps the original file.**
- The default limit is 2 GiB, configurable. Files above 64 MiB use a multipart upload with 16 MiB parts, each part through its own pre-signed URL; smaller files use one pre-signed PUT.
- The original upload is kept after ingest, for exports and a later re-ingest.
- An upload that is cancelled or fails is aborted, so its parts are removed. Sweeping uploads that were simply abandoned belongs to the cleanup task in a later milestone, because bucket lifecycle rules are out (rule 6).
- Uploading is an admin action, like every change ([D-045](#d-045)).
- *Checked in Milestone 2 step 1: against RustFS, s3mini signs part URLs for the public storage URL, parts may arrive in any order, CORS exposes each part's ETag to the browser, a part URL is bound to its key, upload and part number, and an aborted upload's URLs stop working.*

Reason: file bytes never pass through `karta-app`, and the limits keep one upload from filling the storage by accident.

<a id="d-061"></a>
**D-061. A job is recorded before it is enqueued, and the admin panel polls for progress.**
- `karta-app` inserts the `jobs` row and commits, then enqueues on Hatchet. If enqueueing fails, the job is marked failed with that reason and can be retried.
- Payloads carry ids only; the worker reads everything else from the database, so a payload cannot disagree with the record.
- The admin panel polls job status while a job is active. Server-sent events may replace this later.
- Re-ingest (replacing a layer's data from a new file) is left for a later milestone. The ingest payload can already carry a target layer.

Reason: the `jobs` table is the source of truth (rule 8), so it must exist before any work starts. An outbox with a sweeper is more robust, but enqueueing right after commit is enough at this scale.
*Partly superseded by [D-279](#d-279): the job and its run are added in one transaction.*

## Decisions from the Milestone 3 plan

<a id="d-062"></a>
**D-062. Styles are edited visually for the common cases and as JSON for the rest. A layer can have several styles. Extends [D-023](#d-023) and [D-027](#d-027).**
- The visual editor covers a simple style, categories by attribute value, graduated classes on a numeric attribute (equal interval or quantile), labels from an attribute, and icons for points. It keeps its settings in the style's `metadata["karta:editor"]` and writes the MapLibre layers from them.
- Anything else (expressions, zoom-dependent values, several rules) is written in the JSON editor. A JSON edit removes the editor settings, and that style stays JSON-only, with a notice.
- A layer can have several styles: create, duplicate, rename, delete and choose the default. The default cannot be deleted. Maps choosing a style come with maps.
- A style change does not bump the layer revision: tiles do not change ([D-051](#d-051)). The style documents change, and the catalog NOTIFY carries it.
- Editing styles is an admin action, like every change ([D-045](#d-045)), until roles and permissions arrive.

Reason: most layers need a colour, a few categories or classes and a label; a form does that without knowing MapLibre. The JSON editor keeps everything else possible without the form having to cover it.

<a id="d-063"></a>
**D-063. Icons are uploaded as SVG into sprite sets; the worker builds the sprite sheets. Extends [D-024](#d-024).**
- Several sprite sets; an empty "Default" set is seeded. In an assembled style each set is its own MapLibre sprite entry, `karta-<set>`, so an icon is referred to as `karta-<set>:<icon>`. A vector basemap's own sprite becomes the entry `default`.
- An SVG is at most 256 KB. Scripts, `foreignObject`, event handlers and external references are refused. Icons pass through `karta-app`, which checks them, rather than straight to storage: they are small, and the check needs the bytes.
- The raw SVG is never served publicly; only the built sheets are. Each change starts a `sprite_build` job; spreet writes 1x and 2x sheets under a new, never-reused key (rule 7).

Reason: SVG can carry script, and a sprite sheet is what map clients need anyway.

<a id="d-064"></a>
**D-064. Glyphs: three bundled fonts built with the image, uploaded fonts built by the worker, both served through `/pub`. Extends [D-025](#d-025).**
- Bundled: Noto Sans Regular, Bold and Italic (SIL Open Font License), downloaded at build time and pinned by checksum, turned into glyph PBFs in a build stage of the `karta-app` image. Development builds them once into a gitignored folder.
- Uploaded fonts (TTF or OTF, at most 20 MB, through `karta-app`) start a `glyph_build` job with build_pbf_glyphs. The font's name comes from the file.
- For a font stack such as `Noto Sans Regular,Arial Unicode MS Regular`, the first font kartaCMS has is served; stacks are not merged.
- A vector basemap keeps its own glyphs ([D-028](#d-028)). kartaCMS's glyphs are used with a raster basemap or none.

Reason: labels must work on a fresh install with no third-party service, and the fonts must be ones anyone may redistribute.

<a id="d-065"></a>
**D-065. Sprites and glyphs are streamed through `/pub`, not redirected to storage.**
- Sprite URLs carry the set's revision, and those responses are cached as immutable. Glyphs are cached for a day.
- They are public: icons and fonts are not data.

Reason: a shared map can be shown on any website. A redirect to storage would need bucket CORS for every such origin, and kartaCMS never manages bucket settings (rule 5).

<a id="d-066"></a>
**D-066. Styles are also available read-only through `/ogc`, shaped like the OGC API Styles draft.**
- `collections/{id}/styles` lists a layer's styles, and `collections/{id}/styles/{styleId}?f=mapbox` returns one as a MapLibre style, with no basemap.
- Creating and editing styles through `/ogc` is not offered.

Reason: OGC clients can discover a layer's styles in a standard shape, at little cost. Writing through OGC would duplicate the admin API.

## Decisions from the Milestone 4 plan

<a id="d-067"></a>
**D-067. Maps arrive before sharing: in Milestone 4 a map is private and only admins create, edit and view it. Extends [D-026](#d-026) and [D-054](#d-054).**
- Public maps, map-scoped tile tokens ([D-044](#d-044) item 9), API keys and the public viewer come together in the next milestone. They are one design: permission follows the map only if the tile path knows which map a request comes through.
- `maps.visibility` exists from the start, but only `private` is accepted until then.
- `owner_id` records who created a map. Editing is an admin action until roles and permissions arrive, as for styles ([D-062](#d-062)).

Reason: composing maps is useful on its own, and sharing deserves a milestone of its own rather than a half-built version.

<a id="d-068"></a>
**D-068. How a map is composed and assembled. Extends [D-027](#d-027) and [D-028](#d-028).**
- A layer appears at most once in a map. One style can already hold several MapLibre layers (a fill and its labels), and the source `karta:<slug>` stays unique.
- Each map layer has a style (empty: the layer's default), a position, visibility and opacity.
- **Opacity** is multiplied into every opacity property of the layer's style at assembly: a number is multiplied, an expression is wrapped in `["*", …]`, and a zoom `step` or `interpolate`, which must stay outermost, has each output multiplied instead. MapLibre has no group opacity.
- **A hidden layer** stays in the assembled style with `visibility: none`, so a viewer can switch it on without another style.
- **The initial view** is either saved (centre, zoom, bearing, pitch) or empty, in which case the style fits the layers' combined extent.
- **The basemap** is a chosen one, the instance default (empty), or none. Deleting a basemap a map uses moves the map to the instance default. Deleting a style a map uses moves it to the layer's default. Deleting a layer removes it from its maps, and the admin panel names those maps first.
- The assembled style is served on `/pub/maps/{slug}/style.json` from the catalog cache.

Reason: the style a map client loads stays a plain MapLibre style, and nothing a map refers to can be deleted out from under it.

<a id="d-069"></a>
**D-069. The map editor saves a draft as a whole, checked against the revision it started from.**
- Changes stay in the editor until Save, as in the style editor. Save replaces the map's fields and its ordered layer list in one transaction.
- The request carries the map's revision. If someone saved in between, the save is refused (`409`) and the editor offers to reload.
- Map slugs are made from the title and can be changed; the admin panel warns that links with the old slug stop working. There are no redirects in version 1.
- There are no map thumbnails in version 1. Server-rendered images are out of scope ([D-033](#d-033)).

Reason: one save means a map is never seen half-edited, and two admins cannot silently overwrite each other.

<a id="d-070"></a>
**D-070. Basemaps are managed in the admin panel. A key in a basemap URL is public.**
- Admins add, edit, delete and choose the default basemap. A vector style URL is fetched through the guarded fetch and checked against the MapLibre style spec before it is saved. The last default cannot be removed ([D-031](#d-031)).
- A URL that carries a provider key is stored as given. The form says plainly that the key reaches every map viewer's browser, as it must for the browser to fetch tiles; limiting the key, for example by referrer, is done at the provider. Basemaps through the proxy can come with remote layers.

Reason: a basemap key cannot be kept secret from the browsers that use it, so kartaCMS does not pretend to.

## Decisions from the Milestone 5 plan

<a id="d-071"></a>
**D-071. A tile request names the map it comes through with `?map=<slug>`. Refines [D-026](#d-026) and [D-044](#d-044).**
- Assembled map styles add `?map=<slug>` to their tile and layer-style URLs. The tile path then allows a layer when it belongs to that map (from the cached membership) and the map is public or the credential names it.
- Public maps need no token (D-044 item 8). Without `?map=`, a private layer stays private: in direct tile requests and in `/ogc` collection lists.
- Making a map with private layers public is allowed. The admin panel first lists those layers, which become readable through the map at every zoom, and asks for confirmation.
- Tiles read through a public map are `Cache-Control: public, no-cache`; through a key or token, `private, no-cache`. Both still revalidate by ETag ([D-042](#d-042)).
- Sharing is an admin action until roles and permissions arrive ([D-067](#d-067)).

Reason: the map has to travel with the request for permission to follow it, and a query parameter keeps public maps free of any exchange.

<a id="d-072"></a>
**D-072. API keys live in kartaCMS's own table, as map keys and personal keys. Supersedes the "better-auth's API-key plugin if it fits" note in `06-data-model.md`.**

*Partly superseded by [D-172](#d-172): personal keys also work on `/api`, to read or to read and write.*

- A **map key** reads one map's layers, through the map or directly. A **personal key** reads what its owner's role can read, for QGIS and scripts; until role permissions arrive, only admins make them, for themselves.
- Keys are read-only. On `/api` a key is accepted only by the tile-token exchange.
- A key looks like `karta_<prefix>_<secret>`. Only the SHA-256 of the whole key is stored, with the prefix for lists and logs. The secret is shown once.
- Keys are resolved from the in-memory catalog (hash → grants). Revoking sends NOTIFY, so a key stops working within seconds, and within the cache TTL at worst. A tile token already issued lives out its few minutes.
- The expiry is optional and chosen at creation. There is no "last used": recording it would write to the database on the tile path (rule 2).
- Clients send a key as `Authorization: Bearer`, or as `?api_key=` when they cannot set headers.

Reason: better-auth's plugin looks keys up and counts usage in the database on every request. A long random secret needs only a plain hash.

<a id="d-073"></a>
**D-073. The shared map viewer is a separate small page at `/m/{slug}`. Extends [D-032](#d-032).**
- It is a second entry of the web package, without the admin code. `karta-app` serves it at `/m/*`, as part of the SPA fallback.
- A key-shared link carries the key in the fragment, `/m/{slug}#key=…`, so it never reaches server logs or the `Referer` header. The viewer exchanges it for a short-lived map token and refreshes it.
- It shows the map, the title and description, a layer switcher from `karta:layers`, attribution, a feature popup, and zoom and fit controls. No search, measuring or printing in version 1.
- An unknown map, a private one without a key, and a revoked or expired key all show the same "not available" page.
- Only the viewer may be framed by other sites; the share dialog offers an `<iframe>` snippet. The admin SPA sends `frame-ancestors 'none'`.

Reason: a viewer for anyone should be light and carry nothing of the admin panel, and a key must not leak through logs.

## Decisions from the Milestone 6 plan

<a id="d-074"></a>
**D-074. How cached mode behaves. Refines [D-014](#d-014), [D-042](#d-042) and [D-051](#d-051).**
- Every vector layer from a table or an upload can be cached. Raster and remote layers get their own modes later. Switching mode is an admin action.
- A cached layer must have a maximum age: 1 hour by default, between 1 minute and 30 days. There is no "forever": D-042 bounds how long an edit made outside kartaCMS can stay hidden. The refresh action still updates at once.
- Switching mode does not bump the revision, because tile contents do not change. Leaving cached mode enqueues a purge of the layer's tiles. A new maximum age applies at once, since each lookup reads it.
- When two requests miss the same tile at once, both render it and the last write wins. A lock would add a round trip to every miss.
- Empty tiles are cached too.
- Cached tiles keep `no-cache` and the ETag stored with the tile. A matching `If-None-Match` answers 304 from the cache, without rendering. A `max-age` would let browsers and CDNs keep tiles past a refresh.
- Each tile response says `X-Karta-Cache: hit`, `miss` or `stale` (rebuilt after its maximum age). Live tiles send none.

Reason: the cache must never hide a refresh or outlive the maximum age, and a hit must cost one indexed lookup.

<a id="d-075"></a>
**D-075. The tile cache table has no foreign key, no size limit and no seeding.**
- `karta.tile_cache` is unlogged, keyed by layer, revision, z, x and y. It has no foreign key to `layers`, so deleting a layer never waits on a cascade through its tiles; the purge removes them.
- No global size budget or eviction in version 1. The cache holds only tiles that were requested, and the purge removes old revisions and expired tiles. The admin panel shows the size per layer and can empty a layer's cache.
- No pre-generation of tiles for a zoom range. Published mode (PMTiles) is the way to build everything ahead of time.
- Cache statistics are counted from the table when an admin asks, under `statement_timeout`. Nothing is counted per tile request in the database (rule 2).

Reason: a cache of requested tiles stays small enough to watch by hand, and eviction or seeding can come when real installs need them.

<a id="d-076"></a>
**D-076. The tile-cache purge is a recorded job, per layer and on a schedule.**
- Each run has a row in `jobs` (rule 8), of type `tile_cache_purge`, with its counts in the result.
- `karta-app` enqueues a purge for a layer when a cached layer's revision is bumped, when a layer leaves cached mode, and when an admin empties a layer's cache. It does not enqueue one when that layer already has a queued purge. Hatchet runs one purge per layer at a time.
- The worker also runs a sweep of all layers on a schedule, every 15 minutes by default (`KARTA_TILE_CACHE_SWEEP_CRON`). The sweep writes its own job row. It also removes the tiles of deleted layers.
- A purge deletes tiles of old revisions, tiles past their layer's maximum age, and all tiles of layers that are no longer cached or no longer exist. Emptying a cache deletes all of the layer's tiles. Deletes run in batches of 5,000 rows, so no long locks are held.
- The Jobs list hides purge runs by default, behind a "Show maintenance jobs" filter.

Reason: purging only reclaims space (rule 4), so it may lag, but it must be visible and must never block tile requests.

## Decisions from the Milestone 7 plan

<a id="d-077"></a>
**D-077. Published mode starts with vector PMTiles. COG comes with raster layers. Refines [D-013](#d-013).**
- Milestone 7 publishes vector layers (from tables and uploads) as PMTiles built by tippecanoe.
- Publishing a COG needs raster layers, which need raster upload and processing first. They form a later milestone together.

Reason: there are no raster layers to publish yet, and vector publishing stands on its own.

<a id="d-078"></a>
**D-078. A layer is published by a successful build, and stays a snapshot until it is rebuilt. Refines [D-049](#d-049).**
- **Publish** starts a `vector_tile_build` job. The layer keeps serving as before while it runs. Only a successful build publishes the layer: in the transaction that completes the job, the worker inserts the `builds` row, sets `layers.current_build_id` and `mode = 'published'`, marks the previous build superseded, and notifies the catalog. A failed or cancelled build changes nothing.
- `PATCH` with `mode: "published"` is refused (`use_publish`). Switching a published layer to live or cached clears the pointer and supersedes the build.
- A published layer shows its data as of the build. Edits made outside kartaCMS show after a **Rebuild**, which is a new Publish. The refresh action still bumps the revision (rule 4) but changes no published tiles.
- Each build gets a new key, `builds/<layer id>/<build id>.pmtiles` (rule 7). One build per layer runs at a time; a Publish while one is queued returns that job. The time limit is `KARTA_BUILD_TIMEOUT_SECONDS` (2 hours by default).
- The build exports the registered attributes only, in EPSG:4326, and runs tippecanoe with one fixed preset: `-l <slug> -Z <min> -z <max> --drop-rate=1 --drop-densest-as-needed --extend-zooms-if-still-dropping`. (`--drop-rate=1` was added after 0.4.0: without it tippecanoe thins points at low zooms even when they fit.) The admin panel takes no tippecanoe flags.
- The minimum zoom is the layer's. The maximum zoom is the layer's, capped at 14 by default, and an admin may choose up to 16 for a build. Above it, clients overzoom.
- If the worker cannot read a registered table, the build fails and says that the database owner must grant SELECT on it to `karta_worker`. kartaCMS never grants it (rule 1).

Reason: a pointer that moves only to a finished build never leaves a layer half-published, and a snapshot is what a published file is.

<a id="d-079"></a>
**D-079. Published tiles go through `/ogc`, read by range from the build. Refines [D-044](#d-044).**
- The tile route reads a published layer's tile by a range read of its PMTiles file. The current build comes from the catalog cache, so there is no database round trip per tile. Headers and directories are cached in memory per build, in an LRU bounded by `KARTA_PMTILES_CACHE_BYTES` (64 MiB by default).
- The ETag is weak and derived from the build and the tile, not hashed per request. Responses stay `no-cache`, so a republish reaches clients at their next revalidation.
- Tiles are stored gzip-compressed by tippecanoe. They are sent as they are with `Content-Encoding: gzip`, and decompressed only for clients that do not accept gzip.
- Above the build's maximum zoom, the tile route answers 404. TileJSON and assembled styles give the build's zoom range and bounds, so MapLibre overzooms.
- Assembled styles and TileJSON keep `/ogc` tile URLs for published layers too, so every client, tokens, keys and `?map=` work as for the other modes.

Reason: one tile URL scheme for all modes keeps clients and permissions simple. Reading the file directly in styles can come later, once its cost is measured.

<a id="d-080"></a>
**D-080. Every published file is read through a signed-URL redirect, public layers included. Amends the mode 3 notes of `04-tile-request-flow.md`.**
- `GET /pub/layers/:slug/build.pmtiles` checks access as the tile path does (tokens, keys, `?map=`, public layers), then answers 302 to a fresh pre-signed GET URL for the public storage host.
- Signed URLs live `KARTA_SIGNED_URL_TTL_SECONDS` (300 by default). The redirect is `Cache-Control: private, max-age=60`.
- Public layers are not read straight from the bucket: that would need a bucket policy, which rule 6 rules out.

Reason: one way to reach files keeps the bucket private and the storage settings small.

<a id="d-081"></a>
**D-081. Superseded and orphaned builds are removed by a scheduled cleanup. Extends [D-052](#d-052).**
- The worker's `cleanup` task runs on `KARTA_CLEANUP_CRON` (hourly by default). It deletes a superseded build's file, then its row, once the build is older than `KARTA_BUILD_GRACE_PERIOD` (24 hours by default).
- A deleted layer's builds keep their rows, with `layer_id` set to null and superseded at the deletion, so their files also wait the full grace period from that moment.
- It also deletes files under `builds/` that have no row (a build that failed, was cancelled or crashed), once they are older than the grace period.
- The worker refuses to start if the grace period is shorter than the catalog-cache TTL or the signed-URL lifetime.
- Each run is a maintenance job, like the tile-cache purge.

Reason: files are deleted only when no replica or signed URL can still point at them.

## Decisions from the Milestone 8 plan

<a id="d-082"></a>
**D-082. Users join through invite links an admin hands over. Extends [D-045](#d-045).**
- An admin creates a user with a name, email and role. kartaCMS answers with a one-time **invite link**, valid 7 days, that the admin copies and sends. The user sets their own password on it. A **password-reset link** works the same way and is valid 24 hours. Only the hash of a link's token is stored.
- kartaCMS sends no email in version 1. Admins never set or see passwords, and sign-up stays closed.
- Admins can change a user's role, disable or enable them, and delete them. Disabling ends the user's sessions; their personal keys stop reading. Deleting keeps their maps, without an owner, for admins to edit.
- The last active user with an admin role can never be disabled, demoted or deleted.
- Everyone can change their own name and password.

Reason: invite links need no mail server, and nobody but the user ever knows their password.

*Refined by [D-197](#d-197): a person can also be deleted together with the data that is theirs alone.*

<a id="d-083"></a>
**D-083. Roles grant read on layers, one permission per role and layer. Refines [D-032](#d-032) and [D-044](#d-044).**
- An admin role sees and does everything; permissions are set on non-admin roles only. Roles can be created, renamed, and deleted when no user has them. The admin flag is fixed at creation.
- Version 1 starts with one action, `read`, for the whole layer or limited by a row rule. `export` arrives with exports; `write` stays reserved ([D-051](#d-051)).
- There is at most one permission per role, layer and action. Several conditions go into one rule with `any`.
- A public layer is read whole by everyone, so it cannot carry a row rule. To narrow it, make it private first.
- The seeded "Editor" role is renamed "Viewer": in version 1 only admins change anything shared.
- A role change applies to the panel at once, since sessions read the role per request. A tile token keeps the role it was issued with until it expires (about 5 minutes, D-044 item 7).

Reason: one permission per role and layer keeps the rules easy to read and to compile.

*Partly superseded by [D-165](#d-165) and [D-166](#d-166): permissions hang off teams, a user can be in several, and roles are fixed.*

<a id="d-084"></a>
**D-084. Row rules are a small JSON language, compiled into the tile SQL. Refines [D-043](#d-043) and rule 3.**
- A rule tests the layer's registered attributes: `=`, `≠`, `<`, `≤`, `>`, `≥`, in, not in, is null, is not null, and contains (text, case-insensitive). It can also test whether the geometry intersects a polygon given in WGS84 GeoJSON. Conditions combine with all, any and not.
- Values are constants. Rules that refer to the user need user attributes, which can come later. A rule has at most 50 conditions and 1,000 polygon vertices.
- A rule is defined once as a JSON Schema in the schemas package. It is checked against the attribute types when saved, and compiled into parameterised SQL: identifiers quoted, values bound, never interpolated.
- In version 1 rules apply to tiles in live mode. The data service and OGC API Features will use the same compiler.
- Tiles narrowed by a rule are `private, no-cache` and never stored in the tile cache. Their ETag is a hash of the bytes, as for every live tile.
- Admins can preview a layer "as <role>" with a tile token for that role, limited to that layer.

Reason: a closed language that is checked when saved and compiled with bound values cannot be used to inject SQL, and it can be shown back to people in plain words.

<a id="d-085"></a>
**D-085. Non-admin users read what their role allows and make their own private maps. Refines [D-067](#d-067) and [D-071](#d-071).**
- A non-admin user sees the layers their role can read, and public layers, read-only. They also see the maps they own and public maps.
- They can create, edit and delete their own private maps, from layers they can read.
- Making a map public and issuing map keys stay admin-only, because both give whole-layer read beyond the role's permissions, row rules included. The other changes to shared things (layers, styles, uploads, assets, basemaps, jobs, users, roles) stay admin-only as well.
- Admins see and edit every map.
- Every user can make personal API keys. A key reads as its user's role, with that role's row rules.
- A public map or a map key reads its layers whole, as D-071 says. The Make public confirmation also lists the row rules it bypasses.

Reason: sharing widens access, so only admins do it; reading and composing within one's own rights is safe.

*Partly superseded by [D-169](#d-169) and [D-170](#d-170): Publishers manage the layers of their teams, and may make them public where the team is allowed to; [D-171](#d-171) has the guard.*

<a id="d-086"></a>
**D-086. How row rules fail closed. Refines [D-043](#d-043) and [D-055](#d-055).**
- Two actions need the confirmation: switching a layer with row rules to cached, and publishing one. Both list the affected roles. The API refuses unless the request says `dropRowRules: true`, and it takes `wholeLayerRead`, the list of role ids that get whole-layer read instead.
- The rules are removed in the same transaction as the switch, or when the publish request is accepted. A build that later fails leaves the layer live without the rules: access stays narrower, never wider.
- A row rule cannot be added while the layer is cached or published, or while a build of it is queued or running. If a rule exists anyway when a build completes, the worker fails the build.
- Switching back to live restores nothing.

Reason: the safe direction for an interrupted change is less access.

## Decisions from the Milestone 9 plan

<a id="d-087"></a>
**D-087. One read-only data service behind OGC API Features and the item API. Extends [D-051](#d-051).**
- OGC API Features on `/ogc` and the item API on `/api` are two URL shapes over one data service.
- Features always come from the layer's source table, in every mode. A cached or published layer's features can be newer than its tiles.
- Access is decided exactly as for tiles (`layerAccess`): the same credentials, `?map=` ([D-071](#d-071)), and row rules compiled into the query ([D-084](#d-084)). A public map or a map key reads its layers' features whole, because tiles already carry the same attributes and geometry.
- One SQL statement per page, built like the tile SQL: identifiers quoted, values bound, the bounding-box filter in the table's own SRID, and the response JSON built in PostgreSQL. `statement_timeout` bounds it.
- Full geometries, not simplified, with coordinates rounded to 7 decimals in degrees and 3 in metres. Properties use PostgreSQL's own JSON conversion. `bigint` and `numeric` stay numbers; JavaScript clients lose precision past 2^53.

Reason: one service keeps the panel, the API and the map telling the same story about who sees which rows.

<a id="d-088"></a>
**D-088. Which parts of OGC API Features version 1 serves.**
- Part 1: Core, GeoJSON and OpenAPI 3.0. No HTML: the admin panel and the viewer are the human front end.
- Part 2: CRS. CRS84 is the default. EPSG:4326 is offered in latitude/longitude axis order, plus EPSG:3857 and the layer's storage CRS. More can be added with `KARTA_FEATURES_EXTRA_CRS`, checked against `spatial_ref_sys` at startup. `bbox-crs` accepts the same list.
- Part 3: Queryables, and Queryables as Query Parameters (equality on attributes, `?name=value`). CQL2 filtering comes after version 1.
- `limit` defaults to 10 and is at most 10,000 (`KARTA_FEATURES_MAX_LIMIT`); a larger value is cut to the maximum. `numberMatched` is left out, because counting on every page is costly. Unknown query parameters get 400.
- `datetime` filters on the layer's optional time attribute (a date or timestamp column chosen by an admin), which also gives the temporal extent. Without one, `datetime` matches every feature.
- The OGC API Features Part 1 conformance suite runs with the same headless runner as the Tiles suite.

Reason: these are the classes QGIS and common clients use. CQL2 is a language of its own, and row rules already cover what the panel needs.

*Partly superseded by [D-162](#d-162): CQL2 filters are served.*

<a id="d-089"></a>
**D-089. Feature ids and paging.**
- A layer's feature id is its single-column primary key, unless an admin picks another column: integer, text or uuid, not null, with a unique index of its own. That is checked when the column is saved.
- A layer without a feature id can be listed and paged through, but `/items/{featureId}` answers 404 and its features carry no `id`. The panel says why. `ctid` is never used: it is not stable.
- Paging is by keyset on the feature id, with an opaque cursor in `next` and `prev` links, so deep pages stay fast. A layer without a feature id pages by offset, capped at 100,000.
- There is no `sortby` in version 1.

Reason: offset paging degrades with depth, and an id that can change between requests would break links.

<a id="d-090"></a>
**D-090. The data table in the admin panel.**
- Layer detail has a Data tab, served by the item API (`/api/layers/:id/items`) with the session. Rows hold the registered attributes, with the geometry summarised as its type and a bounding box to zoom to; maps keep using tiles.
- Paging uses the same cursor. Filters are equality and contains, per column. Columns cannot be sorted, because a sort on an unindexed column scans the whole table.
- Counts are PostgreSQL's estimate ("about N rows"); an exact count runs only on request.
- Non-admins see the Data tab on the layers they can read, with their row rules applied, and a note that says so.

Reason: the panel needs to show the data behind a layer, and must not offer views that fall over on large tables.

## Decisions from the Milestone 10 plan

*Partly superseded by [D-163](#d-163) (filters beyond equality and contains) and [D-164](#d-164) (columns can be sorted, within limits).*

<a id="d-091"></a>
**D-091. Remote layers: which sources, and how they are registered. Refines [D-029](#d-029).**
- A remote layer has one `remote_sources` row: the protocol, the address as entered, the URL template kartaCMS derives from it, the options (tile size, WMS layers and styles, source layers), and the proxy settings.
- Version 1 reads raster XYZ tiles (`{z}`, `{x}`, `{y}`, or `{-y}` for TMS), WMS 1.3.0 and 1.1.1, vector tiles by URL template or TileJSON, and PMTiles files by URL, raster or vector.
  - For WMS, kartaCMS reads GetCapabilities and the admin picks layers. kartaCMS builds a GetMap template for EPSG:3857 (PNG, transparent).
  - TileJSON and PMTiles give the zoom range, bounds, attribution and vector layers. With a bare vector template, the admin names the source layers.
- COG by URL comes with uploaded rasters ([D-077](#d-077)). WMTS is not read.
- Test connection fetches a tile, the capabilities, the TileJSON or the PMTiles header through the outbound guard. With the proxy off a failure only warns: the server may be reachable from users' browsers but not from kartaCMS. With the proxy on it must pass before the layer is saved.
- Remote layers are not OGC collections: `/ogc` neither lists nor serves them.
- Only admins create and edit remote layers.

Reason: these are the sources people already put in web maps; COG needs the raster decisions first.

<a id="d-092"></a>
**D-092. The remote-layer proxy builds every upstream request itself. Refines [D-030](#d-030).**
- Proxied tiles are served at `/pub/layers/:slug/tiles/{z}/{x}/{y}` and checked like other tiles: tile token, API key, `?map=`, `layerAccess`.
- The client sends only the tile coordinates. kartaCMS builds the upstream URL from the stored template (for WMS, the bounding box), then applies the admin's header and query rules. No client path, query string or header reaches the upstream, so the proxy cannot be steered elsewhere.
- Proxied PMTiles are read by range on the server with the same reader as published builds, and served as tiles at the same address. The browser never sends byte ranges upstream.
- Responses are checked by content type and size. The upstream ETag and `Cache-Control` are passed through: capped at one day, `private` for a private layer, and `no-cache` when the upstream sends none.
- Upstream failures answer 502, or 504 on a timeout, without the upstream address or the secret.
- Limits, all configurable (`KARTA_PROXY_*`): 10 s per request, 8 MB per tile, and 16 requests in flight per upstream host, then a short queue, then 503.
- Proxy connections are pooled per upstream origin. The guard's lookup still checks every new connection; basemap fetches keep fresh sockets.
- There is no server-side cache of proxied tiles in version 1 ([D-074](#d-074)).

Reason: a proxy that forwards what the client asks for is an open relay; one that only fills in coordinates is not.

<a id="d-093"></a>
**D-093. Proxy secrets are encrypted, write-only, and used only through rules.**
- One optional secret per proxied layer. It is encrypted with AES-256-GCM under `KARTA_SECRETS_KEY` (32 bytes, base64), with a key id. `KARTA_SECRETS_PREVIOUS_KEY` decrypts only, so the key can be rotated.
- The API, the catalog and every style show only whether a secret is set, and when it last changed. Admins can replace or remove it, never read it.
- The secret is used only through the `{secret}` placeholder in header and query rules, never in the stored URL template. A layer without the proxy has no secret, and its URL may not carry one.

Reason: a key in a URL reaches every browser ([D-070](#d-070)); a key kartaCMS adds on the server reaches none.

<a id="d-094"></a>
**D-094. The operator may allow named internal hosts for the proxy. Refines rule 13.**
- The guard still refuses internal, private, loopback and link-local addresses by default.
- `KARTA_PROXY_ALLOW_PRIVATE` lists host names and CIDR ranges that the remote-layer proxy and the remote-layer probes may reach anyway, for example a GeoServer on the same network. It is set in the environment only, never from the admin panel.
- Cloud metadata addresses are refused even when listed.

Reason: proxying an internal map server is a main use of the proxy, but only whoever runs the deployment should be able to open that door.

<a id="d-095"></a>
**D-095. Raster layers in styles and maps arrive with remote layers.**
- A raster layer gets a starting style with one `raster` layer, from `packages/schemas/styles/raster.json`. The style editor offers opacity, brightness, contrast, saturation, hue and resampling.
- Assembled styles include raster and remote sources with the right type, tile size, bounds and attribution. Proxied layers point at `/pub`; others point at the remote URL.
- Remote PMTiles without the proxy use `pmtiles://` in styles. The admin SPA and the viewer register the PMTiles protocol; clients that cannot read PMTiles use the proxied form.
- Uploaded rasters will reuse all of this.

Reason: remote layers are the first rasters, and maps need them now.

<a id="d-096"></a>
**D-096. Permissions on remote layers.**
- Visibility, role read permissions and map sharing work as for other layers. Row rules do not apply.
- Without the proxy, kartaCMS controls only where the layer is listed: in which styles and maps it appears. Anyone with the remote URL can still read the remote server. The permission screens say so for unproxied layers.

Reason: kartaCMS can only guard what passes through it.

## Decisions from the Milestone 11 plan

<a id="d-097"></a>
**D-097. Exports: one layer to one download file, made by the worker. Refines [D-019](#d-019) and [D-022](#d-022).**
- An export reads the layer's source table (the user's table or the `karta_data` one) whatever the layer's mode, like OGC API Features ([D-087](#d-087)). It is a snapshot of the table when the job ran, and records the layer's revision.
- Formats: GeoPackage (the default), GeoJSON, CSV (points as `x`, `y`; other geometry as `wkt`), Shapefile (zipped; one per geometry type when the column allows several; over 2 GB refused), FlatGeobuf and KML. GeoJSON and KML are always WGS84.
- Coordinate systems: WGS84, Web Mercator, the layer's own, `KARTA_FEATURES_EXTRA_CRS`, or another EPSG code that PostGIS and GDAL both know. PostGIS reprojects in the `SELECT`; `ogr2ogr` only writes.
- An export can be narrowed to an area, to rows (the Data tab's filters) and to a subset of the registered attributes. The feature id is always kept.
- GeoPackage files carry the layer's title, description and attribution. Files are named `<layer slug>-<date>.<ext>`.
- Remote layers cannot be exported. Several layers in one file (a whole map) may come later on the same task.

Reason: one task, one GDAL tool, every common format; the source table is the only full copy of the data.

<a id="d-098"></a>
**D-098. Row rules and export filters reach the worker as JSON rules, never as SQL. Extends [D-084](#d-084) and rule 9.**
- The export job's payload carries the requester's read rule, resolved when the export is created, and the export's own filters, written in the row-rule language: an area becomes `intersects`, and the Data tab's filters become `eq` and `contains`.
- The worker compiles them with its own compiler (`karta_worker/rules.py`): quoted identifiers and parameters only.
- Shared fixtures in `packages/schemas/rules/fixtures/` give rules and the rows each must match. The TypeScript and Python compilers both run them against PostgreSQL, so the two stay in step.

Reason: SQL in a job payload would be a door for injection; one rule language keeps one meaning on both sides.

*Partly superseded by [D-163](#d-163): an export takes one rule instead of a list of equality and contains filters.*

<a id="d-099"></a>
**D-099. Who may export. Extends [D-083](#d-083) and [D-085](#d-085).**
- `permission_action` gains `export`, next to `read`. A role's export permission needs its read permission, and carries no rule of its own: the role's read row rule applies to its exports too. An export is made for one user, so row rules hold in every mode.
- Admins export every exportable layer. Any signed-in user may export a public layer.
- There are no anonymous exports in version 1. Public maps, map keys and personal API keys do not grant export.

Reason: exporting is reading in bulk, so it follows the reader's rights, and it is granted separately because a copy leaves kartaCMS.

*Partly superseded by [D-166](#d-166): `export` follows the rules of the teams that grant it.*

<a id="d-100"></a>
**D-100. Export files: storage, download, expiry and limits. Extends [D-015](#d-015) and [D-081](#d-081).**
- Each export has an `exports` row and a new, never reused storage key, `exports/<export id>/<filename>` (rule 7).
- `GET /api/exports/:id/download` checks that the caller made the export or is an admin, and that they may still export the layer. It then redirects to a signed URL that names the file.
- An export is kept for `KARTA_EXPORT_TTL_HOURS` (168 by default, at least 1, and never shorter than the signed-URL lifetime). The scheduled `cleanup` deletes an expired file and then its row. Deleting an export, its layer or its user ends downloads at once; cleanup then deletes the file.
- Limits: `KARTA_EXPORT_MAX_FEATURES` (1,000,000), `KARTA_EXPORT_TIMEOUT_SECONDS` (3,600), `KARTA_EXPORT_MAX_BYTES` (2 GiB), 3 unfinished exports per user, and at most `KARTA_EXPORT_CONCURRENCY` (2) running on the worker.
- Users see their own exports, with status and progress, on My exports, and may cancel them. Admins see everyone's. The Jobs page stays admin-only.

Reason: files leave on short-lived links, and never outlive the rights that made them.

<a id="d-101"></a>
**D-101. Admins can download the original file of an uploaded layer.**
- The original upload, kept by [D-060](#d-060), is offered on the layer page through a signed URL with its own filename.
- It is not an export: there is no job and no permission action, and only admins can do it, because the file may hold attributes that were never registered.

Reason: the original is often what people want back, and it is already stored.

## Decisions from the Milestone 12 plan

<a id="d-102"></a>
**D-102. Rasters are displayed from tiles; the COG is the canonical file. Supersedes part of [D-017](#d-017).**
- Processing a raster writes two files under new keys (rule 7): a Web Mercator COG (`TILING_SCHEME=GoogleMapsCompatible`, with overviews), and a raster PMTiles file of display tiles made from it.
- Browsers and other clients read the display tiles through the tile routes, by range from the PMTiles file, as for published vector layers ([D-079](#d-079)). Tokens, keys, `?map=`, permissions, ETags and caching headers work the same.
- The COG is for download and GIS clients, through the signed-URL redirect ([D-018](#d-018)). The browser does not read it through a COG protocol.
- The tiles are written with GDAL's MBTiles driver and converted to PMTiles with the `pmtiles` Python package, because GDAL's PMTiles driver writes vector only.

Reason: browser COG protocols are young and most clients cannot use them; the tile route already carries every access rule. Serving COG tiles by range without the PMTiles file stays possible later.

<a id="d-103"></a>
**D-103. Three kinds of raster: imagery, data and multiband.**
- The worker inspects an uploaded raster and proposes a treatment; the admin confirms it or changes it through Reprocess. A plain GeoTIFF is processed at once with the proposal.
  - **Imagery**: RGB or RGBA Byte bands, or one band with a colour table, which is expanded to RGBA so classes keep their exact colours. Tiles are WebP: lossy at quality 90, lossless for palettes. Pixels with no data are transparent.
  - **Data**: one numeric band, optionally marked as elevation. Values are encoded as 24-bit raster-dem tiles (lossless WebP), with a per-build scale and offset; code 0 is nodata. MapLibre decodes them with `encoding: "custom"`.
  - **Multiband**: the admin picks three bands and a stretch (min/max, or 2–98 % from statistics), baked into imagery tiles.
- Zooms run from where the raster covers a few tiles to the native resolution's zoom, at most 22.

Reason: imagery is a picture; data is numbers that must be coloured by the style.

<a id="d-104"></a>
**D-104. Data rasters are coloured in the browser. Extends [D-023](#d-023) and [D-095](#d-095).**
- A data raster is styled with `color-relief` (a ramp, or steps for classes, with nodata transparent) and, for elevation, optionally `hillshade`. Both are plain MapLibre style layers, so restyling needs no rebuild.
- New starting styles: `raster-data.json` (viridis over the band's range) and `raster-elevation.json` (a terrain ramp with hillshade).
- The value under the cursor is decoded from the displayed tile in the browser, so it is approximate at the zoom shown.

Reason: the style stays the single place that decides how data looks.

<a id="d-105"></a>
**D-105. Raster layers are always published, and served by kind. Refines [D-013](#d-013), [D-077](#d-077) and rule 11.**
- A raster layer is created published, in the transaction that completes its first build ([D-049](#d-049), [D-078](#d-078)). Reprocess makes a new build and swaps the pointer; cleanup removes the old one after the grace period ([D-081](#d-081)). There is no live or cached mode.
- Imagery is served as OGC API Tiles map tiles under `/ogc/collections/{id}/map/tiles/…`. Data rasters are served on `/pub/layers/{slug}/tiles/{z}/{x}/{y}`, because encoded values are not a standard map. TileJSON is served for both.
- Permissions are layer-level: visibility, role read, map sharing and export. Row rules do not apply.
- The build's COG can be downloaded, without a job, by anyone who may export the layer, through a signed URL with a filename. Admins can download the original file ([D-101](#d-101)). Clipping and reprojecting raster exports come later.

Reason: one published-build model for vector and raster; only standard tiles go under `/ogc`.

<a id="d-106"></a>
**D-106. Raster uploads: formats and limits.**
- Allowed GDAL raster drivers: GTiff (COG included), JP2OpenJPEG, HFA and AAIGrid, alone or zipped with their sidecars (`.tfw`, `.prj`, `.aux.xml`, `.ige`). VRT, other formats that read other files or URLs, and subdatasets are refused. The driver is checked after opening, as for vector ingest.
- Limits: `KARTA_RASTER_MAX_PIXELS` (2.5 billion), a native zoom of at most 22, the build time limit, and free temporary disk of at least three times the input, checked before starting.
- COG by URL is deferred again: GDAL's `/vsicurl/` would bypass the outbound guard (rule 13). An import by URL through a guarded download may come later.

Reason: GDAL opens almost anything; only formats that stay inside one upload are safe to open.

<a id="d-107"></a>
**D-107. Raster tiles reach low zooms; class codes are never blended. Refines [D-103](#d-103) and [D-104](#d-104).**
- Below the levels GDAL writes, which stop once the raster fits in one tile, the worker cuts the lower levels itself from the MBTiles' lowest level, down to the zoom where the raster is 8 pixels across. Each level is one to four tiles. A small raster no longer disappears when zoomed out.
- A data raster can be marked **categorical** (class codes such as land cover). Then the warp and the overviews use nearest, so no in-between codes appear at class edges. It is proposed for one 8-bit band without a colour table, and cannot be combined with elevation.
- Colour relief in the starting styles uses `resampling: "nearest"`: MapLibre's linear sampling blends data into nodata and draws a false rim at the edges. The editor offers Smooth as a choice.
- Known limit: MapLibre's hillshade has no notion of nodata, so it draws a false cliff along nodata edges.

Reason: found when the raster pages were checked in a browser.

<a id="d-108"></a>
**D-108. An API reference page, from OpenAPI documents. Extends [D-053](#d-053).**
- kartaCMS publishes three OpenAPI documents: the admin API at `/api/openapi.json` (OpenAPI 3.1), the public delivery endpoints at `/pub/openapi.json` (3.1), and the OGC API at `/ogc/api` (3.0, hand-written, unchanged).
- All three are public. The admin spec describes what an integrator can call; it holds no secrets.
- The admin panel shows them at `/docs/api` with Scalar (`@scalar/api-reference-react`, MIT), outside the signed-in layout, in the panel's theme.
- The page loads nothing from outside the deployment: Scalar's hosted proxy, CDN fonts and telemetry are off. "Try it" uses the session for `/api`, and a tile token for `/ogc` and `/pub`.
- The Scalar code is lazy-loaded in its own chunk.

Reason: integrators using API keys and tile tokens need a reference that matches the deployment they call.

<a id="d-109"></a>
**D-109. The `/api` and `/pub` specs are generated from the routes, and cannot drift.**
- Each route has a description next to its handler, reusing the zod schemas the handler already parses; zod 4 makes the JSON Schema. Routes are not rewritten for an OpenAPI framework.
- A test fails when a mounted route has no description, or a description has no route. The documents are validated as OpenAPI 3.1.
- Response shapes have zod schemas too, checked against real responses in integration tests.
- The generated documents are committed (`apps/karta-app/server/openapi/`), and CI fails if they differ from what the code produces, so every API change shows in review.
- Common errors (`400`, `401`, `403`, `404`, `409` with `{error, message}`) are shared responses; each route lists its own error codes, which are part of the contract.
- Routes used only by the panel are documented and tagged "Internal: may change without notice".
- Examples only where they help (creating a layer, a remote source, an export, the tile-token exchange), checked against the schemas.
- Of better-auth's routes, only sign-in, sign-out and get-session are described.

Reason: hand-written specs go stale; a reference that is wrong is worse than none.

<a id="d-110"></a>
**D-110. One release version.**
- The root `package.json` `version` is the release version, starting at `0.1.0`. The server reads it at start; the `karta-app` image copies that file, so there is one place to change it.
- The OpenAPI documents' `info.version` and `GET /api/health` report it.
- The API is not stable before `1.0.0`.
- Client SDKs are not part of version 1; the committed specs make them easy to generate later.

Reason: integrators need to know which API they are reading.

<a id="d-111"></a>
**D-111. One set of rules for error codes and response shapes on `/api` and `/pub`.**
- **Missing resource in the path:** 404 `<entity>_not_found`. A layer a caller can't read answers the same as a missing one. There is no bare `not_found` on `/api` or `/pub`.
- **Reference to a missing thing in a body or query:** 422 `<entity>_not_found`.
- **Conflicts:** 409 `<entity>_<field>_taken`.
- **Wrong state:** 409 `<entity>_not_<state>`.
- **Too large:** a JSON body answers 413 `body_too_large`; an uploaded file answers 413 `file_too_large`.
- **Timeouts:** 503 `<thing>_timed_out`.
- Every error body has `error` (a stable code) and `message`.
- **One layer object:** every response holding a layer holds the same `Layer` as `GET /api/layers/:id`, or a `LayerRef` (`id`, `slug`, `title`) where only a reference is needed.
- **A map's owner** is only `owner: {id, name} | null`.
- `/ogc` keeps the shapes the OGC standards define.

Reason: a stable API (D-110) needs predictable codes and shapes. Inconsistencies found while describing the API (M13) were fixed before 1.0.0.

<a id="d-112"></a>
**D-112. Switching a schedule off stops it on Hatchet's side too. Refines [D-076](#d-076) and [D-081](#d-081).**
- At start, the worker deletes the cron triggers of `cleanup` and `tile_cache_sweep` that the environment doesn't set, wherever they were made. For a schedule that is `off`, it cancels the workflow's queued and running runs.
- A failure to reach Hatchet's REST API is logged; the worker still starts and serves every other job.
- Checked against Hatchet Lite: registering a workflow again with no cron removes the cron declared in code, but not a cron made through the API, and not runs already queued.

Reason: `off` must mean no more runs, not "no more runs after whatever Hatchet still holds".
*Partly superseded by [D-279](#d-279): the schedule is in Workhorse. `off` still means no more runs.*

<a id="d-113"></a>
**D-113. Fixes from the access-control review before the first public release. Refines [D-085](#d-085), [D-100](#d-100) and [D-111](#d-111).**
- **A map with an active map key is edited only by admins**, as a public map already is. Its owner can no longer change which layers the key exposes.
- **An export is downloadable only while the caller's access rule is the one it was made under.** The export records its access rule (separately from the user's filters); a download under a different rule answers 410 `export_rights_changed`. Admins, who read every layer whole, are exempt. An export queued before the change may still be built, but not downloaded.
- **Callers under a row rule don't see whole-table metadata:** no estimated count in the item API, and no temporal or spatial extent computed over all rows in OGC API documents. They get null, or no extent.
- **Rule validation never throws on unexpected input:** operators are looked up with `Object.hasOwn`, and a stored rule that fails to validate makes only that permission count as invalid (fail closed), never the whole catalog load.
- **Saving a map answers `layer_not_found` to a non-admin for a layer they can't read**, the same as for a missing one.

Reason: a review of the access-control model (M8 and what builds on it) found these. None allowed privilege escalation or SQL injection; the first allowed a map's owner to widen what an admin's map key exposes.

## Brand

<a id="d-114"></a>
**D-114. The admin panel and the map viewer wear the Karta brand. The logo files and guidelines live in `docs/brand/`; the logo and name are not under the code licences.** Its colours, fonts, logo and remapped scales are superseded by [D-139](#d-139); the naming rule, the licence, the viewer and the map-overlay colours still hold.
- **Tokens:** one Tailwind theme file (`web/src/brand/theme.css`) shared by both pages. It names the brand colours (`primary`, `accent`, `ink`, `slate`, `cloud`, `line`) and remaps Tailwind's `blue` and `gray` scales to brand-derived shades (`blue-600` is Karta Blue `#1463FF`, `gray-900` is Ink, `gray-600` is Slate, `gray-50` is Cloud), so existing classes follow the brand. New code uses the semantic names. Red, green and amber stay Tailwind's, for status.
- **Fonts:** Inter for the interface and Space Grotesk for headings, self-hosted from npm (`@fontsource`), never from a font service. Headings (`h1`–`h3`) are Space Grotesk. The admin keeps its 14 px interface text, a deliberate deviation from the guidelines' 16 px body size, for dense tables and forms.
- **Logo:** always the karta lockup from the files, never rebuilt from text: in the sidebar, on the sign-in and invite pages and in the API reference header; the mark alone in the mobile top bar. Light sidebar on Cloud.
- **Names users read:** the interface says "Karta" (`APP_NAME` in `web/src/brand/name.ts`, the one place the SPA defines it; the HTML title takes it at build time). "kartaCMS" (`PRODUCT_NAME`) only where a reader could not tell what "Karta" refers to (a sentence naming another product called Karta, or comparing with another CMS) and in About, licence and legal text, the repository link and search-engine text; a sentence mentioning a map is not such a case. "Karta" with a capital K in sentences; "kartaCMS" exactly as written. Technical names never change: packages, services, schemas, environment variables, route prefixes, `karta_` keys, `karta-` icon sets, `karta:` metadata, CSS custom properties, identifiers in code.
- **Server and worker messages** follow the same rule: errors, job errors and the OpenAPI titles and descriptions say "Karta" (`APP_NAME` in `server/src/brand.ts` and `karta_worker/brand.py`; `karta.register_layer`'s messages through migration 0024). Two exceptions: the OGC API landing page keeps "kartaCMS" (`PRODUCT_NAME`), because GIS clients and catalogues list it beside other services, where "Karta" alone is ambiguous; better-auth's `appName` stays "kartaCMS", because better-auth shows it only as the TOTP issuer of its two-factor plugin, which is not used. The `User-Agent` sent upstream and the table comment on loaded tables identify the software and stay "kartaCMS".
- **Map overlays:** drawing tools (export box, permission area) are Karta Blue; the feature highlight is Signal Orange. Style-editor defaults and palettes for users' data are not brand colours and are unchanged.
- **Viewer:** brand colours, font and favicon only, no visible logo or badge, because it is embedded on other people's sites.
- **Licence:** the logo and the name are not licensed under AGPL-3.0 or MIT; they may be used unmodified to refer to the project (`docs/brand/README.md`). No dark mode in version 1 (superseded by [D-115](#d-115)).

Reason: one consistent identity before wider use, at the lowest cost: remapping the two colour scales changes the look without touching every screen, and self-hosting keeps a fresh install free of third-party services (as D-064 does for glyphs).

<a id="d-115"></a>
**D-115. The admin panel has a dark theme: System (the default), Light or Dark, chosen per browser. Supersedes D-114's "no dark mode".** Its palette, the button colours and the accent bar are superseded by [D-139](#d-139); the switch, the variable approach, the semantic tokens and what is not themed still hold.
- **Switch:** an Appearance section on the Account page, and a button above Sign out that cycles System, Light and Dark. Kept in local storage (`karta.theme`), not on the account, so no server change. An inline script in `index.html` sets the `dark` class on `<html>` before the first paint; on System the panel follows the OS as it changes.
- **Palette as variables:** under `.dark`, `theme.css` redefines the gray scale onto an Ink-based dark ramp, the blue tints, and the status shades in use (red, green, amber). Utilities read these variables, so screens need no `dark:` classes. Every text pair used is at least 4.5:1, links about 6.7:1 on cards.
- **Semantic tokens where one colour has two jobs:** `bg-surface` (cards, panels, inputs; was `bg-white`), `text-link` and `text-link-strong` (was `text-blue-600`/`700`, lighter in dark because Karta Blue on Ink is only 3.6:1), `bg-danger` and `bg-danger-strong` (the danger button, so `text-red-600` can lighten for error text). Buttons keep Karta Blue with white text in both themes.
- **Brand:** the logo and mark use their `-on-dark` files in dark; the accent bar stays Signal Orange.
- **Not themed:** map content (the basemap is content; users can pick the Dark basemap), and the public viewer, which stays light until an embed setting lets the host site choose. The API reference and MapLibre's controls follow the panel.

Reason: users asked for it, and the token layer from D-114 makes it a theme file plus a few renames rather than a change to every screen.

## Decisions from the Milestone 16 plan

<a id="d-116"></a>
**D-116. An admin replaces an upload layer's data by uploading a new file for it (re-ingest). Completes [D-061](#d-061).**
- **How:** the upload is created and sent as usual, and completed with `replaceLayerId` (and `sourceTable` when the file holds several tables). Completing records the job against the layer: `vector_ingest` with `layer_id`, or `raster_build` with the new upload and `layer_id`. There is no separate endpoint, because completing an upload is what queues its job.
- **Which layers:** uploaded vector and raster layers, admins only. The file's kind must match the layer's. A registered PostGIS table has Refresh instead. One replace per layer at a time: `409 replace_active` while one is queued or running.
- **What stays:** the layer's id, slug, styles, permissions, map membership and URLs. What changes: its data, its `upload_id`, its columns, extent and geometry type, and its revision (rule 4).
- **Rasters:** the new file is built into a new build (rule 7), and the pointer is swapped as a reprocess does. Settings are the layer's when they fit the new file, otherwise the proposal; the job result says which. The default style is replaced only when the kind changes between pictures and values, as for a reprocess.
- **History:** Layer detail shows the file the data came from and the earlier files, from the layer's succeeded ingest and build jobs. There is no restore button: an earlier file can be uploaded again.

Reason: a dataset that is updated every month must not lose its styles, permissions and links each time. Reusing the upload flow means one path for bytes into Karta.

<a id="d-117"></a>
**D-117. A vector re-ingest loads into a new table and swaps it in at completion; checks protect what depends on the old columns. Extends [D-049](#d-049) and [D-058](#d-058).**
- **New table, then swap:** the worker loads into a new table in the data schema (D-059 naming). In the transaction that completes the job it locks the layer, runs the checks, points the layer at the new table, refreshes its columns, geometry type, SRID and extent, sets `upload_id`, bumps the revision and sends the catalog NOTIFY. A failed or cancelled replace drops the new table and leaves the layer untouched.
- **One description of a table:** the columns, geometry type, SRID and extent come from one SQL function, `karta.describe_source`, which `karta.register_layer` now uses too, so a new layer and a replaced one are described the same way (D-058's reason).
- **Refused, with the layer untouched:**
  - the geometry family changes (point, line, polygon), because the styles would no longer draw it;
  - a file with several tables and no `sourceTable`, or a `sourceTable` it does not hold (the message lists the tables).
- **Refused unless `allowDroppedColumns`:** a row rule (of any action) that no longer validates against the new columns, or a feature-id column or time attribute that no longer exists. With the flag, those permissions are deleted and the two settings reset to none, in the same transaction, so affected roles lose access rather than widening it (fail closed, as D-055). The job result lists what was removed.
- **Warned, not refused:** a column a style reads (`["get", …]` or the visual editor's settings) that is gone. The job result lists them.
- **The old table** is recorded in `karta.retired_tables` and dropped by the `cleanup` task once it is older than the grace period (`KARTA_BUILD_GRACE_PERIOD`), when no layer points at it. So no replica's catalog cache, running export or build can still be reading it (the reasoning of D-052).
- **The worker's grants:** DELETE on `karta.permissions` and read and write on `karta.retired_tables`, only if the role exists (D-050).

Reason: loading beside the old table keeps the layer serving until the new data is complete, and the swap is one short transaction. The checks are the same ones a mode switch makes (D-055): a change that would widen access is never silent.

<a id="d-118"></a>
**D-118. After a re-ingest, a published layer is rebuilt automatically; the worker may record and enqueue this one follow-up job. Extends [D-061](#d-061) and [D-078](#d-078).**
- **Published vector layer:** in the transaction that completes the re-ingest, the worker records a `vector_tile_build` job at the current build's maximum zoom, and enqueues it after commit, exactly as `karta-app` does: if enqueueing fails, the job is marked failed and can be retried from the panel. The old build keeps serving until the new one swaps in.
- **The one module:** `karta_worker/queue.py` is the only worker module that enqueues on Hatchet, like the server's `jobs/hatchet.ts`.
- **Cached layer:** the revision bump makes old tiles unreachable; the scheduled sweep reclaims their space (rule 4, D-076).
- **Live layer:** nothing more; tiles read the new table at once.

Reason: a published layer that silently kept serving last month's file after a replace would be worse than no replace at all. Enqueueing from the worker is the smallest change that keeps the job record first (rule 8).
*Partly superseded by [D-279](#d-279): the build is added to the queue in the transaction of the replace, not after it.*

## Decisions from the Milestone 17 plan

<a id="d-119"></a>
**D-119. CSV, KML and KMZ uploads become vector layers. Extends [D-059](#d-059).**

*Refined by [D-281](#d-281): a coordinate system can be chosen for every vector file but KML, not only for a CSV.*
- **Accepted files and drivers:** `.csv` with GDAL's `CSV` driver; `.kml` with the read-only `KML` driver; `.kmz` with the same `KML` driver through `/vsizip/`, on the zip's `doc.kml`, or else its only `.kml` at the root, under the same unzip limits as a Shapefile zip. `LIBKML` is never allowed: it can follow NetworkLinks over the network. The hardening of D-059 applies unchanged.
- **CSV coordinates:** from a longitude and latitude column pair (`lon*`, `lng`, `long*`, `x`, `easting` with `lat*`, `y`, `northing`, matched without case), or from a WKT column (`wkt`, `geom*`, `the_geom`). The coordinate columns are not kept as attributes. Column types are detected, and an empty value is null. Comma, semicolon and tab separators are detected; the text must be UTF-8, with or without a byte-order mark.
- **CSV coordinate system:** WGS84, unless the uploader chooses another one in the upload dialog (`sourceSrid`, an SRID PostGIS knows; it travels in the job payload as `source_srid`, an admin's choice as in D-116). With the default, coordinates outside ±180/±90 fail the job: they look projected, and the message says to choose the coordinate system.
- **A WKT column** gives the layer the geometry type its rows share (a point, or a multi line or multi polygon); only rows of different families leave it mixed.
- **CSV rows without coordinates** are skipped, and the job result counts them (`skipped_features`). A file in which no coordinate column is found fails, and the message lists the column names looked for.
- **KML:** each folder becomes a table, like any file with several tables. `Name` and `Description` are kept as attributes. `ExtendedData`, KML styling and NetworkLinks are not read; altitudes are dropped (`-dim XY`), and the layer gets the usual starting style.
- **Not in this milestone:** Excel files (one more driver with the same rules, if someone asks), and text encodings other than UTF-8.

Reason: a spreadsheet with coordinates and a KML from Google Earth or My Maps are the files people without GIS tools have. GDAL reads both already; what matters is keeping the reading local (no network) and the coordinate rules predictable.

## Decisions from the Milestone 18 plan

<a id="d-120"></a>
**D-120. With a mail server configured, Karta emails invite and reset links, and users can ask for a reset link themselves. Completes [D-082](#d-082).**
- **Configuration:** `KARTA_SMTP_URL` (`smtp://` or `smtps://`, user and password in the URL) and `KARTA_MAIL_FROM`. Both unset: email is off, and everything works as before. One set without the other: `karta-app` refuses to start. `/api/health` says whether email is on (`"email": true`), so the sign-in page can offer "Forgot password?".
- **One module:** `src/mail/` in `karta-app`, on nodemailer, is the only code that sends mail, like the storage module (D-056). Messages are plain text with a simple HTML version, signed with the product name, and their links are built from the public app URL (rule 10).
- **Sent inline, after the commit:** creating a user or a link sends its email with a short timeout once the link is stored. The admin always gets the link back, together with the delivery: sent to the address, or failed with the reason, so they can copy the link instead. No job is recorded: one message is not worth a job, and nothing retries it.
- **Forgot password:** `POST /api/password-resets` with an email, without a session. The answer is the same whether or not the address belongs to a user; the email goes out after the answer, so timing says nothing either. Only an active user gets a link: a reset link if they have a password, otherwise an invite link, exactly the links an admin makes (D-082), and making one ends their earlier unused links. Email off: `404 email_off`.
- **Not in this milestone:** other emails (export ready, job failed, access given). The mail module makes them cheap later.

Reason: copying links by hand is fine for a handful of users and a burden past that, and a forgotten password should not need an admin. The admin keeps the link in every case, so a broken mail server never locks anyone out.

<a id="d-121"></a>
**D-121. Sign-in, the auth endpoints and forgot password are rate-limited in process, by client address and, for forgot password, by email address.**
- **The client address:** the connection's address, unless `KARTA_TRUST_PROXY=true`, when it is the last entry of `X-Forwarded-For` (the address the proxy in front saw). Compose's `prod` profile sets it, because Caddy is in front; a deployment that exposes `karta-app` directly must leave it off, or clients could choose their address.
- **Limits** (fixed windows, in memory, per replica): sign-in 10 a minute per address; every other `POST /api/auth/*` 60 a minute per address; forgot password 10 an hour per address and 3 an hour per email address. Over a limit: `429 rate_limited` with `Retry-After`. The forgot-password limit per email answers like a success, so it reveals nothing.
- **better-auth's own limiter is off.** It reads `X-Forwarded-For` whatever the deployment, so a client talking to `karta-app` directly could spread its attempts over invented addresses. One limiter, with one rule for the address, replaces it.
- **Per replica:** with several replicas a client gets the limit at each one. The docs say so; a shared store can come with a deployment that needs it.

Reason: sign-in had no limit Karta controlled, and forgot password sends mail on an anonymous request, so both need one before email is turned on. Memory needs no schema and fits the one-machine deployment.

## Decisions from the Milestone 19 plan

<a id="d-122"></a>
**D-122. A public catalogue lists public maps and layers at `/explore`; it is off until an admin turns it on.**
- **What it lists:** public maps and public layers (vector, raster and remote), never private ones, signed in or not: the panel is where signed-in users find the rest. A layer is listed whether or not a map uses it.
- **The setting:** `karta.instance_settings`, key `catalogue`: `{ enabled, title, intro }`, edited by admins in Settings › Catalogue, which shows how many public maps and layers would be listed. Off by default: making something public has meant "anyone with the link", and listing it is a separate choice. Off: the catalogue's pages and API answer 404, and the sitemap is empty.
- **Metadata:** layers and maps get `keywords` (up to 20, each up to 50 characters, trimmed, duplicates ignored without case); layers also get `contact` (free text). Edited where the title and description are edited, by whoever may edit those.
- **The API:** `GET /pub/catalogue` with `q` (title, description and keywords, `ILIKE`), `type` (`map`, `layer`), `keyword`, `sort` (`updated`, `title`) and paging, answering items and the most used keywords for filters; `GET /pub/catalogue/layers/{slug}` with a public layer's metadata and its links for developers (style, TileJSON, OGC collection when it has one). One SQL query each, on Karta's own tables; not on the tile path, so rule 2 does not apply, and a trigram index can come when a catalogue grows large.
- **The pages:** `/explore` (search, filters, sort) and `/explore/layers/{slug}` (a preview map, the metadata, the developer links and how to add the layer to QGIS) are part of the public viewer page (D-073), not the admin SPA: light, no sign-in, small. A public map's entry opens the existing viewer at `/m/{slug}`.
- **Not now:** a machine-readable catalogue (OGC API Records, DCAT, CSW) and downloads from the catalogue (exports keep their permission, D-097).

Reason: an organisation that publishes data needs a place where people find it without being sent a link. Off by default keeps "public" meaning what it meant.

<a id="d-123"></a>
**D-123. Thumbnails are captured in the browser and stored as new objects; nothing is rendered on the server. Keeps [D-033](#d-033).**
- **Capture:** the map editor captures its canvas when a map is saved; Layer detail has "Use this view as the thumbnail" on its preview. The browser downscales the picture (at most 640 × 400, WebP where the browser encodes it, else PNG or JPEG) and uploads it. If a basemap from another origin taints the canvas, no thumbnail is sent and the catalogue shows a placeholder.
- **Storage:** `PUT /api/maps/:id/thumbnail` and `PUT /api/layers/:id/thumbnail` take the image bytes (PNG, JPEG or WebP, checked by their first bytes, at most 512 KiB) from whoever may edit the item, and store it under a new key, `thumbnails/<new id>`, never reused (rule 7). The row's `thumbnail_id` and `thumbnail_type` point at it; the old object is left for `cleanup`, which deletes thumbnails no row points at once they are older than the grace period. Saving a thumbnail does not bump a revision: it changes no tile.
- **Serving:** `GET /pub/thumbnails/{id}` streams the object through `karta-app` only while a public map or layer points at it (else 404), with `Cache-Control: public, max-age=31536000, immutable`, since the id never names other bytes. The panel reads the same route for its own public items; private items show no thumbnail outside the editor.

Reason: lists without pictures look empty, and a browser that has just drawn the map can take its picture for free. Streaming a small image through the app avoids signed URLs that change on every page view and so defeat caching.

<a id="d-124"></a>
**D-124. Search engines get titles, descriptions and preview tags from the server, plus `robots.txt` and `sitemap.xml` at the root. Extends [D-053](#d-053).**
*Partly superseded by [D-244](#d-244): `/llms.txt` is a third root file.*
- **Tags:** when `karta-app` serves the viewer page for `/explore`, `/explore/layers/{slug}` or `/m/{slug}`, it fills in `<title>`, `<meta name="description">`, Open Graph and Twitter card tags (with the thumbnail's absolute URL), and a canonical link, from the item's title and description, escaped. A public map's tags are filled in even when the catalogue is off, for link previews; pages are `noindex` unless the catalogue is on. A private or unknown item gets the generic page, always `noindex`.
- **Root files:** `/robots.txt` and `/sitemap.xml` are served by the roles that serve the SPA (`api`, `all`), mounted before the SPA fallback. With the catalogue on, robots allows `/explore` and `/m/`, plus what those pages load (`/assets/`, `/pub/catalogue`, `/pub/thumbnails/`), and names the sitemap, which lists `/explore`, each public layer's page and each public map's viewer with its last change; off, robots disallows everything and the sitemap is empty. They are the only routes outside the three prefixes besides the SPA's own pages.
- The text uses `PRODUCT_NAME` where a search engine reader needs it (D-114).

Reason: a catalogue nobody can find through a search engine does half its job, and link previews in chat apps need the same tags.

## Decisions from the Milestone 20 plan

<a id="d-125"></a>
**D-125. Users with the `write` permission edit the features of upload layers: attributes, geometry, add and delete. Partly supersedes [D-051](#d-051) and [D-087](#d-087); completes [D-083](#d-083).**

*Partly superseded by [D-172](#d-172): a personal key with write access edits features too.*

- **Which layers:** vector layers whose table Karta owns in the data schema (from an upload, [D-048](#d-048)) and that have a feature id. Live, cached and published layers alike. Registered PostGIS tables stay read-only: writing to a user's table would need the database owner's grant (rule 1), and that is a later milestone. Refused with `409 replace_active` while a replace of the layer is queued or running, since the replace would discard the edit.
- **Who:** admins always. A role gets `write` per layer, beside `read` and `export`; like export ([D-099](#d-099)), it needs `read` and uses the read permission's row rule. A role can then change only rows its rule lets it read, and an insert or update whose new values leave the rule is refused with `403 out_of_scope`, checked in the same transaction (like `WITH CHECK`). The seeded Viewer role has no write. An API key never writes.
- **API:** `GET`, `PATCH` and `DELETE /api/layers/:id/items/:fid` and `POST /api/layers/:id/items`, on the item API ([D-090](#d-090)). Geometry is GeoJSON in WGS84; the server transforms it to the column's SRID, makes it multi when the column is, and refuses a wrong geometry family, a wrong dimension or an invalid geometry (`400 invalid_geometry` with PostGIS's reason). Values are checked against the column types by PostgreSQL itself (`400 invalid_value`, naming the attribute). The feature id column is never written; a new row gets it from the table's default. One statement per change, identifiers quoted, values bound. OGC API Features stays read-only (no OGC Transactions).
- **Conflicts:** each item carries an `etag`, a hash of the whole row computed in SQL (no column is added). `PATCH` and `DELETE` require `If-Match`; the change is made only when the row still has that hash, otherwise `412 edit_conflict` with the row as it is now (or null when it is gone or out of scope).

Reason: correcting data where people look at it is the most asked-for feature after publishing. Tables Karta owns can be written without touching rule 1, and the existing row rules give organisations per-area editing for free.

*Partly superseded by [D-166](#d-166): `write` follows the rules of the teams that grant it, not the reader's rule.*

<a id="d-126"></a>
**D-126. A saved edit bumps the layer revision. Amends rule 4 and [D-051](#d-051); reuses [D-118](#d-118).**
- **Four things bump `layers.revision`**, in the same transaction as the change: a re-ingest, a change to layer configuration that alters tile contents, the refresh action, and a saved feature edit. The catalog NOTIFY goes in the same transaction.
- **Cached:** the bump makes old tiles unreachable, and a `stale` purge is recorded as for refresh. **Published:** a `vector_tile_build` at the current build's maximum zoom is recorded and enqueued after commit, unless one is already queued and not yet running, so a burst of edits makes at most one waiting build. The old build serves until the new one swaps in, and the panel says so. **Live:** nothing more.
- No per-tile purge: finding the tiles an edit touches at every zoom is easy to get wrong, and a bump is always correct.

Reason: rule 4 makes every cache key carry the revision, so a bump is the one change that can never serve a stale tile.

<a id="d-127"></a>
**D-127. The app may insert, update and delete rows in tables the worker creates; it still never changes their structure. Amends [D-050](#d-050) and rule 14.**
- When the worker creates a table in the data schema, it grants `SELECT, INSERT, UPDATE, DELETE` on it, and `USAGE` on its id sequence, to `karta_app`, in the ingest transaction, only if the role exists.
- At start, the worker grants the same on every table and sequence it owns in the data schema, so tables made before this milestone become editable. It is idempotent and skipped when `karta_app` does not exist.
- The Compose init script's default privileges grant the same. `karta_app` never gets DDL, so only the worker creates, alters or drops tables.

Reason: the worker owns these tables, so only it can grant on them; a migration runs as the owner role and cannot.

<a id="d-128"></a>
**D-128. Every saved edit is logged in `karta.feature_edits`, which admins read.**
- One row per edit, in the same transaction: layer, feature id (as text), `insert`, `update` or `delete`, the user, the time, and the feature before and after as GeoJSON in WGS84. Deleting a layer deletes its log; deleting a user keeps their edits with no user.
- `GET /api/layers/:id/edits` (admins), newest first, paged by cursor. Layer detail shows it as Edit history. No automatic pruning in this milestone.

Reason: once several people edit, the first question is who changed what and when.

<a id="d-129"></a>
**D-129. Editing in the panel happens on the Data tab, with terra-draw for geometry.**
- The Data tab's table opens a feature form (attributes by type) to edit or delete a row; the map beside it gets an edit mode that draws new points, lines or polygons (the layer's geometry family) and reshapes the selected feature's geometry. Saving sends one request and reports a conflict, an out-of-scope value or an invalid geometry in the form.
- Selecting a row draws its real geometry, not its bounding box.
- terra-draw, with its MapLibre adapter, is a new dependency of the web package: it is maintained and supports MapLibre directly; `maplibre-gl-draw` is a fork of an old Mapbox plugin. It loads only when edit mode opens.
- Layer detail tells a non-live layer's editor when the change shows: at once (live), on the next tile request (cached), or after the rebuild (published).

Reason: one place to find and fix a row, with the table and the map side by side, keeps editing out of the other tabs.

## Decisions from the Milestone 21 plan

<a id="d-130"></a>
**D-130. A backup is the `karta` database, the storage prefix and `.env`, taken in that order; Hatchet is not backed up.**
- **Database:** `pg_dump -Fc` of the whole `karta` database by default, so users' own tables in it come along; `--karta-only` dumps only the `karta` and data schemas, for owners who back up their tables themselves. The tile cache's rows are left out (`--exclude-table-data`): it is unlogged and rebuilds itself (D-074).
- **Storage:** every object under the prefix, copied with rclone, run as a pinned container on the Compose network, configured from the storage settings in `.env` (rule 5). Never the bucket root.
- **Order:** the dump first, then storage. Keys are never reused (rule 7) and nothing a row points to is deleted within the grace period (D-052), so every object the dump references is still there when storage is copied, as long as the copy finishes within the grace period.
- **`.env`:** copied into the backup unless `--no-env`, since `KARTA_AUTH_SECRET` and `KARTA_SECRETS_KEY` cannot be recovered; the backup is then as secret as `.env`, and the script says so.
- **Hatchet:** not backed up. The `jobs` table is the record (rule 8), and the worker re-creates its schedules at every start (D-112). A restore makes a new Hatchet token, and marks jobs that were queued or running at backup time as failed ("Interrupted by a restore. Retry it."), since their runs are gone.
- **Point-in-time recovery** (WAL archiving) is left to operators of large deployments, with a pointer to PostgreSQL's documentation; it is not scripted.

Reason: these three hold all state that cannot be rebuilt. Rule 7 makes a consistent backup possible without stopping the app.
*Partly superseded by [D-279](#d-279): the job queue is in the same database, and the backup leaves its schema out. There is no token.*

<a id="d-131"></a>
**D-131. Restore is a script that replaces the database and fills an empty storage prefix on a stopped stack; upgrades only go forward.**
- `scripts/restore.sh BACKUP` runs with `karta-app` and the worker stopped (it refuses otherwise), after a typed confirmation or `--yes`. A whole-database backup drops and re-creates the `karta` database from the dump (with its grants); a `--karta-only` one replaces the two schemas. Storage is copied into the prefix, which must be empty unless `--force`. Then it starts Hatchet, creates its token, and prints how to start the stack.
- If `.env` is missing it is taken from the backup; if it exists and its `KARTA_AUTH_SECRET` or `KARTA_SECRETS_KEY` differ from the backup's, the restore refuses unless `--force`, because sessions and stored proxy secrets would break.
- **Upgrade:** read the changelog, back up, change the image tags, `docker compose --profile prod up -d`; migrations run at start under a lock. There is no downgrade: restore the backup taken before the upgrade, with the old image tags.
- CI proves the round trip: after the smoke test it makes a published layer and a public map, backs up, removes every volume, restores, and checks that they still serve.

Reason: a restore that has never run is a hope, not a backup. Replacing the database whole avoids merging into a half-initialised one.

## Decisions from the Milestone 22a plan

**D-132. Refresh also captures a table's columns again, and refuses what would widen access. Extends [D-051](#d-051) and [D-117](#d-117).**
- **What it reads:** on a vector layer read from a table (a registered table or an upload's), Refresh reads the columns, geometry type, SRID and extent again through `karta.describe_source`, the same description registration and a re-ingest use (D-117), and bumps the revision, in one transaction with the layer row locked. A column the owner added later then reaches tiles, features, row rules and styles. One action, not a separate "Update columns": it is easier to explain, and capturing the columns of an unchanged table changes nothing.
- **Refused, nothing changed:**
  - the geometry column now holds another family (point, line, polygon), because the styles would no longer draw it (409 `geometry_family_changed`);
  - Karta can no longer read the table or its geometry column (409 `source_unreadable`);
  - a remote layer: its data is not in Karta (409 `not_refreshable`).
- **Refused unless `allowDroppedColumns`:** a row rule of any action that no longer validates against the columns, or a feature-id column or time attribute that is gone (409 `columns_no_longer_fit`, naming the columns and roles). With the flag, those permissions are deleted and the two settings reset to none in the same transaction, so a role loses access rather than gaining the whole layer (fail closed, as D-055 and D-117).
- **Reported, not refused:** columns added, removed or retyped, a changed geometry type or SRID, and styles that read a column that is gone. The answer carries them as `columns`.
- **A published layer's Rebuild** refreshes first, because the build reads the columns the layer records.
- **The permissions lists** (a layer's and a role's) mark a row rule that no longer fits with `ruleFits: false`. It is checked against the table's live columns in the system catalogs, so it shows before anyone refreshes; this is the admin path, never the tile path (D-044), which already denies such a rule.

Reason: an owner's later column must be reachable without deleting and registering the layer again, which would lose its styles, maps and permissions. The checks are the ones a replace makes, so a change of the table never widens access silently.

## Decisions from the Milestone 22b plan

<a id="d-133"></a>
**D-133. A map can be shared with roles; an admin's share grants the map's layers, an owner's never widens access. Refines [D-071](#d-071), [D-085](#d-085) and [D-113](#d-113).**
- **What it is:** a row per map and role in `karta.map_roles`, with `grants`: true when an admin made it. Admin roles can't be chosen, because admins read every map. Members of a role see the maps shared with it in their maps list and open them read-only, in the panel and in the viewer at `/m/<slug>` with their session.
- **Through the map (`?map=`, D-071), for a role it is shared with:** a layer the role has a permission on reads as that permission, so row rules still apply (the reader is a signed-in role, not anonymous). A layer the role has no permission on reads whole when an admin made the share, and not at all when the owner did. A rule that doesn't fit, or a rule on a layer that isn't live, still denies (D-086).
- **Who shares:** admins, on any map. A non-admin owner, on their own map while they may edit it, and only with roles that can already read every layer on it (409 `role_cannot_read` otherwise). Their share grants nothing, so a later permission change never leaves it wider than the role's own access.
- **An admin's share that grants layers asks first:** when the role can't read some of the map's layers, the API refuses with 409 `share_grants_layers` naming them, unless the request says `grantLayers: true`. The Share dialog lists them, as Make public does (D-071).
- **Editing:** a map with a share an admin made is edited by admins only, as a map with an admin's key (D-113): the owner adding a layer would widen what the share grants.
- **The tile path** reads the shares from the cached map (role id → grants), loaded with the catalog and invalidated by the map's NOTIFY: no database round trip (D-044).

Reason: organisations share maps with teams, not only with everyone or by key. Grants follow who made the share, so a non-admin's sharing never reaches data their colleagues couldn't already read.

*Partly superseded by [D-168](#d-168): an admin's share grants the layers it was confirmed for, not every layer the team has no permission on.*

*Partly superseded by [D-165](#d-165): maps are shared with teams. The rules are otherwise unchanged.*

## Decisions from the Milestone 22c plan

<a id="d-134"></a>
**D-134. The viewer searches the text attributes an admin marks searchable, through the map and under the reader's access. Extends [D-087](#d-087).**
- **What is searchable:** a layer's `search_attributes`, chosen by an admin among its text attributes (at most 10) in the layer's Features settings. Empty, the default, means the layer is not searched. It changes no tile, so no revision bump. A column that is later dropped (D-132) is skipped when searching.
- **Where:** `GET /pub/maps/{slug}/search?q=`, in `/pub` (rule 11): it is kartaCMS's own, not an OGC API. The caller is the one the tile path knows (anonymous, token or key), and each layer is read through the map (`?map=`, D-071, D-133) by `layerAccess`, exactly as its tiles are. A layer the caller can't read is not searched, and its row rule is compiled into the query.
- **How:** the data service's item query (D-087) with one more filter, `any` of `contains` on the searchable attributes (case-insensitive substring, the row-rule operator). No new SQL path and no index: the operator adds one if a table is large (rule 1: kartaCMS never does).
- **Limits:** `q` is 2 to 100 characters; 5 results per layer, at most 10 layers per map; 60 searches a minute per client address (in process, as D-121). Each result is the layer, the feature id, the matched attribute and value, and the feature's WGS84 box, so the viewer flies to it and opens its popup.

Reason: finding a feature by name is the first thing a map's reader asks for. Going through the item query keeps one access path, row rules included, and the admin's opt-in keeps unindexed columns and private ones out unless chosen.

**D-135. Place search is off until the operator sets a geocoder, which karta-app calls itself. Follows [D-064](#d-064)'s spirit and rule 13.**
- **Setting:** `KARTA_GEOCODER_URL`, a URL template with `{query}` (and optionally `{lang}`), answering GeoJSON: Nominatim with `format=geojson`, Photon and Pelias all do. Unset, the viewer shows no place search: a fresh install calls no third-party service.
- **Through karta-app:** `GET /pub/geocode?q=` fills the template and fetches it through the outbound guard (rule 13: no private addresses unless the operator sets `KARTA_OUTBOUND_ALLOW_PRIVATE`, as for remote basemap styles; never metadata addresses; 5 s timeout, 1 MiB, 3 redirects). It answers a normalised list of a label, a point and a box. A self-hosted geocoder inside the deployment works, readers' addresses are not sent to a third party, and one shape serves all three APIs.
- **Limits:** 30 a minute per client address; answers cached in memory for 10 minutes. The operator picks a provider whose usage policy fits (the public Nominatim allows 1 request a second).

Reason: places help readers find their way, but a default third-party geocoder would send every query out of the deployment. An operator who wants it names one, and karta-app keeps the guard it has for every other outbound request.

**D-136. Measuring and a PNG of the view are done in the browser. Within [D-033](#d-033).**
- **Measure:** distance and area tools in the viewer: clicks add points, a double click or Enter ends, Escape clears. Distances are great-circle, areas spherical (the WGS84 mean radius), shown in m and km, m², ha and km². Nothing is sent to the server.
- **PNG:** "Download PNG" saves the current view from MapLibre's canvas, with the map's title and the attribution drawn on it. Nothing is rendered on the server, so D-033 holds.

Reason: both are expected of a web map viewer and need no server: the browser already has the geometry and the pixels.

## Decisions from the Milestone 22d plan

<a id="d-137"></a>
**D-137. An operator can add sign-in with one OpenID Connect provider; it is another way to get the same session. Lifts "OAuth/OIDC stays out of version 1" from [D-045](#d-045).**
- **What it is:** better-auth's generic OAuth plugin, provider id `oidc`, configured only from the environment: `KARTA_OIDC_ISSUER` (its discovery document), `KARTA_OIDC_CLIENT_ID`, `KARTA_OIDC_CLIENT_SECRET`, and optionally `KARTA_OIDC_NAME` for the button and `KARTA_OIDC_SCOPES`. Authorization code flow with PKCE; the ID token is verified against the provider's keys, with a nonce. The redirect URI is `<app>/api/auth/callback/oidc`. Unset, nothing changes.
- **The same session afterwards:** a cookie session for `/api`, exactly like a password sign-in. The tile path, tokens and keys don't change (D-044). Signing out ends Karta's session only, not the provider's.
- **Password sign-in stays** for everyone who has a password, the first admin included, so a broken provider never locks the operator out.
- **Existing users are linked by email** on their first sign-in with the provider, when the provider says the email is verified (`email_verified`). An admin entered the local address, so it counts as attested. Providers that send no such claim (Entra ID) need `KARTA_OIDC_TRUST_EMAIL=true`, which the operator sets only for a provider whose emails are its own. A disabled user still can't start a session.
- **Accounts just in time: off by default** (`KARTA_OIDC_CREATE_USERS`). Off, someone with no Karta user is refused. On, a new user gets the role named by `KARTA_OIDC_DEFAULT_ROLE`, which must not be an admin role, or the role their groups map to.
- **Groups to roles, optional, re-read at every sign-in:** `KARTA_OIDC_ROLE_CLAIM` names the claim (a dotted path, such as `groups` or `realm_access.roles`), and `KARTA_OIDC_ROLE_MAP` is a JSON object from group to Karta role name, first match winning. With it set, the provider owns the role of everyone who signs in with it: a user with no mapped group gets the default role, or is refused without one. A mapping may name an admin role, because the operator wrote it. The last active admin is never demoted by a sign-in; the change is logged instead. Roles set by hand stay for users who sign in with a password.

Reason: organisations want their existing accounts, and removing someone from the directory should end their access. One provider from the environment covers that without a settings UI holding secrets. The defaults change nothing until the operator opts in, and keeping passwords means the IdP is never a single point of failure for the operator.

*Partly superseded by [D-167](#d-167): the role map names the four fixed roles, and a second map gives teams.*

## Decisions before the 0.2.0 release

<a id="d-138"></a>
**D-138. The migrations are rewritten once, before 0.2.0: each object is created in its final form in the migration that introduced it.**
- **The fold:** a later migration that changed an earlier one's object (added columns, constraints or indexes to its table, values to its enum, replaced its function, widened its grants) was folded back into it. Migrations left empty went: 32 became 23. A foreign key to a table created later stays with that table, as drizzle-kit writes it. Hand-written upgrade steps that did nothing on a fresh database (renaming the seeded Editor role) went too.
- **How:** each generated migration and its snapshot were produced by drizzle-kit's own diff, from the final snapshot filtered to what exists at that step, so the last snapshot is unchanged and `db:generate` finds nothing to do. Hand-written migrations were folded by hand.
- **Checked once:** a database built from the old chain and one built from the new had the same tables, columns, types, defaults, constraints, indexes, enum values, functions, privileges, default privileges and seed rows. Only the column order of four tables differs; it now follows `src/db/schema.ts`.
- **No upgrade path:** nothing ran 0.1.0, so a 0.1.0 database is not upgraded; it is recreated.

Reason: superseded steps (a function rewritten twice, an Editor role renamed, columns added one milestone at a time) made the migrations harder to read than the schema they build. Nothing is deployed, so the history can still be cleaned up without cost.

## Decisions from the brand change

<a id="d-139"></a>
**D-139. Karta has a new brand: a tiled lowercase k in earth colours, Moss as the primary colour and Plus Jakarta Sans for headings. Supersedes the brand parts of [D-114](#d-114) and [D-115](#d-115).**
- **Source:** `docs/brand/` holds the new logo files, guidelines and tokens. The guidelines also record the four choices below, so the guidelines and `web/src/brand/theme.css` agree.
- **Scales named by role:** Tailwind's `blue-*` and `gray-*`, remapped since D-114, are renamed `primary-*` and `neutral-*` (a separate commit with no visual change), so a rebrand changes values, not class names. Tailwind's own `blue` and `gray` are free again. `primary-600` is Moss `#3F4A2A`, `primary-400` Sage; `neutral-50` is Paper, `100` Sand, `200` Line, `600` Stone, `900` Ink. The page is Paper, the sidebar Sand, cards white.
- **Links:** Moss on white is 9.4:1, but against Ink body text only 1.45:1, so colour alone does not mark a link. Links inside running text are underlined (`link-inline`: thin, offset, darker on hover). Menu items, buttons and row actions are not.
- **Active-menu bar:** Clay in light (5.6:1 on Sand) and Ochre in dark (7.8:1 on the sidebar). Ochre on Sand is 1.9:1, too faint.
- **Text on the primary:** a new `on-primary` token, white in light (9.4:1), Ink in dark, where the primary is `#A6B276`, the lighter green of the on-dark logo (Ink on it 6.0:1, 7.1:1 against a card). Moss would barely show as a button on dark surfaces, and Ink on Sage is only 3.6:1.
- **Dark palette:** brown-blacks from Soil and Ink replace the Ink-blue ramp: page `#17120E`, sidebar `#1E1813`, cards `#271F19`; text `#F6F0E5` (14.3:1 on a card), secondary `#B3A38E` (6.6:1), placeholders and icons `#958571` (4.5:1), links `#B8C68A` (8.9:1). Every pair is at D-115's level or above. Status colours keep their dark tints.
- **Fonts:** Plus Jakarta Sans for headings, self-hosted (`@fontsource-variable`), replacing Space Grotesk; Inter unchanged.
- **Logo and icons:** the new lockup, mark and their `-on-dark` files; the favicon is the small mark on Sand; the browser theme colour is Moss.
- **Map overlays stay blue and orange:** drawing tools `#1463FF`, the feature highlight `#FF7A1A`. They are no longer brand colours, so they are named `map-draw` and `map-highlight` (`MAP_DRAW`, `MAP_HIGHLIGHT` in `brand/colors.ts`); the brand's browns and greens disappear on most basemaps.

Reason: the brand was redesigned. Naming the scales by role makes this the last rebrand that touches every screen; the four choices fix contrast problems the new colours would otherwise bring.

## Decisions from the Base UI pass

<a id="d-140"></a>
**D-140. Where Base UI has a component, the admin panel and the public catalogue use it, through wrappers in `web/src/ui/`, rather than a native element or a hand-built one. Extends [D-041](#d-041).**
- **Covered:** Select, Combobox, Checkbox, RadioGroup and Radio, Switch, Slider, NumberField, Toggle and ToggleGroup, Fieldset, Collapsible (was `<details>`), Tooltip (on icon-only buttons, through `IconButton`), Input and Field, Button, AlertDialog (confirmations, which ask, so they are `alertdialog`), Dialog, Toast (one global manager, so `showToast` works outside React), Progress.
- **Long lists:** a Select with more than 15 options becomes a searchable Combobox. An option whose value is the empty string (Any, Default) works: Base UI reads `""` as no value, so the wrapper maps it to an internal value.
- **Kept native, on purpose:** `<form>`, because Base UI Form refuses to submit while a field is marked invalid, and our fields show server errors that the user fixes and resubmits; file inputs and the colour picker, which Base UI does not have; tabs that are page links; `title` on truncated text, where a tooltip would not be reachable by keyboard.
- **The map viewer stays native:** it is embedded on other sites, and its few controls (a layer checkbox, tool buttons) don't justify adding Base UI to every embed.
- **Styling:** screens pick a wrapper and a variant and never style Base UI parts, so light and dark come from the theme alone.

Reason: one set of accessible, consistently styled controls, themed once, instead of native elements that look different on every browser and hand-built ones that each get keyboard and ARIA details slightly differently.

## Decisions from the sidebar pass

<a id="d-141"></a>
**D-141. The sidebar is shorter: pages that belong together share one item with tabs, Basemaps is an asset, and the theme is chosen only on the Account page. Changes the sidebar of [D-115](#d-115).**
- **People** (admins): Users and Roles, as tabs of one item. API keys stays its own item, because everyone has keys.
- **Files**: for admins, Uploads then Exports; everyone else has only Exports, with no tab row. `/files` opens the first tab the user has. Exports are not filed under Uploads, which would hide them from non-admins.
- **Jobs** moves to the top level for admins; with Uploads gone, an Activity section would hold one item.
- **Basemaps** moves from Settings to Assets, beside Icons and Fonts: shared pieces that maps and styles use, all admin-only. It does not go under Layers, which every user sees.
- **Theme**: the sidebar button that cycled System, Light and Dark is removed; the Account page's picker under Appearance is the one place to set it.
- **URLs**: `/files/exports`, `/files/uploads`, `/jobs` and `/assets/basemaps` replace `/exports`, `/activity/uploads`, `/activity/jobs` and `/settings/basemaps`. Nothing is deployed, so the old URLs are not redirected. People keeps `/access/users` and `/access/roles`.
- **Tabs are pages**: each tab is a link with its own URL, through `PageTabs` in `web/src/ui/`, the same row Layer detail uses.

Reason: admins had 14 sidebar items in five sections. Grouping related pages and dropping a control the Account page already has leaves 12, in four, without hiding anything; non-admins keep the same five.

## Decisions from the feedback and loading pass

<a id="d-142"></a>
**D-142. Results of actions are toasts, loading looks like what is coming, and the main area carries a Klee-like mosaic. Extends [D-140](#d-140) and [D-139](#d-139).**
- **Toasts** (Base UI Toast, one global manager): the result of something the user did (save, delete, make default, enable or disable, revoke, refresh, cancel, retry) is a toast, success or error, never an inline notice. Errors stay until dismissed and are announced at once; the rest close after 8 s and pause on hover.
- **Inline, on purpose:** a page that could not load (nothing else to show, and a toast would vanish), errors inside an open dialog or form (beside the field to fix, the dialog stays open), and standing explanations such as "Email is off" or the row-rule warnings. The embeddable map viewer is unchanged.
- **Loading:** tables and lists show a skeleton shaped like their rows (`TableSkeleton`), the maps grid card skeletons (`CardGridSkeleton`), each one labelled status. Buttons that do work show the `busy` spinner; a control that saves as soon as it changes (a checkbox, radio or switch) shows "Saving…" with a spinner beside it (`Saving`). Maps keep a spinner over their own area. Tailwind's `animate-pulse` and `animate-spin` are enough; no library.
- **Reduced motion:** every pulse and spin is `motion-safe:`, so people who turn motion off see still placeholders.
- **Decoration:** the main area's bottom-right corner carries three wavy bands laid as a mosaic of uneven tiles, with slightly painted edges, in Wheat, Ochre, Sage, Clay, Moss and Soil, after Paul Klee's square paintings (`layout/Decoration.tsx`). It sits behind the content at 25 % opacity (15 % in dark), fades toward the left and top, is hidden from screen readers, takes no clicks, and is left out of the full-screen map editor. It is drawn the same on every load.

Reason: inline notices pushed the page around and lingered after they mattered; a centred spinner says nothing about what is coming. The corner the content rarely reaches was empty, and the brand comes from the same paintings.

## Decisions from the table pass

<a id="d-143"></a>
**D-143. Lists in the admin panel are one `DataTable` on TanStack Table: sortable, searchable, filterable and paged, with the view in the URL. Lists that grow (jobs, uploads, exports, layers) page, sort and filter on the server.**
- **Library:** `@tanstack/react-table` (headless, about 15 KB gzipped, no dependencies). It holds sorting, filters, paging and column visibility; the kit (`web/src/ui/DataTable.tsx`) draws the table with the theme and Base UI controls.
- **What a table has:** sortable headers, a search box, per-column filters (Selects), a footer with "1–50 of 1,234", page buttons and a page size (25, 50, 100), a column menu kept per browser, a sticky header, the loading skeleton, the empty state, and "No matches" with "Clear filters". Sorting, search, filters and the page are in the URL (`?q=&sort=&page=&size=` and each filter), so links and Back keep the view. Polled lists keep their page while refreshing.
- **Server mode** for jobs, uploads, exports and layers; **client mode** (the same table, sorted and paged in the browser) for users, roles, API keys, basemaps, fonts and icons, which stay small.
- **List queries** (the catalogue's names, D-122): `limit` (1 to 200, default 50), `offset` (0 to 100 000), `sort` (one allowed field, `-` in front for descending; ties broken by id), `q` (1 to 200 characters, case-insensitive substring, `%` and `_` taken literally), and the list's filters, each one value or several separated by commas. The answer adds `total`, the rows that match before paging. Anything else is `400 invalid_query`.
- **Jobs** lose the cap of the 50 newest: every job can be reached. **Layers** without `limit` still answer every layer the caller reads, as the pickers need; the list is filtered by permission first, then filtered, sorted and paged in memory (the catalog of layers stays small).
- **Not yet:** selecting rows for bulk actions, the Data tab (its columns come from the layer and it already pages on the server), CSV download of a list.

Reason: jobs past the 50th were unreachable, and the other lists returned everything, unsorted except by date, each table built by hand with its own markup.

## Decisions from the deployment pass

<a id="d-144"></a>
**D-144. Compose is building blocks combined into presets, so each part (PostgreSQL, storage, Hatchet, worker, app, Caddy) can run on its own machine or come from a provider. Supersedes [D-040](#d-040).**
- **Blocks** in `deploy/compose/`, one per part: `postgres.yaml`, `storage.yaml` (RustFS and the bucket setup), `hatchet.yaml` (Hatchet Lite), `worker.yaml`, `app.yaml`, `caddy.yaml`, `dev.yaml` (the dev worker with its source mounted, Mailpit, sample data). A block declares no `depends_on` on another block, because Compose rejects a project in which a service waits for one that is missing. Paths in a block start from the repository root.
- **Every connection comes from the environment**, defaulting to the bundled service: the database URLs, `HATCHET_DATABASE_URL` (Hatchet Lite's own), `KARTA_STORAGE_ENDPOINT`, `HATCHET_CLIENT_HOST_PORT`, `HATCHET_CLIENT_TLS_STRATEGY` and `HATCHET_CLIENT_SERVER_URL`. karta-app reads that last one too, so one setting points both at Hatchet's REST API.
- **Presets** at the root include blocks and declare the start-up order between the services they hold:

  | File | Holds | For |
  |---|---|---|
  | `compose.yaml` | everything and Caddy | one machine ("singlepack"); a plain `docker compose up` |
  | `compose.dev.yaml` | PostgreSQL, storage, Hatchet and the dev block | development; the app's dev servers run on the host |
  | `compose.utils.yaml` | PostgreSQL and storage | backing services, when no provider gives them |
  | `compose.hatchet.yaml` | Hatchet Lite | |
  | `compose.worker.yaml` | the worker | a worker machine |
  | `compose.full.yaml` | app, worker and Caddy | Karta against services run elsewhere |

- **Combining:** `COMPOSE_FILE` in `.env` lists the files, separated by `:` (e.g. `compose.full.yaml:compose.hatchet.yaml`), so a plain `docker compose` command acts on the combination. The first file is a preset at the root; a block may follow it (`compose.worker.yaml:deploy/compose/app.yaml` is Karta without Caddy). Compose profiles are gone.
- **Waiting at start:** karta-app and the worker wait up to two minutes for PostgreSQL (and the worker for Hatchet), logging what they wait for, so a combination with no declared order, or a managed database briefly away, needs no restart. A refused password or a missing database still stops them at once.
- **Caddy** always serves the app. It serves the storage site, proxied to RustFS, only when `KARTA_CADDY_STORAGE=on` (`compose.yaml` sets it); `KARTA_CADDY_STORAGE_UPSTREAM` names RustFS elsewhere. With a provider's S3 the public storage URL is the provider's.
- **Bringing your own:** `scripts/db-setup.sh` runs the bundled database's setup (`deploy/postgres/setup.sql`: roles, the `karta` and `hatchet` databases, PostGIS, schemas, default privileges) against any PostgreSQL through an admin URL; the bundled image runs the same file. The single-URL setup (D-050) still works. `scripts/storage-setup.sh` creates a bucket and its CORS rules on any S3 endpoint, as `rustfs-init` does.
- **`.env` is what the containers see.** The host's dev server, tests and `db:migrate` read `.env`, then `.env.dev`, which holds the addresses as the host sees them (`127.0.0.1`). `.env.dev.example` is its template.
- **Backup and restore** work on the bundled PostgreSQL and RustFS; with a provider's, they stop and point to the provider's backups.
- The bundled PostgreSQL may be reached from another machine through `KARTA_BIND_ADDRESS`, on a private network only: it has no TLS.
- **Never run the dev worker beside another worker on the same Hatchet**: two workers with different code would pull from one queue.

Reason: most operators already have managed PostgreSQL and S3, and some want Hatchet Cloud or workers on more machines. With every address hardcoded to a bundled service and profiles that can only add services, none of that worked without editing the file.

*Amended by [D-147](#d-147): the presets moved to `deploy/`, the blocks pull the published images, and the bundled PostgreSQL is `imresamu/postgis`.*
*Partly superseded by [D-279](#d-279): there is no block and no preset for Hatchet.*

## Decisions from the enterprise UI pass

<a id="d-145"></a>
**D-145. The admin panel gains a command palette, page headers with breadcrumbs, a dashboard home with a guided tour, bulk actions in tables, an audit log and live job notifications.**

*Refined by [D-173](#d-173): an audit entry also names the API key.*

- **Command palette**: Ctrl+K or ⌘K (also `/` outside a field) opens it anywhere in the shell. It lists the pages the user may open, actions (new layer, upload, invite, theme, the tour, sign out) and live results: layers and jobs through the D-143 `q`, maps and users matched in the browser. The last 5 picks are kept per browser. Base UI Dialog and Autocomplete.
- **Page header**: `PageHeader` takes breadcrumbs (on nested pages only; a sidebar section is not a page), status badges beside the title, and a "⋯ More actions" menu, where destructive page actions go (Delete layer).
- **Dashboard** at `/`; the maps list moves to `/maps`. Stat tiles from `GET /api/stats` (admin-only figures are null for others), cards for failed and running jobs, recent uploads, recently edited layers and maps, and a getting-started checklist for admins (upload, layer, style, map, share), ticked from real data and dismissible per user.
- **Guided tour** with driver.js (MIT, loaded only when the tour starts): the sidebar, the palette, the bell and the checklist; steps whose element is not on screen are skipped. It starts once per user on the first dashboard visit (done-state in the browser), never under automation or with `?notour`, and can be replayed from the dashboard or the palette.
- **Bulk actions**: `DataTable` rows can be ticked (`selectable`, `canSelect`, `bulkActions`); the selection clears when the view changes. Actions call the existing single-item endpoints, 4 at a time, and report one toast, naming partial failures. Jobs: cancel, retry. Uploads: abort (there is no upload delete). Exports: delete. Layers: make public, make private, delete (making a layer with row rules public is refused, rule 12). Users: disable, enable, never yourself. No bulk endpoints.
- **Audit log**: `karta.audit_events`, written by one middleware on `/api` after every successful POST, PUT, PATCH or DELETE: actor, action, item type, id and title, route pattern, status. A handler can add detail or leave a request out (requests that change nothing: tile tokens, upload part signing, estimates, probes). Sign-ins are recorded through better-auth's session hook. The entry is written just after the change, not in its transaction: a crash in between can lose one entry, and a failed write never fails the request. `karta_app` may only insert and read it. `GET /api/audit` (admins) uses the D-143 list query. The worker's `cleanup` deletes entries older than `KARTA_AUDIT_RETENTION_DAYS` (default 365, 0 keeps them).
- **Live job events**: a trigger on `karta.jobs` sends `pg_notify('karta_jobs', …)` on insert and on changes to status, progress, error or finish time, so writes from the app and the worker both reach it. Each `api` replica keeps one LISTEN connection and serves `GET /api/events`, server-sent events: admins get every job, others only their own; a ping every 25 s; each stream ends after 15 minutes so the session is checked again. Nothing is replayed, so lists refetch when the stream reconnects and still poll every 30 s while it is up (the old interval when it is down).
- **Notifications**: a bell in the sidebar lists finished and failed jobs (admins) or the user's exports (others; `/api/jobs` stays admin-only), unread since "last seen", kept per browser. A toast when one of your own jobs ends while you are elsewhere. Derived from jobs: no notifications table.

Reason: the panel had no overview, no quick way to move around, no way to act on many rows, and no record of who changed what; long jobs were followed by polling each list.

<a id="d-146"></a>
**D-146. The logo is the way to the dashboard; the sidebar has no Dashboard item. Amends [D-145](#d-145).**
- The logo link (sidebar, collapsed sidebar, narrow screens' top bar) is named "Dashboard", has a tooltip, and is the current page (`aria-current`) on `/`.
- The tour's first step points at the logo and says so; the command palette still lists Dashboard.

Reason: one row fewer, and the sidebar starts with Maps, where the work is; the logo already led home.

## Decisions from the deploy bundle pass

<a id="d-147"></a>
**D-147. The presets live in `deploy/`, the blocks pull the published images, and each release attaches a deploy bundle, so Karta runs without the repository. The bundled PostgreSQL is `imresamu/postgis`, not an image of our own. Amends [D-144](#d-144).**
- **Presets in `deploy/`** beside the blocks (`deploy/compose.yaml`, `deploy/compose.dev.yaml`, …), each including blocks with `project_directory: ..`, so paths still start from the repository root. `COMPOSE_FILE` names them (`COMPOSE_FILE=deploy/compose.yaml`); Compose still reads the `.env` of the directory it runs in. Two presets join the others, `deploy/compose.storage.yaml` (RustFS) and `deploy/compose.app.yaml` (karta-app, for a proxy of your own), because a later file's relative paths resolve from the first file's directory: combinations name presets, never blocks.
- **Pull by default.** `karta-app` and `karta-worker` are `ghcr.io/mikoding9/kartacms/…:${KARTA_VERSION:-latest}`, with no `build:`; `KARTA_APP_IMAGE` and `KARTA_WORKER_IMAGE` replace the whole name. `deploy/compose.build.yaml` is a build file, not a preset: `docker compose -f deploy/compose.build.yaml build` tags `kartacms/karta-app:local` and `kartacms/karta-worker:local`, which `.env` then names. An overlay was rejected: adding it to a preset without karta-app would have created an incomplete karta-app service. The dev worker still builds from the dev block.
- **Deploy bundle.** `scripts/deploy-bundle.sh X.Y.Z` makes `kartacms-deploy-X.Y.Z.tar.gz`, which the release workflow attaches: the presets and blocks except the development ones, the Caddy, PostgreSQL, RustFS and Hatchet files they mount, the backup, restore, `db-setup` and `storage-setup` scripts, the licence, a README, and `.env.example` with `COMPOSE_FILE=deploy/compose.yaml`, `KARTA_VERSION=X.Y.Z` and the `*.localhost` addresses. Upgrading is unpacking the next bundle over it and setting `KARTA_VERSION`. Baking the configuration into images (a Caddy image, a PostgreSQL image with `setup.sql`) was rejected: more images to publish, and a Caddyfile operators can no longer edit.
- **CI runs the release shape.** The presets job checks every preset and documented combination in the repository and in a freshly made bundle: every mounted file exists, and nothing in the bundle builds. The production smoke test, the backup round trip and the split stack run from an unpacked bundle, with the images built from the pull request named through `KARTA_APP_IMAGE` and `KARTA_WORKER_IMAGE`.
- **PostgreSQL + PostGIS from `imresamu/postgis`**, the Alpine tag (`18-3.6.1-alpine3.23`), pinned by digest; `deploy/postgres/Dockerfile` and the `postgres-postgis` image are gone. It is multi-arch, built by one of the PostGIS Docker images' maintainers, where `postgis/postgis` is amd64 only. Its Debian tags were last rebuilt on PostgreSQL 18.1, so the Alpine tag, rebuilt on each PostgreSQL release (18.7), was chosen. That is PostGIS 3.6 instead of 3.7; nothing in kartaCMS needs 3.7. Alpine's databases sort text bytewise (musl), so no query may let the collation decide a result: the catalogue's keyword list now shows each keyword's most common spelling, ties broken bytewise, instead of `min()`.

Reason: most people who run Karta want the published images and a few files, not the source tree; a release should be runnable with Docker alone. Publishing our own PostGIS image only repackaged PostgreSQL and PostGIS for arm64, which a maintained image already does.

## Decisions from the sign-in page pass

<a id="d-148"></a>
**D-148. The pages outside the session (sign in, invitation, password reset) share one frame: a Klee-inspired painting beside the form, and a link to the public catalogue when it is on.**
- **Painting:** after Paul Klee's *Ad Parnassum* (1932): small dabs in the brand's earth colours on a dark ground, a mountain outlined in wheat with a door at its foot, and one drifting light. SVG drawn in code (`web/src/auth/AuthArt.tsx`), no image file, from a seed that changes each day. It fills the left 58% from the `md` width up, with a heading, and is a band on top below that. Motion (the dabs fade in outwards from the light, the outline draws itself, the light drifts) only without `prefers-reduced-motion`. Chosen over a banded landscape (*Highways and Byways*) and a block composition (*Castle and Sun*), compared on a preview page.
- **Catalogue link:** "Browse the public catalogue →" under the card, with the catalogue's title below it, linking to `/explore`. `GET /api/health`, which the sign-in page already reads, gains `catalogue: { title } | null` from the cached setting (D-122); a failure to read it gives `null`, never a failed health check.
- **Page title:** "Sign in · Karta" (and the invitation's or reset's heading).

Reason: the sign-in page is the first thing people see, and it was a bare card; visitors who came for the public data had no way to find it from there.

## Decisions from the icons pass

<a id="d-149"></a>
**D-149. Sprite sets are recolourable (SDF) by default, and the Icons page points to Temaki. Extends [D-063](#d-063).**
- **`sprite_sets.sdf`**, true by default, chosen per set when it is made or edited. The worker then runs spreet with `--sdf`: each icon is a signed distance field, one shape that a style colours with `icon-color`. Off, the SVGs keep their own colours, for logos and other icons with several. Per set, not per icon, because spreet builds a sheet one way.
- Changing it rebuilds a set that has icons. A set built before this keeps its sheet until its next build, so the admin panel reads `sdf` from the built index, not from the set, to decide how to draw an icon and whether to offer a colour.
- The visual editor writes the main colour as `icon-color` always; MapLibre ignores it for an icon that is not a distance field.
- **Icons to start from:** the page links to [Temaki](https://github.com/rapideditor/temaki) (CC0 1.0, over 500 map icons), with its authors credited, though CC0 does not ask for it. It is linked, not bundled. Maki, also CC0, was the alternative: it has fewer icons and little infrastructure.
- **Previews** in the admin panel (the Icons page and the style editor's picker) are drawn from the uploaded SVG, served by `GET /api/sprite-sets/{id}/icons/{iconId}/svg` to signed-in users with a `Content-Security-Policy` that blocks scripts. A recolourable icon is a mask in the text colour. The 1x distance field, sharpened in CSS, was tried first and was blurred. [D-063](#d-063) still holds: raw SVG is never public, and maps use the sheets. An icon shows as soon as it is uploaded, marked until it is in the built sheet.
- The page states the limit of 100 icons per upload and checks it before sending.

Reason: map icons are nearly always one colour, and black icons that can only be recoloured by editing the SVG are of little use; an empty set gave no hint where to get icons.

## Decisions from the explore revamp

<a id="d-150"></a>
**D-150. The public catalogue (`/explore`) follows the theme, opens on the brand's painting, and helps people use what they find.**
- **Theme:** Light, Dark or System from a menu in the top bar, the same stored choice as the admin panel (D-115). `viewer.html` applies it before the first paint, on `/explore` paths only; the map viewer (`/m/…`) stays light.
- **Heading:** the catalogue's title, intro, counts ("1 map · 12 layers"), search and keyword filters sit on the *Ad Parnassum* painting of D-148, in a wide format with the mountain to the right (`brand/Parnassum.tsx`, shared with the sign-in page). `GET /pub/catalogue` gains `counts: { maps, layers }`, every listed item before any filter.
- **Results:** a grid or a list, kept per browser (`karta.explore.view`). Cards carry the type badge on the thumbnail and lift on hover. When nothing matches, the most used keywords are offered.
- **Top bar and footer:** "Sign in" (to `/login`); the footer names the version and links the OGC API landing page and the public OpenAPI document.
- **Layer page:** breadcrumbs that lead back to the last search in this tab (`sessionStorage`); the preview wide at the top; "Use this layer" (links, QGIS steps, a MapLibre GL JS snippet), staying in view beside the description, details and attributes.

Reason: the catalogue is the public face of a deployment; it looked like a plain list, ignored the theme visitors chose, and left developers to piece links together.

## Decisions from the styles page pass

<a id="d-151"></a>
**D-151. The Styles page shows a layer's styles as tabs, over the controls and the preview at half the width each.**
- **Tabs, not a side list:** a layer usually has one to three styles, and the list took 16rem from the form and the map. Each tab is a link, so a style keeps its own URL. They are chips, to tell them from the underlined page tabs above, and the row scrolls sideways.
- **One toolbar:** Visual or JSON, Discard and Save, with Rename, Duplicate, Make default and Delete in a ⋯ menu. A disabled item says why on a second line.
- **Preview:** side by side from the `lg` width, sized to the window, and in view while the form scrolls. Raster and vector styles share the frame.
- Tabs for the form's own sections (Colour by, Appearance, Labels) were rejected: a third level of tabs, hiding settings that are adjusted together.

Reason: the form and the map, which are what the page is for, were squeezed into about 460 px each on a laptop.

## Decisions from the maps list pass

<a id="d-152"></a>
**D-152. The Maps page shows each map's picture, whatever its visibility, and finds maps like the other lists. Extends [D-123](#d-123).**
- **Pictures:** the editor already stores a picture at every save (D-123), but `/pub/thumbnails/{id}` answers only while the map is public. `GET /api/maps/:id/thumbnail` streams the map's current picture to whoever may read the map (D-085, D-133), with `Cache-Control: private, max-age=86400`. Each map's JSON carries `panelThumbnailUrl`, that URL with `?v=<thumbnail id>`, so a new picture gets a new URL; null until the map is first saved, when a drawn placeholder shows.
- **Cards:** the picture on top; the whole card opens the editor and lifts on hover; layer count and basemap as chips; the update time relative ("13 hours ago", the date on hover); another owner with initials. Duplicate, Rename and Delete moved into a ⋯ menu, with "Open viewer" and "Copy viewer link" for public maps.
- **Finding:** search (title, description, keywords), "Show" (my maps, others', public) and the sort, kept in the URL as on the tables (D-143); grid or list, kept per browser (`karta.maps.layout`). The list is the standard table, with bulk delete of the maps the user may edit.

Reason: a list of titles is hard to scan once there are more than a few maps, and the pictures were already stored.

<a id="d-153"></a>
**D-153. The Data tab puts the rows and the map side by side, and links them. Extends [D-090](#d-090) and [D-129](#d-129).**
- **Layout:** the rows on the left, the map on the right, filling the screen's height. A handle between them sets the split (30–75 %, ←/→ when focused, double-click resets); the map can be hidden. Both are kept per browser (`karta.data.split`, `karta.data.map`). Narrow screens stack them, map first.
- **Table:** TanStack Table (`FeatureTable`), like the other tables but laid out for features: a sticky header and feature id, column widths that can be dragged (kept per layer), the shared Columns menu, compact or comfortable rows. Numbers are right-aligned and shown to six decimals, with the full value on hover. Columns stay unsortable (D-090).
- **Paging:** the same cursor, but the next 50 rows load as the table scrolls to its end (or with "Load more rows"), instead of Previous and Next.
- **Linked:** a selected row is outlined and zoomed to as before; a hovered row gets a light dashed outline; a feature clicked on the map is selected in the table (by the tile's feature id), without moving the camera, and fetched when it is not loaded yet. ↑/↓, Home and End move the selection, E edits it and Esc clears it.
- **The selected feature** shows under the map: every attribute in full, its geometry type with its area or length (on a sphere), Zoom to, Copy as GeoJSON, and Edit, which opens the feature form there (D-129). Delete stays in the form, which holds the etag.
- **Filters** are chips: "Add filter" lists the columns that can be filtered, and each chip holds its column's control (D-090's operators).
- **Only rows in the map view:** `GET /api/layers/:id/items` and `…/items/count` accept `bbox=west,south,east,north` in longitude and latitude, the same box filter as OGC API Features. The export keeps the column filters only, so its button then reads "Export filtered rows".

Reason: with the map above a long table, scrolling the rows pushed the map out of view, so a row could not be seen where it lies; and the map could not point back to a row.

## Decisions from the first R2 deployment

*Partly superseded by [D-163](#d-163) (the filter chips and their operators) and [D-164](#d-164) (sorting).*

<a id="d-154"></a>
**D-154. karta-app asks storage for the stored bytes, uncompressed. Refines [D-056](#d-056).**
- Every request karta-app's storage module sends carries `Accept-Encoding: identity`, through the `fetch` it gives s3mini. Node's fetch otherwise sends `Accept-Encoding: gzip, deflate, br`, and Cloudflare R2 then answers a HEAD or GET of a compressible type (`application/json`, `application/geo+json`) gzipped: no `Content-Length`, a weak ETag, and bytes that are not the stored ones. Completing a GeoJSON upload read its size as 0 and refused it.
- The worker needs nothing: obstore and GDAL's `/vsis3/` do not ask for compression (checked against R2).
- The storage smoke test checks that a GeoJSON object comes back with its size, its ETag and its bytes, whole and ranged. `scripts/prod-smoke.sh` accepts R2's answer to an anonymous listing (400 `InvalidArgument`, beside RustFS's 403 `AccessDenied`), and a missing `/health` on a store that is not RustFS is information, not a failure.

Reason: RustFS never compresses, so this only showed on the first deployment to R2 (demo.kartacms.com). Storage is a byte store for Karta: a size check, an ETag comparison and a range read are about the stored bytes.

## Decisions from the Milestone 24 plan

<a id="d-155"></a>

**D-155. karta-app fails jobs whose run is lost and aborts abandoned uploads, every 10 minutes. Refines [D-060](#d-060) and [D-061](#d-061).**
- **Where:** a maintenance loop in karta-app, in every role but `tiles`. An advisory lock lets one replica at a time do it. It is not in the worker's cleanup: a lost job often means the worker or Hatchet is in trouble, and only karta-app's storage library can abort a multipart upload.
- **Lost jobs:** a job `queued` or `running` whose row has not changed for 15 minutes is checked against Hatchet. When Hatchet does not know the run, or the run has ended, the job becomes `failed` with a message that says to retry it. A `queued` job without a run id after 15 minutes fails too, saying that its start could not be confirmed; a `running` one is left alone, since the worker has it. A run still queued or running is left alone, however old: age alone never fails a job. When Hatchet cannot be asked, nothing changes.
- The update is guarded on the status and on the row not having changed, so a job that finishes or is retried at that moment wins. What the job was working on follows, as after a failure in the worker: its upload or font becomes `failed`.
- **One run per job:** a retry can leave two runs of one job on Hatchet, when the first run's id was never stored. The first to start claims the job by storing its id, and any other run stops at once. A failed load never drops a table a layer uses.
- **Abandoned uploads:** an upload still `pending` 24 hours after its last change (signing parts counts as one) is aborted: its parts and any stored file are deleted, and it becomes `aborted`.
- **Late files:** a PUT under way during an abort can store its file after it. The loop deletes the file of an aborted upload again, a few times, once its upload URLs have expired and for at most 7 days.
- Aborts and deletes hold a database connection while storage answers, so each replica runs two at a time.

Reason: a job that waits for ever blocks the layer it replaces and keeps its export from being cleaned up, and nobody can tell it from a slow one. Restoring a backup starts a fresh Hatchet, which loses every run at once.
*Partly superseded by [D-279](#d-279): a job is lost when the queue doesn't have its run, whatever its age, and no job is without one.*

<a id="d-156"></a>

**D-156. An admin can delete an uploaded file. Refines [D-060](#d-060).**
- `DELETE /api/uploads/{id}` removes the stored file and the upload's record. It is refused with 409 `upload_in_use` while a layer's current data came from the file, since reprocessing a raster and downloading the original read it, or while a job that reads it is queued or running. A pending upload must be aborted first, and an aborted one waits until its upload URLs have expired (409 `upload_pending`), since a file that arrives after its record is gone is never found.
- Deleting a layer can delete its file too (`?deleteUpload=<upload id>`), off by default. The id is the file the admin was shown: when the layer's data has been replaced since, nothing is deleted (409 `upload_changed`). It is also refused before anything is deleted when another layer came from the same file.
- A job whose upload was deleted can no longer be retried (409 `job_not_retryable`).

Reason: originals are kept for ever so that data can be exported and processed again. Once the layer is gone they only cost storage, and until now the only way to remove one was in the bucket.

<a id="d-157"></a>

**D-157. Cleanup deletes icon, sprite and font files nothing points at. Extends [D-052](#d-052), [D-063](#d-063) and [D-064](#d-064).**
- Files under `sprites/` and `fonts/` that no icon, sprite set or font points at are deleted once older than the grace period.
- A file's own date is when it was built, not when it was replaced. So while the set or font still exists, its unused files also wait until the record has not changed for the grace period, and until no build of it is queued or running.
- Keys that do not parse are logged and left alone, as for builds.

Reason: deleting an icon, a set or a font left its files for a cleanup that did not handle them.

## Decisions from the Milestone 25 plan

<a id="d-158"></a>
**D-158. A layer's fields get settings for how they are shown: label, description, order, popup, format. They change presentation only. Extends [D-044](#d-044) and [D-153](#d-153).**
- **What it is:** `layers.fields`, an ordered list with at most one entry per attribute, and `layers.popup_title`, the attribute whose value heads the popup. An entry may hold `label`, `description`, `popup: false`, `format` (numbers: decimals, thousands separator, prefix, suffix; dates: short, medium, long or ISO) and `display` (`link` or `image`, text attributes only). They are apart from `attributes`, which registration, Refresh and a replace rewrite.
- **Presentation only, and the screen says so.** A field hidden from the popup is still in the tiles, the API and exports. No revision bump, no rebuild: tiles don't change (rule 4). Names in tiles, GeoJSON, filters, row rules, styles and exported files stay the column names.
- **By column name.** An entry whose column is gone is ignored, not refused, as for the searchable attributes ([D-134](#d-134)), so Refresh and a replace need no new check and a column that comes back has its settings. The next save of the list drops it; a popup title whose column is gone stays until the title is changed. A format that no longer fits the column's type is ignored too. A new column shows under its own name.
- **Where it travels:** the catalog cache, so no database round trip; `karta:layers` in a map's style, for the layers the caller reads; `title` and `description` in the OGC queryables; the public catalogue page. Labels and descriptions of a public layer are public.
- **Who:** admins, through `PATCH /api/layers/{id}`, until publishers arrive (M28).

Reason: a reader should not need to know the table behind a map. Really hiding a column must cover tiles, features, search, exports, filters and published files; a presentation setting that seemed to do it would be a trap, so the two are kept apart.

<a id="d-159"></a>
**D-159. Popups show formatted values, built from text nodes, with web links and images only from checked addresses. Extends [D-073](#d-073).**
- **One formatter and one popup builder** (`web/src/fields/`), used by the viewer and the admin's maps; the formatter also serves the Data tab. Without settings a value shows as before.
- **The reader's language and time zone:** numbers and dates use the browser's. A `date` never shifts by a zone, and a `timestamp` without one shows as stored; only `timestamptz` is converted.
- **Popups leave out empty values.** Tiles don't carry nulls, so a click and a search hit now show the same popup.
- **Links:** `http` and `https` only, parsed with `URL`, opened in a new tab with `rel="noopener noreferrer"`. **Images:** `https` only, no referrer, loaded only in an open popup or feature panel and in the settings' own preview, never in the table. Anything else stays text. Values and labels never go through `innerHTML`.

Reason: attribute values are user data shown on public pages. An image address does tell its host who looked, which is why it is a choice per field and off by default.

## Decisions from the Milestone 26 plan

<a id="d-160"></a>
**D-160. The legend is worked out in the browser from the style layers that are drawn, never kept beside them. Extends [D-062](#d-062) and [D-073](#d-073).**
- **One pure function** (`web/src/legend/`) reads a layer's MapLibre style layers, so visual and JSON styles, saved or being edited, get their legend the same way, and it follows every change to the map. It does not read filters: a category that a style layer's own filter leaves out still has a row.
- **What it reads:** a constant colour is one swatch; `match` a row per category and one for the rest; `step` a row per class with its range, also when written as an `interpolate` with near-vertical edges, as colour relief needs ([D-104](#d-104)); any other `interpolate` over a value a gradient with its ends; an icon its picture. A visual style's no-data colour is a row.
- **Never a guess:** a colour it cannot read becomes one neutral swatch. Text, backgrounds and picture rasters have no legend.
- **Layers that belong together share a row:** a polygon and its outline, a line and its casing, and the shapes of a mixed-geometry layer coloured by the same rule.
- Numbers use the field's format and the heading its label ([D-158](#d-158)).
- **Where:** under each layer in the shared viewer's layer list, in the map editor, the style editor and the catalogue's layer page, and on the downloaded picture unless the reader leaves it out.

Reason: a legend kept beside the style is wrong the first time someone edits one and not the other.

<a id="d-161"></a>
**D-161. A style may hide its legend, or give it a title and row labels, in `metadata["karta:legend"]`. Extends [D-062](#d-062).**
- **What it holds:** `hidden`, `title`, and `labels` by row key: `value:<value>`, `other`, `class:<start>`, `nodata`, `layer:<style layer id>`. It is part of the style, so a copy of the style has it and two styles of one layer can differ. Nothing in it changes how the map is drawn, and no revision is bumped.
- A label whose row is gone is ignored. The style editor drops it at the next change to the legend.
- The server checks its shape when a style is saved, and sends it in `karta:layers`, which a single layer's style now has too, with one entry.
- Saving from the JSON editor keeps it: unlike `karta:editor`, it does not claim to describe the layers.

Reason: "1" means nothing to a reader and "Primary road" does, but the name belongs to the style's category, not to the data.

## Decisions from the Milestone 27 plan

<a id="d-162"></a>
**D-162. OGC API Features takes CQL2 filters, parsed here and compiled like row rules. Partly supersedes [D-088](#d-088); extends [D-084](#d-084).**
- **Parameters:** `filter`, `filter-lang` (`cql2-text`, the default, or `cql2-json`) and `filter-crs` (the collection's CRS list; CRS84 by default), on `/ogc/collections/{id}/items`.
- **Language:** comparisons of an attribute with a constant, `AND`, `OR`, `NOT`, `IS NULL`, `LIKE`, `BETWEEN`, `IN`, and `S_INTERSECTS` with any geometry or `BBOX`. That is Basic CQL2, Advanced Comparison Operators, Basic Spatial Functions and Basic Spatial Functions Plus, in both encodings; only those classes are advertised. Functions, arithmetic, comparing two attributes, and temporal and array functions get 400.
- **One path:** the text is parsed to the JSON form, the JSON form is checked against the layer and becomes a filter tree, and the row-rule compiler makes the SQL. The tree is the row-rule language plus what only a request may use (`like`, ordered text, any geometry, constants). Stored row rules gain nothing.
- **Never wider:** the filter is a condition of its own, ANDed with the caller's row rule. Unknown values follow SQL's three-valued logic, as CQL2 asks.
- **Limits:** 50 conditions, 1,000 vertices, 200 values in a list, as for row rules, and 32 levels. Only the collection's queryables can be named; anything else is 400, never a database error.
- **Shapes larger than the layer's projection:** a box or geometry sent to a layer in a projected system is first cut to that system's area of use plus 60 degrees, or 20 when the area is wider than 90 degrees: a whole country is often kept in one UTM zone. Projected whole, a world box collapses to a sliver and matches nothing. The same goes for `bbox`.

Reason: QGIS and other clients push their filters to the server only when it speaks CQL2; without it they download the layer. A second SQL generator would be a second place for an injection.

<a id="d-163"></a>
**D-163. The item API, the Data tab and exports filter with one rule. Partly supersedes [D-090](#d-090), [D-098](#d-098) and [D-153](#d-153).**
- **Item API:** `/items` and `/items/count` take the same `filter`, always in CRS84, and one more language, `filter-lang=rule`: a rule in the row-rule language ([D-084](#d-084)) as JSON. The panel uses that one. `eq.<attribute>`, `contains.<attribute>` and `bbox` stay.
- **Exports** take `filter`, a rule, instead of the list of equality and contains filters. The worker already applies rules, so the job does not change.
- **Chips:** per type, is, is not, contains, one of, more than, less than, between, is empty and is not empty, combined with "Match all" or "Match any". A column can have more than one chip. A chip without a complete value filters nothing. The Export dialog has the same chips.
- The map view's box is always ANDed, also with "Match any", and is still not exported.

Reason: the table, its count and its export must agree on which rows they mean, and the rule language already says it.

<a id="d-164"></a>
**D-164. The Data tab's columns can be sorted when it is cheap. Partly supersedes [D-090](#d-090) and [D-153](#d-153); extends [D-089](#d-089).**
- **`sort=<attribute>` or `sort=-<attribute>`** on the item API only. `/ogc` has no sorting: OGC's sorting part is still a draft.
- **Allowed** when the layer has a feature id and the column either leads a usable index (valid, not partial, a B-tree in the column's own order) or the table is estimated at no more than `KARTA_SORT_MAX_ROWS` rows (500,000 by default; 0 allows indexed columns only). Otherwise 400 `sort_not_available`. JSON, arrays and other types without an order cannot be sorted. `statement_timeout` still applies, and matters for an indexed column with few distinct values, where a page reads every row that shares the value.
- **Order:** the value, then the feature id in the same direction; nulls last both ways.
- **Paging** is keyset on (value, id), forward only: `prev` is null. Rows with a value and rows without are read by two parts of one statement, because one condition covering both cannot use the index (592 ms instead of 0.1 ms on a million rows). A cursor belongs to its sort; a value over 1,000 characters cannot be a cursor, and gets 400 `sort_not_available`.
- **The page says which columns can be sorted,** and why the others cannot, so the header can too. That tells a caller under a row rule whether the table is over the limit, and nothing more precise ([D-113](#d-113)).

Reason: people expect to click a header. Reading a whole table to find its first 50 rows took about 10 ms at 100,000 rows and 100 ms at a million narrow ones in memory; wide rows on a cold disk are far slower, so the limit is below that.

## Decisions from the Milestone 28 plan

<a id="d-165"></a>
**D-165. Four fixed roles say what a person may do; teams, made by admins, say with which layers and maps. Partly supersedes [D-032](#d-032), [D-083](#d-083) and [D-133](#d-133).**
- **Roles, in code:** Admin, Publisher, Editor, Viewer; one per person. A role is a set of abilities, and every check asks for an ability, never for a role's name, so custom roles stay possible. Viewers read and export what their teams allow, and keep their own private maps and personal keys. Editors also edit features. Publishers also upload and manage layers ([D-169](#d-169)). Admins do everything, everywhere, and need no team.
- **Teams:** a name and a description, any number of them, and a person can be in none or in up to 20. Permissions on layers and map shares belong to teams. Only admins create teams and change their members; there are no team leads.
- **Both are needed:** a Viewer in a team with `write` doesn't edit, and an Editor in no team edits nothing.
- **Deleting a team** is allowed while it has members, and takes its permissions and shares with it, never a layer or a map.
- **Carried over from 0.3.0:** users of an admin role become Admins. Every other role becomes a team with the same id, permissions, shares and users; those users become Editors if the role had `write` on any layer, else Viewers. A new install has no teams.

Reason: "role" was doing two jobs. A growing organisation needs new groups of people far more often than new kinds of rights, and fixed roles can be explained in a sentence each.

<a id="d-166"></a>
**D-166. A person in several teams has the union of what the teams allow. Extends [D-086](#d-086); partly supersedes [D-083](#d-083), [D-099](#d-099) and [D-125](#d-125).**
- **Joining a team never takes access away.** Each team is judged alone, exactly as one role was, then the results are joined: whole-layer read wins over a row rule, and two row rules join with OR. A rule that no longer fits, or on a layer that isn't live, gives nothing from that team only.
- **`export` and `write` follow the teams that grant them.** Someone may read rows they can't edit or export. Editing such a row is 403 `row_not_editable`, and the items a person reads say whether they can edit each one.
- **In a fixed order:** the union's rules are de-duplicated and sorted, so the order of teams never matters, and an export made earlier can still be downloaded while the union holds every rule it was made with, or reads the whole layer ([D-113](#d-113)). The 50-condition limit is per team's rule.
- **On the tile path** the token carries the user's team ids, and a personal key gets them from the catalog cache: still no extra query ([D-044](#d-044)). A token keeps its teams until it expires, about 5 minutes; on `/api` a change applies at once.

Reason: people belong to several groups, and any other way of joining them would make adding someone to a team a risk.

<a id="d-167"></a>
**D-167. Single sign-on can set the role and the teams. Partly supersedes [D-137](#d-137).**
- **`KARTA_OIDC_ROLE_MAP`** maps groups to `admin`, `publisher`, `editor` or `viewer`, regardless of case, the first match winning. An unknown role, there or in `KARTA_OIDC_DEFAULT_ROLE`, stops the start with a message, instead of refusing people at sign-in. The default role can't be Admin.
- **`KARTA_OIDC_TEAM_MAP`** maps groups to team names, every match counting, re-read at each sign-in. It adds and removes people only in the teams the map names; other memberships stay as set by hand. A team that doesn't exist is logged and skipped.
- **One account per person:** the first sign-in through the provider links by a confirmed email address. After that, another account of the provider with the same address is refused (`account_not_linked`): addresses get reused, and the new holder must not get the old one's account. An admin deletes the old person first.

Reason: the directory already knows who works together. Limiting it to the teams it names lets both ways of adding people live side by side.

<a id="d-168"></a>
**D-168. An admin's share of a map records which layers it grants to the team. Partly supersedes [D-133](#d-133).**
- `map_teams.granted_layer_ids` holds the layers the team had no permission on when an admin shared the map, or when an admin later added them to it. Through the map, the team reads those layers whole; any other layer reads as the team's own permission, and not at all without one.
- **Losing a permission never widens access.** When a team is given a permission on a layer, the layer leaves its shares' grants, so when that permission goes later, by a switch to cached, a refresh, a replace or an admin, the team loses the layer on the map as well, until an admin shares it again.
- **An admin is asked before a save grants a layer.** Adding a layer that isn't public to a map shared this way is refused with 409 `share_grants_layers`, naming the teams and layers, until the save says `grantLayers: true`. The Share dialog lists what each share grants.
- With a team's read permission go its `export` and `write` on that layer, whoever removes it, so they can't come back with a later read.
- Existing shares keep what they give today: the migration records the layers each team has no permission on.

Reason: before this, removing a team's row rule let it read the whole layer through a shared map, the opposite of failing closed ([D-055](#d-055)).

<a id="d-169"></a>
**D-169. Publishers upload into a team and manage the layers that team has `manage` on. Partly supersedes [D-085](#d-085) and [D-125](#d-125).**
- **`manage`** is a fourth permission per team and layer. It needs whole-layer read, so the same team can't have a row rule on that layer. It only does something for the team's Publishers. Admins can give it on any layer, registered tables included. Colleagues in a team manage each other's layers.
- **Uploads** belong to a team, checked when the upload starts and when it completes. In the transaction that creates a layer, the worker gives that team `read`, `export`, `manage` and, for vectors, `write`; so it may insert permission rows, for layers it creates only. If the team is gone by then, the layer is for admins only and the job says so. Admins may pick a team or none.
- **Managing a layer** is its details, fields, styles, thumbnail, data (replace, refresh, reprocess), serving mode, builds, files, statistics, edit history, and deleting it when it came from an upload and no one else's map uses it.
- **Only an admin removes a row rule**: anything a publisher does that would drop one is refused, deleting the layer included. A replace that is already queued when its publisher loses the right still runs, and still can't drop a rule.
- **Only admins** give teams access to layers, share maps so that they grant layers, make map keys, register tables and remote layers, and change basemaps, icons, fonts, people, teams and settings.
- **Jobs and uploads:** a publisher sees and cancels their own jobs and those of layers they manage, retries those whose work they could start now, and sees their teams' uploads. They download an original file only when it is their team's and they manage every layer made from it, because the file holds all of them.

Reason: the people who know the data should publish it without asking an admin, and who sees what is still decided in one place.

<a id="d-170"></a>
**D-170. A team can be allowed to make its layers and maps public; the switch is off by default. Partly supersedes [D-085](#d-085).**
- With **"Can make public"**, a team's Publishers can make a layer public, or private again, when that same team manages it. A map: their own, when every layer on it is public or passes that test. Afterwards its owner can edit it only while that stays true, for the layers they add as well.
- Not when a row rule would be removed or bypassed.
- **A public map records which private layers it opens** (`maps.opened_layer_ids`): for an admin every layer on it, for a publisher only those they could make public themselves. Any other layer reads through the map only while it is public itself, so a team that makes its layer private again closes it on other people's maps too. This narrows [D-071](#d-071).
- **Withdrawing is always allowed:** the owner can make their own map private, or delete it, whatever happened to its layers since, unless a map key or an admin's share holds it.
- **Taking a closed layer off is allowed too:** the owner can save the map without it, as long as nothing else stands in the way. Until then the layer is hidden from visitors, its name from everyone who can't read it (the owner included), and the map's picture from anyone it might show it to.
- **A row rule added later** doesn't close the public maps an admin or a managing team opened the layer on. The answer that stores the rule names those maps, and the panel shows them.
  *Extended by [D-225](#d-225): the panel asks before the rule is stored, and offers to make those maps private with it.*

Reason: publishing to the world is a bigger step than publishing to colleagues, so an organisation turns it on where it trusts it.

<a id="d-171"></a>
**D-171. Every `/api` route names what it needs, in one table. Refines [D-085](#d-085).**
- A route needs one of: signed in, an ability, `manage` on the layer in its path, or admin. A route not in the table is for admins only. The check runs in one place; services check again inside their transaction, when they lock the layer.
- A test walks every route of the OpenAPI document as each kind of user against a written table of expected answers. A route without a row fails the test.

Reason: with four roles, lists of exceptions kept beside the routes would soon disagree with them.

<a id="d-172"></a>
**D-172. A personal API key works on `/api`, to read, or to read and write, within its user's rights. Partly supersedes [D-072](#d-072) and [D-125](#d-125).**
*Partly superseded by [D-235](#d-235): a key that writes sets a map's thumbnail too; by [D-252](#d-252): it sends pictures for a map's page; and by [D-264](#d-264): a key reads how much storage its person has left.*
- **An access level, chosen when the key is made and fixed after.** `read`, the default and what every earlier key is, reads tiles and features as before, and layers, maps, features, styles, uploads, exports and jobs on `/api`. `write` also changes them. A write key must expire, at most one year after it is made.
- **Never with a key, an admin's included:** people, teams, permissions, map shares, making things public or private, API keys, the account and passwords, settings and the audit log. A key that leaks then can't make access that outlives it, or open data to others. The same holds where another change would do it on the side: with a key, a save can't put a layer on a public map that the map doesn't already open, unless the layer is public; can't confirm a share's new layers (`grantLayers`); and no change can drop a row rule or grant whole-layer read.
- **Only `Authorization: Bearer`.** `?api_key=` is refused on `/api`, because addresses end up in logs. A request with a key uses the key alone, whatever cookies it carries. Map keys still work on `/api` only for the token exchange.
- **One guard:** the table of [D-171](#d-171) also says, for each route, whether a key may use it: `read`, `write` or not at all. A route that doesn't say is closed to keys.
- **Looked up in the database for each request**, so revoking the key, disabling its user, or changing their role or teams counts at once. This is on `/api` only; the tile path is unchanged ([D-044](#d-044)).
- **A password set through an invite or reset link revokes the person's write keys**, as it ends their sessions: whoever had the account may have made one. Read keys stay. Someone removed only at the identity provider keeps their keys: disable them in Karta too.
- **A refresh or a replace with a write key may add columns**, which everyone who reads the layer then sees, as when a person does it.
- **Failed keys** have a limit of their own per address, the same size as the one on sign-in ([D-121](#d-121)), so a script with a bad key can't use up anyone's password attempts.

Reason: loading data on a schedule is the most common thing people automate, and it should not need a person's password.

<a id="d-173"></a>
**D-173. The audit log names the key a change was made with. Refines [D-145](#d-145).**
- An entry holds the key's name and prefix as they were, beside the person, and keeps them when the key is deleted.

Reason: "who" is not enough when a person and three scripts share one account.

## Decisions from the Milestone 30 plan

<a id="d-174"></a>
**D-174. A map's layers can stand in groups. Refines [D-068](#d-068).**
- **One level:** a group has a title and starts open or folded. A layer on the map is in one group or in none. Groups belong to the map and mean nothing outside it.
- **Together in the order:** the layers of a group stand next to each other, so a group moves as one. The save refuses an order that breaks a group.
- **In the viewer** a group's heading folds it, and its checkbox shows or hides its layers at once; each layer keeps its own checkbox.
- An empty group is dropped at the save.

Reason: a published map with fifteen layers is unreadable as one flat list. Deeper nesting helps the author more than the reader.

<a id="d-175"></a>
**D-175. A map can show only some rows of a layer. Refines [D-068](#d-068) and [D-163](#d-163).**
- **A filter per layer on a map,** in the row-rule language that the Data tab uses, on the layer's attributes. The same layer can so serve several maps. Raster layers have none, nor do remote layers whose attributes Karta doesn't know.
- **For display, not for access.** Whoever reads the map can still read the other rows of the layer, and the panel says so where the filter is made. Hiding rows from people stays the job of row rules.
- **Applied by the client:** the server turns the filter into a MapLibre expression and joins it to each style layer in the assembled map style. Tiles, caches, revisions and signed files don't change. The map's search and popups follow the filter; `/ogc` doesn't.
- A condition that a tile can't answer in the same way as SQL is refused at the save, with the reason, rather than drawn differently.
- A filter whose expression would be longer than 64 KB is refused too, because each style layer repeats it.
- A filter whose attribute is gone hides the layer's features on that map, and the editor says so.
- A layer hidden from the map's owner (D-170) keeps its filter when they save the map. They are told of no filter.

Reason: the usual way around this is a second copy of the layer, with its own styles and permissions to keep in step.

## Decisions from the Milestone 31 plan

<a id="d-176"></a>
**D-176. A layer can refresh itself on a schedule. Refines [D-051](#d-051), [D-117](#d-117) and [D-169](#d-169).**
- **An uploaded vector or raster layer** reloads from a web address: every hour, day or week, at a chosen time in UTC, or when someone presses "Reload now". It goes through the replace that a person would do, so the layer keeps its id, styles, permissions and maps, and a published layer is rebuilt.
- **A registered table** has no address: on the same schedules it is refreshed as the Refresh button does, and rebuilt when published.
- **karta-app downloads,** through the outbound guard of rule 13 (public addresses only, limits on redirects, time and size), straight into storage as an upload of the layer's team. The worker never fetches an address. Only an admin may set an address on a host that `KARTA_PROXY_ALLOW_PRIVATE` allows.
- **A header for the source,** such as a token, is stored encrypted, never returned, and forgotten when the address changes.
- **Nothing new, nothing done:** an unchanged `ETag`, `Last-Modified` or content hash ends the run without a job.
- Of the files it loaded, the present one and the one before are kept.
- **It never widens access:** row rules are kept, and a file that would drop one fails. Whoever manages the layer sets the schedule; an API key can start a reload and never sets the address.
- **A failure** leaves the data as it was and shows on the layer and in the bell of the people who manage it. After 10 failures in a row the schedule stops and says so.
- One replica runs the schedules at a time; a run missed while karta-app was down happens once, at the next start.

Reason: published data goes stale because reloading it is a chore. The guard and the replace exist already, so this adds a clock, not a second way in.

<a id="d-177"></a>
**D-177. Webhooks tell other systems what changed.**
- **Admins** add an address, a name and the events it wants: `layer.created`, `layer.updated`, `layer.data_changed`, `layer.deleted`, `map.created`, `map.updated`, `map.deleted`, `job.failed`. All layers, or chosen ones.
- **The message** says which event, when, and the id, slug, title and visibility of the thing. It never holds rows, addresses, secrets or people. Several data changes of one layer within a minute are one message.
- **Written with the change:** the delivery is a row written in the change's own transaction, by triggers on Karta's own tables, so a change made by the worker counts too and none is lost. karta-app sends them, through the outbound guard, without following redirects.
- **Signed** as the Standard Webhooks specification says (`webhook-id`, `webhook-timestamp`, `webhook-signature`, HMAC-SHA256), with a secret shown once.
- **Retried** for about a day, waiting longer each time; then the delivery is marked failed. A webhook that has failed for 5 days is turned off, and admins are told. Deliveries are kept for 30 days, each with its answer's status, and can be sent again.
- Order is not promised; the receiver can use the id and time.

Reason: other systems should not have to ask Karta every minute whether something changed.

## Decisions from the Milestone 32 plan

<a id="d-178"></a>
**D-178. The fields of an uploaded layer can be added, renamed and removed. Refines [D-059](#d-059), [D-127](#d-127) and [D-158](#d-158).**
- **Only tables in `karta_data`,** never a registered table (rule 1). Whoever manages the layer may; an API key may not remove or rename.
- **The worker does it** (rule 14: karta-app never changes structure), as a job of one transaction with the catalogue: the column, the layer's attributes, and everything that names the field.
- **Types:** text, whole number, decimal, yes/no, date, date and time. A field's type can't be changed; add another one.
- **Rename** changes the field's name in the layer's styles, field settings, search and time settings, map filters and row rules. A label (D-158) is enough when only the wording should change, and the dialog says so first.
- **Remove** lists what uses the field. It is refused while a row rule or a map filter does, or when the field is the feature id. Styles that use it fall back as they do after a replace.
- **A published layer** is rebuilt afterwards; a rename waits until it is live or cached, because old tiles and a new style would not fit together.
- **A layer that reloads from an address** (D-176) refuses field changes: the next reload would undo them. Turn the schedule off first.
- **A rename also changes the edit history,** so that an earlier edit can still be put back (D-181).
- The key and the geometry are not fields. At most 200 fields.

<a id="d-179"></a>
**D-179. A layer can start empty. Refines [D-049](#d-049) and [D-169](#d-169).**
- A title, a team, a geometry type (point, line, polygon, each as its multi form) and fields. The worker makes the table in `karta_data` in WGS84 with its indexes, and the layer with its starting style and the team's permissions, as for an upload.
- It is private and live, and opens on its map ready to draw.
- It is an uploaded layer without a file in every other respect; a file can replace its data later.

Reason: a list of twenty sites should not need a desktop GIS to begin, and a missing column should not need a new file.

## Decisions from the Milestone 33 plan

<a id="d-180"></a>
**D-180. Fields can have rules for editing. Refines [D-125](#d-125) and [D-158](#d-158).**
- Per field, in the field settings: required, a list of choices (each a value with an optional label), minimum and maximum for numbers and dates, longest text, and a default for new features.
- **The server checks them on every insert, and on an update for the fields that changed,** so an old value that breaks a new rule doesn't block other edits. The form shows the same rules, and choices as a list.
- **Loading or refreshing a file is not checked:** the file is the publisher's word. The Data tab can show the rows that break a rule.
- A choice's label is shown in popups and tables; the stored value stays what it is.
- Rules are presentation and input checks, not database constraints, and don't bump the revision.

## Decisions from the Milestone 34 plan

<a id="d-181"></a>
**D-181. One feature can be put back to how it was. Refines [D-128](#d-128).**
- From the edit history, each edit offers "Restore": the feature gets the values and shape it had before that edit; a deleted feature comes back with its id. Later edits of that feature are undone with it, and the dialog says how many.
- **A restore is an edit:** it needs the `write` permission, follows row rules and the etag check, bumps the revision and stands in the history itself. A field that has gone since is left out, and said so. The rules of D-180 are not applied to a restore.
- A feature's own history is in its panel, for whoever may edit it. The layer's whole history stays with those who manage it.
- **Kept for** `KARTA_EDIT_HISTORY_DAYS`, 365 by default, 0 for ever.
- There are no versions of a whole dataset, and no branches: replacing a file has the earlier files for that.
- **While drawing,** undo and redo (Ctrl or ⌘ + Z, with Shift to redo, and buttons) step through the shape's points before it is saved.

## Decisions from the Milestone 35 plan

<a id="d-182"></a>
**D-182. The panel, the viewer and the catalogue send a full Content Security Policy.**
- **Scripts only from karta-app itself,** and the one inline script by its hash; no `eval`, no plugins, no `<base>`, forms only to karta-app. A script put into a title, a style or a basemap's attribution so can't run.
- **Pictures and requests may go to any http(s) address:** basemaps, remote layers, storage and pictures in popups come from wherever people choose. Styles allow inline ones, which MapLibre and Base UI need.
- **Workers** from karta-app and `blob:`, as MapLibre starts its own.
- Framing stays as it was: the viewer anywhere, the panel nowhere.
- There is no setting for it. A reverse proxy can add a stricter one.

Reason: Karta shows text and styles that many people write to readers who are signed in; the policy is the second lock behind escaping.

<a id="d-183"></a>
**D-183. karta-app reports its health in Prometheus form.**
- **`GET /api/metrics`,** only when `KARTA_METRICS_TOKEN` is set, with that token as a bearer token; otherwise it doesn't exist. It is there in every role, as `/api/health` is.
- Requests by route pattern, method and status with their duration, tiles by mode and cache result, the database pool, jobs by type and state, the age of the catalogue, failed schedules, webhook messages waiting, and the process's memory and event loop.
- **No names:** no layer, map, person, address or key in a label. It keeps the number of series small and the numbers harmless.
- Each replica reports itself. The worker is seen through its jobs.

Reason: people who run Karta for others need to see trouble before their readers do.

## The public website

<a id="d-184"></a>
**D-184. The public website lives in this repository, at `apps/site`.**
- It holds the landing page and the user documentation, built with Astro and Starlight as a static site. It is a package of the pnpm workspace, and not part of the `karta-app` or `karta-worker` images or of a release.
- The domain is `kartacms.com` and the host is Cloudflare: a Worker with static assets, because Cloudflare advises Workers over Pages for new projects. A second, small Worker redirects `www.kartacms.com`. Both are deployed by hand. A demo at `demo.kartacms.com` is planned after 0.5.0.
- The site states facts as they are at its own commit, and reads the version it shows from the root `package.json`. It uses `docs/brand/` in place, without a copy.
- CI builds the site only when its files, or files its build reads, change. A pull request that changes only `apps/site` does not run the product's test suites.
- **The same holds for the product's parts** (`scripts/ci-scope.py`). Pages alone run no product job. A change to the panel alone leaves out the worker, storage, OGC and codegen jobs; one to the worker alone leaves out the TypeScript, OGC and codegen jobs. Both still run the production stack. Everything else, the server included, runs all of them, as does a file no rule names.
- **Every push to `main` runs everything,** so a rule that is too narrow shows before a release. A new push to a pull request cancels the run before it.

Reason: a change to the product and to its documentation can go in one pull request, and the site cannot fall behind a copy of the brand or of a version number.

## Decisions from the Milestone 36 plan

<a id="d-185"></a>
**D-185. Long and scheduled work runs in Hatchet, away from the replicas that answer requests. Refines [D-053](#d-053), [D-155](#d-155), [D-176](#d-176), [D-177](#d-177) and [D-183](#d-183).**
- **A new role, `background`,** for `karta-app`: a Hatchet worker in TypeScript. It answers only health and metrics. `KARTA_SERVER_ROLE` takes a list, so replicas for requests are `api,tiles` (or either alone) and can scale and stop at any time. `all`, the default, is all three: a one-machine setup doesn't change.
- **Tasks in Hatchet:** a round each minute that finds the schedules that are due and settles those that have ended, one run for each file to fetch, and the clean-up of uploads. `karta-worker` keeps loading, tiles and exports.
- **The outbound guard (rule 13) stays in `karta-app` only.** The Python worker never fetches an address.
- **Schedules stay rows** in `layer_schedules`, not a cron each in Hatchet: that would be two records of one thing, and Hatchet's database is not backed up ([D-130](#d-130)). `jobs` stays the record that people see (rule 8).
- **A run belongs to whoever claimed it last.** Hatchet gives a run to another worker about half a minute after one goes silent, and a worker that was only frozen carries on. So each execution first writes a token of its own to the row, and changes something only while the token is still there. The number of the attempt is beside it, so that an earlier attempt that wakes late can't take the run back.
- **A replica that is stopped hands its runs back** and doesn't wait for the downloads; they start again elsewhere.
- **Retries are Hatchet's:** a run that broke, or whose connection failed, is tried again up to 3 times. Only then does the schedule count a failure (10 in a row stop it).
- **Outside Hatchet, on purpose:** sending webhook messages, in `background`, whose rows are written with their change and have their own retries; and the checks for lost jobs and lost runs, which exist to notice when Hatchet loses one. Those run in `background` and in `api`, one replica at a time, so that a lost job is noticed also when nothing runs in the background.
- **A run that only waits binds nobody:** its schedule can be changed, turned off or removed, which drops the run. Otherwise "Reload now" would lock the schedule for as long as nothing runs in the background.
- **When nothing runs in the background,** admins get a warning in the panel, and `karta_background_last_round_timestamp_seconds` tells Prometheus. The round itself writes the time, so it proves that Hatchet, the worker and the database work together.

Reason: Hatchet is a hard dependency, and D-176 had added a second scheduler beside it. A long download in a replica that answers requests starts again whenever that replica is stopped, which an orchestrator does often. Letting the Python worker download, or call an endpoint that does, would double the guard or still send the bytes through a web replica.
*Partly superseded by [D-279](#d-279): the worker of the role `background` runs on Workhorse. The roles and what runs where stay.*

<a id="d-191"></a>
**D-191. Hatchet runs karta-app's downloads; what only looks for work is a timer. Refines [D-185](#d-185).**
- **Timers in `karta-app` again,** on replicas with `background`: the round that finds the schedules that are due, now every 15 seconds, and the clean-up of uploads, every 10 minutes.
- **Hatchet keeps `app_schedule_run`:** a download is slow and can fail, and gets its retries, the limit per host, and another replica when its own dies.
- **Rounds need no lock:** a run is claimed in its row, and everything written about it holds only while the row still has it. The clean-up has an advisory lock of its own, so a long one doesn't hold up the checks for lost jobs.
- **The warning proves as much as before.** The round went through Hatchet and so showed that it worked. Now a replica asks Hatchet once a minute whether it has this worker, and writes the time only when it does and the last round worked. Asking is no run.
- **What gets slower:** where another replica answers the request, "Reload now" starts within 15 seconds and not at once, and so does a run that a stopping replica hands back.

Reason: the two tasks made about 47,500 runs a month in every Karta, nearly all of which found nothing to do. Hatchet Cloud counts runs, and one Hatchet shared by many instances would do mostly this. A timer costs one small query, and a Hatchet that is away no longer stops the clean-up.
*Partly superseded by [D-279](#d-279): the downloads run on Workhorse, and the status is read from its tables.*

## Decisions from the Milestone 37 plan

<a id="d-186"></a>
**D-186. Features of uploaded layers can have attachments: photos and PDFs. Extends [D-125](#d-125); refines [D-117](#d-117), [D-176](#d-176) and [D-181](#d-181).**
- **Which:** layers whose table Karta owns, once someone who manages the layer turns attachments on. Files are JPEG, PNG, WebP or PDF, at most 20 MB each and 20 per feature (`KARTA_ATTACHMENT_MAX_BYTES`, `KARTA_ATTACHMENTS_PER_FEATURE`). Each has an optional caption, also used as the picture's alternative text.
- **Who:** whoever may edit the feature adds, changes and deletes; row rules count as for an edit (D-166). Whoever may read the feature sees them.
- **Public or private:** they follow the layer, through shared maps too. With "Keep photos and files private" on, only signed-in people who may read the layer themselves see them; not visitors, map keys or shared links. A map's filter leaves out the photos of the rows it hides, but it chooses what is shown and protects nothing ([D-175](#d-175)): whoever may edit the map can change it.
- **Not in the tiles:** a popup asks for them, and only on layers where they are on. So adding a photo needs no rebuild and doesn't bump the revision (rule 4 keeps its four causes).
- **Replacing the layer's file removes all its attachments**. They are bound to the feature's own number (`karta_fid`), and a new file gets new numbers. Editing features in Karta, changing fields and rebuilding don't touch them.
  - *Said early:* when someone turns attachments on, and beside the first file they add.
  - *Asked at the replace:* it is refused with `409 attachments_lost`, with their number, until the request says `dropAttachments: true`. The panel shows the number and asks.
  - *A scheduled reload can't ask,* so a layer has either attachments or a schedule that loads a file: turning on the second is refused, with the reason.
  - *Later, perhaps:* carrying them over by a field the person chooses (such as a tree's code) can be added later without changing the API. Until then, the photos can be added again from a zip (a later step).
- **Never on the wrong feature:** every load has a table of its own, and a feature's number means something only in it. So an attachment names its table, a map's style and an open form carry a fingerprint of the table they show, and a request with another one gets nothing. A published layer shows its old tiles until the rebuild is done; a build therefore records its table too.
- **Changing the layer's feature id column** is refused while it has attachments.
- **Deleted is hidden at once, and the file kept for 30 days,** so restoring a feature (D-181) in that time brings its photos back. "Delete for good" removes the files right away, for a picture that should never have been there.
- **Who added or deleted one, and when,** is told to those who may edit the feature, for as long as the file is kept. It isn't an edit of the feature, so it has no entry in the edit log. Exports and `/ogc` don't hold attachments.

Reason: people waiting for this publish inspections, sites and assets, where the picture is half the record.

<a id="d-187"></a>
**D-187. A photo is shown in versions Karta makes; the original is for those who edit. Extends [D-059](#d-059).**
- **Upload** as other files: a signed address straight to storage, then a job. A file shows once its job is done.
- **The worker** decides the type from the content, not the name; refuses pictures above 50 megapixels (25 for WebP, whose decoder takes far more memory); turns the photo upright; and writes two WebP versions, 400 and 2000 pixels on the long side. **They carry no metadata:** no location, camera or time.
- **The original** is kept as it came, location included, and only people who may edit the feature can download it. What is kept is the worker's own copy of the bytes it checked, under a new key, so nothing sent to the upload's address later can take its place.
- **PDFs** are served as they are, as a download and never shown inside Karta's pages. Their own metadata (author, title) is not removed, and the form says so.
- **Files** have new keys that are never reused, `attachments/<layer>/<attachment>/…`, and are reached through short-lived signed addresses. Someone who was given such an address can use it until it runs out (5 minutes by default).
- The hourly clean-up deletes what nothing points at. The backup already holds the prefix.
- **HEIC, the iPhone's format, is refused** with a hint to save as JPEG: its decoder adds a dependency with patent questions.
- New dependency: Pillow, in the worker only.

Reason: a photo from a phone holds the place it was taken, often someone's home. What the public gets must be made by Karta, not passed on.

<a id="d-188"></a>
**D-188. A link or image field can have an address template. Extends [D-158](#d-158) and [D-159](#d-159).**
- In the field's settings: `https://photos.example.com/{value}.jpg`. `{value}` is that field's own value, encoded for an address. It works for text and whole-number fields; a link shows the value, an image the picture.
- **Only `{value}`,** no other fields: so a renamed field can't break it, and a popup never waits for another value.
- **The host is fixed:** `{value}` may stand only after it, so data can never choose where a reader's browser goes. Images stay `https` only; links may be `http`.
- The rest is as before: the table asks the host for nothing, no referrer is sent, and an empty value shows nothing. The template of a public layer is public, so it must not hold a secret key; the setting says so.
- Karta never fetches these pictures itself.

Reason: many organisations already have their photos in another system, and only the number of the asset in their data.

<a id="d-189"></a>
**D-189. A text field can be shown as Markdown; HTML is never rendered. Extends [D-159](#d-159).**
- **A display choice,** like link and image. The stored value is plain text, so exports, QGIS and the API get what was written.
- **Shown:** headings, bold, italic, strikethrough, lists, quotes, code, tables and links. **HTML inside it is shown as text.** Links follow D-159. A picture inside it is shown as a link, since loading it would tell its host who looked.
- **Built from nodes, never `innerHTML`,** as every popup value. The parser is loaded only when a field needs it, so the map viewer stays light.
- Tables of rows show the first line as plain text; popups shorten long texts with "Show more".
- In the form: a text box with Write and Preview, no rich editor.
- **HTML in a file** stays text. Turning it into Markdown while loading is a later step, if people ask for it.

Reason: a description needs a list or a link now and then. HTML from data would let whoever writes a row imitate Karta's own screens on a public page, which the security policy ([D-182](#d-182)) doesn't stop.

<a id="d-190"></a>
**D-190. Many photos can be added at once, from a zip. Extends [D-186](#d-186) and [D-187](#d-187).**
- **Who:** whoever manages the layer, since an import can touch every feature. The zip goes through the ordinary upload, with its size limit (`KARTA_UPLOAD_MAX_BYTES`), and isn't listed among the files.
- **How a file finds its feature:** the person chooses one field, text or whole number, and Karta finds out which side was named after the other.
  - *The file's name holds the field's value:* `A-12.jpg`, `A-12_1.jpg`, `A-12 (2).jpg`, or a folder `A-12/` with any names in it. The whole name wins over a shortened one, so `A-12_1` finds the feature `A-12_1` if there is one. When the name and the folder belong to different features, the file fits both.
  - *Only the folder counts:* for photos numbered inside a folder for each feature. In `17/1.jpg` the `1` is a photo's number, not tree 1. A folder that holds the whole zip counts as well, since it may be the folder of one tree. When photos named only by a number lie in folders that no feature is called like, the preview warns.
  - *The field holds the file's name,* as survey tools export it: `IMG_1234.jpg`, or several names separated by commas or semicolons. Here a name is never shortened.
  - The way that matches most files is used, and the person can choose another one that would change something. Upper and lower case don't matter.
- **A file that fits several features is added to none.** A missing photo is easier to notice than a wrong one.
- **A preview first:** how many files match, with examples; which don't, and why. Nothing is added before the person says so, and nothing if the result has changed since they saw it.
- **A feature that would get more than the limit gets none** of its files, and the preview says so. Karta doesn't choose which photos count.
- **Safe to repeat:** a file whose content the feature already has is skipped, and doesn't count toward the limit. So a zip can be completed and sent again, also after a replace has removed the photos.
- **The same rules as for one file:** type by content, size, and no metadata in what the public sees. A file that fails is listed and the others go on.
- **Undo:** one import is taken back as a whole, for 30 days. What the person added by hand stays.
- **The zip is an untrusted file:** at most 10 000 files and 16 GB unpacked, counted while reading; its paths are never used as paths; no zip in a zip, and no passwords. It is deleted when the import is over, or after a day without an answer.
- Left out: captions from a table, and matching by the place a photo was taken, where a wrong guess is hard to notice.

Reason: organisations arrive with years of photos in folders. Adding them one by one would mean they never do.

<a id="d-192"></a>
**D-192. The features of a registered table can be changed, once its owner and an admin allow it. Partly supersedes [D-125](#d-125); refines [D-047](#d-047).**
- **Two locks.** The database owner grants `UPDATE` on the table to `karta_app`. An admin then unlocks the layer. Karta never grants itself anything, and unlocking is refused without the grant. An installation with one database login may hold that right already: there, only the second lock protects the table, and the dialog says so.
- **Change only.** Existing rows, their fields and shape. No adding and no deleting: a delete can take linked rows in other tables with it, which no restore brings back, and a new row needs an id and values that Karta may not know of. Those stay with the tools that own the table.
- **Column by column, as PostgreSQL has it.** An owner can grant `UPDATE (name, status)` and nothing else. Karta offers for editing only the columns it may change; the others show as read-only.
- **Never changed:** the feature id, primary key columns, generated columns, and `GENERATED ALWAYS` identities. A column that other tables refer to is read-only too, since `ON UPDATE CASCADE` would change them.
- **Which tables:** plain and partitioned tables with a feature id ([D-089](#d-089): one column, not null, unique). Not views, materialized views or foreign tables, nor tables with rewrite rules or in an inheritance tree. Not a table with row-level security: its policies would hide or drop changes without saying so.
- **Shapes** can be changed when the column holds points, lines or polygons, single or multi, without heights or measures (Z, M), and has its coordinate system in its type. Otherwise only fields can be changed, because the map editor would lose part of them: it drops the height of a corner it moves. A save sends the shape only when someone changed it, so correcting a field never rewrites the geometry.
- **Who:** admins unlock and lock. Unlocking gives nobody a right: teams get `write` as on uploaded layers, with row rules ([D-166](#d-166)), and personal keys follow [D-172](#d-172). Locking works at once and keeps the teams' `write` for the next time, without effect meanwhile. The unlock dialog lists the teams that can edit straight away.
- **Everything else stays as it is:** no change of structure, no file replacement, no attachments (their check is separate from the one for editing), no field rules ([D-180](#d-180)), and OGC API Features is read-only. The table's own constraints apply.

Reason: teams with data in PostGIS want to correct a name or a boundary where they see it. The table is still theirs: they decide twice, and what Karta can do is the least that helps.

<a id="d-193"></a>
**D-193. An edit of a registered table expects the table to have a life of its own. Refines [D-125](#d-125), [D-126](#d-126), [D-128](#d-128) and [D-181](#d-181).**
- **Checked before unlocking,** from the system catalogs only: kind, feature id, grants, row-level security, shape type, and triggers on `UPDATE`. What rules a table out is refused with the reason. Triggers are named in the dialog, and the admin confirms having read them, because Karta can't tell what they do.
- **Checked again** when the layer is refreshed, when its page opens, and the parts that could fail silently (which table it is, row-level security) at every save. When something no longer fits, editing pauses with the reason, and goes on when the cause is gone.
  - *The table was dropped and made again* (another OID): the layer counts as locked until an admin unlocks it, as it isn't the table they approved.
  - *A trigger came after the unlock:* editing goes on, and admins see a notice.
- **Changes made elsewhere** (QGIS, scripts) are found by the etag of the whole row, as today: `412 edit_conflict`.
- **Triggers are allowed for.** The row is read again after the change, in the same transaction, so the answer, its etag and the log hold what triggers made of it. A trigger that drops the change gives `409 change_refused`, not a conflict. One that raises an error gives its message to people who may edit. One that needs a right Karta lacks says that, not "the worker grants it when it starts".
- **Linked data:** a value that breaks a foreign key or an exclusion constraint is `400 invalid_value`, naming the field.
- **A row locked by another program** is waited for 2 seconds, then `409 row_busy`: the layer is locked meanwhile, so others editing it wait too.
- **Restore puts back only what Karta changed.** On an uploaded layer it writes the whole old row. Here that would undo what others changed since, so it writes only the fields that the edit, and the later Karta edits it undoes, had changed. A field that someone changed outside Karta since is named in the dialog and left out, unless the person ticks it. When the row is gone, restore is refused: Karta adds no rows here.
- **Copies:** Karta's edit log keeps the old and new state of each changed row, also after the owner deletes the row. The unlock dialog and the docs say so.
- **Tiles** follow [D-126](#d-126): the revision is bumped, cached tiles are dropped, a published layer is rebuilt. Changes made elsewhere still show after a refresh or the maximum age ([D-042](#d-042)).
- **The audit log** holds each unlock and lock, with what the admin was shown. Each edit is in `karta.feature_edits`.

Reason: on Karta's own tables nobody else writes and nothing hangs on them. Here both are normal.

<a id="d-194"></a>
**D-194. The one sign-in provider can speak plain OAuth 2.0, GitHub above all. Refines [D-137](#d-137) and [D-167](#d-167).**
- **Still one provider at a time,** from the environment, beside passwords. Three kinds:
  - `oidc`: as today.
  - `github`: a client id and secret are enough.
  - `oauth2`: any other provider, with its three addresses (authorize, token, profile) and the names of the profile's fields for id, email, "email is verified" and name.
- **Settings are renamed from `KARTA_OIDC_*` to `KARTA_SSO_*`,** with `KARTA_SSO_TYPE`. The settings that all kinds share (name, create users, default role, role and team maps, trust email) then have one name each. A server that still has a `KARTA_OIDC_*` setting refuses to start and names the new one, so nobody loses sign-in without noticing.
- **The redirect address** is `<app>/api/auth/callback/<type>`, so for `oidc` it stays as it is.
- **Who someone is:** the provider's own unchanging id, never the login name or the email. For GitHub that is the numeric `id`: logins can be renamed and taken by someone else.
- **Emails must be verified** before Karta links an existing account or makes a new one.
  - *GitHub:* asked at `/user/emails` with the scope `user:email`, as the public profile often has none. Only the primary, verified address counts.
  - *`oauth2`:* only when the profile's "verified" field says so. Without such a field sign-in is refused, unless the operator sets `KARTA_SSO_TRUST_EMAIL=true` for a provider whose addresses are its own.
  - Without this, someone could enter another person's address at the provider and get their Karta account, an admin's too.
- **PKCE and `state`** always, as today. An `oauth2` provider that refuses PKCE can turn it off with a setting.
- **The provider's tokens are not kept.** Karta asks for the profile once, at sign-in. An id of the provider belongs to one person, and the database holds that too, so two first sign-ins at the same moment make one account.
- **An id counts only with the provider it came from.** Many providers number people from 1. After a change of provider, nobody gets in by an old number; people are matched by verified address again.
- **Groups** (role and team maps) work with `oauth2` when the profile holds them. GitHub sends none, so the maps can't be set with `github`: the server says so at start. GitHub organisations and teams are left for later.
- **Addresses must be HTTPS,** except to localhost.

Reason: GitHub is where many people who try Karta already have an account, and it issues no ID token for sign-in. Everything after the sign-in is the same as today.

<a id="d-195"></a>
**D-195. An account made by sign-in can get a personal team. Refines [D-165](#d-165) and [D-167](#d-167).**
- **`KARTA_SSO_NEW_USER_TEAM=personal`,** off by default. When sign-in makes an account, Karta also makes a team with that person as its only member, in the same step. Nothing changes for people who have an account already, or whom an admin makes.
- **Marked as theirs:** `teams.personal`, and `teams.personal_user_id` for whose it is, at most one per person. The first mark stays when the person goes, so the team never passes for a shared one. Deleting a person with their data goes by this mark, so a shared team can never be taken for a personal one.
- **Otherwise a team like any other.** Admins see it with a "Personal" label, and may add people or rename it. "Can make public" is off, as for every new team.
- **Its name** is the person's name, with a number when it is taken; "Personal" when they have none, never their address. People who aren't admins don't see other people's personal teams, also not when they share a map.
- **Independent of the team map,** which goes from groups to existing teams. An empty map still means "leave teams alone", and no word in it is special. The map never leads into a personal team, even one with the mapped name: people choose their own names.
- **Both or neither:** without its team the account is not made either, so nobody ends up without a place to upload. An admin who deletes the team later has to add the person to another one: no new one is made.

Reason: a publisher uploads into a team, and someone who signs up has none. One shared team would let strangers change each other's data. It serves courses, trials and hosted Karta, not only the demo.

<a id="d-196"></a>
**D-196. An operator can limit how much each person stores.**
- **`KARTA_USER_STORAGE_MAX_BYTES`,** unset by default: no limit. One number for everyone; admins have none.
- **What counts:** the original files a person uploaded that still exist, and the attachments they added, deleted ones too until their file is gone. So bringing back a deleted photo needs no room.
- **What doesn't:** tables, tiles, exports and the smaller versions of photos, which Karta makes. Nor the thumbnails of layers and maps, which people's browsers send: each has one of at most 512 KB, and it is now deleted at once when a new one is set or its layer or map is deleted (D-123 left it to the clean-up). So it is a guard, not an exact limit on disk use, and the docs say how much more to expect.
- **Files that a schedule fetches** count for the person who set the schedule. Over the limit, the download stops and the run fails with that reason.
- **Photos from a zip** count for who sent the zip. The zip counts until it is deleted, when the import ends. While it runs, its photos count beside what is left of the zip's size, or beside the photos still to come when those are more. So it never takes more than was checked at its start.
- **Whose limit a file counts for is stored apart from who uploaded it** (`uploads.counts_for`), since the uploader has rights that a schedule's file must not give. When a person is deleted, their files count for nobody.
- **Checked when an upload starts,** by its announced size, uploads under way included, and again when it completes. A lock on the person keeps two uploads at once from passing together. Refused with `409 storage_limit`, with the limit. What is used is said only to the person themselves.
- **An address to send a file to takes exactly the announced size,** for each part too: the size is signed. Otherwise a small file could be announced and a large one sent, also after the upload was completed.
- **An address goes on working after its file was aborted or deleted,** so a file can be sent again. Each address given out is written down (`send_addresses`), and the clean-up deletes what came to it once it has ended. Until then such files hold no room in what people are shown, since honest people delete and upload again. But together with what is used they may take 3 times the limit at most. Past that, new files are refused until about an hour and a half later. An address of a photo or a zip counts there from the start, since its record soon lets go of it. A file that was let in can always be completed, whatever is late. Nobody, admins included and also without a limit, gets a new address while 20,000 of theirs wait for the clean-up: very many would make the check slow. Without this, someone could fill the disk by deleting and sending again in a loop.
- **Nothing holds room for ever:** a file of another size than announced is deleted, an upload that isn't completed ends after 7 days however often it is touched, and a refused photo counts until the clean-up removes it, a day later.
- **Lowering it deletes nothing:** whoever is over it can't add more until they delete something. An upload under way then waits, and can be completed once there is room.
- **Shown** to each person where they add files, and to admins in People.

Reason: one person can fill the disk for everyone. That matters wherever people sign up by themselves, and in shared installations too.

<a id="d-197"></a>
**D-197. A person can be deleted together with the data that is theirs alone. Refines [D-082](#d-082).**
- **The admin asks for it each time,** in the dialog that deletes a user; it is off by default. Without it, deleting works as before: maps stay without an owner, and the personal team stays with its layers.
- **What goes:** layers that their personal team ([D-195](#d-195)) manages and no other team does; that team's uploaded files that nothing else uses; the maps they own; their exports, personal keys and sessions; then the team and the account.
- **What stays:** everything of other teams, whoever uploaded it; layers that another team manages too, or that no team manages, with their files; the table of a registered layer; the audit log.
- **The admin sees all of it first,** by name, with what stays and why. Maps of other people that would lose layers are confirmed separately. It also says what is public, which maps have keys that work, and which teams a map is shared with, because public addresses and keys stop working.
- **Only what was shown goes.** The request carries a fingerprint of what the admin saw: what goes, what of it is public or shared, whether a deletion had begun, and who else is in the personal team. Each layer, map and file is judged again under its lock, just before it goes:
  - A layer that another team manages by then stays, with its jobs, and the deletion goes on without it.
  - A layer that is in someone else's map by then, something that became public or shared, or anything else new, stops the deletion until an admin has looked again. The exceptions are a layer made from a file or a load that was on the list, and a file that the schedule of a layer on the list fetched.
- **The account is shut first.** It is disabled, and its sessions and keys end, before anything goes. Then loads, builds, uploads and schedules are stopped, and then the maps, layers and files go, each in a transaction of its own. They go the same way as when someone deletes them by hand, with the same audit entries and grace periods.
- **It can stop at any point and go on.** What the admin agreed to is kept in `karta.instance_settings` until the account is gone. After a failure, or when the server stopped, the account is still there, disabled, and the same request goes on. Enabling the account ends the deletion; what is gone stays gone. A repeat says that it only goes on (`continue=true`), so it never begins again what an admin has ended.
- **One request works for about 15 seconds,** then answers that there is more to do. The panel sends it again by itself.

Reason: someone who only tried Karta leaves a team, layers and files that nobody else needs, and deleting them one by one is slow and easy to get wrong. What a shared team has is that team's, so it is never part of this.

<a id="d-198"></a>

**D-198. The UI pass for 0.6.0: calmer shapes, plain words, and names wherever things are listed.** Decided with the owner while looking at the running panel.

- **Corners:** controls 6 px, cards and dialogs 8 px, labels 4 px, from 10 and 16 px and pills. Large radii read as a consumer app. Switches, avatars and dots stay round.
- **Jobs say what they are about.** `GET /api/jobs` answers `subject`: the title of the job's layer, or else the name of its file. A publisher gets a title only of a layer they manage and a file's name only of their own upload, also when they search. Job types have plain names ("Load data"), and notices say what happened ("Data loaded").
- **Clean-up after a deletion is no news:** a `drop_uploaded_table` that went well is `routine`. One that failed is still told.
- **A map without a picture shows its layers' names** (`layerTitles`), without those hidden from the person. Pictures are still taken only at Save ([D-123](#d-123)): the owner didn't want opening a map to write one.
- **A missing `KARTA_SECRETS_KEY` is told before the form** (`canAdd` of `GET /api/webhooks`), with what to do and a link to the documentation, since an admin may not run the server.
- **Layer › Data:** the selected feature and its form are under the table and the map, over the whole width, and the page scrolls so that those two fill it from the top. The map keeps its size while someone draws. This replaces the place under the map alone ([D-153](#d-153)).
- **Theme:** a quarter of a wheel in the top right corner of every page of the admin panel, with one icon. A click turns it to the next theme: System, Light, Dark. It scrolls away with the page, so it never covers a page's buttons or the map's. On narrow screens it is a small button in the top bar; the map editor has none. Changes [D-141](#d-141), which left the choice to the Account page alone.
- **A layer's Overview says what it is and where it comes from,** no more. It had 12 cards and was three times as long as any other tab. **Fields** is a tab of its own, with the feature settings; the photos and files, the lock of a registered table and the edit history are under the rows in **Data**; the zoom range is in **Publishing**. Who can't manage the layer has no Fields or Publishing tab, so the Overview tells them the attributes and the zoom range. Folding the cards was rejected: it hides the length and keeps settings apart from what they change.
- **Files › Uploads has its actions in each row,** as Exports does: Download, and Delete, or Abort while the file is being sent. `canDownload` and `inUse` of an upload say what is possible before anyone tries. `GET /api/uploads/:id/download` gives the file under the rule of [D-101](#d-101) and [D-169](#d-169): an admin, or a publisher of its team who manages every layer made from it. When none is left, the team is enough.
- **Icons: the sprite sets are tabs, as in a web browser,** each with its own address, instead of one long page. They shrink, then scroll, and from nine sets on a menu lists them. No × on a tab: there it would read as closing, and it would delete. The search looks in every set and each tab shows its number of matches. An icon's name is under it, readable in full, and its actions are in a menu.
- **Basemaps are cards with a picture,** since they are chosen by their looks. The picture is stored like a map's (D-123), taken once in the browser from the form's preview: a live map on each card would load the provider's tiles at every visit, perhaps on a paid key. Every preview starts at the same place, so that the pictures compare. Anyone signed in may see them, since the pickers show them too; only admins set them. The basemaps of a new install have bundled pictures.
- **Fonts show a sample** of a text the admin may type, drawn in the browser from the glyph files that maps use, so it needs no route of its own and works for the bundled fonts too. It says which characters are missing.
- **The shared map viewer is calmer.** Its panel is solid, with Description and Layers as two rows that fold; on a phone both start folded, so that the map is seen first, and fold again when a search result is picked. Long layer titles wrap. Popups open away from the panel, and MapLibre's buttons, attribution and popups have the viewer's look. It stays light and without Base UI (D-140).
- **API keys show when they were last used,** so that it is clear which can be revoked. On the tile path the key's id is only noted in memory; every half a minute the ids are written in one statement, each key at most once in 10 minutes per replica, without a NOTIFY. So it costs no round trip per tile (D-044), and is up to 10 minutes behind. A new personal key ends in 90 days unless its owner chooses otherwise; a map key keeps "Never", since it stands in other people's sites.
- **The audit log is filtered by person and days,** and says details in words first. It has no Status column: only changes that worked are recorded.
- **The Dashboard leaves out what is no news:** failures older than 7 days, and Running jobs when nothing runs.
- **A tab nobody looks at closes its event stream** after 10 seconds, and so does a page that is left. Without HTTPS a browser has six connections to a server, and each stream (D-145) held one, until nothing loaded any more.
- **The Layers table marks each layer** with an icon for points, lines, areas, other geometry or raster. No card view: layers have no pictures in the panel, and people compare and select them.
- **Pages use the whole width,** Maps too; its cards take as many columns as fit.
- **People:** a row's actions are in one menu, and the status names the sign-in provider. `sso.createsAccounts` of `GET /api/health` lets the sign-in page say how to get an account.

<a id="d-199"></a>

**D-199. The catalogue wears its owner's name, logo, picture and colour. Extends [D-122](#d-122) and [D-150](#d-150).** For `/explore` and its layer pages only.

- **Name and logo:** the logo stands in the header, or the name without one, or Karta's logo without either. The name is in page titles too. A second logo for the dark theme is optional.
- **Behind the heading:** Karta's painting (the default), an own picture, or the plain colour. A picture is darkened by 55 to 90 percent: below that, white text on a white picture can't be read.
- **One colour.** The page works out the shades for light and dark, and black or white text on it, and mixes a colour that would be hard to see until it can be read. So a pale yellow can't hide a button.
- **Pictures are drawn anew in the browser and made smaller** before they are sent: an SVG, which can hold scripts, becomes a PNG, and what a camera wrote into a photo is gone. The server takes PNG, JPEG and WebP, by their first bytes. Each gets a new name (rule 7). The public address answers only for those the page shows; the worker's clean-up deletes those the setting doesn't name.
- **Link previews** use the picture, for `/explore` and for layers without one of their own.
- **The look is in the page's head as data,** so that no visit starts with Karta's logo.
- **The form has a preview beside it,** for desktop and phone, light and dark, made of the public page's own components with the values not saved yet. It is a frame without an address, which the panel's policy (`frame-src 'none'`, [D-182](#d-182)) allows. Turning the catalogue on or off stays apart from Save.
- **"Published with kartaCMS" stays** in the footer, without a setting. **No custom HTML, CSS or scripts:** they would undo the security policy and break with upgrades. The map viewer, the sign-in page and the admin panel don't change ([D-114](#d-114)).

Reason: the catalogue is what an organisation's public sees first. While it looks like Karta's page, a professional user builds their own page beside it.

<a id="d-200"></a>

**D-200. The catalogue's content: About, featured maps and layers, and links. Extends [D-199](#d-199).** Same setting, same form and preview, admins only.

- **About:** a text in Markdown under the list, at most 20,000 characters. The intro stays plain and short, because search engines and link previews use it.
- **Featured:** up to four maps or layers above the list, in a chosen order, kept by id since a map's slug can change. One that isn't public is left out of the public answer by the same rule as the list: the setting never makes anything public. The form says which ones visitors don't see.
- **Only on the front page.** While someone searches or filters, About and Featured are gone, and the API doesn't send them.
- **Links:** up to three in the header and eight in the footer, each a text and a full address that starts with `https://`, `http://` or `mailto:`. Nothing else is stored, since anyone can click them. On a narrow screen those of the header are in a menu.
- **"Sign in" can be hidden.** `/login` still works, so this is tidiness and not protection, and the form says so.

<a id="d-201"></a>

**D-201. Descriptions of maps and layers are Markdown. Extends [D-189](#d-189) from features to descriptions.**

- **Drawn** on a layer's catalogue page, in the map viewer, and in the panel for whoever can't edit it. **The first line, without marks,** on cards and in lists. **Without marks** in link previews and for search engines.
- **The API, the OGC API and TileJSON give the text as written.** Nothing stored changes.
- **Line breaks stay.** Descriptions were plain text until now, and Markdown would join their lines. Fields of features keep Markdown's own rule.
- **The parser is loaded only for a text that may have marks,** so a map with a plain description loads as little as before.
- As in D-189: HTML is shown as text, pictures are links, and headings are small.
- **Writing:** a text box with Write and Preview, also for About.

Reason for both: an organisation that shows its data has to say who it is, what matters most and whom to ask. Without this it needs a page of its own beside the catalogue.

## Decisions from the Milestone 43 plan

<a id="d-202"></a>

**D-202. A map has a design of its own. The editor is the author's workbench, the viewer is the finished map. Extends [D-069](#d-069) and [D-073](#d-073)**

- **Two programs, three addresses:** `/maps/<id>` is the editor, `/m/<slug>` the viewer with the saved map, and `/preview/<draft>` the same viewer with the draft ([D-207](#d-207)). They share the code that turns a map's settings into a drawn map, so that a colour is the same in both, and the panels and blocks.
- **The editor is a full-screen map** with a column of buttons from the top right corner down. Each opens a drawer that floats over the map and lets it through; one is open at a time, and the map stays usable. The drawers are regions, not dialogs. Zoom, scale and coordinates are in sight, since M47 beside the map's name rather than under the map, a click names the layer and feature, and moving around never changes the opening view.
- **Undo and redo** for every change to the draft, 100 steps. Quick changes of the same thing are one step, and Discard can be undone.
- **One document per map, `design`,** holds its panels and blocks, look and interaction. It is saved and copied with the map. A map without one looks as before.
- **Nothing is shared between maps:** no look of a team or of the catalogue. An author starts from a ready-made layout, or from a copy of another map or its design, and later changes don't travel.
- **No new rules about who may do what:** whoever may edit the map may design it, so [D-113](#d-113) and [D-170](#d-170) hold as they are.

Reason: maps differ from one another more than their owners do. An author needs a clean map while styling it and the visitor's page while arranging it; one screen can't be both.

<a id="d-203"></a>

**D-203. A map's page is made of panels that hold blocks.**

- **A panel** floats at one of nine places with a distance from the edge, or is docked as a column or a bar. **Blocks:** title, text, picture, button, layer list, legend, search, basemap switch, saved views, map tools, scale, divider.
- **Not every element placed by pixels:** that fits the author's screen and falls apart on others. On phones the panels become one sheet unless the author says otherwise, and each panel and block says whether it shows on desktop, on phones and in an embed.
- **The attribution always stays,** as the licences of the data ask.
- **Pictures** are checked as in [D-199](#d-199), at most 2 MiB each and 30 in a design. They count in the storage of the person who sent them ([D-196](#d-196)); one that no design and no draft uses is deleted after a day. Those of a private map need the same access as the map.
- **An address in a block** is `http`, `https`, `mailto`, `tel` or a path on the same site. A draft may hold a half-typed one; saving refuses it, and the page never makes a link of it.
- **A design needs no panels.** Without them the page is Karta's usual one, and a look, views or limits still apply to it.
- **The parts are the same code** in the editor, the preview and the visitor's page (`web/src/page/`). Visitors load it only for a map with a design. Everything that dragging does, the Layout drawer does too, for the keyboard.
- **Where a part shows** is three switches, `show.desktop`, `show.phone` and `show.embed`. An embed is also a wide screen or a phone, so what is off there is off in it. "Embedded in other pages" alone is stored with `embed: true` beside the two that are false, and shows in embeds of every width (M47). A design saved before with only the two false showed nowhere and still does: the author may have hidden the part that way. The drawer then has no box ticked and says so.

Reason: a page that its author can arrange freely, and that still works on a phone and in a small frame.

<a id="d-204"></a>

**D-204. A map's look: settings for everyone, own CSS for the rest. Partly reverses [D-199](#d-199), for maps only.**

- **Settings** for colours, border, corners, shadow, transparency, spacing and fonts: for the page, then a panel, then a block. Fonts are the bundled ones and those an admin uploaded, never from a font service ([D-064](#d-064)). Visitors get an uploaded font only through a map that uses it. A part with a background of its own takes the text colour from around it only where that can be read.
- **Own CSS** for whoever may edit the map. It applies to the visitor's page and its preview only, can't load other style sheets or fonts, and can't run scripts, since [D-182](#d-182) stays as it is. A documented list of names stays stable between versions; anything else may change. The browser parses it, and what it understood is applied inside the page's own element, so nothing in it reaches the panel around the editor.
- **Hard to read is a warning, not a refusal.**
- **No own HTML or JavaScript:** the page runs under the operator's address, where admins are signed in.

Reason: settings can't foresee what someone wants to make. CSS can change how a page looks and not what it does.

<a id="d-205"></a>

**D-205. A map styles its layers and its basemap without changing them. Extends [D-062](#d-062) and [D-068](#d-068).**

- **A style for this map** starts as a copy of the layer's and is edited in the same editor. The layer and other maps stay as they are, so whoever may edit the map may do it, without managing the layer.
- **The basemap's** groups (land, water, roads, buildings, borders, names) can be recoloured or hidden, and a picture basemap's brightness, contrast, saturation and hue set. A layer can lie below the names or buildings of a vector basemap.
- **The scene:** globe, sky, light, and terrain from an elevation layer on the map. A map has a globe or terrain, not both: MapLibre draws no names and points with the two together. A map with a sky or terrain can be tilted to 85 degrees instead of 60.
- **Only the map's own basemap** is changed. One that a visitor chooses instead looks as it always does.
- **The style is checked like a layer's** when the map is saved, and only if it changed. Someone who doesn't manage the layer gets no statistics of its whole table: the style editor then takes values and classes from the features on the map.
- **Removing a field** counts the maps whose own style uses it, and isn't refused for them. Renaming one renames it there too.
- No tile changes, so no revision is bumped (rule 4).

Reason: the look belongs to the map, and until now it could only be had by adding styles to a shared layer.

<a id="d-206"></a>

**D-206. Popups and interaction are part of the design. Extends [D-158](#d-158).**

- **A click** shows a popup, a panel at the side, or nothing; **hovering** shows a label, a highlight, or nothing; for each layer. The content is the layer's fields, or a text in Markdown with their values, such as `{name}`. A value is only ever text: it can't become Markdown, HTML or the end of a link.
- **Saved views** are named cameras with their visible layers, for a block or a button. A map may open with a flight, though not for visitors who ask for less motion, and may limit zoom and area. Limits guide the visitor and protect nothing: the data outside them can still be read.
- **What the Interaction drawer proposes** is what the viewer does without it: the popup title of the layer for the label and the first text (M47). A layer without one has its own title there, and a text of its own starts on the first field.

Reason: what happens on a click is as much a part of a map as its colours.

<a id="d-207"></a>

**D-207. The draft is kept on the server, and a preview address shows it live. Extends [D-069](#d-069) and [D-145](#d-145).**

- **One draft per map and person,** saved about half a second after a change. Visitors see nothing until Save, which checks the revision as before.
- **`/preview/<draft>`** is the viewer with that draft, for whoever is signed in and may edit the map. Tiles are read with that person's own rights, so it is no way around sharing.
- **Server-sent events** tell the page that the draft has a new version, through a NOTIFY that names only the draft and its version, so it works with several replicas. The page then fetches the draft; after a break it fetches the latest, so nothing is missed.
- **Going on with an old draft:** the editor asks. If someone saved the map since, it says that saving replaces their version, and then does so: the author has been told, and would lose their own work otherwise.
- **The editor can lead the preview** ("Preview follows my view"): where it looks is passed on and not kept.
- **Drafts are on `/api` only,** never in the catalog or on the tile path. Those untouched for 30 days are deleted.

Reason: the author sees the finished map at its real size, on a second screen or a phone, while working on it, and a closed tab loses nothing.

## Decisions on public maps by people who sign up (2026-12-26)

<a id="d-208"></a>
**D-208. Public and listed are two things: only an admin lists what a publisher makes public. Refines [D-122](#d-122), [D-124](#d-124), [D-170](#d-170) and [D-195](#d-195).**
- **`KARTA_SSO_NEW_USER_TEAM_PUBLIC`,** off by default: the personal team made at someone's first sign-in "can make public". It changes no team that is there already.
- **`listed`** on maps and layers. Public without it means "anyone with the link": the map opens and can be embedded, but isn't in the catalogue or the sitemap, can't be featured, and its page is `noindex`. A layer has no catalogue page then.
- **Who lists:** admins, never with an API key. What an admin makes public is listed at once, as before. What a publisher makes public waits, also when an admin had listed it before it was made private. What was public before this decision stays listed.
- **"Also list what publishers make public"** (`listAll` in the catalogue's setting), off by default: everything public is listed, whatever `listed` says. For organisations that trust their publishers. Switched off again, the ticks decide as before.
- **Taken down:** when an admin makes someone else's public map private, its owner can't make it public again; an admin can. They still edit it. To stop someone from publishing at all, turn off "Can make public" for their team, or disable the person.
- **`KARTA_PERSONAL_MAP_NOTE`** is a line under every public map whose owner has a personal team, in embeds too, listed or not. It stands outside the page that the map's own CSS reaches ([D-204](#d-204)), so its author can't hide it.

Reason: where anyone can sign up, anyone can put a page under the operator's address. Those pages should be easy to share and hard to mistake for the operator's own, and the catalogue is what the operator stands for.

## Decisions on several instances beside each other (2026-12-26)

<a id="d-209"></a>
**D-209. Several instances can share one PostgreSQL server: a database and three logins each, and shared groups. Extends [D-047](#d-047), [D-050](#d-050) and [D-144](#d-144).**
- **kartaCMS stays single-tenant.** An instance is a whole kartaCMS with its own database, bucket and Hatchet tenant. Only the PostgreSQL server is shared.
- **`scripts/db-setup.sh --instance NAME`** makes the database `NAME` and the logins `NAME_owner`, `NAME_app` and `NAME_worker`. `karta_app` and `karta_worker` are then groups without a login, and the instance's logins are their members. Migrations and the worker grant to the groups, as before, so neither knows of instances.
- **CONNECT separates instances.** A group's rights count in every database, so only an instance's own logins may connect to its database, and nobody may ever grant CONNECT to the groups.
- **A single install doesn't change.** It can't share a server with instances, because its `karta_app` can log in: the script refuses either beside the other.
- **The script doesn't need a superuser,** only a role that may create roles, databases and the PostGIS extension, as managed servers give. It makes that role a member of the owner and worker logins.

Reason: PostgreSQL's roles belong to the whole server, so with fixed names a second instance would have used the first one's logins. Names from the environment would have changed every migration with a grant; a server for each instance costs memory and doesn't fit a managed one.
*Partly superseded by [D-279](#d-279): an instance's job queue is in its own database, so it needs no tenant.*

<a id="d-210"></a>
**D-210. The limits of one instance are settings, with defaults that change nothing. Extends [D-144](#d-144).**
- `KARTA_DB_POOL_MAX` (10): the connections in `karta-app`'s pool. The two that LISTEN and the one for maintenance are beside it.
- `KARTA_WORKER_SLOTS` (100, Hatchet's own default): how many tasks one worker runs at once. The rest wait in Hatchet.
- `KARTA_APP_MEMORY` and `KARTA_WORKER_MEMORY` (0, no limit): the memory of the containers in Compose.
- `--connection-limit` of `db-setup.sh`: the most connections of an instance's app and worker logins, each.

Reason: instances that share a machine and a server must not use up each other's memory and connections. Better defaults wait for measurements.
*Partly superseded by [D-279](#d-279): each queue has its own number of places, and `KARTA_WORKER_SLOTS` has no effect.*

## Decisions on charts, numbers and filters on a map's page (2026-12-26)

<a id="d-211"></a>
**D-211. A map's page can show numbers, charts and filters. A visitor asks for a block of the saved design, never with a query of their own. Extends [D-203](#d-203).**
- **Three blocks:** `number`, `chart` (bars, pie, ring, one bar in parts, histogram, line over time) and `filter` (values, a range of numbers, dates, a switch). Each is about one layer of the map with rows; pictures and remote layers have none.
- **`GET /pub/maps/{slug}/data/{block}`** takes the box in view and the choices of the map's own filters. The layer, the fields and the sums come from the design on the server, so nobody can ask about a field that the author didn't put on the page.
- **What the map shows is what is counted:** row rules, the map's own filter of the layer and the visitor's choices apply. A block of a layer that the visitor can't read is left out of the style, and answers as if it weren't there.
- **Everyone who can open the map sees its totals.** A total can tell something about rows that are not in view; the author decides that by putting it on the page.
- **The editor** asks with the block itself (`POST /api/maps/{id}/block-data`), before it is saved, with the author's own rights.
- **A published layer** is counted from its table, which can be newer than the file that the map draws. The page says so beside the number.

Reason: a chart answers what a map can't, "how many, and of what". Free queries for visitors would open the whole table, and could not be bounded.

<a id="d-212"></a>
**D-212. Totals are exact, bounded and kept for a minute; never estimated.**
- **`KARTA_TOTALS_TIMEOUT_SECONDS`** (3): a total that takes longer is refused, and the page says that it is too much to add up. A third of the connection pool at most works on totals; past a short queue the answer is "busy", and the page asks again.
- **Kept for 60 seconds** in memory, by the layer's revision, the rights, the block, the box and the choices. An edit in Karta counts at once, a change made elsewhere after a minute, as for tiles ([D-042](#d-042)).
- **No tables of totals made in advance.** Measured with PostGIS on this project's development machine, from memory: a count, an average or eight bars over 1 million rows took 18 to 29 ms, a histogram 119 ms and a line by month 170 ms; over 10 million rows 0.2 to 0.7 s, and 1.4 s for a line over a quarter of them.

Reason: a wrong number is worse than none, and up to some millions of rows PostgreSQL adds them up while someone looks.

<a id="d-213"></a>
**D-213. A visitor's choice becomes one row rule, used for the totals and for the map.**
- A choice in a filter, or a click on a part of a chart, is turned into the row rule of [D-175](#d-175) by one function (`choiceRules`), which the server compiles to SQL and the browser to a MapLibre filter. The two can't disagree.
- A filter can also reach other layers of the map, each by a field of its own.
- A chart and a list aren't narrowed by their own choice, so the other values stay to choose from.
- The choices are in the address after `#`, so a filtered map can be sent as a link. They filter in the browser and protect nothing: tiles still hold every row the visitor may read.

Reason: numbers that don't match the points beside them would make both useless.

<a id="d-214"></a>
**D-214. Charts are our own SVG and HTML, without a library.**
- They load only on a page that has one. Bars and parts are lists of buttons, which a keyboard and a screen reader use as they are. A histogram and a line are read with the arrow keys, and each has a table.
- **Colours:** the map's own where its legend is about the same values, else six fixed ones, checked for colour-blind readers and for light and dark pages. A value keeps its colour when others go. Past the limit (10 bars, 6 parts, 5 lines) the rest is taken together.
- **Which numbers are the field's, and which are Karta's** (M47): the smallest and the largest are values of the field and are written with its format ([D-158](#d-158)), so without "Separate thousands" a year is 1347, as in the popup and the data table. A count, a sum and an average are Karta's: they have separators, as before, unless the field has a format of its own, which then decides. Without decimals in the field's format or the block, a number is rounded to two below 100 and to none above, where a popup shows it as stored.

Reason: the viewer stays small, and six kinds of chart are less code than fitting a library to our looks, languages and accessibility.

## Decisions on jobs that wait (2026-12-26)

<a id="d-215"></a>
**D-215. A job waits up to 24 hours for its turn. Refines [D-155](#d-155) and [D-210](#d-210).**
- Every task of the worker that a job starts has the same limit (`waiting.py`), also those for attachments, which had 6 or 24 hours of their own. A test finds the tasks by itself, so a new one can't forget it.
- `cleanup` and `tile_cache_sweep` keep Hatchet's 5 minutes: their next run comes by itself.
- After 24 hours Hatchet drops the run, and the check for lost jobs marks the job as failed.

Reason: Hatchet drops a run that hasn't started after 5 minutes unless its task says otherwise. Found in the measurements for Milestone 44: with one slot, the third of three large rasters never ran, and stayed "queued". The same happens to every job sent while the worker is away for longer than that.
*Partly superseded by [D-279](#d-279): Karta's own check ends a job that waited too long.*

<a id="d-218"></a>
**D-218. karta-app gzips vector tiles itself. Refines [D-014](#d-014) and [D-079](#d-079).**
- Live and cached tiles, and those of a remote server, are gzipped at level 4 when they are 1 KB or more and the client accepts it. Published tiles already were, as built.
- The tile cache keeps the plain bytes, and the ETag stays their hash. A gzipped answer carries it as a weak one, since other bytes are sent; `If-None-Match` compares weakly, so it still ends in 304.
- JSON and the panel's files are left to the proxy in front, as before.

Reason: only the bundled Caddy compressed tiles. Behind Cloudflare, which leaves this content type alone, or a proxy without the setting, they went out plain: on the demo, one tile of a world map was 1.4 MB instead of 0.6 MB. Level 4 took 15 ms for that tile; the default, 6, takes 27 ms and saves another 2%.

## Decisions on quality before 1.0 (2026-12-26)

<a id="d-216"></a>
**D-216. About twelve journeys run in three browsers against the whole stack.**
- Playwright, in Chromium, Firefox and WebKit, in CI for every change to the product (`apps/karta-app/browser-tests`). The pages that visitors open also run at a phone's size, and are checked for accessibility with axe.
- **What only a browser can tell:** that a file reaches the storage, that a map draws, that a page works in a frame of another site. Details stay in the unit and integration tests, which are faster and say more exactly what broke.
- **A map is checked by its pixels:** each test gives its layer a colour of its own and looks for it. No pictures to compare, because every browser draws text and lines a little differently.
- WebKit isn't Safari. Safari, an iPhone and an Android phone are tried by hand before 1.0.

Reason: all of it was only ever tried by hand, in Chrome.

## Decisions on earlier versions of maps (2026-12-26)

<a id="d-217"></a>
**D-217. Each save of a map keeps a version, and an earlier one can be restored. A restore opens nothing. Extends [D-069](#d-069) and [D-207](#d-207).**
- **What a version holds:** what the editor saves, but for the slug: title, description, keywords, basemap, view, groups, design and the layers with their settings. It is one JSON document in `map_versions`, compared with the last one, so a save that changes nothing adds none.
- **What it doesn't hold, and a restore never touches:** visibility, listing, owner, team shares, map keys and the slug, which is the address of links and embeds.
- **Changes outside the editor** (a renamed field, a deleted layer or style) are kept with the next save, as a version by nobody. So are maps from before the upgrade.
- **Who:** whoever may edit the map, asked at each request, with a session. API keys are refused, as for drafts. The preview of a draft shows a version too, with the reader's own rights to its layers.
- **A restore is a save**, with the same locks and revision check, and becomes a version itself. Its layers are chosen again:
  - On a public map, or one with a map key: a layer that is public, that is open there already, or that both the owner and whoever restores may make public now ([D-170](#d-170)).
  - On any other map: a layer that is on it now, or that both may read.
  - The rest is left out. The answer says how many, not which or why ([D-113](#d-113)). Admin's shares grant nothing new ([D-168](#d-168)).
- **It opens a private layer only when told to.** If visitors or a map key would read one that they don't now, nothing changes and the answer names those layers (409 `layers_would_open`). Whoever restores sends their ids back in `openLayers`. A list and not a yes, so that a layer that came up in between is asked about again. A public layer isn't named: everyone reads it already.
- **An admin's restore asks for the owner too,** while an admin's save of a public map opens every layer on it. In a save the admin sees the layers; in a restore they come from the past.
- **Repairs:** a style or basemap that is gone becomes the default one. A filter that no longer fits stays, and the map shows nothing of that layer: without it, people would see more rows than the author chose. A design that can't be read refuses the restore.
- **The thumbnail is taken away,** since it shows the layers from before.
- **Kept:** the newest 50 of each map and all of the last 30 days, at most 500 without a name, and every one with a name. Pictures stay as long as a version names them; they count in their sender's storage, not in the map's 60 places.
- **A migration that changes the form of a design or of a map's layers must convert `map_versions.doc` too.**

Reason: undo ends with the tab, and a map that several people edit needs a way back. Restoring sharing with the content would open data by a click that nobody reads as sharing.

## Decisions on sample data (2026-12-26)

<a id="d-219"></a>
**D-219. "Try it with sample data" gives a person a finished map with two layers, and one click removes it all. Extends [D-145](#d-145) and [D-169](#d-169).**
- **The data comes with the image:** earthquakes of the U.S. Geological Survey and cities of Natural Earth, both in the public domain, in one GeoPackage under 1 MB. Nothing is downloaded, so it works without internet. `scripts/build-sample-data.py` makes it again; sources and terms are beside it (`apps/karta-app/server/sample/README.md`).
- **It is an ordinary upload with an ordinary load,** by the person and for one of their teams, so rights and the storage limit hold as for any file. Admins and publishers in a team may load it, each once.
- **The map is made once the load has succeeded, in the background role:** the panel may be closed by then. `uploads.sample` says how far it is (`loading`, `ready`, `removing`) rather than only yes or no, so the map is made once, isn't made again after the person deleted it, and never after a removal has begun.
- **What belongs to it is told by ids, never by names:** the upload's mark, the layers whose data still comes from that upload, and the map that names it, while it is that person's. A copy of the map and a layer whose data was replaced are the person's own.
- **Removing deletes nothing that another map uses,** whoever's it is and also for an admin: that layer and the file stay, and the removal can be done again later. Until then no new sample data can be loaded.
- **It is refused as a whole, before anything goes,** where the person may not delete a part: a map that an admin gave a key or shared, or a layer with a row rule. It goes through the services that delete a map, a layer and a file, each a transaction of its own. One that stopped goes on when it is sent again.
- **A changed map can be kept:** the dialog offers a copy, which keeps the layers. Only what is saved is copied.
- **It counts for none of the first steps,** which are about the person's own work. An audit entry names the sample's layers, so changing their style doesn't count either, also after they are gone.

Reason: an empty Karta shows nothing of what it can do, and people take a finished map apart sooner than they read. They only try what they can undo.

## Decisions on the API before 1.0 (2026-12-26)

<a id="d-220"></a>
**D-220. What our guides tell people to use is promised, and CI keeps the promise. Refines [D-109](#d-109) and [D-110](#d-110).**

**The marks and the check.**
- **The promise is a page for users,** [`docs/api-stability.md`](../api-stability.md), also on the website. It holds from 1.0.0 on; breaks before that are named too.
- **Every route says `stable` or `internal`,** and the type asks for it, so that nobody promises a route by forgetting a flag. The document has it as `x-stability-level`, in place of `x-internal-use`. Reading, adding, changing, deleting and counting a layer's features is stable now: scripts use it.
- **CI compares the committed documents with those of the highest version tag.** Not the nearest one, because a release can be on a branch of its own. Internal operations are left out.
- **A break needs a line in `openapi/breaking.md`,** with its decision's number, exactly as the check prints it. A line that matches no break fails too, so the list is emptied after a release.
- **In answers, a value that is gone is a break,** although every answer is still valid: a script that waits for `succeeded` would wait forever. So is a new status for success, and a way to sign in that is no longer taken.
- **A default is promised where the reference names one,** in the schema or as "50 by default" in the description. Naming one that was left open is no break.
- **Webhook messages and `/ogc` are promised, but not in the documents compared.** Tests pin the exact body of each message, and the OGC suites check `/ogc`.
- **A guide may not name an internal operation:** then either the guide or the mark is wrong.
- **It is our own script** (`src/openapi/breaks.ts`), without a dependency. oasdiff reads our documents, but doesn't see error codes, which stand in the descriptions, lets an optional field of an answer go, and calls each new enum value in an answer an error.

Reason: a break is easily made by renaming a field in a schema, and a reviewer doesn't see in a diff of thousands of lines whom it reaches.

**The last breaking changes, in 0.9.0.** They come before anything is promised. The changelog has the full table. No old name is kept beside a new one.
- **One name for one thing:** a list of features is `items`, a size is `size`, the next page is `next`, and query parameters and answers are camelCase. The webhook `job.failed` says `type`, as a job does (migration 0062).
- **A job tells its layers itself,** in `layerIds`. `result` is what the worker wrote, in the worker's names, and stays internal.
- **A person is `{ id, name }` or null.** The name is null for a caller who can't see it elsewhere: only admins can list people. Someone who was deleted is null, as their id is gone from the row.
- **Where a layer's data lies in the database is for those who manage it.** For others the schema, table and geometry column are null. The primary key's name stays: tiles have it as the feature id, and the map editor needs it to draw a filter.
- **A deletion that is done answers 200 and says what went,** for a layer and for a person, whatever was asked for.
- **A code means one thing and has one status.** The one exception follows from [D-111](#d-111): `<entity>_not_found` is 404 for what the address names and 422 for what the body or the query names.
- **A path that doesn't exist is 404 for whoever is signed in.** The guard answers it, so a route that someone forgot to list stays closed to all but admins and looks the same.
- **`sorting` stays in the list of items:** the panel's Data tab needs it to know which columns can be sorted, and why others can't.

Reason: after 1.0 each of these would need a new version of the API or years with two names.

## Decisions on storage keys (2026-12-26)

<a id="d-221"></a>
**D-221. karta-app, karta-worker and the backup each have a storage key with the least rights they need. One key for everything goes on working.**

- **Three optional pairs beside `KARTA_STORAGE_*`,** which is karta-app's: `KARTA_WORKER_STORAGE_*`, `KARTA_BACKUP_STORAGE_*` and `KARTA_STORAGE_ADMIN_*`. Each falls back to karta-app's, so an `.env` from before works unchanged. Half a pair is an error.
- **The admin key is RustFS's root key and stays with the set-up:** the `rustfs` service, `rustfs-init` and `scripts/storage-setup.sh`. The Compose blocks of karta-app and karta-worker pass on only their own key, and CI checks that.
- **The rights are JSON policies in `deploy/storage/`,** one set for the bundled RustFS and for AWS-style storage. They follow the folders under the prefix: karta-app writes what people send, the worker what jobs make. Published builds can't be changed by karta-app, nor uploads by the worker, which only deletes them.
- **karta-app may list its prefix,** though it never needs a list: without that right S3 answers 403 for a missing file, and a missing file must not look like a wrong key.
- **The backup's key can't delete.** Backup and restore only copy. It never falls back to the admin key by itself.
- **`rustfs-init` makes the keys through RustFS's admin interface,** signed by curl in the AWS CLI's image, and again at each start, so a changed secret or policy takes effect. It never removes a key. Where karta-app's key is the root key it leaves everything as it is and says so.
- **A key that lacks a right doesn't stop the start.** The log and the health routes name the missing rights, without the key. Health stays 200: live tiles don't need storage, and a restart wouldn't help.
- **Caddy passes on only the bucket's path** on the storage site. RustFS has its admin interface, internal calls and health check on the same port, and nobody outside needs them.
- **Several instances can share a bucket** with a prefix and keys each. The CORS rules stay common to the bucket.
- **Not enforced:** RustFS answers `accountinfo` to every key, about that key alone. Cloudflare R2 limits a token to a bucket, not to a prefix or an action.

Reason: both sides held the storage server's root key, so a hole in either gave away every file, of every bucket, and the server's users. The worker reads files that strangers made with large C libraries, so it is the side to expect one in.

## Decisions on trusting a release (2026-12-26)

<a id="d-222"></a>
**D-222. Releases are signed with GitHub's attestations, and a scan notices known vulnerabilities without stopping other work. Refines [D-147](#d-147).**

**Signing.**
- **GitHub's attestations, without cosign beside them.** They are Sigstore signatures by the identity of the release workflow at the tag, so there is no key to keep or lose. They are pushed to the registry too, and cosign 3 can check them there without a GitHub account. A second signature would add nothing.
- **For each platform's image and for the index** that a tag names: one statement of where it was built, and the list of contents (SPDX, by Syft). The index has the lists of both platforms, so that nobody has to look up a digest first.
- **BuildKit's own provenance is off.** It was unsigned, and it makes each platform's digest that of another index.
- **The jobs that build images can't sign,** and those that sign build nothing. Building runs the code of many others.
- **What is published stays.** A repeated release doesn't move an image tag to other images, and doesn't replace the bundle.
- **A release is built without a cache** and on pinned parts: the Dockerfile syntax and the base images by digest, tippecanoe by commit, rustup by hash. Ubuntu's packages in the worker are updated at each build: the GDAL image is rebuilt too rarely. So the same commit can give other bytes on another day; the list of contents says which.
- **By hand on a branch, the workflow is a dry run.** It signs nothing, because a signature goes into a public log for good.

**The scan** (`scripts/vulnerability-scan.py`, `.github/workflows/scan.yml`).
- **Grype,** as a container pinned by digest in `.github/tools/Dockerfile`, where Dependabot moves it. It needs no account. Its database is downloaded first and the scan then runs without a network, so nothing about us can leave.
- Not Trivy, which does the same: its releases and its action were taken over in March 2026 ([GHSA-69fq-xp46-6x23](https://github.com/aquasecurity/trivy/security/advisories/GHSA-69fq-xp46-6x23)). Not OSV-Scanner: by default it sends package names and versions to osv.dev and deps.dev, and we would have to sort out severity and fixes ourselves.
- **It fails on critical and high ones that have a fix,** in pull requests that change a lockfile, a Dockerfile or the scan itself. Others don't run it, and it must not become a required check: a hole found today is no reason to stop them.
- **Once a week** it looks at `main`, at the latest release and at the images that the Compose blocks pin. One issue holds the result. Its text is replaced each week; a comment comes only when the list for our own parts changed, or when the scan didn't work.
- **The images of others are only listed.** All we can do is move the digest, which Dependabot proposes anyway.
- **An exception has a reason and an end date.** One that has ended fails the scan, also when its vulnerability is gone, so that the file stays short.

Reason: Karta asks people to run its images beside their data. They should be able to check that these come from this repository, and we should hear of a hole before they tell us.

## Decisions from the security review before 1.0 (2026-12-26)

<a id="d-223"></a>
**D-223. What Karta's own security review before 1.0 changed.**

**Accounts and sign-in. Refines [D-121](#d-121), [D-145](#d-145), [D-172](#d-172) and [D-194](#d-194).**
- **A link is looked at before the password that comes with it.** Hashing is slow on purpose, so only a link that works costs it. Any other answers the same, whatever is sent, and tries are limited to 10 a minute per client.
- **better-auth's routes are closed unless Karta uses them:** an allow list in `src/auth/auth.ts`, compared with the path as it was sent. A test names every route of the library, so an update that adds one fails until someone has looked at it.
- **A name has at most 100 characters in the database too** (migration 0063). Longer ones are shortened: a row that broke the rule could not be changed at all.
- **Single sign-on always goes through the provider's page.** An ID token that is sent without it is refused, since nothing ties it to the browser that sends it.
- **A new password ends what the old one opened, whichever way it is set:** the other sessions and the keys that write. The server does it, whatever the client asks. A sign-in or a change of password that another new password overtook is undone. Read keys stay, as in D-172.
- **The audit log has a password that was set through a link, and one that was changed.** It never holds the link.
- **A client is an IPv4 address or an IPv6 network of 64 bits,** for every limit: one home or server has all addresses of such a network.
- **Guessing one person's password from many places is slowed down, never locked.** After 30 wrong ones in 10 minutes, each client has 3 tries in 5 minutes for that person. A lock would let anyone keep a person out by guessing wrongly; here the person's own tries are always there. The answer doesn't say whether the account exists.
- **What a stranger sends to sign in, to a link or to forgot password is at most 16 KB.**

Reason: these routes answer anyone, so they must cost little, give nothing away and leave nothing open behind a new password.

**Permissions and row rules.** Refines [D-113](#d-113), [D-168](#d-168), [D-170](#d-170) and [D-217](#d-217).
- **Someone under a row rule gets no estimate for an export.** PostgreSQL's statistics are about every row, whatever the filter. `estimated` is null for them, also when counting takes too long; the exact count is of their own rows.
- **A map's picture is for those who read every layer on it whole,** by their own rights or by an admin's share. It was drawn with the rights of whoever saved the map, so it may show rows that a rule hides. The map's owner is no exception, unless the audit log says that they sent this very picture. For a picture from before this, or one whose entry has been deleted since, it can't tell, so such an owner sees none until their next save. Admins see all.
- **A map's design names no layer that is closed to the reader.** Others get it without the blocks, ids and terrain that are about one. The map's owner gets a marker, a block of the type `closed` with nothing but its id, and a save turns it back into the block the map has. So nothing is lost by saving, and nothing told. A block that is also about open layers is hidden as a whole: shown in part, it could not be saved whole. The same holds for the owner's draft. A copy leaves such blocks out, and versions keep them.
- **An export of a layer that has closed since tells what the person asked for, not what the layer is now:** no title or slug, not in the file's name either, and not whether the data changed. The search doesn't find it by them. After access is given back, all of it is there again.
- **What a reader under a rule may still learn, and we accept:**
  - From a unique column, that a value is taken, when they may edit and enter it. The table's owner made that promise about all rows, and PostgreSQL keeps it; saving anyway is impossible.
  - From a style, the classes, limits and values that whoever manages the layer drew it with. They come from all rows and are the same for every reader: a style is one document. Whoever sets a rule on a layer should look at its styles, and write limits by hand where they would tell too much.
  - Whether a table is too large to sort by a column without an index ([D-164](#d-164)). It says that a limit is passed, never how many rows there are.

Reason: a rule hides rows, so nothing made from the hidden rows may reach its reader by another way. Where that can't be had, it should be written down rather than found out.

**The browser: what others wrote.**
- **A remote style is a picture of the ground and says nothing else.** Refines [D-028](#d-028). Its `karta:` metadata is left out, at the root, in sources and in layers, and its sources and layers can't have names that look like Karta's. It is done where a style is put together, so it holds for visitors, embeds, previews, the panel and other map clients.
- **One function decides which requests carry the tile token** ([D-044](#d-044)), for maps and for everything the page fetches itself. Only this Karta's own `/ogc` and `/pub` get it, whoever named the address.
- **Own CSS loads nothing but `data:` addresses and the pictures of the page.** Refines [D-204](#d-204). Its author would otherwise learn what readers with wider rights see. The browser parses the rules, Karta reads their values token by token, and a declaration with any other address goes as a whole, also in custom properties, keyframes and nested rules. What Karta can't tell is left out too, and the result is read once more before it is used. The editor names what was left out.
- **A picture of the page is one that a picture block of the design shows.** Own CSS names it by its file name, and gets it with the reader's own rights.
- **Own CSS stays inside an element that it can't reach.** The containment was on the page itself, where the page's CSS could undo it. Its keyframes get names of their own, since those count in the whole document.
- **A browser without `@scope` shows the page without own CSS.** The replacement for `@scope` could be left with a selector. The look from the settings stays.
- **The other fields of a design need nothing:** colours, sizes, fonts and pictures are checked against fixed forms, and an address in a button or a picture is only followed by a click.
- **Pages send `Referrer-Policy: strict-origin-when-cross-origin` themselves,** which is as much as basemap providers need, and the panel and the preview `Cross-Origin-Opener-Policy: same-origin`. The viewer doesn't, as other sites may open it.

**Public delivery and caches.**
- **A tile is kept only if the layer is still what was drawn.** Refines [D-074](#d-074). What to draw comes from the catalog in memory, the revision from the database. The statement that stores a tile now compares the two, and a tile of data that was just replaced, or drawn with other attributes, is answered once and not stored. It costs no round trip ([D-044](#d-044)). Comparing the revision instead would have meant to keep it in the catalog, and to store nothing after each saved edit until the catalog has caught up.
- **What visitors ask for has a part of the database connections to itself.** Refines [D-210](#d-210) and [D-212](#d-212). In a replica that serves tiles, at most seven in ten of `KARTA_DB_POOL_MAX`, and at least one connection is always left for the rest: sign-in, the panel, the jobs. Tiles, features, search, totals, attachments and the catalogue use that part. It is a pool of its own, because only so a query gets a shorter time limit without a round trip more, also through a pooler.
  - **A queue in memory** stands in front, with room for 2000 requests and 500 of one address. Addresses take turns, and one address never holds the last free connection where there are two or more. Whoever waited for too long gets 503 with `Retry-After`; what waits for a client that has gone is dropped.
  - **`KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS`** (15) is the longest such a query may take, and the longest it may wait. The rest keeps `KARTA_DB_STATEMENT_TIMEOUT`.
  - **A search reads two layers at a time,** not up to ten.
  - **Tiles for signed-in people wait in the same queue.** A tile token or a key is as easily used by a script as an open address, the editor asks for as many tiles as a visitor does, and to tell them apart would give an attacker with an account all connections again. The panel's own requests to `/api` are not in it.
  - **Nothing may ask for a second connection while it holds one,** as there may be only one. So the catalog is read on the connection that listens for its changes, and through the pool only while that one is down.
  - Measured on the development machine (10 cores, 48 tiles of 20,000 polygons at once, medians). With a pool of 10: 73 ms before and 84 ms after for one visitor, 357 and 441 ms for five at the same time. With a pool of 2, where one connection is left for tiles: 146 and 282 ms, 613 and 1262 ms. No refusals in either.
- **`/ogc/collections` follows the catalogue.** Refines [D-208](#d-208). It leaves out a public layer that no admin lists, unless "Also list what publishers make public" is on, or the caller could read the layer if it were private. The layer itself still answers everyone at its address, so nothing that uses it stops working. To know what is listed, the catalog in memory now holds `listed`, and listing a layer notifies it.
- **`?map=` names only a map that the caller can read.** Refines [D-071](#d-071). Any other counts as not given, on every route, so an answer never says whether a private map exists.
- **A page of features ends before it comes to more than 10 MiB.** Refines [D-088](#d-088). It holds at least one feature, and its `next` link goes on from there, as the standard allows. An error would have left a client to guess a `limit`.
- **An empty tile outside the layer's extent is drawn, not kept.** Refines [D-074](#d-074). The extent may be out of date, so it never decides what a tile shows, only whether an empty one is worth its place in the cache. A tile with anything in it is always kept.
- **Totals wait fairly too.** Refines [D-212](#d-212). Their places are shared between addresses in the same way, and one address takes at most half of the places to wait in.
- **An error on `/ogc` and `/pub` is `no-store`,** so no cache goes on saying "not found" after someone was let in. An address with a NUL is refused at the door with 400, as PostgreSQL has no such text.

Requests to other servers:
- **A name that a person typed is looked up without the system's resolver,** which has only a few threads and shares them with the database's connections. The guard reads the hosts file, then asks the name servers itself, search domains included, for four seconds at most. The socket still gets exactly the addresses that were checked.
- **Only hosts that the operator listed by name go to the system's resolver,** so that a name known in some other way goes on working.
- **One person can have two new addresses of schedules looked up at once;** a third is refused with 429 `too_many_checks`. Webhooks, basemaps and remote layers are for admins only and have no such limit.
- **At most two of the four reloads at once are of schedules that one person set.** The rest of theirs waits, and the others' go on. Schedules whose person was deleted count together as one person's.
- **A remote layer's secret goes to the server of the address it was entered for.** When a TileJSON says that the tiles are on another server, that one gets it only after an admin confirmed it: `options.secretOrigin` names it, and the panel asks. An address on https never leads to sending the secret over http, confirmed or not.
- **The stored secret is forgotten when the address moves to another server,** as with schedules, and a test of another server never uses it. A secret has to be sent again before a further server can be confirmed.
- **Layers from before this** go on when their tiles are on another https server: that server has had the secret since an admin added the layer, and the stored address can't change by itself. The Proxy section names it, and the next save asks. A layer whose tiles are http under an https address stops loading, and its Proxy section says why.
- **Two more platform addresses are always refused,** whatever the operator allows: Azure's 168.63.129.16 and Google Cloud's fd20:ce::254.
- **What another server sends has limits of its own.** A remote PMTiles file's directory may take 4 MB decompressed (published builds keep 64 MB), and a WMS may list 50,000 layers and styles, inherited ones counted for each layer. Names over 200 characters are left out. Test connection says which limit was passed; for a layer that exists, the log does.
- **A basemap's style is checked in a thread of its own,** for five seconds at most. MapLibre's check can take minutes on a document within the size limit, and held up every request meanwhile.

Logs:
- **No log holds a query or its values.** An error of the database is logged by the driver's reason, its code and the constraint or column; a value that PostgreSQL repeats in its message is left out. An unexpected error is logged as its message and its place in the code, not as the whole object. The same holds for better-auth, whose own log printed whole errors, and for an error that ends the process.
- A basemap's address is logged without its query, which may hold a key.

Reason: comparing domains instead of asking would need a list of who owns which domain, and would still trust neighbours on shared ones.

**Files and the worker. Refines [D-059](#d-059), [D-210](#d-210) and [D-215](#d-215).**
- **The worker reads nothing into its own memory whose size a file decides.** The list of files in a zip is counted while it is read, up to 100,000 entries and 32 MB, as it is for photos ([D-190](#d-190)). What GDAL prints about a file is held to 16 MB. GDAL's own memory is held by the container's limit.
- **A layer's name from a file is never a word of its own on a command line** when it starts with a dash. ogr2ogr can't be told where its options end, so such a layer is named inside a query. It loads like any other; refusing it would have been the alternative.
- **Everyone has a fair share of the worker.** It loads 4 files of one person at once, vector files and rasters each, and the others wait in Hatchet. A person can have 100 unfinished loads; one more is refused before the file is sent. Both numbers are settings, and count for admins too: a script of theirs can fill the queue as well.
- **Per person, not per team:** a file belongs to who sent it, and a team of ten shouldn't wait for one of them. What a schedule loads counts for who set it.
- **A load may wait 72 hours, not 24,** as it now waits for the person's own earlier ones. With the defaults even 100 loads that each take the full 2 hours are through before that.
- **`karta_data` holds plain tables only.** `karta-app` works on them with its own rights, so nothing in them may run code: no views, triggers, rules, policies, checks or inheritance, and no default, index or type with a function of its own. The worker checks a table before it becomes a layer, `karta-app` when it reads the catalog and before each edit, never for a tile. Such a layer isn't served, and the log says why. A registered table is its owner's and isn't asked.
- **The worker's container has the fewest rights Compose can give it,** and 3 GB of memory unless `KARTA_WORKER_MEMORY` says otherwise: on the recommended 4 GB server that leaves room for the rest. D-210 had no limit. A job that needs more fails, and the worker goes on.
- **This isn't a wall between the worker and the rest.** The worker still has the login that writes the catalog. A login of its own for loads would be that wall; it isn't decided.

**Running it.**
- **PostgreSQL's container starts with a small init process** (`init: true`), not with PostgreSQL. The first process of a container inherits every program that lost its parent. PostgreSQL takes one that ends with an error for a crash of its own, closes all connections and recovers. The other services only keep a finished entry in the process list, so they stay as they are. Tried with `imresamu/postgis` and `postgis/postgis`: `docker stop` still is a fast shutdown, without recovery at the next start.
- **karta-app and karta-worker don't start with the secrets of `.env.example`** unless the public app URL is an address of this machine. A warning would be read by few, and with these values anyone can sign what Karta trusts. Every setting that begins with `change-me` counts, and so does such a password in a database's address. The message names settings, never values. The worker gets `KARTA_PUBLIC_APP_URL` for this alone; without it, it goes by the public storage URL.
- **`scripts/fill-secrets.sh` fills in random values, before the first start only.** It is a script of its own, because the operator edits `.env` in between and a start must not depend on it. PostgreSQL, storage and Hatchet keep their passwords, so with data a new one in `.env` alone would lock Karta out. Signs of data are a Hatchet token in `.env` and a data volume of the Compose project; when Docker doesn't answer, the script changes nothing either. What belongs to a database or storage elsewhere it names and leaves.
- **The passwords that only Compose sees** (PostgreSQL's superuser, Hatchet's dashboard, the storage's root key) are checked by `create-token.sh`, which every installation with the bundled Hatchet runs before Karta can start. It refuses at the first set-up and only warns later, so that it never stops a restore.
- **Hatchet's token lasts 5 years, and Karta says when it ends.** Hatchet's default is 90 days, without a word before or after, and then no job starts. Hatchet sets no upper limit. One without an end can't be made with its command, and would be forgotten. Karta reads the date from the token and doesn't check its signature: it only warns, and Hatchet decides. From 30 days before, the admins' dashboard, the log and `/api/health` say it. Karta doesn't renew the token itself, because that needs the rights of Hatchet's admin.
- **What to do after a leak is written down and was tried,** secret by secret, in `docs/operations.md`. Two steps would be missed otherwise: open database connections outlive a new password, and Hatchet takes a revoked token until it restarts.
- **Nobody signs up in the bundled Hatchet by themselves.** Its default is open to whoever reaches the port. `HATCHET_ALLOW_SIGNUP` opens it to add a person.
- **The bundled Caddy sends HSTS,** for a year, on `https://` addresses only and never for `localhost`. No `includeSubDomains` and no `preload`: the other names of the domain aren't Karta's to decide on, and a preload can hardly be taken back. `KARTA_HSTS_SECONDS=0` turns it off. karta-app doesn't send it itself, because only the proxy knows about HTTPS.

Reason: a check at the start reaches every operator, and a page of instructions only those who look for it. Where Karta can't know, it changes nothing and says so.
*Partly superseded by [D-279](#d-279): Hatchet's token, sign-up and password are gone. The fair share stays.*

## Decisions on webhooks of former admins (2026-12-26)

<a id="d-224"></a>
**D-224. When an admin loses the role, is disabled or is deleted, Karta offers to turn off the webhooks they set up. It never does so by itself. Extends [D-177](#d-177).**
- **The three dialogs, and disabling several people at once, list that person's webhooks that are on,** by name and host, with one box that isn't ticked. Without the tick they keep sending, and the dialog says so. With none there is nothing to see.
- **It happens together with the change or not at all:** `turnOffWebhooks` is a field of the request that changes or deletes the person, and works in its transaction. A request without it does what it did before. For someone who stays an active admin it is refused with `still_admin`.
- **It means all webhooks of that person that are on,** not a list of ids: one that they add while the dialog is open is meant too.
- **Each is in the audit log** as a webhook that was turned off by hand, with the person who had set it up.
- **The webhooks page shows who set up each one,** and marks it when that person is no active admin any more or was deleted. It looks at how things are now, so it also holds for a role that single sign-on, the command line or the clean-up script changed. The name of a deleted person isn't kept.

Reason: a webhook tells an address outside what happens in Karta, and the person who chose that address may have left. But others may rely on it, and only people know which it is.

## Decisions on row rules and public maps (2026-12-26)

<a id="d-225"></a>
**D-225. Before a row rule is stored, Karta names the public maps that show the layer whole, and offers to make them private with it. It never does so by itself. Extends [D-170](#d-170).**
- **What "public" means here: a public map that opens the layer** (`maps.opened_layer_ids`, D-170). Everyone reads the layer whole through it, in the viewer, the catalogue and `/ogc` with `?map=`. A public map that doesn't open the layer shows nothing of it. A public layer never has a row rule: the rule is refused, and making the layer public removes its rules after a confirmation ([D-086](#d-086)). So there is nothing more to ask about.
- **The panel asks when a row rule is saved and such maps exist,** also when the rule is only changed. The dialog names the maps and has three ways out: make them private and save the rule, save the rule and leave them public, or cancel. It says that everyone still sees all rows on a map that stays public. When the maps can't be looked up it asks too, and says so.
- **It happens together with the rule or not at all:** `publicMaps: "makePrivate"` is a field of the request that stores the permission, and works in its transaction. A request without it, or with `"keep"`, does what it did before: the rule is stored and the answer names the maps in `publicMaps`. Nothing is refused that was taken before ([D-220](#d-220)).
- **It means all such maps at that moment,** not a list of ids: one that is made public while the dialog is open is meant too. The answer lists them in `madePrivate`.
- **A map made private this way is as one an admin made private by hand:** it opens no layer, leaves the catalogue, and someone else's stays private until an admin makes it public again ([D-208](#d-208)). Each is in the audit log as a change of visibility by that admin, with the layer and the team of the rule.
- **Only admins give a row rule, and an admin may make any map private,** so there is no map the person in the dialog sees and can't change. The dialog still counts maps it is told of without a name.
- **`GET /api/layers/{id}/maps` is promised now** (`stable`): it is how a script learns of those maps beforehand (`opensLayer`).

Reason: a row rule says that a team must not see some rows, and a public map shows them to everyone, that team included. Telling the admin afterwards leaves the rows open until they act. But a public map may be public on purpose, with a rule that is about editing or exports, and closing it breaks links and embeds: only people know which it is.

## Decisions on requests that grow with an installation (2026-12-26)

<a id="d-226"></a>
**D-226. The panel makes no request per layer of a map, and takes no list whole that grows with the installation. Extends [D-143](#d-143).**
- **The map editor gets the styles of all its layers in one request.** `GET /api/layers` takes `id`, one or up to 100 ids, which is the most layers a map has, and `include=styles`, which adds `styles` to each layer as `GET /api/layers/{id}/styles` gives them. Before, a map with 100 layers made 100 requests.
- **No new route, and nothing in the map's own answer:** the editor draws its draft, which can hold layers that the saved map doesn't have, so it asks by id. The list of layers already leaves out what the caller doesn't read, and the styles are those of the layers on the page and of no other. An id of a layer that is closed to the caller, or that doesn't exist, is left out without a word, as the two must look the same ([D-085](#d-085)).
- **The answer repeats what the editor knows about these layers.** A field list to trim it isn't worth a second way to ask.
- **The list of maps comes in pages, as the list of layers does** ([D-143](#d-143)): `limit` and `offset`, `q` over title, description and keywords, `sort` by `title`, `updated`, `created`, `layers` or `owner`, and the filters `owner` (`me`, `others`), `visibility`, `listed` and `editable`. The answer adds `total`. It is filtered by permission first, then searched, sorted and cut in memory: the query for all maps takes 20 to 30 ms at 200 maps, and what grew with the installation was the answer, 127 KB there. No index and no migration.
- **Without `limit` the list still answers every map, most recently changed first.** That was the answer before, the reference names no default, and a script that reads all maps would lose most of them without a word ([D-220](#d-220)). The panel always sends a limit. A parameter that the list doesn't know is passed over, not refused as the list of layers does: until now it took none, so it refused none. One of the new names with a value that is none, such as `limit=0`, is `400 invalid_query`.
- **Every caller in the panel asks for what it shows.** The Maps page asks for a page of 50, in the grid as in the list, with the search, the "show" filter and the sort done by the server. The dashboard asks for the 5 changed last; the offer of sample data for one map of the person's own; the command palette for 5 that match; the dialog that copies a design for the first 200 by title that the person may change, and says so when there are more.
- **Not done:** the editor and the pickers still take the whole list of layers (`GET /api/layers` without `limit`), which [D-143](#d-143) left so.

Reason: both were measured for M46 (`docs/speed.md`). Neither is felt at 200 maps and 100 layers, but each grows without an end, and a later change of the default would be a break.

## Decisions on deleting an earlier version of a map (2026-12-26)

<a id="d-228"></a>
**D-228. A person can delete an earlier version of a map. Extends [D-217](#d-217).**
- **Who:** whoever may edit the map, asked at the request, with a session; API keys are refused. The same people list, name and restore versions, and they can read what the version holds anyway.
- **Which:** any version, with a name or without. Not the one that is the map as it is now (409 `version_current`): the map stays as it is, and the next save would only keep it again. To take something out of the map itself, change the map, save it, and delete the versions that still hold it.
- **It is for good.** Nothing is kept to bring it back, and its preview is gone at once.
- **Pictures go the way they always go** ([D-203](#d-203)): the clean-up deletes what no design, no draft and no version has named for a day. So a picture that only the deleted version named is deleted about a day later, and one that the map, a draft or another version names stays. Until then, those who may edit the map can still read it if they know its name. There is no second way to delete a picture: the day is there because an open tab can still bring the picture back with undo.
- **The audit log says** who deleted a version of which map, with the version's name and time. Nothing of what it held.
- **A draft isn't touched.** Someone else's unsaved changes may still hold the same text; they are theirs, and go when they save or drop them.
- **Not "delete all earlier versions".** It would be a second route with its own audit entry and its own question in the panel. One at a time covers the mistake this is for; it can come later if people ask.
- `DELETE /api/maps/{id}/versions/{versionId}` is an addition ([D-220](#d-220)), internal as the other routes of versions.

Reason: a text or a picture saved by mistake, a private note or a wrong photo, stayed readable in the map's earlier versions for 30 days, or for ever in one with a name, to everyone who may edit the map. Only waiting removed it.

## Decisions on several drawings in a style (2026-12-27)

<a id="d-229"></a>
**D-229. A style made in the form is a list of drawings, each with its own filter and zooms. Extends [D-062](#d-062).** Twelve of the fifteen showcase maps needed JSON for a glow under a line, a white edge, a ring around a circle, or names for capitals from zoom 3 and for towns from zoom 7. The form drew one thing for each kind of geometry, and one label.

- **The word is "drawing".** A style's layers inside a map's layers confuses, so the form says "Add a drawing". A drawing is what the form held before (colour, categories or classes, sizes, outline, label, icon) with a name, **which features** it draws (all, or a filter), **from which zoom until which**, and whether it is **in the legend**. A drawing can draw labels only: names for features that another drawing draws.
- **Version 2 of the form's model** is `{ version: 2, drawings: [...] }` in `metadata["karta:editor"]` ([D-062](#d-062)). Version 1 is read as one drawing and writes the same MapLibre layers as before; a fixture of what 0.9.0 wrote proves it (`web/src/styles/fixtures/v1-layers.json`). Saving from the form writes version 2. The model stays the panel's own: the API promises the style's layers, which are MapLibre's ([D-220](#d-220)).
- **At most 8 drawings.** The showcase maps use up to 6. More than that is a style for the JSON mode.
- **The first in the list is drawn on top,** as in other tools, and the form says so. Labels are written after every shape, so that no drawing covers another's names.
- **Layer ids come from the drawing's id,** which never changes: the first drawing keeps the plain ids of version 1 (`fill`, `circle`, `label`), another's start with its id (`d2-fill`). Moving or renaming a drawing renames no layer, so a legend label or a script that names a layer keeps working.
- **The filter is a row rule,** built with the same chips as a map layer's filter ([D-175](#d-175)) and written into each of the drawing's layers by the same translation. A filter that the layer's tiles can't answer shows nothing, as on a map. A remote layer's attributes aren't known, so its drawings can't be filtered.
- **The legend** is still read from the layers ([D-160](#d-160)). Two keys on a layer's own `metadata` tell it what the layers can't: `karta:drawing`, the drawing's name, which names its row where a style has several; and `karta:in-legend: false`. Drawings of the same features share a row, as a line and its casing always did: a glow is no entry of its own.
- **Hiding a drawing while working is not saved.** The eye in the list changes the preview only.
- **A field is found by its key.** A setting that names a field is called `attribute` or ends in `Attribute`, and a filter's conditions say `attr`. The server and the worker find and rename fields by those keys ([D-178](#d-178)), so a later setting needs no change there; one case in the shared fixture names a field in every place a drawing can, and a test fails when a place is missing from it.
- **The source layer of a remote vector layer stays one for the style** ([D-095](#d-095)). A style that reads two source layers is rare, and stays JSON.
- **A style without a model is read into drawings** where each layer is a plain one the form writes: circles on circles, a line on its glow, a fill and its outline, labels of one field, each from its own zoom. So that a style of several drawings stays in the form after its JSON was edited, the form reads back all it writes for drawings of one colour: the name and the place in the legend from the two metadata keys, the zooms, and the filter. A filter is never guessed: it is read only when a rule of the chips, written by the same translation, gives the very same expression (`web/src/styles/readFilter.ts`); any other filter leaves the style JSON-only, as a MapLibre filter says more than the chips can. A drawing read without a name is called "Drawing 1", "Drawing 2". Categories, classes and icons are still not read from layers.
- **Saving edited JSON keeps a style visual where the form can read it,** with the model read back, as opening the Visual tab does; before, the tab that Save was pressed from decided. The question about a JSON-only style comes only when the form can't read the JSON, and it and the notice say why where the reason is known (`web/src/styles/jsonOnly.ts`). This changes [D-062](#d-062), where any JSON edit removed the settings.
- **The legend lists a style's drawings as the form does,** the one on top first. A style without drawings keeps the order of its layers.
- **A new drawing takes a colour of the bundled palette that no other drawing has,** so that it is seen at once on the preview.
- **A field that a filter names** is told apart when a field is removed: `GET …/fields/:name/usage` says what each style uses it for (`uses`: `look`, `label`, `filter`; `mapStyleUses` for maps' own styles), because each fails in its own way: a colour or size is drawn as if the value were empty, a label is not shown, and what a filter picks is not drawn.
- **The chips have "is at least" and "is at most".** The rule model had both operators (`ge`, `le`), which "is between" already wrote; the server's validation is unchanged.
- **"Only labels" switches labels on** (M47), as such a drawing draws nothing without them. They go again with the choice, unless someone changed them meanwhile.

Reason: one drawing per style was the form's largest gap. A list is what people know from other tools, and it carries what comes next: label options, line patterns, raised buildings and heat maps are settings or kinds of one drawing.

## Decisions on the map editor's small things (2026-12-27)

<a id="d-230"></a>
**D-230. A thumbnail that someone chose is kept, ids can be seen and named, and the map has a colour behind it. Extends [D-123](#d-123), [D-203](#d-203) and [D-205](#d-205).**
- **A map's thumbnail is either taken by the editor or chosen.** `maps.thumbnail_chosen` says which (migration 0064; false for every picture that is there today). The two existing columns name the object and its type and could not say it.
- **Chosen is:** "Use a picture" in the editor's Details, and `PUT /api/maps/{id}/thumbnail` as a script calls it, signed in with a session. The editor's own picture of the map at a save is sent with `automatic=true`. So a call that says nothing is a choice: a script that sets a thumbnail means that picture. *Superseded for API keys by [D-235](#d-235): a key that writes sets a map's thumbnail too.*
- **A save no longer replaces a chosen picture.** The editor takes none of its own while the map has one, and the server holds the rule too: a picture sent with `automatic=true` is not stored while a chosen one is there, and the answer names the one that was kept. An editor that is open in another tab can't undo a choice.
- **"Back to the automatic picture" never leaves the map without a picture.** The editor takes its own of the saved map and sends it with `automatic=true&replace=true`, which takes the chosen one's place in one step. With unsaved changes it can't take one of the saved map, so the chosen picture stays until the next save, and the form says so, with "Keep this picture" to take the request back. When no picture can be taken (a basemap that taints the canvas), the chosen one stays and the author is told. `DELETE /api/maps/{id}/thumbnail` only takes the picture off, for a script. A new choice replaces the one before.
- **Restoring an earlier version still takes the picture off, a chosen one too** ([D-217](#d-217), [D-223](#d-223)). That a picture was chosen is only what its sender said, and it may show layers that the map no longer has. The dialog says so before the restore. The editor takes a new one after it, and the choice has to be made again.
- **Who may see a picture is unchanged** ([D-152](#d-152), [D-223](#d-223)). A picture that was kept is never recorded as sent by whoever sent the one that was refused.
- **The author's picture is cut and made smaller in the browser** as the editor's own: 16 to 10 around its middle, 640 by 400 at most. PNG, JPEG or WebP, as the server takes; no SVG. One under 320 by 200 is refused, because the lists would show it blurred. The API takes a picture as it is, up to 512 KiB.
- **Panels, blocks and saved views show their id,** with a button to copy it, in their settings. The author can give one a name: lower-case letters, digits and hyphens, 40 at most, and no two of a map's panels, blocks and saved views alike. The design allowed such ids already; only the form didn't show them. The form says why a name is refused. While typing, capitals become lower case, and spaces and underscores hyphens. A name counts with Enter or "Rename" only: leaving the field puts the id in use back, and "Copy" always copies that one. Undo and redo stay on the part that was renamed.
- **What an id is for, by kind:** a panel's and a block's for own CSS; a filter's and a chart's also for links with `#filter=`; a saved view's for buttons that go to it and for own CSS on its button. A saved view is not in the address. In the list of saved views the id is folded away, and the hint is said once.
- **A rename follows what points to the id inside the design:** buttons to a saved view and lists of views; links with `#filter=` in buttons, pictures and texts of the page; and `[data-id="…"]` in the own CSS. **Not followed,** and said in the form: a layer's popup text, the map's description, and links on other pages. They are outside the design, or outside Karta.
- **The colour behind the map** is `scene.background` in the design, set where the basemap is chosen. It shows where nothing is drawn: with no basemap, around a globe and while tiles load, in the editor, the preview, the page and an embed. The editor's thumbnail has it too. Absent, the page is as before. It is a CSS variable on the page (`--karta-behind`), so a map's own CSS that sets `.karta-page { background }` still wins. The sample map ([D-219](#d-219)) uses it in place of its CSS line. Not set, the field shows no colour: the page's own may come from its look or its CSS. Not a background layer in the style: that would be drawn on the globe, not around it.
- `thumbnailChosen` on a map, `chosen` in the answer of the thumbnail's `PUT`, its `automatic` and `replace` parameters and the `DELETE` are additions ([D-220](#d-220)); the thumbnail's routes stay internal, but for the `PUT` since [D-235](#d-235).

Reason: fifteen showcase maps were made by script, and the form could not make them. Nine needed own CSS only for the colour behind the map; fourteen needed ids that the form never showed, for own CSS and for links with a filter; and all fifteen lost the thumbnail their script had set as soon as someone saved them in the editor.

## Decisions on the parts of a drawing (2026-12-27)

<a id="d-231"></a>
**D-231. A drawing's label has a place, a second line, and an order in which labels win. Extends [D-229](#d-229).** Ten of the fifteen showcase maps needed JSON for a label beside its circle, a number under a name, or the large towns' names before the small ones'.

- **Every setting is optional and absent in older styles,** whose layers stay byte-identical (`fixtures/v1-layers.json`). They are keys of the drawing's `label`: `place`, `distance`, `capitals`, `letterSpacing`, `secondAttribute`, `overlap`, `sortAttribute`, `sortOrder` (`web/src/styles/labels.ts`). A value that the form can't read leaves the style alone, as anywhere in the model.
- **Places by geometry.** Points: above, below, left, right, in the middle. Polygons: the same, around the point well inside the shape where MapLibre puts their label. Lines: along the line, on it, above it or below it; or level, at the line's middle, with the same five. Mixed geometry: the five, one for all shapes, where a line's point is its start; nothing along lines, because a layer of points would then have no labels.
- **The distance is in pixels from what the drawing draws,** not from the point: the circle's edge with its outline, about the icon's (its picture's size is not in the style), or the line's. A circle whose size comes from a field takes its label along. With sizes that grow with the zoom the offset is that of the next whole zoom, because MapLibre works it out once for each: never on the circle, and a little too far just after a whole zoom. A drawing of only labels counts from the point. It starts just outside the largest circle that another drawing of the style draws at one size, or 10 px from the point where there is none or its size varies; a drawing switched to "Only labels" gets that distance too, unless someone changed it. A circle changed later doesn't move it, and the form says so.
- **Above and below a line are written with the line height,** not an offset: MapLibre counts an offset from the side the line was drawn to, so that half of a road network's names would be on the wrong side. A line height can't differ by feature, so where the width follows a field the widest counts. Along a line the form goes to 20 px: farther out, a bend pulls the letters of a word apart. A larger stored distance stays.
- **The second line is 0.8 of the first's size** and is written with its line break, so a feature without the value has no empty line. Along a line it follows on the same line, after " · ". Both show the values as they are stored, without the field's number format.
- **Which label wins** is a number field, largest or smallest first (`symbol-sort-key`, which places the lowest first, so the largest is negated). Without a value a label loses. Where labels may overlap none is left out, and the winner is drawn on top instead: MapLibre's order is the other way round there, and the key with it.
- **Capitals and spacing are MapLibre's own.** It spaces no text with letters of a script that joins them, as Arabic. A script without capitals is unchanged. Georgian has them in Unicode, and a font without them leaves those letters out.
- **A new label starts on a sensible field:** the popup's title, else a text called name, title or label, else the first text that is no address, picture or Markdown, else any field. Never on an integer primary key, as an upload's `karta_fid`: it is the tiles' feature id and no property, so a label of it drew nothing. The list leaves it out too, unless a style has it.
- **A new label's font is always Noto Sans Regular.** It was the first of the list, which was Regular until the map had loaded and Bold after. Where the map shown doesn't list the font, a line under the field says so.
- **A new label on points is 4 px below the circle's edge,** in mixed geometry too, so that it is not written across its point. **On lines it is above the line,** 2 px from its edge: on the line, the line shows through between the letters and the two texts. An earlier one stays 1.2 text sizes below the point until its place or distance is changed; where its circle can grow under it, a button takes it off.
- **All of it is read back from the layers** ([D-229](#d-229)), except beside a size from a field or by zoom, which the form doesn't read back for the drawing either. A label nearer to the point than the circle's edge is read as a drawing of only labels.
- **When a field is removed,** the second line and the order count as `label` in `uses`, and the dialog says that labels "no longer show or follow it".
- **The list of fonts is the basemap's,** as its letters come from there, so it can be short. A line under the field says so where a bundled font is missing from it (M47).

Reason: MapLibre has all of this; the form had one text in one place. Common choices are in view, the rest is under "More for labels".

<a id="d-232"></a>
**D-232. A drawing's lines have a pattern, ends, corners, blur and an offset, and its features an order. Extends [D-229](#d-229).** Seven of the showcase maps needed JSON for each of the two.

- **Two looks:** `line` for lines and `outline` for a polygon's outline; mixed geometry has both, apart. A setting is kept only where it differs from what was drawn before (round ends and corners for lines, MapLibre's flat ends and sharp corners for outlines), so a style without them writes the same layers.
- **A polygon's outline can have all of it,** because the form never used the fill's own outline (`fill-outline-color`, one pixel and solid): it draws a line layer over the fill. Two things follow from tiles and data, and the form says them: polygons that share a border both draw it, so dashes there can fill each other's gaps; and the edge of a tile can cut a dash.
- **Four patterns and "own".** A pattern is kept as MapLibre's lengths, in line widths, for the ends it has: round ends add half a width to both sides of a dash, so the pattern is written with shorter dashes and longer gaps and looks as long with any ends. Dots are dashes of 0 with round ends, and small squares with flat ones. Own lengths are written as typed: pairs, 8 at most, checked while typing; the last good ones stay drawn. Lengths that can't be used are put back to those when the field is left, as a number field does, and the form says so. A decimal comma is read where it can be nothing else (`1,5 2,5`) and asked about elsewhere (`1,5, 2,5`).
- **Dashes follow the width.** With a width from a field, a wide line has longer dashes than a thin one. MapLibre takes the width at the last whole zoom for them, so while zooming in they grow to twice their length and start again at the next whole zoom. This is said, not worked around: a dash of one length for all widths would need a pattern per class.
- **Blur and offset grow with the zoom** where the drawing's sizes do, so that a glow keeps its shape. Blur is at its softest at half the width; more makes the line fainter.
- **An offset is of the line's middle,** the same for thin and wide lines where the width comes from a field. Clicks follow it. Tiles hold 8 pixels beyond their edge (64 of 4096 units), so further out a line can be cut between two tiles and an outline can show the tiles' edges. The form warns when the line's far edge is further out, half its width and its growth by zoom counted, and allows an offset of 20. MapLibre draws small crosses at sharp corners with a large one, which the form says.
- **Draw order** is a number field with "small values" or "large values" on top, written as `circle-sort-key`, `line-sort-key` and `fill-sort-key`. Features without a value lie at the bottom either way. Outlines have one colour and get no order. Clicks answer in the same order. It is written only when chosen, as sorting costs drawing time on large layers.
- **Size from a field still puts small circles on top.** The key that comes with the size takes a missing value for the smallest one, so such circles lie on top. Styles that have it keep it, unchanged, and the form says so. A point layer that gets a size now stores an order by the same field with it, small on top, which puts missing values at the bottom; it goes along when the size's field changes or goes. For mixed geometry nothing is stored by itself, as an order is of lines and polygons too. "As the data has them" is a choice as well (an order without a field).
- **Read back from JSON:** all of it, for drawings of one colour as before ([D-229](#d-229)). A line layer that names no ends or corners is now read with MapLibre's flat and sharp ones, where the form made them round before; so is the one layer that the starting style of mixed geometry has for lines and outlines. An odd number of lengths, a dash by zoom and any other sort key stay JSON.
- **The legend** draws dashes, as it did, and now their round ends, so that dots are seen. It does not draw blur, offset or order. Rows that explain a width beside colours by another field stay solid.
- **The highlight under the pointer has the line's offset,** on a map's page. The panel's Data tab marks a row at its own place.
- **A label stays at the line's own place** ([D-231](#d-231)), and the form says so. Along a line its place is written with the line height, which has no side; a second offset beside it would have to be read back and grow with the zoom too.
- **The draw order and the labels' order are apart.** One says which shape lies on top, the other which label is drawn where there is no room for all, so with the usual settings small circles lie on top while the largest one's name wins.
- **A field's usage has `order`** beside `look`, `label` and `filter` ([D-229](#d-229)), an addition, so that the dialog says what goes when the field is removed.

Reason: a glow, a railway, a border and a road beside a road are the first things people try with a second drawing.

<a id="d-233"></a>
**D-233. Class edges can be typed, any class's colour changed, a colour can run smoothly, and a chart can have its own colours. Extends [D-062](#d-062), [D-214](#d-214) and [D-229](#d-229).**
- **"Own" is a third method for classes.** The edges are typed: 1 to 9 numbers that rise, so 2 to 10 classes. They start from the edges that are there, without those that repeat, and rounded to six digits where they were worked out. Edges outside the data are allowed, as the data may grow; equal ones are not. The form checks each while it is typed and says what is wrong at that one. The style gets them when the field is left or Enter is pressed, and only as a whole list in order: `1,23` on the way to `1,234` never counts. Save, of the style and of a map with its own, refuses while one is wrong, and shows it. Another method replaces typed edges, and the form says so. Another field keeps them.
- **A number may be typed as people write it:** with a decimal point or comma, and with marks between thousands. `1,234` could be both, so the form asks and doesn't guess.
- **A colour changed by hand is one that the ramp would not give.** Nothing more is stored, so a style of before has none, and its layers stay the same byte for byte. Such a colour **stays with its class** when the ramp, the method, the field or the number of classes changes, or an edge is added; the ramp gives the others. With another number of classes the bottom and the top one stay the bottom and the top, and those between stay by their place. When its class goes, the form names the colour that went. "All colours from the ramp" takes all changes back. The other way, that a new ramp replaces everything, loses work with one click.
- **"Smooth" is a switch in the classes.** The model has `smooth`, a value for each colour, beside the edges: the smallest and largest number of the data and the edges of one class less between them, or typed ones. Below the first and above the last the colour stays. The layer is `["case", ["==", value, null], no data, ["interpolate", ["linear"], …]]`, which the legend already reads as a gradient ([D-160](#d-160)). Back in steps, each colour begins at its value.
- **A gradient whose values are very uneven** has its colours spaced evenly in the legend, with the values below that have room: in the form, the viewer and the downloaded picture. Very uneven is when the closest two values would get less than a quarter of an even part of the bar, as quantiles of skewed data do. Other gradients stay true to their values, and so do those of pictures and heat maps.
- **50 categories at most,** as many as the statistics endpoint gives; it stays as it is. Values with very long texts get fewer than 50, 12 at least, because the form's model may have 64 KB. The form says when that is why. A value can be put back to the others with a button, as 50 is too many for a field with a different value on every row. The model keeps such values as `others`, so that loading the values again leaves them out; "Add a value" brings one back. Loading again keeps the colours of those that are still there.
- **The colours of long lists:** the first ten are Tableau's, as before. Forty follow, each the one that is farthest from all before it, from white and from the grey of the others, measured in OKLab, and neither very dark, very light nor glaring. No two of the fifty are closer than the closest two of the first ten. Even so, nobody tells fifty colours apart in a legend, and colour-blind readers fewer: the click and the hover label say the value.
- **The legend with 50 rows** needs no change: a page shows 12 and "Show all", up to 200 ([D-160](#d-160)).
- **A chart block has `color` and `colors`,** both optional. `color` is for bars, a histogram and a line without `by`. `colors` is a list of `{ value, color }`, 50 at most, for the values of `field`, or of `by` in a line. The order is: the value's own, then `color`, then what there was before ([D-214](#d-214)): the map's colour where its legend is about the same values, else Karta's fixed order. A value is compared as text, as styles and legends do; `null` is the rows without a value. The part of "others" keeps its colour. The swatches and shapes of a pie, a ring and a stacked bar have the thin outline of the map's legend, so that a pale colour is seen.
- **The editor lists the values** by asking for the chart's own data, of the whole layer, so an author sees what they may see, and it needs no `manage` on the layer. Those in the chart now come first, each with the colour it has there, which the drawn chart tells the settings (`page/data/shown.ts`). Choosing another field, layer or a chart without parts takes `colors` off, as they are of other values; undo brings them back.
- **Renaming a field changes neither,** as both hold values and not names. A test has a value that reads like the field.
- **Values in `colors` are in the map's design,** which everyone who can open the map and read the layer gets, also when a row rule keeps rows from them. A style with categories tells the same. A reader who can't read the layer doesn't get the block ([D-211](#d-211)).
- **Not read back from JSON:** categories, classes and smooth colours, as before ([D-229](#d-229)). The form keeps them in its model and says so for a style that lost it.
- **The number of classes can be chosen with typed edges too** (M47). They come and go at the top end, so what was typed below stays. New ones go on in the last step, or in smaller even ones, rounded down to two digits, where the data ends before. An edge that goes joins its two classes as when it is removed by hand, and a changed colour that is lost is named.
- **Categories have an order** (M47), which the legend follows: by how many features they have at first, then "Sort by value" (as numbers where all are, else as text) or by hand in a list of its own, with the arrows, Alt+Arrow or dragging. Nothing new is stored, as the model's list had an order already. Loading the values again keeps it, and new values go to the end.

Reason: typed edges, a smooth colour, more than twelve kinds, and colours for a chart each sent about two of the fifteen showcase maps to JSON. For the last, scripts wrote a drawing that draws nothing, only so that the chart had colours to read.
## Decisions on raised shapes and heat maps (2026-12-27)

<a id="d-234"></a>
**D-234. A drawing can raise polygons to their height, or draw points as a heat map. Extends [D-229](#d-229) and [D-160](#d-160).** Both needed JSON until now, and both are kinds of one drawing: two more cards under "What it draws", `raised` and `heat`, each only where the layer can have such features. The model stays version 2; `raised` and `heat` hold their settings and are absent from every style that doesn't use them, which writes the same layers as before. No starting style changes.

- **A raised shape's height** is a number field times "Metres for each unit" (1 for metres, 3 for storeys), or one height in metres. It may start above the ground, by the same two ways. Its colour is the drawing's, in every way a flat drawing has ([D-233](#d-233)): one, by category, or by class in steps or smooth. MapLibre shades the sides.
- **A feature without a height is drawn flat on the ground,** and the form says so. It isn't left out: a building that nobody measured is still there. A base is never above the top, so such a shape doesn't float.
- **One opacity for the whole drawing.** MapLibre has taken one per feature since a short while; the form writes a number, as raised shapes that show through each other can't be read.
- **What covers what is MapLibre's, and the form says it.** Raised shapes hide each other as they would outside, whatever the order of the drawings or layers. They cover flat drawings below them in the list. Labels and drawings above them are painted over them, at the height of the ground.
- **Seen from straight above they look flat,** so a button under the cards tilts the preview, and the form says how to tilt a map. The compass on a layer's preview now shows the tilt and changes it when dragged, as the map editor's does, and both say so on hover. A basemap's own buildings mix with raised shapes: the form points to Basemap › Hide buildings. A map opens tilted when its opening view was saved so; that already worked.
- **The pointer lights a raised shape as high as it is drawn,** also where its label or outline is what the pointer meets. The 3D layer for it is added with the first such shape only. The Data tab lights the selected feature the same way, beside its outline on the ground (`web/src/map/highlightRaised.ts`).
- **A heat map** has a radius, a strength, an opacity, one of the form's colour ramps, and may weigh points by a number field. The ramp starts with nothing, so that the map shows through. The smallest value still counts a tenth of the largest; a feature without a value counts nothing.
- **The strength of a new heat map grows with the zoom.** Points crowd together four times as much with each zoom out, so one strength is a blob on one zoom and nothing on another: 5,000 points at a strength of 1 are one dark spot. `heatmap-intensity` therefore grows four times with each zoom up to "Full strength from zoom", over four zooms at most: MapLibre draws no point whose heat is under about a 4000th, so with more the heat map would vanish on a map zoomed out. That zoom comes from the layer's extent and its estimated number of rows. A layer of 200 rows or fewer, or of an unknown number, starts with one strength for every zoom, as every heat map without the setting has. Many points start at a strength of 0.5, not 1: most data is crowded in places, which at 1 are one dark patch at the zoom where all of the layer is in view. The densest places can still be; a lower start hides points that are spread evenly.
- **The ramp can be turned round,** for a dark map, where a ramp that ends dark makes the hottest places look like holes. New heat maps end in the strong colour. "Red – yellow – blue" begins with red, so choosing it turns the ramp, and leaving it turns it back. The ramps of classes are not touched.
- **A field that is gone** is said with what the map shows without it, in the form and before the field is removed (`uses`: `height`, `base`, `weight`). A heat map whose weight field is gone is empty: MapLibre looks at one point at a time, so a style can't say "if no point has a value, count them all".
- **A heat map answers no click and no pointer on a map.** MapLibre answers with every point whose heat reaches the spot, in no order, and a popup of one of forty points would mislead. On the layer's own page, where one selects features to look at or edit, the nearest point is taken. The map editor's Interaction drawer says so of a layer that is drawn as a heat map and nothing else.
- **"Until a zoom, then circles" is two drawings,** not a setting of its own: the heat map with "Until zoom", and one that starts there. A button makes both: the same features, a colour of the ramp, zoom 9, or closer for a layer so small that 9 would never show the heat. After that they are two ordinary drawings. The form knows the second again by its filter and its "From zoom", says when the two overlap or leave a gap, and offers to join them.
- **The legend** shows a heat map's ramp from low to high, under the drawing's name where the style has other rows too. Raised shapes have the rows of polygons, and a chart takes its colours from them. A heat map's ramp is spaced by its density, also turned round; only a gradient over a field can be spaced evenly (D-233).
- **No outline, line pattern or draw order** ([D-232](#d-232)) for raised shapes and heat maps, so the form hides those sections: MapLibre has no outline and no sort key for either. The edge of a building on the ground is a second, ordinary drawing.
- **The settings of the ordinary shape are hidden, not dropped:** switching the card back brings them back, and the other way round. Like all that the layers can't say, they are lost when the style is read back from edited JSON.
- **Read back from the layers** ([D-229](#d-229)): exactly what the form writes for one colour. Colours by category or class, a height or weight written another way, and a ramp that isn't the form's leave the style JSON-only, and the notice names which.

- **Known, and left so:** on a map with terrain a raised shape stands on the ground under it in steps, as MapLibre does it, and the legend says a raised shape's colour, not that its height means something.

Reason: buildings with a height and density of points are among the first things people ask a map for, and the form is where they look.

<a id="d-235"></a>
**D-235. An API key that writes may set a map's thumbnail. Partly supersedes [D-172](#d-172) and [D-230](#d-230).**
- **What opens:** `PUT /api/maps/{id}/thumbnail`, with a `write` key, for the maps its user may edit at that moment: their own private ones, and every map with an admin's key. A `read` key is refused.
- **It counts as chosen** (D-230), as from a session: the editor keeps it. `automatic` and `replace` mean the same with a key.
- **What stays closed to keys:** taking a map's thumbnail off, and the thumbnails of layers and basemaps. Nothing that scripts do needs them.
- **The operation is stable** ([D-220](#d-220)), so that a guide may name it.
- **What a leaked key gains:** it can change the picture of a public map in the catalogue and in link previews, if it is an admin's. It opens no data and makes no access that outlives it, which is what D-172 guards. The audit log names the key, and a person sets the picture back.

Reason: scripts make maps with a key, and had to sign in with a password for the picture alone.

## Decisions on several replicas (2026-12-28)

<a id="d-236"></a>
**D-236. The bundled Caddy asks Compose's DNS for every `karta-app` and takes turns.** Before, it had the service's name alone.

- **Why the name was not enough:** Caddy looked it up when it opened a connection, and kept those open. With two replicas up, all 320 requests of a test went to one.
- **A request that can't connect is tried again for up to 5 seconds,** at another replica if there is one. Without that, the addresses are up to 5 seconds old, and requests failed when a replica was killed; with it, none did. A single `karta-app` that restarts gains the same few seconds.
- **It is in the `Caddyfile` that comes with the release,** also for one replica, so nobody edits a file that an upgrade overwrites. The number of replicas is in a file of the operator's own.
- **Rate limits stay in each replica's memory** ([D-121](#d-121)). Counting them in PostgreSQL would need a table, a clean-up, and an answer for when it is slow, for a limit that two replicas only double.

Reason: the guide for replicas said that Caddy finds them, and it used only one.

## Decisions after the first tests with newcomers (2026-12-28)

<a id="d-237"></a>
**D-237. What three newcomers stumbled over: the worker after a restart, unknown fields, and a layer's extent. Extends [D-117](#d-117) and [D-223](#d-223).**

- **The worker's container has `unless-stopped`,** as the others do. With `on-failure`, Docker doesn't start it again after the machine restarts, because it stopped without an error. A worker that can't start is tried again without end, with Docker's growing pauses; its log says why.
- **A field the layer doesn't have is a warning, not a refusal.** A style, a chart, a number or a filter may be saved before the column comes, and a replace may take one away (D-117). `warnings` are sentences, as for remote layers: a script needs to know only whether there are any. Nothing is said about remote layers, whose fields Karta doesn't know, nor about a layer hidden from the map's owner (D-170).
- **The extent is read from the rows of a table up to 64 MB,** when a layer is made, replaced or refreshed. PostgreSQL's estimate keeps the place of a deleted row until a `VACUUM`, even after an `ANALYZE`, because it asks the spatial index. Above that size the estimate stays, as reading the table takes long. A delete alone doesn't measure again: Refresh does.

Reason: each of these looked like Karta being broken or like missing data, and nothing on the screen said what to do.

## Decisions after the review of the whole code (2026-12-28)

<a id="d-238"></a>
**D-238. A map's page shows its title at once, then its panels, then the map. Extends [D-124](#d-124) and [D-230](#d-230).**

- **`karta-app` writes the title of a public map into the page,** with "Loading map…" under it, on the colour its author set behind the map. No query more: the page's head tags read the same row. A private or unknown map gets the words alone, so nothing is said of it. The viewer takes it away when the page's own title is there.
- **MapLibre is a module of its own in the viewer** (`viewer/gl.ts`), and the page doesn't wait for it. If it can't be loaded, the page says so and keeps its texts.
- **The inline script of `viewer.html` asks for the map's style** as the viewer would, without cookies, and leaves the answer on `window.kartaStyle`. Not when the link has a key: that has to be exchanged first.
- **Karta's fonts come after the map has come to rest,** or after 8 seconds: they took 47 KB of a slow line before the first tile. Until then the page has the visitor's own. The fonts of a design come at once, as its author chose them.
- **The build makes a Brotli copy of each script and stylesheet,** and `karta-app` sends it as it is. Only of the hashed files: the pages are changed on their way out.
- **MapLibre's worker is built as `.js`.** Cloudflare keeps files by their ending and doesn't know `.mjs`, so every first visit to the demo fetched 145 KB from the server.

**Rejected:** the map's thumbnail as the first picture, which shows another view than a phone's and delays the data; drawing the page on the server, for much more code and the same first paint.

Reason: on a slow phone, a visitor looked at an empty page for 3.4 seconds.

<a id="d-239"></a>
**D-239. A worker runs two heavy jobs at once, and the panel says when there is no worker. Extends [D-185](#d-185) and [D-210](#d-210).**

- **Building map tiles and preparing an image cost two fifths of a worker's slots each.** Before, every task cost one of a hundred, so publishing ten layers started ten tile builds in one container. Loads keep their own limit for each person ([D-223](#d-223)). Tried with Hatchet: of five heavy tasks two ran at a time, and small ones sent after them started at once.
- **No setting for it:** `KARTA_WORKER_SLOTS` is there, and the cost follows from it. Hatchet has one cost for a task, so all workers need the same number.
- **A heavy job is given to a worker at most twice more after one that ran it died.** Hatchet's own limit is ten, and each try could take hours: one bad file kept a small server busy for a day.
- **The replica that does the background work also looks for a `karta-worker`** when it asks Hatchet about itself, once a minute, and writes down when it saw one. After five minutes without, admins see "The worker has stopped" on the Dashboard and in the bell. Before, jobs stayed "Queued" for a day, and nothing said why.

Reason: a small server should not run out of memory because of work that can wait, and a job that waits should say what for.
*Partly superseded by [D-279](#d-279): heavy jobs have a queue of their own, two at a time for each worker. The warning stays.*

<a id="d-240"></a>
**D-240. Less on a small server: smaller images, shorter logs and history, and quicker loads. Extends [D-222](#d-222) and [D-223](#d-223).**

- **The images leave out what nothing uses:** uv, its cache and debug symbols in the worker's (521 MB unpacked instead of 711), and Vue with TypeScript's compiler in the app's (373 instead of 425).
- **Containers' logs are kept to five files of 10 MB,** with Docker's `local` driver. Docker's default has no limit. An operator who collects logs another way sets `logging` in a Compose file of their own.
- **Hatchet keeps finished runs for 7 days,** not 30: it makes some 80 tables a day. The setting drops the old tables of an existing installation too (tried). Karta's own record is `jobs`.
  - Refined after a check at v0.126.7: the server's setting alone decides when the tables go, for every tenant at once. Tables 10 and 20 days old went at Hatchet's next start; with the tenants set to 24 hours, tables 3 days old stayed.
  - The tenant that Hatchet makes at its first start still says `720h` in Hatchet's database (`Tenant.dataRetentionPeriod`): its seed passes no period, and has no setting for one. Tenants made later through its API take the server's setting. That number does not keep or drop runs. It only bounds how far back Hatchet's API reads, and when workers that left are forgotten, which is off. So nothing sets it, and an existing installation has nothing to run.
- **When the machine runs out of memory, the worker's programs go first** (`oom_score_adj`). PostgreSQL closes every connection when one of its processes is stopped.
- **A layer's spatial index is made after its rows.** Before, each row changed it. 600,000 polygons took 2.0 and 2.4 seconds instead of 3.8 and 3.1, with a fifth less written to PostgreSQL's log.
- **A raster is read in full once less:** its first look takes statistics from a part of the pixels, so the smallest and largest values that the panel shows are close, not exact. A stretch from the smallest to the largest value still reads them all.
- **Tried and left out:** `synchronous_commit=off` for Hatchet's database. It saved 6 of 36 disk writes in 20 seconds at rest, and a crash could lose runs.
- **The Compose blocks are called `compose.<part>.yaml`,** and the oldest uv allowed is the one Dependabot has: it finds only files with `compose` in the name, and had proposed no updates for PostgreSQL, Caddy, RustFS, Hatchet or Python for weeks.

Reason: the review measured what an installation costs at rest, and most of the waste was on the disk.
*Partly superseded by [D-279](#d-279): what it says of Hatchet no longer applies.*

<a id="d-241"></a>
**D-241. A large layer of polygons is thinned when seen from far.**

- **What:** below zoom 12, live and cached tiles leave out most polygons smaller than a pixel. One is drawn when it holds a point of a grid of one pixel, as that pixel's square. Neighbours fill what the others leave, so an area looks as it did.
- **Which layers:** polygons only, above 100,000 rows as PostgreSQL last estimated them. The estimate comes with the catalog cache, so a tile costs no extra query. A view, or a table that was never analysed, has no estimate and is not thinned.
- **Never** at the layer's last zoom, whose tiles are also drawn closer up, and never for a team with a row rule: what the rule leaves may be few shapes.
- **The grid is in the layer's own units,** measured at the layer's centre, so every tile of a zoom makes the same choice and the table's index still serves the query.
- **Measured on a laptop:** 2.5 million parcels at zoom 5 take 0.8 seconds and 2 MB. They took over 13 seconds and 64 MB, and a visitor saw an empty map after the 15 second limit. 291,000 fields at zoom 5 take 0.2 seconds instead of 0.6, and 238 KB instead of 1,892.
- **Tried and left out:** cells of two pixels. They are faster still, but show as a grid between two zooms.
- **The price:** such tiles don't hold every feature, so a lone small shape may be missing from far. A map's filter works on what is left, and other software that reads the tiles sees the same. Published tiles did this already. OGC API Features and exports always give all.

Reason: a large file is what a first user tries, and it opened as an empty map.

<a id="d-242"></a>
**D-242. A visitor's browser keeps published tiles, and a map's page asks for the first ones early. Refines [D-074](#d-074) and [D-079](#d-079); builds on [D-238](#d-238).**

- **Styles name the build in the tile addresses** (`?build=<id>`). A build never changes, so a tile asked for under the build that answers it is kept for a week without asking again. A new build has a new address, and the style is always asked for again, so a rebuild shows at once as before.
- **Only what everybody may read, and only in the browser** (`private`). A CDN must not go on giving out a layer that was made private. A visitor who saw a tile may see it again for a week, which they had already.
- **Everything else stays `no-cache`:** live and cached tiles, private reads, and an address with another build or none (TileJSON names none).
- **The page asks for the first view's tiles as soon as the style is there,** while MapLibre still loads. Twelve lines in the page's inline script work out which ones; MapLibre asks for the same and finds them kept. A tilted, turned or round map, a raster, and more than twelve tiles are left to MapLibre.

Reason: on a slow phone the data waited for MapLibre to load before it was even asked for, and every visit asked again for tiles that had not changed.

<a id="d-243"></a>
**D-243. The website counts its visitors with Ahrefs Web Analytics. The product does not.**

- **What:** the script of Ahrefs is on every page of kartacms.com, in the built site only. The owner approved it on 28 December 2026. Any other tracking script, cookie banner or third-party embed still needs approval.
- **Visitors are told:** "Privacy" in both footers leads to "Visitor statistics", which says what Ahrefs collects, according to its documentation. Ahrefs says that it uses no cookies, so there is no cookie banner.
- **Not in Karta:** `karta-app` and `karta-worker` have no analytics, and the Content Security Policy ([D-182](#d-182)) blocks a script that a proxy adds.

Reason: the owner wants to know if people find the website, and which pages they read.

<a id="d-244"></a>
**D-244. Every instance tells an AI agent how to make a map. Partly supersedes [D-124](#d-124).**

- **People bring their own agent.** Karta calls no AI service and sends nothing to one.
- **`/llms.txt` is the third root file** ([llmstxt.org](https://llmstxt.org)), beside `/robots.txt` and `/sitemap.xml`: an agent that has only the address looks there. It is served with the SPA, by the `api` role. It says what Karta is, this instance's version and address, and links to the two below.
- **The guide:** `GET /api/agents/guide.md`, at most about 3,000 words, with three complete examples on the sample data ([D-219](#d-219)). It is one file, `apps/karta-app/server/guide/agent-guide.md`: the server serves it, and the website shows it through a link. A server test takes the examples out of the page and runs them.
- **The short API description:** `GET /api/agents/openapi.json`, only the stable operations that make a map ([D-220](#d-220)), under 100 KB. It is built from the same route descriptions as the full one, and a schema that is there twice is named once.
- **Open, and the same for everyone:** none of the three needs a sign-in, reads the database or says what the instance holds. The version was public already, in `/api/health`.
- **A person publishes.** A key still makes nothing public ([D-172](#d-172)), and the guide says so.

Reason: in our test of 0.10.1 an agent could make a map with a key, but learned the format of a style and of a page by trial, and the full description of the API is too long for it to read.

<a id="d-245"></a>
**D-245. AI agents work in Karta through an MCP server inside `karta-app`, with an API key. Extends [D-172](#d-172).**

- **What:** `/api/mcp`, 14 tools: read the guide, layers, a field's values, sample rows, basemaps and maps; save a style; make, save and check a map; upload a file. It serves the MCP specification of 2026-07-28 and clients of the versions before, keeps nothing between two requests, and needs no container.
- **One set of rules:** a tool calls the routes of `/api` inside the process, with the caller's key. Rights, checks, errors and the audit log are the API's own. The audit log also says `via: "mcp"`.
- **Never through MCP:** people, teams, permissions, deleting, and making something public.
- **What is public is not changed either.** The tool refuses, and says to do it in the panel or on a private copy. The same goes for a map with a map key, which other sites may show, and for all styles of a layer that is public or on such a map, because `/ogc` gives them to anyone. New and private maps are saved at once, and a new style of such a layer too: others can read it, but no map shows it until a person chooses it. The owner confirmed this on 29 December 2026.
- **Sign-in by key only.** A session doesn't count, and other origins are refused, so a web page can't use someone's sign-in. OAuth comes later: ChatGPT's app needs it.
- **60 changes a minute and key,** per replica, for an agent that repeats itself. Writes to the rest of `/api` still have no limit.
- **The official SDK, not our own code:** the protocol changed its foundations this year, and the SDK speaks both forms. It adds 13 MB to an image of 373, and about 15 MB of memory, only once an agent has called.
- **Answers are JSON text, without output schemas,** which would send everything twice. Rows have a note that they are data and no instructions; that lowers the risk of planted text and doesn't remove it. The real limits are the key's rights and the tools that aren't there.
- **`internal` for now,** though a guide describes it: the first version should be able to change.

Reason: people ask their own AI agent for a map, and Karta should let it make one without giving it more than a person would.

<a id="d-246"></a>
**D-246. Only a job's latest attempt writes to it. Refines [D-155](#d-155) and [D-100](#d-100).**

- **What went wrong:** Hatchet gives a run to another worker after 30 seconds without a sign of life. Both runs have the same id, so the first one, when it woke up, still passed for the job's owner. It could fail or complete the job, mark the upload failed, drop the new table and delete the new export file.
- **The attempt's number decides.** `attempts` is counted at each start, and each update of the job names it. The photo import did this already.
- **An attempt deletes only what it made itself.** A loaded table's name and an export's key now hold the attempt's number, so a retried load gets a table with another name. The export's row gets the key when the export completes. No migration is needed.
- **A table that an old attempt still holds** is left to the cleanup, as a replaced one is. The new attempt doesn't wait for it.
- **One life-cycle in the worker** (`job_run.py`) instead of seven copies.
- **Not covered:** the scheduled tasks. A second start of a cleanup makes a job of its own, and deleting twice does no harm.

Reason: a job that a slow machine takes back could lose data that was already loaded.
*Partly superseded by [D-279](#d-279): a run goes to another worker after about a minute. The rule stays.*

<a id="d-247"></a>
**D-247. The cleanup also purges the tile cache, and old housekeeping records go. Changes [D-076](#d-076); refines [D-081](#d-081).**

- **One scheduled task instead of two.** The hourly cleanup also deletes the tiles that a sweep deleted every 15 minutes. It does so last: a slow or failing purge must not keep files from being deleted. A purge of one layer after a change stays a job of its own. 120 scheduled runs a day become 24.
- **`KARTA_TILE_CACHE_SWEEP_CRON` is gone.** Hatchet keeps the cron of a task that no longer exists, so the worker removes it at its start, as for a schedule that is switched off ([D-112](#d-112)).
- **The price is disk space for up to 45 minutes more.** A tile is served by its age and revision (rule 4), never by whether a purge came. With the default maximum age of an hour, the table can hold what was stored in two hours instead of an hour and a quarter. As an example, worked out and not measured: 100,000 new tiles of 20 KB an hour take 1.5 GB more. An expired tile that is asked for again replaces itself. Whoever has a small disk can run the cleanup more often (`KARTA_CLEANUP_CRON`).
- **`karta-app` deletes the records** of cleanups and tile purges that succeeded over 30 days ago, with its other clean-ups. The worker may not delete jobs. Failed ones stay.
- **One function deletes the files that nothing points at,** instead of five loops. A storage error on a build's or an export's file is now counted like the others, and the run goes on.

Reason: on the development stack none of 544 sweeps in a week found anything, and each left a run in Hatchet and a record that nobody reads.
*Partly superseded by [D-279](#d-279): nothing has to remove an old schedule from Hatchet.*

<a id="d-249"></a>
**D-249. Cached tiles are kept gzipped. Refines [D-074](#d-074) and [D-218](#d-218).**

- **What:** `karta-app` gzips a tile once, when it stores it, and sends it as it is to every client that accepts gzip. The others, which are few, get it unpacked. Tiles of any size are stored so; an empty one stays zero bytes.
- **The ETag is still the hash of the plain bytes,** strong for a plain answer and weak for a gzipped one, so a tile keeps its ETag between live and cached, and either form ends in 304.
- **A miss takes one statement more,** on the connection it already has, since PostgreSQL can't gzip. The tile is stored only while the layer is at the revision it was drawn at, and its age counts from when it was drawn. A hit is one statement, as before.
- **PostgreSQL no longer compresses the column** (`STORAGE EXTERNAL`). The column has a new name, so a replica of the version before can't store a plain tile during an upgrade; it draws tiles live until it stops. The migration empties the cache.
- **Measured on a laptop,** 200,704 polygons, 20 requests at once, for a hit. A tile of 17 KB gzipped: `karta-app` 0.13 ms of processor time instead of 0.58, PostgreSQL 0.25 instead of 0.40. One of 180 KB: 0.88 instead of 6.9, and 0.75 instead of 1.9; 2,186 tiles a second instead of 753. Such tiles take 21% to 27% less space. A miss takes as long as before.
- **The price:** a client without gzip costs more than before, 4.8 ms instead of 2.7 for the tile of 180 KB.
- **Not done:** a cache of gzipped tiles in memory. It would have left the space and PostgreSQL's work as they were, and needs memory in every replica.

Reason: the same tile was compressed again for each visitor, which was most of `karta-app`'s work for a busy map.

<a id="d-250"></a>
**D-250. A live tile that nobody waits for any more is stopped in PostgreSQL. Refines [D-223](#d-223).**

- **What:** when a client closes its request, because the visitor zoomed on or left, `karta-app` cancels the tile's query. Before, only requests still in the queue were dropped, and a running query kept its connection and a processor core to its end, or for up to 15 seconds. Requests in the queue leave it as before, without a word to PostgreSQL.
- **Only live tiles.** Each is drawn for one request. A tile for the cache is finished, because it is kept for the next visitor. Totals are shared between visitors. Pages of features and searches still run to their end: only tiles come by the dozen when someone zooms.
- **It can't hit another request's query.** PostgreSQL cancels whatever a connection runs when the word arrives. So a connection is not given back before the word was withdrawn, or PostgreSQL has passed it on; one that waits for its next query ignores it. A test lets queries end at about the moment they are cancelled, beside visitors who stay. It fails when the connection is given back at once.
- **No connection more.** `pg_cancel_backend` goes over the other pool, the one for the panel and sign-in: one statement at a time, for all that have gathered. The driver's own way opens a new connection for each cancel, without TLS.
- **When the cancel fails,** the query runs to its own limit, as before. If it isn't known whether PostgreSQL got the word, the connection is closed instead of used again.
- **Not through a pooler.** A pooler such as PgBouncer makes up the process id, which may be that of another connection. Each new connection is asked once for its id, and is left alone when the two differ. That is one short query for each new connection, none for a tile. A pooler that passes on the real id and still changes the connection behind it would not be noticed: then a cancel could end another live query, which answers 503.
- **Through Caddy too,** with HTTP/2 and HTTP/1.1: it closes its own request to `karta-app` when the browser drops one. Another proxy in front must do the same, or the tiles are drawn to the end.
- **A 503 to a client that has gone counts as 499** in the metrics, so impatient visitors don't set off the alert for server errors.
- **Measured on a laptop** that did other work too, so before and after took turns with the same tiles. 200,704 polygons, live, PostgreSQL with two processor cores, zoom 5 to 8. A visitor moves on five times, with six tiles each time, and waits for the sixth view.

  | | PostgreSQL's processor time | The view that is waited for |
  |---|---|---|
  | One visitor, moves on after 200 ms (12 pairs) | 6.9 s, now 4.5 s | 2.6 s, now 1.3 s |
  | One visitor, moves on after 500 ms (8 pairs) | 10.1 s, now 7.6 s | 2.6 s, now 1.4 s |
  | Three visitors, move on after 200 ms (8 pairs) | 10.9 s, now 9.1 s | 3.9 s, now 3.0 s |

  These are medians, and every pair was better in both. A tile that nobody drops takes as long as before.
- **It doesn't make a full server idle.** With ten visitors who never stop moving, PostgreSQL stays at its two cores, because the next tiles take the place of those that were stopped. Four others who wait got 41 and 51 tiles in 12 seconds instead of 25 and 32, half of them within 0.7 to 0.8 seconds instead of 1.2 to 1.5. Heavy layers that many people look at are still better cached or published.

Reason: a few people who zoom through a heavy layer took all connections, and the processor of a small server, with tiles that nobody saw.

<a id="d-252"></a>
**D-252. An API key that writes may send pictures for a map's page. Partly supersedes [D-172](#d-172).**

- **What opens:** `POST /api/maps/{id}/images`, with a `write` key, for the maps its user may work on at that moment. A `read` key is refused. Such a key could already save the page's design ([D-203](#d-203)), but not send a picture for it.
- **What a leaked key gains:** it can put a picture of its choice on a map that its user may edit, also one that is public already, and use up its user's storage. It opens no data, makes nothing public and makes no access that outlives it, which is what D-172 guards.
- **What limits it:** PNG, JPEG and WebP only, at most 2 MB each; 60 waiting or in use for one map; the user's storage limit, where one is set. A picture that nothing names is deleted after a day. The key ends within a year, and revoking it counts at once.
- **Not in the audit log:** sending a picture leaves no entry, with a session either.

Reason: without it, no script or agent can finish a designed page that has a picture.

<a id="d-253"></a>
**D-253. A layer can be made from other layers, by a recipe that is kept and run again. Extends [D-117](#d-117) and [D-176](#d-176); refines [D-196](#d-196), [D-223](#d-223) and [D-245](#d-245).**

This is the first part of what the roadmap calls "derive".

- **What a recipe is:** a source layer and up to 10 steps, as one JSON document (`packages/schemas/recipes`). The steps are filter, select by place, join, buffer, clip, erase and dissolve. They run in PostGIS, one after the other. Conditions are written as row rules are ([D-084](#d-084)). A recipe reads at most 10 layers, and at most 10 recipes can stand one on the other, never in a circle.
- **Vector layers only,** from a file, a registered table or another recipe. Remote layers have no data here, and rasters need other tools.
- **Whose data it may read:** the person must be a publisher or an admin, and may read and export all of each layer. The result is a copy that goes on to other people, so it asks for what an export asks for. A layer that the person can't open gets the same answer as one that isn't there.
- **A row rule on any team stops it, for admins too.** The copy has permissions of its own and no rule. So rows that one team must not see would reach whoever gets the copy. Carrying the rule over is no answer: after a join or a dissolve there may be no field left to judge by.
- **A row rule that comes later** stops the recipes that read the layer directly, in the same transaction. **The copy keeps its rows.** Karta doesn't delete a layer that maps may show. The admin is told before saving, with the names of the layers made from it, and from those in turn. The answer of the API has them in `madeLayers`. Those further down go on following the layer they are made from.
- **The rights are asked for again at each run,** those of the person who last saved or ran the recipe. The worker asks once more under a lock on the sources, in the transaction that stores the result. Without them the recipe stops with a reason (`no_access`, `row_rule`, `source_gone`), and the layer keeps the data it has. Someone who has the rights starts it again by running it.
- **The result is an uploaded layer without a file.** It is private and live, with a starting style, and the team it is made for reads, exports and manages it. Styles, maps, publishing, row rules and exports work as for any other. What a run would overwrite is refused (`layer_has_recipe`): editing features, changing fields, replacing the data, photos, and an address to load from. **Keep as it is** takes the recipe off, and all of that opens.
- **A run replaces the whole table,** as a new file does ([D-117](#d-117)), and bumps the revision as a re-ingest. A run that fails changes nothing. A recipe that would give another kind of shape is refused, since the styles would no longer fit.
- **Following compares revisions.** The round that looks for due schedules also compares each source's revision with the one the last run read, and starts a run through the same runner. No write path has a hook, and nothing is added to the tile path. A layer is made again by itself at most once in 10 minutes, so that a row of edits gives one run. Changes made outside Karta are seen after a refresh of the source. Ten failures in a row stop it, as they stop a schedule.
- **Limits:** 1,000,000 features in each layer read and after each step (`KARTA_RECIPE_MAX_FEATURES`), 15 minutes for a run (`KARTA_RECIPE_TIMEOUT_SECONDS`), 10 GiB for a result (`KARTA_RECIPE_MAX_BYTES`), and a place among the heavy tasks ([D-239](#d-239)). A run counts among a person's loads. The bundled PostgreSQL limits the memory of each of its processes, so that one union of very complex shapes fails alone and doesn't restart the database.
- **Old data goes sooner:** the replaced table of a made layer is deleted after about 10 minutes, not after a day. When a layer was made three times within 10 minutes, the next run waits (`made_too_often`). Otherwise a pressed button could fill the disk.
- **Storage:** what a made layer's table takes counts for the recipe's owner where a person has a limit. It goes on counting after **Keep as it is**, or a person could turn the limit off one layer at a time. Such a person has one layer made at a time. A run may take the room that was left when it began. What they send meanwhile isn't held against it, so they can pass the limit once, by at most one result.
- **Agents** make such layers too: `make_layer` is the fifteenth tool of the MCP server. It goes through the same routes, with the rights of the key.

**Left out for now, and why:**
- **A preview of the result.** It would need the same work as a run. The editor shows the fields and the kind of shape after each step, and a run changes nothing else.
- **Rasters** (slope, contours, statistics for areas). They need GDAL and files between the steps.
- **Tools of one's own.** They need a manifest and an answer to what a container may reach.
- **Naming the result's fields after renamed ones.** A field that is renamed in a source fails the next run, with the step that names it. Guessing which field was meant could give wrong numbers without a word.

Reason: "schools within 2 km of a flood zone" is a layer that people make in a desktop program, upload, and forget to make again. Kept as a recipe, it says where it came from and stays current.

<a id="d-254"></a>
**D-254. An operation of the API can be `experimental`. Extends [D-220](#d-220).**

- **What it means:** the operation is there for everyone to use, is in the reference, and is marked. It can change or go in any version. Only the changelog says so.
- **The check lets it change:** a break in an experimental operation needs no line in `openapi/breaking.md`. A stable operation can't become experimental without one, since that takes its promise back.
- **A guide may name one only on a page that says "experimental".** CI checks it. Internal operations stay out of guides.
- **It isn't in the short description for agents** ([D-244](#d-244)), which has stable operations only. The agents' guide says where to find it.
- **The operations of recipes are the first ones** ([D-253](#d-253)). They become stable once people have used them.

Reason: a new part of the API is better after somebody has used it. With only `stable` and `internal`, we had to promise it before that, or hide it from the people who could tell us.

<a id="d-255"></a>
**D-255. An instance is removed with the script that made it. Extends [D-209](#d-209).**

- **`scripts/db-setup.sh --remove-instance NAME`** drops the database `NAME` and the logins `NAME_owner`, `NAME_app` and `NAME_worker`. It needs the admin address only, not the instance's `.env`, which may be gone by then.
- **An instance is known by what `--instance` leaves,** since nothing marks one: the three logins, `NAME_app` in the group `karta_app` and `NAME_worker` in `karta_worker`, and their CONNECT on the database. Anything else of that name is refused, and so are the names that `--instance` refuses.
- **The name is given twice.** A person types it when asked. A program passes `--confirm NAME`. There is no `--yes`: a flag without the name would confirm whatever name a script got wrong.
- **Never by force.** It refuses while anyone is connected, and lists the sessions by login and application. Cutting them off could stop a job half way, and on a managed server the admin role may not end another login's sessions anyway. Stopping the containers is the operator's step.
- **It can run again.** With nothing left it says so and succeeds. The database goes first and the logins after, in one statement. If the logins still own something in another database, PostgreSQL refuses, the script says what is left, and a second run finishes.
- **Whoever made the instance removes it:** that role, or a superuser. PostgreSQL lets nobody else drop the database or the logins, and the script asks before it drops anything.
- **It never touches the groups,** connects to no other instance's database, and runs no `DROP OWNED`. After the last instance the groups are still there, and are dropped by hand before a single install uses the server.
- **Left for the operator:** the instance's files in object storage, its Hatchet tenant, its backups and its `.env`. The script says so when it ends.

Reason: removing an instance by hand means typing `DROP DATABASE` and `DROP ROLE` beside other people's instances, where one wrong name loses a database. The script that knows how an instance is made can check that a name is one.
<a id="d-256"></a>
**D-256. Several instances can share one Hatchet Lite: a tenant and a token each. Extends [D-209](#d-209).**

- **A tenant for each instance.** Hatchet keeps the runs, schedules and workers of a tenant apart from those of another. kartaCMS stays single-tenant and knows nothing of it: an instance gets a token, as before.
- **`deploy/hatchet/create-token.sh --tenant NAME`** finds the tenant or makes it, and makes a token for it with the same command as before. The token is printed alone, or written into the instance's `.env` with `--env-file PATH`. The shared server's own `.env` is never written. The name follows the rule of `db-setup.sh --instance`, and can't be `default` or `internal`, which are Hatchet's own.
- **No second script, and no change for a single install:** without the new options, the script makes a token of the default tenant and writes it to `.env`.
- **The script signs in as Hatchet's admin** to make a tenant, over the REST API, inside Hatchet's container. `hatchet-admin` makes tokens but no tenants, and a token can't make one. The email and password come from the container, which has them from `.env`.
- **Apart by token only.** A token reaches its own tenant and is refused everywhere else. The admin's sign-in sees every tenant. Hatchet Lite speaks no TLS, so an instance on another machine needs a private network. A tenant has no limits of its own unless Hatchet's `SERVER_ENFORCE_LIMITS` is set.
- **Hatchet has no removal of a tenant at this version** (v0.126.7): no command, and no route in its API. `--remove-tenant NAME` does the two things that end one. It revokes every token of the tenant, over the API. Then it runs Hatchet's own statement, `DeleteTenant` in `pkg/repository/sqlcv1/tenants.sql`, in Hatchet's database: it sets `deletedAt` and changes the slug, so the name is free again. Hatchet then takes the tenant for deleted everywhere. Its rows stay until the retention drops them.
- **It asks for the name** before it removes anything, or takes `--confirm NAME` without a terminal. There is no `--yes`. A second run finds nothing and ends without an error.
- **The statement is checked at each new version of the Hatchet image:** against Hatchet's source, and with `scripts/smoke/two-tenants.sh`. That test runs two whole instances on one Hatchet Lite. It is too heavy for every run of CI.

**Left out, and why:**
- **Deleting a tenant's rows.** Hatchet has no statement for it, and its tables change between versions. The retention does it.
- **Limits for each tenant.** They are Hatchet's settings, for the operator of the shared server.
- **Hatchet Cloud and other Hatchet servers.** They make tenants and tokens in their own dashboard.

Reason: one Hatchet Lite for each instance costs memory and a database each. Inside one tenant, instances would see and start each other's jobs.
*Superseded by [D-279](#d-279): each instance has its job queue in its own database.*

<a id="d-257"></a>
**D-257. Sign-in cookies are bound to the exact host. Refines [D-045](#d-045).**

- **Over HTTPS the three sign-in cookies carry the `__Host-` prefix:** `__Host-karta.session_token`, `__Host-karta.state` (a sign-in through the provider, [D-137](#d-137)) and `__Host-karta.dont_remember`. A browser takes such a cookie only with `Secure`, `Path=/` and no `Domain`. So only the installation's own host can set it, and no other host can put a cookie of that name before it.
- **Over plain HTTP nothing changes:** `better-auth.session_token` and the others, without `Secure`. Browsers refuse both prefixes there.
- **No setting.** It follows the scheme of `KARTA_PUBLIC_APP_URL`, as `Secure` did.
- **How:** better-auth's own switch gives `__Secure-`. It is off, and the prefix is part of the cookie's name (`cookieSettings` in `src/auth/auth.ts`). A test reads the `Set-Cookie` headers.
- **What it does not solve:** a host under the same parent domain can still fill the browser's cookie jar for that domain until the installation's cookies fall out, which signs people out. No name stops that. Only a parent domain on the Public Suffix List does, or no shared parent domain.
- **The cost:** after the upgrade everyone signs in once more, since the old cookie is no longer read. Scripts that keep the cookies they are sent go on working; one that builds the name itself must follow. API keys are not affected.

Reason: an installation that shares a parent domain with other sites must not have its session replaced or shadowed by a cookie set from a sibling host. `__Secure-` allows a `Domain`, so any HTTPS host under the parent domain could set a cookie of the same name for all of them: with a wrong value it signs people out for good, and with the value of the attacker's own session it puts them into the attacker's account. `__Host-` does not allow a `Domain`.

<a id="d-258"></a>
**D-258. Files that no layer uses do not stay for ever. Changes [D-156](#d-156); refines [D-155](#d-155), [D-176](#d-176) and [D-196](#d-196).**

- **What such a file is:** a stored upload that no layer names and no queued or running job reads, and that is no earlier file of a layer that is still there. The file of a deleted layer is one, and so is a file whose load failed or never began. The zip of an import of photos, a file that a schedule fetched and the sample data are never among them: they go by their own rules.
- **An earlier file of a living layer is its own state.** It was loaded into the layer, and the layer's data was replaced since. It is not a file that no layer uses: the one before is kept on purpose, and older ones are deleted by the rule below. So it is in no sum and no list of unused files, and the setting below never deletes it. It becomes a file that no layer uses when its layer is deleted. A person can still delete it by hand (`DELETE /api/uploads/{id}` accepts it as before), and the panel says what it is first.
- **In the panel, deleting a layer deletes its file too.** The box in the dialog is ticked, and unticking it keeps the file. It is as before when another layer came from the same file: the box is off, and the file stays. Deleting several layers at once does the same, with one box for all, which names each file once and what they hold together. Layers that came from one file are deleted one after the other, and the last takes the file. A file that something else still needs is kept, and its layer goes all the same; the panel then says which file stayed and why. A kept file goes on counting towards the storage of the person who uploaded it, and the dialogs say so.
- **The API is unchanged.** `DELETE /api/layers/{id}` keeps the file unless `deleteUpload` names it. A script that deletes layers today must not begin to delete files after an upgrade, and the default of a stable operation is part of its promise ([D-220](#d-220)). So only the panel changed, which sends the parameter. A script that wants the file gone sends it too.
- **After a replace, the present file and the one before stay.** Of the files that were loaded into a living layer and are still there, karta-app's clean-up deletes the older ones, as it does for a schedule's files. Which layers a file was loaded into is read from its jobs that went well. A file that is the one before for any layer stays, and so does one that another layer uses. The file of a load that failed is not an earlier file. Nor is anything of a layer that is gone: those wait for the setting below.
  - **Only after the grace period of replaced builds** (rule 7, `KARTA_BUILD_GRACE_PERIOD`, 24 hours by default), counted from when the load that pushed the file out of those two went well. The file must also have been written down as an earlier file for that long (`uploads.earlier_since`), which the clean-up first does after the upgrade to this version. So someone who replaces data twice by mistake has a day to fetch the first file, and an upgrade deletes nothing for a day. karta-app reads the worker's setting for this.
  - **One statement finds them all,** and reads the loads once. A round deletes 50 at most.
- **`KARTA_UNUSED_UPLOAD_DAYS`,** unset or 0 by default: files that no layer uses are kept for ever, as before. With a number, the clean-up deletes a file once nothing has used it for so many days.
  - **Counted from when it was last used,** not from when it was uploaded: the clean-up writes that down on its first round after (`uploads.unused_since`), also without the setting. So a file kept on purpose with its layer deleted has its days from then. Turning the setting on counts from when each file was last used, or from the upgrade to this version for files that were unused before it.
  - **A failed load can be retried for as long:** a job of the file that ended within those days starts the count again.
- **Every delete goes the way a person's does,** through `delete`, under the file's lock: a file that a layer or a job needs by then is kept, and a storage failure brings the record back. Each one is a line in karta-app's log, as for an abandoned upload. There is no audit entry, since nobody did it.
- **People see what they hold.** Files › Uploads names the layers that use each file, or says that it is an earlier file of a layer and when it goes, or that nothing uses it. It says who uploaded each file, as far as the person may know ([D-220](#d-220)), has a filter for the files that no layer uses, and says how much they hold and how much of that counts for the person: deleting a colleague's file makes room for the colleague. Where the setting is on, the page and the delete dialogs say after how many days such a file is deleted.
  - **The API, additions only:** `GET /api/uploads` takes `unused` and answers `totalSize` and `ownSize`. Each upload it lists says `mine`, `layers` (the first two), `layerCount` and `earlierOf`. `GET /api/me/storage` answers `unused`, the part of a person's storage that is such files, and `unusedDays`, the setting.
- **`scripts/prod-smoke.sh` deletes the files it uploads,** and checks at its end that none of that run is left.
- **Not here:** a sweep of `uploads/` for objects that have no record. A crash between two steps can leave one, and nothing finds it.

Reason: an original was kept so that the data could be loaded again or downloaded. Once its layer is gone or has newer data twice over, it only takes room, counts against the person's storage limit, and shows nowhere as part of anything. On one installation two thirds of the uploaded bytes were such files. Keeping stays possible, by asking for it.
<a id="d-259"></a>
**D-259. A first password can be temporary: the person must choose their own at first sign-in. Refines [D-045](#d-045).**

- **The setting:** `KARTA_ADMIN_PASSWORD_TEMPORARY=true` puts a mark on the first admin when the seed creates them (`users.must_change_password`). The default is false, which changes nothing. Like the password, it counts only while there are no users.
- **While the mark is set, the person can do three things:** see who they are (`GET /api/me`, which has `mustChangePassword`), change the password, and sign out. Every other route of `/api` answers `403 password_change_required`, to admins too.
- **The server enforces it, in the one place that every route passes** (`guardApi`). The mark comes with the row that the session resolver reads anyway, so no request costs a query more. Nothing is added to the tile path ([D-044](#d-044)).
- **Their API keys are refused the same way** (`keyGate`), and so the MCP server ([D-245](#d-245)), which takes keys only. The mark comes with the join that looks the key up. `/ogc` and `/pub` don't look at it: the mark is set only when the account is made, and making a key is one of the things it stops. So a marked person has no key.
- **The mark goes when they choose a password:** with `POST /api/auth/change-password`, or through a reset or invite link. Both refuse the temporary password as the new one (`password_unchanged`). The mark is lifted in the transaction that stores the password.
- **Sign-in with a provider doesn't lift it** ([D-137](#d-137), [D-194](#d-194)). The mark is about the password, and the temporary one would go on working beside the provider. Someone who came in through the provider and wasn't told the password asks for a reset link ("Forgot password?" when email is on).
- **The panel** shows one page in place of all others, at the address the person asked for: the password they were given, the new one twice, and **Sign out**. Once the password is theirs, the page they asked for takes its place.
- **A session that ended elsewhere:** changing the password signs every other browser out. One that still shows the page, or the Account form, is sent to sign in when it tries, and told to use the new password.
- **What is public stays open to a marked person,** as to anyone: a public map's page and the public catalogue. The viewer of a private map gets `403` for its tile token until the password is chosen. Seen in the browser check, and meant so.
- **Only the first admin can get the mark for now.** Admins have no button to put it on someone else: an invitation already lets a person set their own password ([D-082](#d-082)).

**What it doesn't solve:**
- **Whoever set the installation up knew a working password until then,** and for good if the person never signs in. An account that is made without any password, with an emailed link, would close that. It needs email and isn't built.
- **The value stays in `.env`** and in the container's environment. It opens nothing once the password is changed. Remove it together with `KARTA_ADMIN_EMAIL`, as [`operations.md`](../operations.md#replace-a-secret) says.

Reason: the person who installs Karta is often not the person who will run it. Without the mark, nothing made the admin replace a password that someone else knew, and that sits in a file.

<a id="d-260"></a>
**D-260. An operator can add custom tools: small HTTP services beside the worker, each a step of a recipe. Experimental. Extends [D-253](#d-253).**

- **What a tool is:** a container that says in a manifest which layers and settings it takes and which fields it adds, and answers a few requests ([`packages/schemas/tools`](../../packages/schemas/tools/README.md)). The panel makes the step's form from the manifest. `tools/karta_tool.py` does the protocol for a tool in Python.
- **A step, and nothing beside recipes.** So rights, sources, following, times and the swap of the table are those of D-253. The first input is the features so far. Each other layer that it gets is a source like any other, with the same questions asked of it.
- **Only the operator installs one,** with `KARTA_TOOLS` on the worker and a container of their own. No role in the panel can, admins neither. Everyone who may make layers may use what is installed.
- **What it reaches:** the worker sends it the files and fetches the result. It gets no password, and no address of PostgreSQL, the storage or Hatchet. The Compose file puts it in a network with the worker alone, without a way out, and runs it with the fewest rights.
- **What it says isn't trusted.** Its answers are counted and timed, redirects are refused, and its texts are shown as plain text. The result must be a GeoPackage with one layer and the fields that the manifest names. What it adds beyond them is dropped, a missing one or a wrong type fails the run, and the limits of a step hold. **Whether its numbers are right, Karta can't tell.**
- **Provenance:** `recipes.last_run` keeps the tool's version, its image as the operator states it, a hash of the manifest, the settings, the layers, and which values the tool says it used. "Made from" shows them as reported by the tool.
- **A tool's own words can give away something of a layer.** So they stand in an error after `It says:` only, and `karta-app` cuts them off for whoever can't open every layer of that run. The settings and the report are left out for them too.
- **`karta-app` never calls a tool.** The worker asks for the manifests at its start, every five minutes and before a run, and writes them to `karta.tools`. The API gives out no addresses.
- **A tool that is gone** from the setting stops the recipes that use it (`tool_gone`). One whose manifest no longer fits stops them too (`tool_changed`). One that doesn't answer fails the run, as any error does. The layer keeps its data each time.
- **Every worker needs the same `KARTA_TOOLS`.** Each writes down what it has. One without the setting would empty the list, and stop a recipe that it runs.
- **The first tool** is `tools/available-land`: how much land in each region could hold wind or solar parks. A release publishes its image, and nothing starts it unless the operator adds it. It and `karta_tool.py` are under MIT, not AGPL-3.0, so that anyone can start a tool of their own from them.

**Not done, and why:**
- **A tool as a Hatchet worker.** Hatchet's token opens every job.
- **A container started for each run.** That needs Docker's socket, which is as good as root on the machine.
- **A command inside the worker.** It would run beside the keys of the database and the storage.
- **Addresses of the storage for the tool.** It would need a way to the storage. A folder shared with the worker would let one tool read another's files.
- **Several results, or a raster as the result.** One recipe makes one vector layer.
- **OGC API Processes** for other software to run the tools of a Karta. It needs an answer to who may start what from outside. It is on the roadmap for later. Between the worker and a tool it is spoken since [D-266](#d-266).

Reason: each field of work has calculations of its own, and Karta can't have them all. One service for each tool costs a little memory all the time, and keeps other people's code away from Karta's keys.

<a id="d-261"></a>
**D-261. A recipe can start from a raster, and take numbers from one. Extends [D-253](#d-253).**

- **Three steps:** `slope`, `contours` (lines, or areas between values) and `zonal` (average, lowest, highest or sum of the cells in each area). A recipe still ends in points, lines or areas: a raster becomes a layer only through `contours`.
- **The original file is read,** with the band and the nodata value of the layer's settings, never the tiles made from it. Those are in Web Mercator, where a metre at 60 degrees north is two on the map, so a slope would come out about half as steep. A raster whose file is gone is refused.
- **Slope** is worked out in the file's own grid where that is made for its place. Longitude and latitude, Mercator and a few like them are first brought to an equal-area system around the raster's centre. A raster of more than 20 degrees is refused, since directions are stretched too much there. Heights without a unit count as metres, and the job's result says so.
- **Only measurements.** The numbers of a raster of classes, such as land cover, have no slope and no average, so it is refused for all three steps. A custom tool may get one. Pictures and rasters of several bands are refused everywhere.
- **A cell belongs to an area when its centre does.** An area too small to hold a centre gets no number, not 0, and the job's result says how many there were (`small_areas`).
- **Areas are made by sorting the cells into classes and drawing around them** (`gdal raster reclassify` and `polygonize`). Their edges follow the cells, like steps. A value on a limit belongs to the area above it, and each area that hangs together is one feature. `gdal_contour -p` would give smooth edges, but its time grows with the square of the number of areas: minutes for a slope of 2,000 by 2,000 cells. Lines come from `gdal_contour` and are smooth.
- **Limits:** 250 million cells (`KARTA_RECIPE_MAX_PIXELS`), 200 levels, and those of every step.

**Left out for now:** a raster as the result, such as the slope as a layer of its own. It needs the building of raster layers apart from uploads.

Reason: where the ground is flat enough is among the first questions of siting, and the answer is in a raster.

<a id="d-262"></a>
**D-262. A recipe can be saved as a file and opened in another Karta. Extends [D-253](#d-253).**

- **What is in it:** the recipe with names in place of the layers' ids, and for each layer its title, its kind and the fields that the recipe names; also the names and versions of its custom tools ([`recipe_file.schema.json`](../../packages/schemas/recipes/recipe_file.schema.json)). No data. But titles, field names and the values of conditions are in it, and the dialog says so.
- **Who can save one:** whoever manages the made layer and may export every layer it is made from.
- **Opening one** asks for a layer in place of each. What doesn't fit is named, and nothing is guessed. After that it is a recipe like one made by hand: the same check, and the rights of whoever opened it. A file installs no tool.
- **Only the panel reads and writes files,** at most 1 MB. The server never sees one, so there is no route for it.

Reason: a good recipe is useful to others with the same kind of data. A folder of such files is all that a toolbox for a field of work needs.

<a id="d-263"></a>
**D-263. An operator can limit how much a whole installation stores, and read what it uses. Extends [D-196](#d-196).**

- **`KARTA_STORAGE_MAX_BYTES`,** unset by default: no limit, and nothing changes. It is apart from the limit per person (`KARTA_USER_STORAGE_MAX_BYTES`). Where both are set, both hold: a file must fit in the person's room and in the installation's.
- **What counts is what counts for a person ([D-196](#d-196)), of everyone together.** The original files that people sent and that still exist: uploads, files that a schedule fetched, photos and PDFs, pictures on maps' pages, and a zip of photos as it is counted there. Uploads under way count by their announced size. So do the tables of layers made from other layers ([D-253](#d-253)), since they count for a person too. Files that no layer uses and earlier files of replaced data count until they are deleted ([D-258](#d-258)).
- **Admins count, and so do files that count for nobody.** An admin has no limit of their own, but their files are stored like any others. A deleted person's files stay, so the installation still holds them.
- **What it leaves out:** the tables that files are loaded into, tiles, prepared rasters, exports, the smaller versions of photos, and thumbnails. They come on top: roughly 3 to 5 times the files.
  - **Why:** a person can know in advance what they send. What Karta makes from it is known only afterwards and differs by format: a table takes 1 to 2 times its file, a raster about 5 times. A limit that people can't predict refuses uploads for reasons they can't see.
  - So it is a limit on what people put in, not on the disk. Whoever needs a limit on the disk sets this one lower, and watches the figures below.
- **Over the limit, every way to add a file is refused:** an upload from the panel or the API, a photo, a PDF, a zip of photos, a picture on a map's page, the sample data, a schedule's fetch and a layer made from others. An admin is refused like anyone else. The answer is `409 installation_storage_limit`, apart from the person's `storage_limit`, with `limit` and `used` and a message that says what is true: how much the installation has left when something is left, so that a smaller file may still fit, and that it is full only when nothing is. Where a layer is made from others, no file is sent, and the message speaks of the new data. It also says that deleting files makes room. Unlike a person's use, the installation's is said to everyone who is refused: it is one number for all, and names nobody.
  - **The person's limit is asked first.** Where both refuse, the person hears of their own, which they can do something about by themselves. The panel's check before sending asks in the same order, so both name the same limit.
  - **One wording for sizes:** the server and the worker write them as the panel does (`512 B`, `1.5 KB`, in powers of 1024).
  - **A schedule's run fails with that reason,** as for the person's limit, and the download stops as soon as it is too much.
  - **Everything that is there stays,** can be read, and can be deleted. Lowering the setting deletes nothing: nobody can add until enough is deleted.
- **Checked where the person's limit is checked:** when an upload starts, and again when it completes.
  - **One lock for the whole installation,** an advisory lock in PostgreSQL, so that two people who send at the same moment can't both take the last room. It is taken only where the setting is on, after the person's lock, and held for the sum and the commit that follows. So starts and completions of uploads wait for each other for that long. Reading, tiles and everything else never touch it.
  - **What it costs, measured** on a laptop, on a throwaway database with generated rows, as the median of 15 checks. With 200 uploads and 500 photos: 1.5 ms for a start and 0.8 ms for a completion. With 5,000 uploads and 50,000 photos: 10 ms and 3 ms. With 50,000 uploads and 500,000 photos: 27 ms and 19 ms, and 66 ms for a start while 20,000 addresses are still open, which is what 20,000 uploads begun within the last hour and a half leave. The limit per person alone took 14 ms and 30 ms on that largest one.
  - **The sum reads whole tables,** one column of each. It runs only where a file is added, never per request, and never on the tile path (rule 2). Each table is added up by itself, so that PostgreSQL reads the large ones with several workers: that made it three times as quick as one sum over all rows. What is left is the reading itself. An index that holds the sizes would shorten it and cost a migration and a write on every photo; a counter kept beside the tables would be quicker still and could go wrong. The sum can't, and at these sizes it is not worth either.
- **Files that come late** ([D-196](#d-196)): what is used and what may still come to old addresses, of everyone together, may be 3 times the limit at most. Past that, new files are refused for about an hour and a half. So for that time the bucket can hold up to 3 times the limit. A file that was let in can always be completed. The factor is the person's: people who delete and upload again are honest, and a smaller factor would refuse them. Such files are never loaded, so they take room in the bucket and none in the database.
- **Layers made from other layers** get the smaller of what the person and the installation have left as the most they may write. The job says whose limit that was (`max_bytes_of`), so a result that is too large names the installation when that was in the way, with how much the result takes, where the worker measured it, and how much was left. A made layer counts as its table with its indexes ([D-253](#d-253)), which is about 40 KB before it has a row. When less than that is left, the message says that no layer fits now and what helps, without the result's size or a word of making it smaller. The page where such a layer is made says what it counts for. A run takes its room when it ends, so runs for several people at the same time can each take what was left when they began. A person without a limit of their own, such as an admin, can have several runs at once. The limit can be passed that way, by at most what was left for each run beyond the first.
- **The figures, in `/api/metrics`** (behind `KARTA_METRICS_TOKEN`), from replicas with the role `api` or `background`:
  - `karta_storage_counted_bytes{kind}`: what counts, by `uploads`, `attachments`, `map_pictures` and `made_layers`. **Exact:** it is the sum that the limit is judged by.
  - `karta_storage_limit_bytes`: the setting. No sample without one.
  - `karta_database_size_bytes`: `pg_database_size` of the installation's database. **Exact,** with indexes, the tile cache and the tables of loaded data. Any role that may connect may ask for it.
  - `karta_storage_objects_bytes{kind}`: what lies in object storage as the records say, by `uploads`, `builds`, `replaced_builds`, `exports`, `attachments`, `attachment_versions` and `map_pictures`. **An estimate.** The bucket is never listed: listing is slow, and rule 6 keeps Karta to a small set of what a store can do. So a file without a record is not in it, nor the parts of an upload that was not completed, nor late files, nor thumbnails, sprites and fonts, whose sizes are not written down.
  - **Read once a minute for each replica,** and kept between scrapes: two statements that scan the same tables as the check. Measured as above: 1 ms on the small installation, 11 ms on the middle one, and 55 to 85 ms on the largest. The other database figures are still read at each scrape.
- **The same figures in the panel.** An admin's dashboard has a Storage card, in place of the "Storage used" figure that was there, which added up some of the same records in another way: used of the limit with a bar, the kinds, the database, and the estimate for object storage, each with a line on what kind of number it is, and a link to the files that no layer uses. One number is the headline: what counts against the limit. The database and object storage stand below it as smaller lines, and the estimate says why it is another sum: it has what Karta makes too, and leaves out thumbnails, sprites and fonts. From nine tenths of the limit, where the alert in `docs/operations.md` fires, the card says "Nearly full" and the bar takes the warning colour; at the limit it says "The installation is full" in the colour of errors. The words carry it, never the colour alone. It reads `GET /api/storage`, an internal route. Where people add files, everyone sees "The installation uses X of Y" beside their own use, when the limit is set: for uploads, replaced data, photos and PDFs, zips of photos, pictures on maps' pages and layers made from others.
  - **A refusal says who can make room.** Someone who is not an admin is told to ask one, and to delete files of their own when they have any. An admin is told to delete files, and gets the link to those that no layer uses beside the line, from nine tenths.
  - **The check never runs on an old number.** The figures are asked again when a file is chosen, before the check, and when the window gets the focus back. A page left open neither refuses a file that fits by now, nor contradicts the line above it.
  - **A script** learns `limit` and `used` from the refusal's body, and an admin's key reads `GET /api/storage`. A key reads `GET /api/me/storage` since [D-264](#d-264). `GET /api/me/storage` answers `installation` with `used` and `limit` for that, and leaves it out without the setting: a client must read a missing `installation` as no limit for the installation. So an installation without the setting answers exactly as before. Nobody but an admin sees what another person uses.
- **No migration.**

Reason: where several installations share a database server or a disk, one of them can fill it for all, through an admin as well as anyone, and nothing outside could read how much each one holds. The limit per person does not help there: it is one number for each, without the admins, and people can be added.

<a id="d-264"></a>
**D-264. A personal API key can read how much storage is left. Amends [D-172](#d-172), extends [D-263](#d-263).**

- **`GET /api/me/storage` is open to a key that may read,** a write key included. It was closed with the rest of the account.
- **What a key sees is its own person's:** `used`, `unused` and `limit` of the person the key belongs to, as that person sees them signed in, and `installation` with `used` and `limit` where the installation has a limit. Never another person's figures: the route takes no person, and the installation's use is one number for all, which every person there sees already.
- **Nothing else of the account opens.** The name, the password, keys, and every change stay closed to keys, as D-172 says. The route only reads, and gives numbers.
- **The other gates hold.** A key whose person must still choose their own password ([D-259](#d-259)) is refused here as everywhere. A key of a disabled person, or a revoked or expired one, gets `401 invalid_api_key`.
- **In the API:** the answer `403 key_not_allowed` is gone from this operation, and a key gets `200` in its place. That is the one named break of this change; a script that relied on the refusal had no use for it.
- **Not in the MCP server.** Its upload tool passes the refusal on, with its message, `limit` and `used`. A tool of its own for the room left can follow when an agent needs it.

Reason: a script that uploads should be able to learn the room left before it sends, for the person's limit and the installation's. Until now it could learn it only by provoking a refusal, which costs a request that fails and, for a large file, the time to prepare it.

<a id="d-265"></a>
**D-265. A CSV export carries no formulas. Extends [D-097](#d-097).**

- **The hole:** a spreadsheet runs a cell that starts like a formula, also from a CSV. Any signed-in user may export a public layer ([D-099](#d-099)), so a value such as `=HYPERLINK(…)` in someone's layer reached the spreadsheet of a person who trusts Karta. An early tester found it. Nothing ran on the server, and nothing by looking at a map.
- **The rule:** in a CSV, text that starts with `=`, `+`, `-` or `@`, also behind spaces, or with a control character such as a tab, gets an apostrophe in front. Column names too, because whoever uploads a file chooses them.
- **What stays:** numbers, also those that are kept as text, such as `-12.50`, and a lone `-`. A phone number such as `+62 812` gets the apostrophe: it can't be told from a formula safely.
- **Only in a CSV,** which the panel offers for spreadsheets. The other formats keep the text as it is, and GIS programs don't run it. A CSV that is loaded into Karta again keeps the apostrophes.
- **Always, without a setting.** The person at risk is the one who opens the file, and they can't know what is in it.
- **In the statement that reads the table,** so that a million rows need no second pass.
- **Not covered:** a spreadsheet that splits the file at semicolons, as some languages of Excel do, can cut `a;=1+1` into two cells. Guarding that would mean changing text in the middle of values.

Reason: people open a CSV without a second thought, and changing a few values visibly is better than running a stranger's formula.

<a id="d-266"></a>
**D-266. The worker and a custom tool speak OGC API - Processes 1.0. Changes the protocol of [D-260](#d-260). Experimental.**

- **Instead of requests of our own.** A tool offers one process. The worker asks for a job, asks for its status, takes the results and deletes it. Karta needs no words for that any more which nobody else knows.
- **The manifest stays,** and with it the panel, the API, the database and the recipes. It travels as a process description: `tools/karta_tool.py` writes it, and `tool_process.py` in the worker reads the manifest out of it. What the standard has no word for, such as the fields of the result, stands in `additionalParameters`, which the standard has for this, under names that begin with `karta-`. A tool in Python needs the new `karta_tool.py` and no change of its own. The hash of its manifest stays too, as that of `available-land` does, unless the manifest says something twice or in an order of its own.
- **One new rule for a manifest:** a parameter can't have the name of an input, because both are inputs in the standard.
- **Files go by link.** The standard has no upload. For each run the worker listens at a free port, on the address that it calls the tool from. Each file has a random address of 256 bits, and can be fetched three times. The listener takes four connections at once, cuts one that is silent for 10 seconds, and is gone when the run ends.
- **A tool fetches only from the one who asks:** the address in a link must be the one the request came from. So a tool can't be sent elsewhere.
- **What a tool can reach grows by that one port,** and nothing else of the worker. Another tool has no route to it. What a tool says is trusted as little as before.
- **Results:** a small JSON document with a link to the GeoPackage, and in it what the tool reports. The link must lead to the tool itself.
- **One switch, without support for both.** It is experimental, and says so everywhere. A tool with the old `karta_tool.py` is shown as **Can't be used**, and recipes with it fail with a message that says why. They go on when the tool is updated.

**What it doesn't give:**
- **Any process of any server.** A process must fetch links, take and give the right files, and have Karta's additions. The standard makes it easier to write one with known software, no more.
- **A tool that can't reach the worker,** behind a firewall or an address translation. The upload before needed only the other direction.
- **A proof that it conforms.** `karta_tool.py` answers all that the core of the standard asks for, and was compared with its published schemas. The official test suite was not run.

**Not done, and why:**
- **Its names with our upload.** Then it would not be the standard, and nobody's software would fit.
- **Version 2.0.** It is a draft, and differs in how a request asks for its outputs.
- **A setting for the address in a link.** Nobody needs it yet, and it would open a port to more than the tool's own network.

Reason: a protocol of our own has to be explained, kept and changed by us alone. This one is published, has software in several languages, and is what Karta will speak when other software runs its tools.
<a id="d-267"></a>
**D-267. The panel leads back to the map someone works on. Extends [D-207](#d-207).**

- **Maps in the sidebar** leads to the map that was open last, and to the list when the person is on a page of Maps already. Going to the list ends it: from then on Maps is the list again.
- **For one browser tab, until sign-out,** in the session storage. Two tabs can hold two maps, and the next person at the same browser sees nothing of it. A remembered map that is gone leads to the list.
- **As it was left:** the canvas looks at the same place, and the draft goes on without the question of D-207, when this tab kept it and nobody saved the map since. Otherwise it asks as before. Undo still leads to the saved map.
- **Upload data in "Add layers"** opens the usual upload with `?map=`. The job's page then has "Back to your map", which opens the editor with `?add=` and the new layers. The editor puts those on top that the person can read, as one step to undo, and takes `add` out of the address. Nothing is saved by itself.
- **Maps only.** A map is worked on for a long time and left for a moment. In Layers people look for another one each time, so the list is the better start.

Reason: an early tester lost their map each time they needed new data for it, and had to find it again in the list.

<a id="d-268"></a>
**D-268. Karta has an example of a custom tool and a template, and real tools live elsewhere. Extends [D-260](#d-260). Experimental.**

- **`available-land` moves to [karta-energy](https://github.com/mikoding9/karta-energy),** with releases of its own. It keeps its name, inputs and settings, so recipes with it go on working. Before the copy here was removed, the demo ran the published image of karta-energy, and the public map of France had the same numbers in all 96 departments.
- **Karta keeps `tools/nearest-place`:** small, with two layers, a setting that picks a field, and sample data. It is made to be copied, and nobody publishes an image of it.
- **`deploy/compose.tool-example.yaml` is a template,** not a tool's file. The word `example` in it becomes the tool's name.
- **A release has two images again.** The tool's image of 0.15 stays where it is, and gets no fixes.
- **The guide has a part for people who build with an AI agent:** what to give it, what it must show, and what stays with the person. Custom tools are for those who run their own Karta.
- **One container for each publisher,** later: when karta-energy has a second tool, both share an image and a container. `karta_tool.py` must learn to offer several. It isn't built yet, because nobody needs it yet.

Reason: a tool for energy planning has other people, other releases and other tests than a CMS. An example has to be short enough to read whole, and that one was not.

<a id="d-269"></a>
**D-269. Webhooks and Tools share one page, Integrations. Changes the sidebar of [D-177](#d-177) and [D-260](#d-260).**

- **One sidebar item with two tabs,** as People has for users and teams. Both connect Karta with something outside it, only admins see them, and most open them rarely. Many servers have no tools at all.
- **Two tabs, not one list:** webhooks are added and changed in the panel, tools are installed on the server and only shown.
- **The addresses stay,** `/settings/webhooks` and `/settings/tools`, so links in notifications, the audit log and bookmarks go on working. The command palette finds both by their names.

Reason: the owner asked for it, and the sidebar is shorter by an item that is empty for most.

<a id="d-270"></a>
**D-270. Upgrades start from 0.13.0, and the panel expects a server of its own version. Custom tools are no longer called experimental in the panel. Changes [D-194](#d-194), [D-254](#d-254) and [D-260](#d-260).**

- **0.13.0 is the oldest version that can be upgraded** to the versions after 0.16.0. An older one goes to 0.16.0 first. The upgrade test begins with a database of 0.13.0.
- **Gone with it:** the start's rename of single sign-on accounts from before 0.6.0, and the refusal of the old setting names `KARTA_OIDC_*`.
- **The panel no longer allows for answers of an older server.** The two come in one image. What the server always sends is no longer optional in the panel's types.
- **The app image leaves out the snapshots of the migrations,** 7.5 MB that only drizzle-kit reads. **The migrations themselves stay as they are:** one file for all of them would save next to nothing, and every database that exists would need a repair by hand.
- **Custom tools lose the mark "Experimental" in the panel and in the guides.** They work, and the mark only made people doubt them. The pages for operators and authors of tools say that the protocol can still change before 1.0.
- **The API of recipes and tools stays `experimental`** (D-254) until 1.0: that mark is about the promise not to change it.

Reason: Karta had no users before the launch, so nothing needs these paths. Every one of them is code to read and to test. From the launch on, others upgrade, so the upgrade test stays.

<a id="d-271"></a>
**D-271. A preset for one machine with a provider's S3, and the bucket stays out of the public storage URL.**

Found by installing 0.17.0 on a small AWS server with S3, with the public guide.

- **`deploy/compose.external-s3.yaml`** is `deploy/compose.yaml` without RustFS: PostgreSQL, Hatchet Lite, karta-app, the worker and Caddy, with the same start-up order. Before, no combination of presets gave this, and Hatchet Lite started without its database.
- **`KARTA_PUBLIC_STORAGE_URL` has no bucket in it.** karta-app and the worker sign path-style addresses (`host/bucket/key`), so for AWS it is `https://s3.<region>.amazonaws.com`. `.env.example` and the deployment document named `https://<bucket>.s3.<region>.amazonaws.com`, with which AWS refused every upload. karta-app now refuses to start with such an address, and says what to write.
- **Not chosen: signing addresses with the bucket in the host.** It needs a second way to build every address, for no gain: path-style works with every store that Karta was tried with.
- **The policies in `deploy/storage/`** work on AWS as they are, as managed policies. As an inline policy, karta-app's nearly fills the limit of 2,048 characters.

Reason: a small server with S3 is the first thing that people on AWS will try.

<a id="d-272"></a>
**D-272. `sslmode=require` means the same in karta-app as elsewhere, and Hatchet's connections can be limited.**

Found by running 0.17.0 against Amazon RDS (`db.t4g.micro`, PostgreSQL 18).

- **karta-app reads `sslmode=require` as PostgreSQL's own tools and the worker do:** encrypted, without a check of who signed the certificate. node-postgres takes it for `verify-full`. RDS signs its certificates with an authority of its own, so karta-app didn't start with the address that the guides name, while the worker and `db-setup.sh` connected.
- **`verify-full` still checks the certificate,** and is what to use where a public authority signed it. An installation that relied on `require` for that check has to change the word.
- **`HATCHET_DB_MAX_CONNECTIONS`** (50, Hatchet's own default). A `db.t4g.micro` allows some 80 connections, Hatchet Lite took 65 of them, and the server took many seconds to answer. With 15, which counts for each of Hatchet's pools, it opened some 44 and karta-app started. That size stays too small for both: the smoke test took five times as long as with PostgreSQL on the same machine, one tile answered 503, and Hatchet logged timeouts. The guides say so.
- **Not chosen: Amazon's authorities in the image.** They would be one provider's, and would need updates.

Reason: PostgreSQL from AWS is a common choice, and the guides said that it works.
*Partly superseded by [D-279](#d-279): `HATCHET_DB_MAX_CONNECTIONS` is gone. What it says of `sslmode` stays.*

<a id="d-273"></a>
**D-273. A database that is slow for a moment does not fail a job that is at work.**

Found on a rented server with 1 GB that swapped heavily: a raster build failed because one look at its job's row reached the statement timeout of 30 seconds.

- **The looks at the job's row while the work goes on may fail:** the check for a cancel, and the progress. On a timeout, a lost connection or too many connections, the worker logs one line, goes on, and asks again 5 seconds later. Progress that could not be written is written then.
- **For 10 minutes at most.** If the database still doesn't answer, the job fails as before. That is shorter than the 15 minutes after which karta-app asks whether an unchanged job is lost (D-155).
- **Each look gives up after 10 seconds,** to connect and for the statement, because the work waits for it. `KARTA_DB_STATEMENT_TIMEOUT` counts for everything else.
- **The start and the end of a job stay strict.** They are not tried again. The end is still one transaction that names the attempt (D-246), so a job that was cancelled, or that a later attempt took over, in those minutes changes nothing in the catalog: its work is thrown away.
- **Errors that don't pass fail at once,** such as a missing right or table. A wrong password looks like a lost connection, so it takes the 10 minutes.
- **Not chosen: going on without a limit.** A job would work for hours for a result that nobody can record.

Reason: the work itself was fine, and minutes of it were lost for a question that could wait.

<a id="d-274"></a>
**D-274. The webhook sender is woken, and no longer asks every three seconds. Extends [D-177](#d-177).**

- **Triggers in the database notify** (migration 0073), on the channel `karta_webhooks`, without content: when a message is written, when one is sent again or due earlier, and when a webhook is turned on or off. A notification goes out with the commit, so the message is there when the sender looks.
- **No new connection.** Each replica with the role `background` hears the channel on the connection that it has for job events.
- **The sender sleeps until the next message is due.** One query on an index finds that time. It is a retry, a data change that waits its minute, or the end of a lease that another replica may have left behind. Only when something is due do the queries for sending follow.
- **A minute is the longest sleep,** for a notification that was lost all the same. It also keeps every sleep far below the longest time of a timer in Node.
- **After a break of the connection it looks at once.** While the connection is down it looks every three seconds, as before. A sleep that began before the break ends first.
- **Every three seconds also while a due message can't be taken,** because a change holds it or no place is free.
- **Measured without traffic,** over three minutes on one replica: 180 queries before without a webhook and 177 with one, now 4 in both cases. The first of the 4 is the one at the start.

**Not done, and why:**
- **Notifications sent by the code.** Messages are written by triggers, also for changes of the worker, and sent again by replicas that don't send. In one trigger on the table no writer can be forgotten.
- **The message in the notification.** Several replicas hear it and only one may send it, so each has to claim it in the table anyway.

Reason: an installation without any webhook asked the database 86,400 times a day whether there was something to send.

<a id="d-275"></a>
**D-275. Hatchet Lite looks at its database less often while nothing runs. Extends [D-240](#d-240).**

Measured with Hatchet Lite 0.126.8 and workers with limits like ours, two or three stacks beside each other, nine times for two minutes. The source of 0.126.10 has the same intervals.

- **Three settings in the Compose block:** each concurrency limit looks for work every 5 to 30 seconds (Hatchet's own: 0.5 to 5), and the statuses in Hatchet's monitoring tables are gathered every 10 seconds (2).
- **What it saves at rest:** PostgreSQL's processor time falls by 28 to 34%, from some 6.8% of one core to 4.7%, and Hatchet's own by 7 to 21%, from some 4.0% to 3.4%. Transactions fall from about 56 to 49 a second. Memory and the writes to the disk stay as they were.
- **Jobs start about as quickly.** Differences were within 10 milliseconds and went both ways. A job behind a limit starts some 0.7 seconds after its place is free, with both. A new job, and a place that gets free behind a limit, wake Hatchet with a notification. These looks are for a notification that got lost: such a job can wait up to 30 seconds, not 5. Hatchet's loop for its queues waits up to 30 seconds already.
- **Tried with both, with the same result:** retries, cancelling a running and a waiting job, a schedule for every minute, a worker killed during a job, and Hatchet restarted and killed with jobs waiting. With PostgreSQL restarted, no job was lost in five tries each; in one of them the last job started 9 seconds later than with Hatchet's own settings.
- **Not an operator's setting.** Hatchet copies its settings into its config volume, so a line that is deleted from the block changes nothing. To go back, the block has to name Hatchet's default.
- **The rest can't be set:** each second, some 12 transactions sum up Hatchet's statistics, 7 read its message queue, and some 8 statements look for timeouts, retries and lost workers. Their intervals are fixed in Hatchet's code.
- **Not chosen: NATS for Hatchet's notifications.** It takes away 3 of those 7, saved nothing that we could measure, and is one more service.
- **Not chosen: looks every 2 to 10 seconds.** They saved 21 to 31% of PostgreSQL's time. Only a lost notification would be noticed sooner.

Reason: a small server pays for this all day, also when there is no job.
*Superseded by [D-279](#d-279): there is no Hatchet.*

<a id="d-276"></a>
**D-276. While job events reach the panel, it doesn't ask on a short timer, and it takes a job's progress from the events. Changes [D-145](#d-145).**

- **Progress makes no request.** An event already says how far a job is, so the panel puts that into the list or page it shows. It asks again only when a job is new, changes its status or begins again. The progress is kept beside the cached answer, not written into it: a write there would throw away an answer that is on its way.
- **The timers become a safety net of 5 minutes.** It stays at 30 seconds for uploads, fonts and photo imports: their own state can change just after their job, or without one.
- **The bell** asks for its jobs when one ends. Failed schedules, webhooks and the background work are asked for every 5 minutes, when the bell is opened, and when a tab is looked at again, unless the last answer is less than a minute old. A background process that died can't announce it, so a timer is right there. Once it is known to stand still, the panel asks every minute, to show when it is back.
- **Without the events everything polls as before.** The server therefore says whether it hears of job changes itself: `event: live` in `GET /api/events`, at the start, at each change, and again when a slow browser has lost some. An open stream alone didn't say that, and a short timer hid it. A stream that is silent for a minute, without even a ping, is opened again.
- **When the stream comes back, the panel still asks for what it shows.** Nothing is replayed.
- **Measured** in a test with a stand-in for the stream: an admin's idle tab went from 240 requests an hour to 45. Ten minutes of a job with an event every 2 seconds went from 339 requests to 11, on the jobs list and on the job's page.
- **Not chosen: events for webhooks and failed schedules.** They would need their own check of who may see them, for news that can wait 5 minutes. Timers stay where no job event tells the end: webhook deliveries that are about to be sent, a schedule's download, sample data that loads, and photos of a feature.

Reason: each open tab asked four times a minute while nothing happened, and a running job was asked for at each step, although the events had said it all.

<a id="d-277"></a>
**D-277. The panel's types of API answers come from the OpenAPI document. Extends [D-109](#d-109).**

- **Generated: the named schemas of `openapi/admin.json`,** into `apps/karta-app/web/src/generated/api.ts`. `pnpm codegen` and `pnpm openapi` write the file, and CI fails when it differs. When an answer changes on the server, the panel no longer compiles until it agrees.
- **`api/types.ts` stays the place the panel imports from.** It gives the generated types the panel's names, and says some fields more exactly where the document leaves them open: a style's `spec`, a job's `result`, row rules, a raster's settings. `Narrowed` refuses a field that the document doesn't have.
- **By hand, as before:** what the panel sends, and answers without a name in the document. To have one of those checked too, give it a name on the server with `named`.
- **The generator is `json-schema-to-typescript`,** which makes the job types already. A short script rewrites the few words that OpenAPI 3.1 says differently. **Not chosen: `openapi-typescript`,** a second generator with its own dependencies for the same work.
- **Not chosen: types for the whole document.** An earlier trial gave some 28,400 lines, against 3,600 for the named schemas.
- **Fields that the server always sends are no longer optional in the panel,** and the code for their absence is gone. [D-270](#d-270) said so, but 13 fields of a layer and 5 of a map were left.

Reason: some 600 lines repeated by hand what the server says of itself, and nothing noticed when the two differed.

<a id="d-278"></a>
**D-278. The server tells the bell when to ask again for what no job tells. Changes [D-276](#d-276).**

- **A third event on the stream: `event: notice`,** with the name of a list: `schedules`, `webhooks` or `background`. The panel then asks for that list as usual.
- **It says nothing of what changed,** so the stream needs no check of its own for each message: the list's route checks who may see what, as before. Admins hear all three, other people who manage layers hear `schedules`, and nobody else hears any. D-276 left these events out because of such a check.
- **Triggers tell of schedules and webhooks** (migration 0074, channel `karta_notices`): when a run failed or its failure no longer counts, and when a webhook was turned off after failing, is on again or is gone. They are heard on the connection of the job events.
- **Background work that died can't announce it.** Each replica with the role `api` therefore looks once a minute, for all its open panels together, and only while an admin has one open. It tells them when the work stops and when it is back.
- **The timer of 5 minutes stays as a safety net,** and a minute without the stream. Two others are gone: asking for schedules 2 seconds after each job, and every minute while the work stands still.

Reason: these notices could come up to 5 minutes late, and a tab asked for them 36 times an hour all the same.

<a id="d-279"></a>
**D-279. Workhorse replaces Hatchet: the job queue is in Karta's own PostgreSQL. Supersedes [D-007](#d-007), [D-256](#d-256) and [D-275](#d-275), and changes what [D-061](#d-061), [D-155](#d-155), [D-185](#d-185) and others say of Hatchet.**

[Workhorse](https://github.com/stablemates/workhorse) (Apache-2.0) is a library with the same queue for TypeScript and Python. Its tables and functions are in the schema `workhorse` of the `karta` database. There is no service of its own, no second database, no token and no dashboard.

- **Hard dependencies are two now:** PostgreSQL with PostGIS, and an S3-compatible store. There is no second mode with Hatchet, and still no orchestrator abstraction.
- **A job and its run are added in one transaction.** So is a cancel, and the build that follows a replace (D-118). A job that was recorded but never queued can't happen any more. `jobs` stays the record that people see (rule 8), and `jobs.run_id` names the run.
- **How each task runs is written once,** in `packages/schemas/jobs/tasks.json`: its queue, key, limits, attempts and times. karta-app and the worker both read it. The queues are `heavy` (map tiles, images, layers made from others), `loads`, `light` and, for karta-app's own downloads, `downloads`.
- **Limits:** a worker does two heavy jobs at once, without a setting for slots ([D-210](#d-210), [D-239](#d-239)). One build for each layer, a fair share for each person ([D-223](#d-223)) and the limit for exports are kept by the queue, over all workers. Loads and heavy jobs of several people take turns.
- **How long a job may wait is checked by Karta** ([D-215](#d-215)), 24 or 72 hours as before. The check for lost jobs also finds every job whose run the queue doesn't have, whatever its age.
- **A worker that died** loses its jobs to another after about a minute, not half a minute. That costs an attempt. A planned stop gives them back without one. Only the latest attempt writes to a job, as before ([D-246](#d-246)).
- **A restart of PostgreSQL stops the queue too.** A job at work waits for it, 10 minutes at most. One that the restart broke, such as a load in the middle of its table, begins again. The processes connect again by themselves. In tests with small workers in both languages, PostgreSQL was away for 3 seconds, 30 seconds and 5 minutes, was killed, and was frozen for 25 seconds. Every job was done once.
- **A finished error isn't tried again.** When a task has recorded why it failed, its run ends, with an argument (`-1`) of Workhorse's SQL function that is not in its public interface. We [asked for a public way](https://github.com/stablemates/workhorse/issues/1587).
- **The clean-up's schedule** is set by the worker from `KARTA_CLEANUP_CRON`. `off` also cancels what waits or runs ([D-112](#d-112)).
- **Instances that share a PostgreSQL server** have a queue each, in their own database ([D-209](#d-209)). Tenants and tokens are gone.
- **A backup leaves the schema out,** and a restore makes it new, as with Hatchet before ([D-130](#d-130)).
- **No upgrade of jobs.** What was unfinished in Hatchet is marked failed and can be retried. 0.19.0 is a breaking release for operators.
- **The version is pinned, and is the same in both languages.** Dependabot leaves it alone: each new one is read and tried first, as `scripts/README.md` says.

**Measured at rest,** with bare test workers and limits like ours, on one computer, in two separate tests. Compare the size, not the digits.

| | Hatchet Lite, set as in [D-275](#d-275) | Workhorse |
|---|---|---|
| Transactions a second in PostgreSQL | 47 to 50 | about 1 |
| PostgreSQL's processor time, of one core | 4.4 to 5.1% | 0.35 to 0.39% |
| The queue's own process | 3.2 to 4.0% of a core, 66 to 95 MB | none |
| Connections to PostgreSQL | 25 to 62 | 7 |
| A job starts after | 16 ms | 41 to 53 ms |
| A job behind a limit starts, once its place is free | about 0.7 s | 33 to 36 ms |

**What it costs:**

- **Workhorse is young:** its first release was in September 2026, and most of it is the work of one person. It is a lot of SQL in our database: 67 tables and 352 functions. One module in each language knows it, so another queue could take its place.
- **No dashboard.** The panel shows the jobs, and `docs/operations.md` has the queries for the rest.
- **The queue shares PostgreSQL with the maps,** and can't be moved to another server alone.

**Not chosen:**

- **A queue of our own on `jobs`:** the least to run, and one record instead of two. But limits over all workers, leases and the takeover from a dead worker would be ours to write and to prove. Workhorse has them.
- **DBOS:** 10.5 to 25 transactions a second at rest in our tests, no two limits on one job, and the takeover from a dead worker is part of its paid service.
- **Procrastinate:** Python only, so karta-app's worker would be ours to write, and it has no limit of several jobs for one key.
- **Keeping both:** two queues to test at every release, and nearly all the code for Hatchet would stay.

Reason: Hatchet does far more than Karta needs, and a small server paid for it all day: a container, a database and some 50 transactions a second while nothing happened. It was also the part that made an installation hardest, with a token to create before the first start.

<a id="d-280"></a>
**D-280. The job queue belongs to the migration role, and two of its functions run with that role's rights. Refines [D-047](#d-047) and [D-050](#d-050).**

- **`karta-app` installs the queue's schema at start,** as `karta_owner`, after its own migrations and under the same lock. Rights and limits are set again at every such start, so one that was interrupted is made good by the next.
- **No worker owns anything.** `karta_app` and `karta_worker` may read and write the rows of the schema `workhorse`, and can't change its structure.
- **Two functions are `SECURITY DEFINER`:** `create_history_day_v1` and `retire_history_partitions_v1`. Workhorse keeps its history in a table for each day, which its workers make and drop. The two functions do only that. They have a fixed search path, and only the two roles may call them.
- **The roles are trusted alike here.** Either could change a row of the queue, and so start or stop a job. Both could do that to `jobs` already.
- **`karta_owner` needs the right `TEMPORARY` on the database,** because installing the queue and the first of those functions use a temporary table ([reported](https://github.com/stablemates/workhorse/issues/1586)). PostgreSQL gives it to everyone, and our `setup.sql` takes it away. A new database gets it back for this role alone. In an older one the database's owner grants it once. Karta looks before it changes anything, and its message has the command.
- **With one address for everything** ([D-050](#d-050)) its role owns the queue too, and nothing has to be granted.
- **Not chosen: making `karta_worker` the owner of the schema.** It would bring the right to change the structure of what both processes rely on, for two functions.

Reason: rule 14 says that Karta needs no superuser and that only migrations change the structure of its own tables. The queue shouldn't be the exception.

<a id="d-281"></a>
**D-281. A person can choose the coordinate system of any vector file, also after a load failed for want of it. Refines [D-119](#d-119).**

- **The choice says how to read the coordinates.** It converts nothing, and it goes before the system the file names. Without a choice the file's own holds, as before. KML is always WGS84, so it has none.
- **Karta never guesses.** The same numbers fit many systems, each in another part of the world, and a wrong guess looks right until someone compares it with another map.
- **A file whose system can't be known fails with a question.** That is a Shapefile without `.prj`, a GeoPackage without a system, and GeoJSON or CSV whose coordinates can't be longitude and latitude. The failed job's `result` is `{"problem": "coordinate_system"}`, and a retry takes the answer as `sourceSrid`. The file is in storage already, so nobody sends it twice.
- **GeoJSON in metres fails now.** Until 0.19.1 it was read as longitude and latitude and lay far off the map, without a word.
- **The list comes from `spatial_ref_sys`,** searched by name or number (`GET /api/coordinate-systems`, for the panel). The code has no list of its own.

**Not chosen:**

- **GDAL in the browser, to look at the file before it is sent:** many megabytes for a page that should be light, a second version of GDAL that may judge otherwise, and the server has to check every file anyway.
- **Asking for the system of every file:** most files name theirs, so most people would answer a question that Karta can answer itself.

Reason: uploading a file is the first thing a new user does. Until now a missing `.prj` meant repairing the file in another program.

<a id="d-282"></a>
**D-282. New layers from a GeoPackage start with the QGIS styles saved in it. First step towards opening QGIS projects. Refines [D-023](#d-023) and [D-049](#d-049).**

- **Where the style comes from:** QGIS keeps styles in the table `layer_styles` of a GeoPackage. The worker reads the default style of each layer, or the newest, and hands the result to `karta.register_layer` in place of the starting style. No migration, no setting, no new step for the person.
- **What is written is a style of the form:** the editor's model with exactly the layers that the form writes for it. So it can be changed like any other. The cases in `packages/schemas/rules/fixtures/qgis_styles.json` are tested on both sides, in Python and in the panel's own code.
- **Covered:** one symbol, categories and classes on a field; plain fills, lines and markers, with outlines, widths, dashes, opacity and visible scales. Categories that differ in more than the colour become a drawing each, up to eight.
- **Never a silent difference.** The job's `result.styles` names each layer, whether its style was copied, and what was left out, as codes from a closed list. The job's page says it in words. A person sees only the layers they may read.
- **A style never stops a load.** Any fault gives the layer the starting style. Replacing data doesn't touch styles.
- **The file isn't trusted.** Only that table is read, with limits on its size. XML with entities is refused. Expressions are never evaluated, and paths and addresses in it are never opened.

**Not chosen:**

- **The SLD that QGIS saves beside its own format:** it has lost more by then, such as dashes in millimetres and hidden categories.
- **The whole project (`.qgz`) at once:** order, groups and names of a map come later, on the same translator. So do a style file for one layer, labels and simple rules.
- **Reading styles in the browser:** the worker has the file already, and uploads through the API should get the same.

Reason: many people who have spatial data have styled it in QGIS already, and had to do that work a second time.
