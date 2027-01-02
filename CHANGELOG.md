# Changelog

Notable changes to kartaCMS. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0 the API is not stable: a minor version may change it, and its entry says how.

Decision numbers (D-NNN) refer to the [decision log](docs/decisions/decision-log.md). What is missing or limited is listed in [`docs/status.md`](docs/status.md).

## [Unreleased]

## [0.19.3] - 2027-01-03

Layers styled in QGIS keep their look. Upgrading from 0.19.0 or later is `KARTA_VERSION=0.19.3`, `docker compose pull` and `docker compose up -d`: no migration, no new setting. From an older version, follow the notes of 0.19.0 below.

### Added

- **A GeoPackage from QGIS brings its styles.** Save layers with their styles in one GeoPackage (in QGIS: *Package layers*) and upload it. Each new layer starts with its QGIS style as far as Karta can draw it: one colour, categories and classes, for areas, lines and points, with outlines, widths, dashes, opacity, visible scales and the names in the legend. They are normal styles, which you can change in the form (D-282).
- **The job's page says what was not copied,** layer by layer. Not copied yet are labels, rule-based styles, patterns and pictures, marker shapes other than a circle, and colours from an expression. Sizes in map units become fixed sizes.
- **Nothing changes for other files,** or when you replace a layer's data. A style that can't be read never stops a load: the layer gets Karta's own style, as before.

### Fixed

- **Names with accents or other scripts could come out damaged** when a file's description was long: one letter was sometimes split while the worker read GDAL's answer.

## [0.19.2] - 2027-01-02

Loading files: you can say which coordinate system a file uses, and one more kind of GeoJSON loads. Upgrading from 0.19.0 or 0.19.1 is `KARTA_VERSION=0.19.2`, `docker compose pull` and `docker compose up -d`: no migration, no new setting. From an older version, follow the notes of 0.19.0 below.

### Added

- **Choose the coordinate system of any vector file,** by name or EPSG number, when you upload it or replace a layer's data. Until now only a CSV had this choice. It says how to read the coordinates and converts nothing. Leave it alone when the file names its system (D-281).
- **A file that doesn't say which system it uses can be loaded after all.** That was the end for a Shapefile without `.prj`, for some GeoPackages, and for a file with a system that PostGIS doesn't know. Now the failed job asks for the system and loads the same file again, without a second upload.
- **API:** `POST /api/uploads/{id}/complete` takes `sourceSrid` for every vector file but KML, and `POST /api/jobs/{id}/retry` takes it too. A job that failed for want of the system has `result.problem` `coordinate_system`.

### Changed

- **GeoJSON whose coordinates can't be longitude and latitude fails, and asks for the system.** Until now it loaded, far away from where it belongs.

### Fixed

- **A GeoJSON file loads when one field has numbers in some features and text in others,** such as `110000` and `"100000_JD"`. It failed with "COPY statement failed". Such a field now becomes text. Files that loaded before load as they did.

## [0.19.1] - 2027-01-02

A fix for the worker. Upgrading from 0.19.0 is `KARTA_VERSION=0.19.1`, `docker compose pull` and `docker compose up -d`: no migration, no new setting. From an older version, follow the notes of 0.19.0 below.

### Fixed

- **The worker always hears that it should stop.** Sometimes the system gives the stop signal to another thread than the main one, which then slept on. Docker killed the worker after 10 seconds, so its running jobs were not handed back at once, and each lost one of its attempts.

### Changed

- The memory figures in [`docs/benchmarks.md`](docs/benchmarks.md) and on the website are measured with 0.19.0.
- `scripts/prod-smoke.sh` says at the start when `jq` or `docs/automation.md` is missing.

## [0.19.0] - 2027-01-02

**0.19.0 is a breaking release for whoever runs Karta.** Hatchet is gone. The job queue is now in Karta's own PostgreSQL, with [Workhorse](https://github.com/stablemates/workhorse), an open-source library (Apache-2.0). Karta needs two services instead of three: PostgreSQL with PostGIS, and an S3-compatible store.

### Upgrading from 0.18.0

Also from 0.13.0 or later. `docker compose up -d` alone is not enough this time. Each step is explained in [From Hatchet to the queue in PostgreSQL](docs/operations.md#from-hatchet-to-the-queue-in-postgresql).

1. **Wait until no job is queued or running.** Those that are not finished are marked as failed after the upgrade, and can be retried.
2. **Back up** with the version you have: `scripts/backup.sh`. There is no other way back.
3. **Stop everything:** `docker compose stop karta-app karta-worker`, and `karta-background` where you have one, on every machine.
4. **Give one right** in the database. With the bundled PostgreSQL:

   ```sh
   docker compose exec postgres psql -U postgres -d karta -c 'GRANT TEMPORARY ON DATABASE karta TO karta_owner'
   ```

   With another PostgreSQL, run `scripts/db-setup.sh` again after step 5: only the new version's script gives the right. Without it, `karta-app` doesn't start, changes nothing, and says in its log what to run.
5. **Take the new files,** set `KARTA_VERSION`, and take `deploy/compose.hatchet.yaml` out of `COMPOSE_FILE` if it is there. Then delete the old files, which unpacking leaves: `rm -rf deploy/hatchet deploy/compose.hatchet.yaml deploy/compose/compose.hatchet.yaml`.
6. **Start:** `docker compose pull`, then `docker compose up -d --remove-orphans`, which also removes Hatchet's container.

- **If `KARTA_WORKER_DATABASE_URL` or `KARTA_LISTEN_DATABASE_URL` goes through a pooler in transaction mode,** change it to an address that reaches PostgreSQL directly. Jobs start late otherwise.
- **Scripts that read `GET /api/health`:** `hatchetToken` is gone from the answer.
- There is no new setting. Migration 0075 renames a column and removes one.

### Changed

- **A new installation starts with fewer steps.** There is no token to make: fill in `.env`, then `docker compose up -d`. One machine runs five containers, not six.
- **Karta asks much less of PostgreSQL while nothing happens.** An installation on one machine went from 52 transactions a second with 0.18.0 to 2.6, from 5% of one processor core in PostgreSQL to 1%, and from about 40 connections to 11. All its containers together took 731 MiB of memory before and 300 MiB after. That is one run of three minutes each, on a laptop, and the new one had just been restarted, which flatters its memory.
- **A job and its record are written together.** A job can no longer be recorded without being queued. A job that was cancelled and retried at once no longer hangs.
- **A job behind a limit starts sooner** once its place is free: after some 35 milliseconds instead of 0.7 seconds. Any other job starts a little later than before, after 41 to 53 milliseconds instead of 16.
- **Loads and builds of several people take turns,** so that one person's long list doesn't hold up everyone else.
- **Jobs survive a restart of PostgreSQL.** One that is at work waits for it, or begins again. A planned restart of the worker costs a job no attempt.
- **A worker that dies** is noticed after about a minute, not half a minute. Its jobs then go to another.
- Several instances on one PostgreSQL server have a job queue each, without a tenant or a token.
- **A backup leaves the job queue out,** as before. After a restore, jobs that were not finished are marked as failed about a minute after the start.

### Removed

- **Hatchet:** its container, its database and its dashboard. What people need to know of a job is on the Jobs page. For the queue itself there are [queries](docs/operations.md#look-into-the-job-queue).
- `deploy/compose.hatchet.yaml` and `deploy/hatchet/create-token.sh`.
- **`KARTA_WORKER_SLOTS`:** each kind of job now has its own number of places in a worker, two for those that build tiles or images.
- **Settings:** `HATCHET_CLIENT_TOKEN`, `HATCHET_CLIENT_HOST_PORT`, `HATCHET_CLIENT_TLS_STRATEGY`, `HATCHET_CLIENT_SERVER_URL`, `HATCHET_ADMIN_EMAIL`, `HATCHET_ADMIN_PASSWORD`, `HATCHET_ALLOW_SIGNUP`, `HATCHET_DB_PASSWORD`, `HATCHET_DATABASE_URL`, `HATCHET_DB_MAX_CONNECTIONS`, `KARTA_HATCHET_PORT` and `KARTA_HATCHET_GRPC_PORT`. Lines that are still in `.env` do no harm.

Decisions: D-279, D-280.

## [0.18.0] - 2027-01-02

Karta works on AWS, and asks much less of a server while nothing happens.

### Upgrading from 0.17.0

- **Take the new files in `deploy/`.** The bundled Hatchet Lite gets new settings there.
- Two small migrations (0073, 0074) run by themselves at the start of `karta-app`. They add triggers and change no data.
- **If a database address has `?sslmode=require`,** `karta-app` now encrypts without checking the server's certificate, as PostgreSQL's own tools do. Write `sslmode=verify-full` if you want the check (D-272).
- There is no new setting that you need.

### Added

- **A preset for one machine with the storage of a provider, such as AWS S3** (D-271): `deploy/compose.external-s3.yaml`.
- `HATCHET_DB_MAX_CONNECTIONS`: the most connections of each pool of the bundled Hatchet Lite, for a small managed PostgreSQL (D-272).

### Changed

- **An open panel asks the server much less** (D-276). An admin's tab in which nothing happens sends some 45 requests an hour instead of 240. A watched job moves its progress bar without a request for each step. The bell hears of a failed schedule or a webhook that was turned off within a second or so, not within a minute (D-278). Migration 0074 adds the triggers for it.
- **Webhooks no longer keep the database busy when there is nothing to send** (D-274). The sender is woken when a message is written, and otherwise asks once a minute instead of every three seconds. A message usually leaves sooner than before. Migration 0073 adds the triggers for it.
- **Moving through a heavy live layer costs the database less.** A live tile that its visitor no longer waits for is stopped in PostgreSQL, instead of being drawn to the end. In a test with one visitor who moves on five times, PostgreSQL worked about a third less, and the view at the end was there in 1.3 seconds instead of 2.6 (D-250).
- **The bundled Hatchet Lite costs less while nothing runs** (D-275). PostgreSQL uses about 30% less processor time for it, and jobs start about as quickly as before. Take the new `deploy/compose/compose.hatchet.yaml`.
- The memory figures now include rented servers: 2 GB with swap is enough for everything with the files on S3, and 1 GB is not. See [`docs/benchmarks.md`](docs/benchmarks.md).
- **`?sslmode=require` in the database addresses no longer checks the server's certificate in `karta-app`** (D-272). It encrypts the connection, as in PostgreSQL's own tools and in the worker. If your provider's certificate comes from a public authority, `sslmode=verify-full` keeps the check.

### Fixed

- **Karta works with Amazon RDS.** `karta-app` refused its certificate and didn't start (D-272).
- **The storage address for AWS in `.env.example` and the guide was wrong,** and every upload failed with it. `KARTA_PUBLIC_STORAGE_URL` is `https://s3.<region>.amazonaws.com`, without the bucket. `karta-app` now says so at the start, instead of letting uploads fail (D-271).
- **A slow database no longer fails a job that is at work** (D-273). When the worker can't check for a cancel or write the progress, it goes on and tries again, for 10 minutes at most.

## [0.17.0] - 2027-01-01

Small fixes on the map, newer parts, and less old code.

### Upgrading from 0.16.0

- **The oldest version that can be upgraded is now 0.13.0** (D-270). From an older one, upgrade to 0.16.0 first and start it once. The old setting names `KARTA_OIDC_*`, from before 0.6.0, are no longer recognised, so single sign-on would be off without a message: use `KARTA_SSO_*`.
- The bundled Hatchet Lite goes from 0.126.8 to 0.126.10. Take the new files in `deploy/`.
- There is no migration and no new setting.

### Changed

- **Custom tools are no longer marked "Experimental" in the panel.** How Karta speaks with a tool can still change before 1.0, and the API of recipes and tools stays experimental.
- **The image of `karta-app` is 7.5 MB smaller.** It no longer has files that only developers need.
- Hatchet Lite 0.126.10 instead of 0.126.8.
- Newer versions of four fonts for map pages (Nunito, Source Serif 4, Roboto Slab, JetBrains Mono). Text keeps its look and width.

### Fixed

- **On a map's page with a dark look, the arrow of a popup has the popup's colour.** It was white.
- **An area under the pointer is lit evenly.** Where two map tiles meet, the highlight had a darker stripe. It is now as strong on an area without an outline as on one with an outline.

### Removed

- Code for accounts, settings and answers of versions before 0.13.0 (D-270).

## [0.16.0] - 2026-12-30

An example, a template and a guide for building custom tools of your own.

### Upgrading from 0.15.0

- **If you use the custom tool `available-land`** (experimental): it now comes from [karta-energy](https://github.com/mikoding9/karta-energy). Take `deploy/compose.tool-available-land.yaml` out of `COMPOSE_FILE` and `KARTA_TOOL_AVAILABLE_LAND_IMAGE` out of `.env`, and add the files of karta-energy, as [Add a custom tool](https://kartacms.com/docs/operate/custom-tools/) says. Recipes with it go on working. Without it there is nothing to do.
- There is no migration and no new setting.

### Added

- **An example of a custom tool to copy** (experimental, D-268): `tools/nearest-place` finds the nearest point for each area. `deploy/compose.tool-example.yaml` is a template to install a tool of your own.
- **The guide [Write a custom tool](https://kartacms.com/docs/guides/write-a-custom-tool/) has a part for building one with an AI agent,** with a text to give to the agent, and sample data to try a tool on.

### Changed

- **Show the visitor's page** is in the editor of every map. Before, a map without a design of its own had no such button. It shows the standard page then, as on a desktop or a phone, and changes nothing.
- **Webhooks and Tools share one page, Integrations** (D-269), with a tab for each. Their addresses stay the same.
- **Releases have no image of `available-land` any more** (D-268). It has releases of its own, in karta-energy.
- **A tool whose name differs from the one in `KARTA_TOOLS`** is shown with a message that says so.

### Fixed

- **A GeoJSON file that mixes areas of one part and of several is a layer of areas**, and the same for lines and points. It was taken as a layer of mixed shapes, which custom tools and some other places refuse. A layer loaded before stays as it is, also with new data: upload the file as a new layer to change it.

## [0.15.0] - 2026-12-30

Custom tools speak a published standard, and a map leads back to where you were.

### Upgrading from 0.14.0

- **Security:** two fixes, named below. The one for CSV files concerns every installation.
- **Custom tools: upgrade them together with the worker.** If you run `available-land`, put its new image in `.env` and take the new `deploy/compose.tool-available-land.yaml`. Your own tools need the new `karta_tool.py`; see Changed. Without custom tools there is nothing to do.
- There is no migration and no new setting.

### Added

- **The way back to the map you work on** (D-267). **Maps** in the menu leads back to the map that was open last in this browser tab, with its unsaved changes and the same part of the map on the screen. In a map, **Maps** leads to the list.
- **Upload data from the map editor** (D-267). **Add layers** has **Upload data**, and when the upload is done, **Back to your map** puts the new layer on the map, as a change to save.

### Changed

- **Custom tools speak a published standard,** OGC API - Processes 1.0, instead of requests of our own (experimental, D-266). They also fetch their files from the worker now, at a port that is open for one run. **Upgrade the tools together with the worker:** one from before says "Can't be used", and recipes with it fail until it is updated.
  - `available-land`: put its new image in `.env`, and take the new `deploy/compose.tool-available-land.yaml`.
  - A tool of your own in Python: copy the new `karta_tool.py` beside it and build its image again. In its Compose file, the health check asks for `/processes`, not `/manifest`. A parameter can no longer have the name of an input.
  - In another language: [the protocol](packages/schemas/tools/README.md) is new.
  - Recipes stay as they are.

### Security

- **A CSV export no longer carries formulas** (D-265). A spreadsheet can run text that starts with `=`, `+`, `-` or `@` when it opens the file, so someone could hide a formula in a public layer for the people who export it. Such text, and such a column name, now gets an apostrophe in front. Numbers, also negative ones, stay as they are. For the exact text choose GeoPackage, GeoJSON or another format. Files exported before are not changed: they are deleted after seven days, unless the operator changed that.
- **A custom tool can no longer fill the worker's memory** with an answer that is broken on purpose. Every answer has a limit, and one form of a broken answer went around it. Only a tool that the operator installed could do this.

## [0.14.0] - 2026-12-30

A storage limit for a whole installation, and database passwords off the command line.

### Upgrading from 0.13.0

- **Upgrade `karta-app` and the worker together:** the job that makes a layer from others has a new field. There is no migration.
- **Take the new files in `deploy/` and `scripts/`.** The fix for the passwords under Security is in them. If you run `scripts/db-setup.sh`: it now refuses two forms of `KARTA_DB_ADMIN_URL`, also named there.
- New setting, optional: `KARTA_STORAGE_MAX_BYTES`. The new `deploy/compose/compose.app.yaml` passes it on. Without it nothing changes.
- The bundled Hatchet Lite goes from 0.126.7 to 0.126.8. Tokens stay as they are.

### Added

- **A storage limit for a whole installation** (D-263). `KARTA_STORAGE_MAX_BYTES` is the most that everyone together may store, admins too. It counts what the limit per person counts: the files people sent, and layers made from other layers. Tables, tiles and exports made from them don't count. When it is reached, every new file is refused with `409 installation_storage_limit`, and the message says how much the installation has left, or that it is full; what is there stays, and deleting files makes room. Unset by default.
- **What an installation stores, in numbers** (D-263). `/api/metrics` has `karta_storage_counted_bytes` and `karta_storage_limit_bytes` (exact), `karta_database_size_bytes` (exact) and `karta_storage_objects_bytes` (an estimate from the records). Admins see the same on the dashboard, in a new Storage card, which says when the installation is nearly full. Where people add files, they see what the installation uses, when it has a limit. `GET /api/me/storage` answers `installation` there, and leaves it out where there is no such limit.

### Changed

- The dashboard's **Storage used** figure for admins is now the Storage card, which says what each of its numbers is (D-263). `GET /api/stats`, an internal operation, no longer answers `storageBytes`.
- Hatchet Lite 0.126.8 instead of 0.126.7.
- Messages from the server and the worker write sizes under 1 KB as the panel does: `512 B`, not `512 bytes`.
- **A personal API key can read how much storage is left** (D-264). `GET /api/me/storage` answers a key with its own person's figures, and the installation's where it has a limit. It answered `403 key_not_allowed` before. A script can so learn the room left before it sends a file.

### Fixed

- **`create-token.sh --tenant` and `--remove-tenant` wait when Hatchet asks to slow down** (D-256). Hatchet lets one address sign in 10 times at once, and then once every 30 seconds. Past that it answers "too many requests", and the script stopped as if the admin's password were wrong. It now waits as long as Hatchet says and tries again, for up to two minutes, and says so. The message about a wrong password appears only when Hatchet says that the email or password is wrong.
- **Screen readers find an error message at the bottom of the panel.** One such as "Loading data failed" was hidden from them until the keyboard's focus was in it, though Tab reached it, its link and Dismiss.

### Security

- **Database passwords are no longer on the command line of the scripts.** Every user of a machine can read the command lines of its processes with `ps`, those inside containers too. These could be read that way, each only while its command ran, and only by someone with a login on the machine that runs Docker:
  - the admin password in `KARTA_DB_ADMIN_URL`, while `scripts/db-setup.sh` ran, in any of its forms (since 0.3.0);
  - the passwords of `karta_owner`, `karta_app`, `karta_worker` and `hatchet`, for a moment at the first start of the bundled PostgreSQL (since 0.1.0);
  - the password of Hatchet's database, while `deploy/hatchet/create-token.sh --remove-tenant` ran (0.13.0).

  The scripts now hand them over in the environment or on the input of `psql`, which only the same user and root can read. `scripts/smoke/two-instances.sh` checks it in CI. Take the new `deploy/` folder with the release. **If other people have a login on that machine,** replace those passwords: [Replace a secret](docs/operations.md#replace-a-secret). On a machine that only you use, there is nothing to do. Two things `db-setup.sh` now refuses in `KARTA_DB_ADMIN_URL`: a space in the password that is not written as `%20`, and a password in a string of keywords (`host=… password=…`) rather than in a `postgresql://` address. The loader of the sample data in development no longer has the password on its command line either.

## [0.13.0] - 2026-12-30

Layers from rasters, recipes to share, custom tools, and files that no layer uses no longer pile up.

### Upgrading from 0.12.0

- **Upgrade `karta-app` and the worker together.** The first start runs migrations 0070 to 0072, which add a table and four columns.
- **Earlier files of replaced data are deleted, from a day after the upgrade.** For each layer whose data was replaced by hand more than once, the present file and the one before stay. Older ones that no other layer uses are deleted a day after the upgrade (`KARTA_BUILD_GRACE_PERIOD`, 24 hours by default). Download any you still need before then (Files › Uploads). Later, such a file goes a day after the replace that pushed it out.
- **Everyone signs in once more** on an installation served over HTTPS: the sign-in cookie has a new name, and the old one is no longer read (D-257). API keys go on working. A script that signs in and keeps the cookies it is sent needs no change; one that builds the cookie's name itself must use the new one. Installations on plain HTTP are not affected.
- **Deleting a layer in the panel now deletes its file too,** unless you untick the box. The API is unchanged: `DELETE /api/layers/{id}` keeps the file unless `deleteUpload` names it.
- **Take the new files in `deploy/` and `scripts/`.** The Compose files for `karta-app` and the worker pass the new settings on. `karta-app` now gets `KARTA_BUILD_GRACE_PERIOD` too: if you set it for the worker, the same time holds for the earlier files above. `scripts/db-setup.sh` and `deploy/hatchet/create-token.sh` have new options and work as before without them.
- New settings, all optional: `KARTA_RECIPE_MAX_PIXELS` (250,000,000), `KARTA_UNUSED_UPLOAD_DAYS` (none: files that no layer uses stay) and `KARTA_ADMIN_PASSWORD_TEMPORARY` (false). For custom tools: `KARTA_TOOLS` (none), the same on every worker, and `KARTA_TOOL_MAX_BYTES` (2 GiB).
- Without custom tools, nothing new runs on your server.

### Added

- **Start a recipe from a raster of values,** such as heights (D-261). **Steepness** works out how steep the ground is. **Areas or lines by value** turns the raster into areas between the values you choose, or into lines at them. "Land under 10 degrees" is these two steps and a filter. The edges of such areas follow the cells of the raster, like steps.
- **Numbers from a raster:** add the average, lowest, highest or sum of a raster's cells to each area of a layer, from its values or its steepness (D-261). Karta reads the file you uploaded, not the map tiles, so that slopes are right away from the equator too.
- **Recipes as files** (D-262). **Save as a file…** on a layer made from others, and **Open a file** under **From other layers**, in the same Karta or another. You choose a layer for each one that the recipe needs. The file has no data, but it has titles, field names and the values of conditions.
- **Custom tools, experimental** (D-260). An operator can add calculations of their own as steps of a recipe. A tool runs in a container beside the worker, without internet and without Karta's passwords. **Settings › Tools** lists the installed ones for admins, and **Made from** shows what a tool was given and what it reported. How tools work can change in any release.
- **The first custom tool, `available-land`:** how much land in each region could hold wind or solar parks, and how many megawatts at most. It is an upper limit, not a forecast, and its results for wind and solar can't be added. Each release has its image, and it is off unless you add it. Its code is under the MIT licence.
- In the API, all **experimental**: the recipe steps `slope`, `contours`, `zonal` and `custom`, `GET /api/tools`, and `usedTools` in a layer's recipe. The MCP server has a new tool, `list_custom_tools`, and `make_layer` takes the new steps.
- **Remove one instance from a shared PostgreSQL server** (D-255): `scripts/db-setup.sh --remove-instance NAME` drops the database `NAME` and its three logins, as `--instance` made them. It asks you to type the name, or takes `--confirm NAME` where there is no terminal. It refuses a name that is not an instance, and refuses while anyone is connected to the database. The groups and the other instances stay, as do the instance's files in storage and its Hatchet tenant. [Operations](docs/operations.md#remove-an-instance-from-a-shared-postgresql-server) has the steps.
- **Several instances of Karta on one Hatchet Lite, each in a tenant of its own** (D-256). `deploy/hatchet/create-token.sh --tenant NAME` finds or makes the tenant and prints a token for it, or writes it into the instance's `.env` with `--env-file PATH`. A token reaches its own tenant only. `--remove-tenant NAME` revokes the tenant's tokens and removes it. Without these options the script works as before. `scripts/smoke/two-tenants.sh` checks two whole instances on one Hatchet Lite.
- **A setting for how long a file that no layer uses is kept** (D-258): `KARTA_UNUSED_UPLOAD_DAYS`, unset by default, so such files are kept as before. With a number, Karta deletes the file of a deleted layer, a file whose load failed and the like once nothing has used it for so many days, counted from when it was last used. A failed load can be retried until then. The file before the present one of a layer that is still there is never deleted by it. The panel says after how many days such files go.
- **Files › Uploads shows what can go.** A column names the layers that use each file, or says that it is an earlier file of a layer whose data was replaced, or that nothing uses it; another says who uploaded it. The filter **No layer uses it** lists the files that nothing needs, and the page says how much they hold, how much of that counts for you, and after how many days such files are deleted where the setting is on. The question before a delete names the number of files and their size, and the ticked files that are in use and stay.
- The API: `GET /api/uploads` takes `unused` and answers `totalSize` and `ownSize`; each upload says `mine`, `layers`, `layerCount` and `earlierOf`. `GET /api/me/storage` answers `unused` and `unusedDays`.
- **The first admin's password can be temporary** (D-259). With `KARTA_ADMIN_PASSWORD_TEMPORARY=true`, the admin that Karta creates at its first start must choose their own password when they first sign in. Until then the panel shows only that page, and the API answers `403 password_change_required` to everything else, to their API keys too. Use it when you set Karta up for someone else. The default is false, and nothing changes for an installation that has users.
- `GET /api/me` has `mustChangePassword`.

### Changed

- **Several messages at once are a stack.** The newest is in front, and closing it shows the one before. Point at the stack to see up to three. They used to stand above each other and could cover the buttons of an open window.
- **Sign-in cookies are bound to the exact host** (D-257). Over HTTPS they are now named `__Host-karta.session_token`, `__Host-karta.state` and `__Host-karta.dont_remember`, in place of `__Secure-better-auth.…`. A browser takes such a cookie only from the host itself, so another site under the same parent domain can no longer replace someone's session or sign them out. Operators with several installations under one parent domain: see [the operations guide](docs/operations.md#several-installations-under-one-parent-domain).
- **Deleting a layer deletes its uploaded file too, in the panel** (D-258, changes D-156). The box in the dialog is ticked; untick it to keep the file. Deleting several layers at once has the same box. A file that another layer or a job still uses is kept.
- **After a layer's data is replaced, Karta keeps the present file and the one before.** Older files of the layer are deleted by the clean-up a day later (`KARTA_BUILD_GRACE_PERIOD`), as a schedule's files already were.

### Fixed

- `scripts/prod-smoke.sh` deletes the files it uploads, and checks at the end that none is left. Before, each run with `SMOKE_UPLOAD=multipart` left a file of about 70 MiB. Files that earlier runs left are listed in Files › Uploads with the filter **No layer uses it**.
- **The notes on how long Hatchet keeps runs were unclear:** on an installation with the bundled Hatchet, its first tenant says 30 days (`720h`) in Hatchet's database, although the Compose block sets 7 days (D-240). Nothing was wrong with the disk: Hatchet drops old runs by the server's setting alone, so runs go after 7 days on new and existing installations. The tenant's number only bounds how far back Hatchet's API reads. The decision and `docs/operations.md` now say so. Nothing to run.

## [0.12.0] - 2026-12-29

Layers made from other layers, which follow them.

### Upgrading from 0.11.0

- **Upgrade `karta-app` and the worker together.** The first start runs migration 0069, which adds three tables.
- **Take the new files in `deploy/`.** The bundled PostgreSQL now starts with a limit on the memory of each of its processes. Unset, it is two fifths of the memory it has; `KARTA_POSTGRES_PROCESS_MEMORY` sets another, and `0` turns it off.
- New settings, all optional: `KARTA_RECIPE_MAX_FEATURES` (1,000,000), `KARTA_RECIPE_TIMEOUT_SECONDS` (900) and `KARTA_RECIPE_MAX_BYTES` (10 GiB).
- Where people have a storage limit (`KARTA_USER_STORAGE_MAX_BYTES`), the tables of layers they make this way count too.

### Added

- **Make a layer from other layers** (D-253). Under **Add layer**, **From other layers** starts with a layer you have and changes it step by step: filter it, keep what is near or inside something else, add fields from another layer or count its features, draw an area around each feature, clip, erase, or merge. "The schools within 2 km of a flood zone" is one step. No source layer is changed. For publishers and admins, with vector layers that they may read and export whole and that have no row rule.
- **The new layer stays current.** Karta makes it again when one of its layers changes, at most every 10 minutes, or at times you set. Its styles, permissions and maps stay. The layer's page says what it is made from, whether it is up to date, and how many features each step left. **Keep as it is** ends that and makes it an ordinary layer.
- **A row rule names the layers made from a layer** before it is saved: they keep every row, and have permissions of their own. In the API, the answer has them in `madeLayers`.
- The API has these operations under **Recipes**. They are **experimental**: they may change in any version (D-254).
- **An AI agent can make such layers too,** with the MCP tool `make_layer`, and the agents' guide says how to write a recipe.

### Changed

- The API reference has a third mark beside Stable and Internal: **Experimental**, for operations that you can use but that may still change ([The API promise](docs/api-stability.md), D-254).

## [0.11.0] - 2026-12-29

Maps made with an AI agent of your own, and fewer things that can go wrong on a server.

### Upgrading from 0.10.3

- The tile cache is emptied once, by a migration: cached layers draw each tile again when it is next asked for (D-249).
- `KARTA_TILE_CACHE_SWEEP_CRON` does nothing any more: you can take it out of `.env` (D-247).

### Added

- **A guide for AI agents, on every server.** Give an agent your server's address and an API key: `/llms.txt` leads it to a guide with three complete examples, and to a description of only the calls that make a map, in less than 100 KB instead of the full 880. They need no sign-in and say nothing about what is on the server. The guide is on the website too (D-244).
- **An AI agent can make maps in Karta,** over the Model Context Protocol (MCP) at `/api/mcp`. It signs in with a personal API key and has the rights of the key's person: it looks at layers, writes styles, uploads files, and makes, saves and checks maps. New maps are private. It can't delete anything, make anything public, or change what is public already. A key makes at most 60 changes a minute this way, and the audit log says that they came through MCP. The address and its tools may still change (D-245).
- The API keys page has a text to copy for your AI agent, with the address where it begins. The key is not in it: you paste that when the agent asks (D-244).
- An API key that writes may send pictures for a map's page (`POST /api/maps/{id}/images`), so that a script makes a designed page from start to end (D-252).
- **From a map to the style of a layer:** the layer's settings in the map editor link to its style, in a new tab.

### Changed

- The ready-made page Dashboard prefers fields that you labelled or kept in the popups. Without a category among them, it shows how a number is spread, and filters by it.
- Short messages, such as "Saved.", appear at the bottom centre of the panel.
- Buttons in the map editor's drawers take the full width, or share it.
- **Cached tiles cost the server far less.** They are compressed once, when they are stored, instead of for each visitor. A cached tile of 180 KB took 0.9 ms of `karta-app`'s processor time instead of 6.9, and the cache of a layer of polygons takes about a quarter less space (D-249).
- **Less housekeeping.** The hourly cleanup now also deletes expired tiles of the tile cache, so the sweep every 15 minutes is gone, with its setting `KARTA_TILE_CACHE_SWEEP_CRON`. Expired tiles are still never served; they stay on the disk up to 45 minutes longer. With `KARTA_CLEANUP_CRON=off`, or a rare cleanup, they stay longer. The records of cleanups and tile purges that went well are deleted after 30 days (D-247).
- A file that can't be deleted no longer holds up the rest of a cleanup.
- **Links in a map's texts can stay on your Karta:** `/m/storms` and `#filter=…` work in its description, text blocks and popup texts, where they were dropped. A button and a picture take a bare `#filter=…` too. It changes the filters of the map in place. Values of the data still link to full web addresses only.
- The API description and the guides say how a program reads a private layer through a public map: `?map=<the map's slug>`.
- `PATCH /api/maps/{id}` with `visibility` still answers 400, and now says where to send it.
- Hatchet Lite 0.126.7 instead of 0.126.0. It updates its own database at the first start, in a few seconds, and keeps jobs that wait.

### Fixed

- The address that Karta makes from a long title ends after a whole word.
- On a phone, an open popup lies over the map's buttons, and the map moves until all of the popup shows. Before, the buttons covered its title, or it ran off the edge.
- Numbers stored in 4 bytes show as they were written, such as 5.2 instead of 5.199999809265137.
- A popup's close button no longer lies over a short text of your own.
- The dashboard's figures show their whole names in a window 1280 px wide.
- A GeoPackage with a true/false field that has a default loads. Its columns then get no defaults in Karta; the values are all there.
- A legend writes limits that were worked out from the data as the style form does: 8.61, not 8.6099996566772. Which features are in which class stays the same.
- **A job that starts a second time isn't disturbed by its first run.** When a worker is silent for 30 seconds, its jobs start again elsewhere. If the first worker was only slow, it could end the new run's job, or delete its table or its export file. Now it changes nothing any more (D-246).
- A database connection that is lost in the middle of a request, such as when PostgreSQL restarts, no longer ends the whole of karta-app. Only that request fails.

## [0.10.3] - 2026-12-28

Faster maps and lighter servers: what a review of the whole code found.

### Changed

- **A map's page shows something at once.** On a simulated slow phone the map's title is there after 0.6 seconds instead of 3.4, its panels after 2.9 instead of 4.7, and the first data after 4.6 to 5.1 instead of 6.4 to 6.5. Scripts and stylesheets are smaller on the way, and Cloudflare can keep all of them (D-238).
- **The admin panel opens with a third less to download:** 318 KB instead of 480 KB. The map editor, a layer's page and the photo import come when they are opened.
- **A page that can't be shown says so,** with a Reload button, instead of leaving an empty window. It happened when Karta was upgraded while a tab was open.
- Lists of jobs, uploads and builds are no longer asked for twice when they open.
- **The panel says when the worker has stopped,** on the Dashboard and in the bell. Before, jobs stayed queued without a word (D-239).
- **The worker builds map tiles or images for two layers at a time,** and small jobs still start at once. Before, publishing ten layers started ten builds together (D-239). All workers of one installation need the same `KARTA_WORKER_SLOTS`.
- **Published layers show sooner:** a map's page asks for the first tiles while the map itself still loads, and a visitor's browser keeps the tiles of published public layers for a week. A rebuild still shows at once (D-242).
- **Large layers of polygons open from far:** 2.5 million parcels show in about a second, where the map stayed empty. In live and cached layers of more than 100,000 polygons, those smaller than a pixel are thinned below zoom 12. Zoom in, use OGC API Features or export the layer to get them all (D-241).
- **Uploads load faster:** a layer's spatial index is made after its rows, which took a third off a load of 600,000 polygons, and a raster is read in full once less. The smallest and largest value the panel shows for a raster's bands are now close, not exact (D-240).
- **Less disk:** the images are smaller, each container keeps at most 50 MB of logs, and Hatchet keeps finished runs for 7 days instead of 30. If you collect logs from Docker's JSON files, set `logging` in a Compose file of your own (D-240).
- **When a server runs out of memory, the worker's programs are stopped before PostgreSQL's** (D-240).
- The parts of the Compose set-up are called `deploy/compose/compose.<part>.yaml`. The presets in `deploy/` keep their names, so `COMPOSE_FILE` stays as it is.
- **Live tiles take about half the time.** PostgreSQL cut and transformed every feature of a tile twice; now it does so once. The tiles are the same.
- The first tile after a quiet minute comes sooner, and totals over large tables too: connections stay open for a minute instead of 10 seconds, and PostgreSQL no longer compiles queries first (JIT is off on `karta-app`'s connections).
- Lists of maps no longer read every map's page design from the database, and a change reloads the catalog in memory once instead of twice.

## [0.10.2] - 2026-12-28

What three people new to Karta stumbled over: an installation, a map by hand and a map with the API.

### Upgrading from 0.10.1

- **Back up first** (`scripts/backup.sh`), and set `KARTA_VERSION` to this version for `karta-app` and the worker together. Unpack the new files too: the fix for the worker below is in them. One migration runs at the start.

### Added

- **A warning when a style or a map reads a field that the layer doesn't have,** for example after a spelling mistake in the style's JSON. The answers to `POST` and `PATCH` of a style and to `PUT /api/maps/{id}` have it in `warnings`; the style editor shows it. It is saved all the same (D-237).

### Changed

- **The extent of a layer is exact** when its table is up to 64 MB. Before, a point in the wrong place kept the layer zoomed out after it was deleted and the layer refreshed.
- `deploy/hatchet/create-token.sh` waits for Hatchet to start instead of failing with a message about cookies.
- The link of a public map no longer ends in `#key=`.
- Restoring an earlier version of a map says that the layers keep their own styles.
- Saving a public map without the right to make maps public is refused with a message that says so.

### Fixed

- **The worker starts again after the machine or Docker restarts.** Before, it stayed off, and uploads, publishing and schedules waited without a word (D-237).
- Leaving a layer's Overview with unsaved details asks first.

## [0.10.1] - 2026-12-28

For installations with several replicas of `karta-app`, and a quieter restart for all others. No migration, no new setting and no change to the API.

### Upgrading from 0.10.0

- **Back up first** (`scripts/backup.sh`), and set `KARTA_VERSION` to this version for `karta-app` and the worker together.
- With the bundled Caddy, restart it after unpacking the files, because its `Caddyfile` changed: `docker compose restart caddy`. If you changed that file yourself, put your changes in again.

### Added

- **How long public queries wait for the database, and why some are turned away,** in `GET /api/metrics`: `karta_public_db_queue_waiting`, `karta_public_db_queue_wait_seconds` and `karta_public_db_queue_rejected_total`. [Operations](docs/operations.md#when-public-requests-queue) says how to read them.
- A guide for [two replicas of `karta-app`](docs/operations.md#run-two-app-replicas-with-compose) with Compose, and a speed test with work in the panel going on meanwhile.

### Fixed

- With several replicas of `karta-app`, the bundled Caddy sent nearly everything to one of them. It now takes turns, and a request that can't reach a replica that has just stopped goes to another (D-236).
- While a single `karta-app` restarts, Caddy holds requests for up to 5 seconds before it answers with an error, so a quick restart is not seen.

## [0.10.0] - 2026-12-28

Maps made by hand: what a map needed its styles or its page written as JSON for can now be set in the panel's forms. Its release candidate was 0.10.0-rc.1. Since then: neater drawers in the map editor, arrow keys that move a panel, and a fix for links that filter the map they are on.

### Upgrading from 0.9.0

- **Back up first** (`scripts/backup.sh`).
- **Upgrade `karta-app` and the worker together:** set `KARTA_VERSION` to this version for both. The files in `deploy/` and `scripts/` and the settings in `.env` are those of 0.9.0.
- The first start runs migration 0064. It adds one column to the maps, which says whether a map's thumbnail was chosen by someone. Every thumbnail that is there counts as taken by the editor, as it was. If a script of yours set a map's thumbnail, set it once more after the upgrade: from then on the editor keeps it.

### Added

- **Several drawings in one style** (D-229). The style form can now draw a layer's features more than once: a glow under a line, a white edge around a shape, a ring around a circle. **Add a drawing** starts a second one; a list shows them, the top one drawn on top, and you can reorder, copy, rename and delete them, and hide one while you work on another. Each drawing has its own colours, sizes and labels, and three things more: **which features** it draws (all of them, or those of a filter, built as a map layer's filter is), **from which zoom until which**, and whether it is **in the legend**. A drawing can also draw labels only, so that capitals have names from zoom 3 and towns from zoom 7. A style has 8 drawings at most. A style with one drawing looks as before, and styles saved by earlier versions open unchanged.
- **Labels with a place, a second line and an order** (D-231). In the style form, a label can stand above, below, left or right of its feature or in the middle, and along a line also above or below it, at a distance you set. The distance is counted from the circle's or line's edge, also where its size follows a field or the zoom. Under **More for labels**: a smaller second line from another field, capitals, letter spacing, **May overlap others**, and **Which label wins** where there is no room for all, by a number field, largest or smallest first. Labels of earlier styles stay as they are.
- **Line patterns, and which features lie on top** (D-232). In the style form, lines and the outlines of polygons can be dashed or dotted (four patterns, or lengths you type), with flat, round or square ends, sharp, round or bevelled corners, soft edges for a glow, and an offset to one side. **Draw order** puts the features with small or with large values of a number field on top, for circles, lines and polygons. Circles sized by a field keep their small ones on top until you choose otherwise. On a map's page the highlight under the pointer lies on the line where it is drawn, offset included. A field's usage in the API can now say `order`. The legend shows dots and round dashes as the map does.
- **Raised buildings and heat maps in the style form** (D-234). Under "What it draws", a drawing of polygons can be **Raised shapes**: the height comes from a number field times a factor (3 for a number of storeys), or is one height for all, and a shape can start above the ground. **Tilt the preview** shows it; a map opens tilted when its opening view was saved so. A drawing of points can be a **Heat map**, with a radius, a strength, a colour ramp and, if you like, a weight from a number field. For a layer of many points the strength grows when zooming in, so that a map zoomed out is not all one colour, and **Turn the ramp round** suits a dark map. **Show circles from zoom …** ends the heat map there and adds a drawing of the points themselves.
- More styles written as JSON open in the form: several plain layers, each from its own zoom, are read as drawings.
- A style of several one-colour drawings stays in the form after its JSON was edited: names, filters, zooms and the legend switch are read back from the layers, whichever tab you save from. Where the form can't read a style, it says why.
- The style page's preview says its zoom and scale, so that a drawing's **From zoom** is not set blind.
- Filters have **is at least** and **is at most**, on map layers, drawings and the data table.
- Before a field is removed, the dialog says what happens to each style that uses it: its colours, its labels, or what it filters. `GET /api/layers/{id}/fields/{name}/usage` answers `uses` per style and `mapStyleUses`. For raised shapes and heat maps `uses` has `height`, `base` and `weight`.
- **Own classes, and colours changed by hand** (D-233). Classes have a third method, **Own**: you type the edges, with a decimal point or comma, and the form says at once when one is out of order. Edges may lie outside the data. With any method you can change the colour of a class by hand. It stays with its class when you choose another ramp, method, field or number of classes, and the top class stays the top one; when its class goes, the form says which colour went with it; and **All colours from the ramp** takes the changes back.
- **A smooth colour** (D-233). The switch **Smooth** in the classes makes the colour run evenly with the number, instead of in steps. The legend shows it as a gradient, and spaces the colours evenly with their values below where the values are very uneven.
- **50 categories** instead of 12 (D-233), with a search in a long list, and colours that can be told apart as well as so many can. A value can be put back to the "other values", stays there when the values are loaded again, and can be added again. **Reload values** keeps the colours you chose, and the form says how many features have a value without a colour of its own.
- **A chart's own colours** (D-233). In the map editor, a chart can have a colour for each value, and bars, a histogram or a single line one colour for the whole chart. What you don't choose stays as it was: the map's colour, or Karta's own. In the design they are `colors` and `color` of a chart. A drawing that is only there to name colours for a chart is no longer needed.
- **A thumbnail of your own** (D-230). In the map editor's About, **Use a picture** puts a picture of yours in place of the one the editor takes: PNG, JPEG or WebP of at least 320 by 200 pixels, cut to the thumbnail's shape. Saving the map no longer replaces it. **Back to the automatic picture** brings the editor's own back: at once, or at your next save when you have unsaved changes; the chosen picture stays until then, and **Keep this picture** takes the request back. In the API, a picture sent with `PUT /api/maps/{id}/thumbnail` without `automatic=true` counts as chosen and is kept; a map says so in `thumbnailChosen`; `DELETE /api/maps/{id}/thumbnail` takes it off. **An API key that writes can now set a map's thumbnail** (D-235), so a script no longer signs in for it; taking one off still needs a session.
- **See and name the ids of a page's parts** (D-230). A panel, a block and a saved view show their id in their settings, with a button to copy it. Own CSS names it as `[data-id="…"]`; a link filters the map by a filter's or a chart's id with `#filter=`; a button that goes to a saved view points to the view's id. You can give one a name of your own, in lower-case letters, digits and hyphens, with Enter or **Rename**. A rename changes what points to it in the same map: buttons and lists of saved views, links with a filter in buttons, pictures and texts, and the own CSS. Popup texts, the map's description and links on other pages are not changed; the form says so.
- **The colour behind the map** (D-230). One colour in the Basemap drawer, for where nothing is drawn: with no basemap, around a globe, and while the map loads. It shows in the editor, on the map's page and in an embed, and the editor's thumbnail has it too. In the design it is `scene.background`. A map's own CSS that sets the page's background still wins.
- **Categories in the order you want** (D-233): **Sort by value**, or **Change the order** with arrows, the keyboard or by dragging. The legend follows, and **Reload values** keeps the order.
- With typed class edges, the number of classes can be chosen as with the other methods (D-233). Edges come and go at the top end.
- A saved view can be moved down, not only up.

### Changed

- The map editor's buttons stand in the order one works in: Layers, Basemap, View, Interaction, Layout, Look, About (it was **Details**) and History. The keys 1 to 8 follow.
- In the map editor, the zoom, the scale and the pointer's place are beside the map's name, so that the visitor's page reaches the bottom.
- A long title stays on one line in the map editor's bar. Pointing at it shows the whole title.
- In the map editor's View, where visitors can go is one choice: **Anywhere** or **In one area**. **Use the area shown now** sets the area anew.
- A map's own page starts with one choice in the Layout drawer, **Start with a page**. The usual page is now called **Standard** there, and **Empty** is one of the pages.
- In the Layout drawer, **Copy from another map**, **Edit as JSON** and **Back to the standard page** (it was **Remove layout**) are in a **⋯** menu beside **Add panel**. The pages to start again from are folded away.
- In the Look drawer, **Names of the parts** folds away. A click on a name writes a rule for it in your own CSS, or goes to the one you have.
- In the map editor, the arrow keys move the panel you clicked on the page: by one pixel, and by ten with Shift.
- **Add a block** is a button as wide as the drawer. Its menu shows the blocks in groups, each with an icon.
- Long titles stay on one line in the lists of maps and in the catalogue too. On a card, the title runs to its end and back while you point at the card.
- The button that shows the visitor's page comes first in the map editor's bar. While the page shows, a switch beside the bar turns between **Desktop** and **Phone**.
- The legends and shapes of pie, ring and stacked charts have a thin outline, so that pale colours are seen (D-233).
- A gradient in a legend whose values are very uneven spaces its colours evenly (D-233). It was one solid colour with the others squeezed at one end.
- The legend lists a style's drawings in the order of the form's list, the top one first.
- **Show labels** starts on a field that is a name where there is one, and always in Noto Sans Regular (D-231). It started on an upload's internal id, which draws nothing, and in Regular or Bold depending on what had loaded. A new label on points stands a little nearer to its circle, one on lines above the line, and one in a layer of mixed geometry below its point.
- **Saving a map in the editor keeps a thumbnail that someone chose** (D-230). Until now every save replaced the map's thumbnail with a picture of the editor's canvas, also one that a script had set through the API. Restoring an earlier version still takes the thumbnail off, a chosen one too, and the dialog now says so.
- The map editor's About shows a private map's thumbnail too, not only a public one's.
- The sample map takes its dark colour behind the map from the new setting, not from own CSS, so the control changes it. A sample map made before keeps its CSS line.
- A heat map no longer answers a click or the pointer on a map: the popup was that of any one of the points nearby. This holds for heat maps written as JSON too. On the layer's page a click takes the nearest point.
- On a layer's Data tab, the selected feature of a raised layer is lit as high as it is drawn.
- The compass on a layer's map shows the map's tilt, and changes it when dragged.
- A colour field in the panel reads the short form, `#abc`, as `#aabbcc` once you leave it.
- The style form says "field" everywhere, where it said both "attribute" and "field".
- **Remove field** says what happens once for all styles that use the field alike, not once for each.
- **Only labels** switches the labels on. Until now such a drawing drew nothing before **Show labels** was ticked too.
- The style form says when the preview's basemap shortens the list of fonts, and why a colour with a transparency (`#rrggbbaa`) is not taken.
- The map editor proposes the layer's popup title for the label under the pointer and for a popup's own text, as the viewer uses it. It was the first field.
- Clearer names: **Build tiles up to zoom** in the Publish box, beside the layer's own **Maximum zoom**, and **Text colour** in a look.

### Fixed

- On a map's page, a link to the same map with other filters (`#filter=`) filters it at once. It changed the address only. The browser's Back button takes the filters off again.
- In Safari's engine (WebKit), a map's page with side panels and a globe was often drawn stretched, and stayed so.
- **Download PNG** has the colour behind the map in the picture.
- On a phone: the map editor's **Save** is no longer cut off, a page's row of tabs shows the current one, and Files, a layer's overview and the catalogue's settings can't be pushed sideways any more.
- On a map's page, the smallest and the largest of a field are written as its settings say, so a year is 1347 and not 1,347 (D-214). Counts, sums and averages keep their separators.
- A panel or block with only **Embedded in other pages** ticked shows in embeds, on wide screens and phones (D-203). It showed nowhere. One saved that way before stays hidden, and its settings say so: tick the box to show it.
- In the style page's preview, the zoom no longer covers a long attribution.

## [0.9.0] - 2026-12-27

Its release candidate was 0.9.0-rc.1. Since then: two fixes for phones and one for the table of exports, marked "since the release candidate" below.

### Upgrading from 0.8.2

- **Back up first** (`scripts/backup.sh`). The first start runs migrations 0060 to 0063. They add what map versions and the sample data need, rename `job_type` to `type` in the `job.failed` webhook messages that are still kept, and shorten names of people over 100 characters.
- **Take this version's files in `deploy/` and `scripts/` too,** as every upgrade does (the deploy bundle has both): the worker's container has a new volume and limits, the bundled Caddy changed, and the backup, restore and storage scripts changed.
- **Upgrade `karta-app` and the worker together:** set `KARTA_VERSION` to this version for both.
- **Before the start,** look for values that begin with `change-me` in `.env` (`grep change-me .env`): on a public address Karta no longer starts with them. Read the points on `KARTA_WORKER_MEMORY` and `KARTA_HSTS_SECONDS` under [Security](#security).
- **Renew Hatchet's token:** `deploy/hatchet/create-token.sh --force`, then `docker compose up -d`.
- **Look at your row rules on times.** A rule that compares a column with a time zone was always applied in UTC, whatever the panel suggested. The rule is unchanged; the panel now shows its time in your own time zone, so the number you see may differ from the one you typed.
- **Go through the table below with your scripts.**
- Coming from 0.6.0 or later, read the steps of each version between, and go straight to this one. CI upgrades a database of 0.6.0 this way for every change (`scripts/upgrade-test/run.sh`).

### Breaking changes for scripts

The last changes of this kind before 1.0 (D-220). Old names are gone, not kept beside the new ones. Go through the table with your scripts; the panel, the viewer and the worker need nothing.

| Where | Old | New |
| --- | --- | --- |
| `GET /api/layers/{id}/items` | `rows` | `items` |
| `GET /api/layers/{id}/items`, `…/items/count` | `elapsedMs` | gone |
| A job | `result.layer_ids` | `layerIds`, always a list. `result` is internal now and can change |
| A job | `createdBy`: an id | `{ id, name }` or null |
| An upload | `uploadedBy`: an id | `{ id, name }` or null |
| A person's `name`, there | | null when you may not see it |
| An export | `sizeBytes` | `size` |
| A personal API key | `userName` | `user.name` |
| A layer's permission | `action` | gone; it always said `read` |
| A layer, for who can't manage it | `sourceSchema`, `sourceTable`, `geometryColumn` | null |
| `POST /api/layers/{id}/attachment-imports` | `upload.upload`, `upload.method`, `upload.url`, … | `upload`, `method`, `url`, …, as `POST /api/uploads` answers |
| `DELETE /api/layers/{id}` | 204, or 200 with `deleteUpload` | always 200 with `{ uploadDeleted }`, null when you didn't ask for it |
| `DELETE /api/users/{id}` | 204, or 200 with `data=true` | 200 with `{ status: "deleted", deleted }`. Still 202 while it isn't finished |
| `GET /api/audit` | `?entity_type=` | `?entityType=` |
| `GET /api/webhooks/{id}/deliveries` | `nextCursor` | `next` |
| Webhook message `job.failed` | `data.job_type` | `data.type` |
| A path under `/api` that doesn't exist, for who isn't an admin or with a key | 403 | 404 `route_not_found` |
| A path under `/ogc` that doesn't exist | `{ "error": "not_found" }` | `{ "code": "NotFound", "description" }` |

Error codes and statuses:

| Where | Old | New |
| --- | --- | --- |
| Tiles, `/ogc`, `/pub`, `POST /api/tile-tokens` with a bad key | `invalid_key` | `invalid_api_key` |
| Exports | `invalid_filters` | `invalid_filter` |
| `PUT /api/maps/{id}` | 422 `invalid_filter` | 400 `invalid_filter` |
| Pictures of maps, layers and the catalogue | `image_too_large` | `file_too_large` |
| Numbers and charts of a map | `totals_too_slow` | `totals_timed_out` |
| `POST /api/layers` | 404 `table_not_found` | 422 `table_not_found` |
| `POST /api/layers` | 400 `geometry_column_not_found` | 422 `geometry_column_not_found` |
| `PATCH /api/layers/{id}`, `POST …/publish` | 400 `mode_not_supported` | 409 `mode_not_supported` |
| `PATCH /api/layers/{id}` | 422 `fields_too_large` | 413 `fields_too_large` |
| Adding or renaming a field, `POST /api/layers/empty` | 422 `field_name_taken` | 409 `field_name_taken` |
| `PUT /api/layers/{id}/permissions/{teamId}` | 400 `not_editable` | 409 `not_editable` |
| Editing of a registered table | 400 `not_registered` | 409 `not_registered` |
| Import of photos, preview and start | 404 `field_not_found` | 422 `field_not_found` |
| `PATCH /api/settings/catalogue` | 400 `image_not_found` | 422 `image_not_found` |
| `GET /api/webhooks/{id}/deliveries` | `invalid_query` for a bad cursor | `invalid_cursor` |

### Added

- **Try it with sample data** (D-219): one click gives you a finished map of earthquakes with two layers, to look at and to change, and one click removes it all. It is on the dashboard and on the empty Maps and Layers pages, and always in the command palette, for admins and for publishers in a team. Nothing is downloaded. What another map uses stays when you remove it.
- **Storage keys with fewer rights** (D-221). karta-app, the worker and the backup can each have a key that may do only what its work needs: `KARTA_WORKER_STORAGE_*` and `KARTA_BACKUP_STORAGE_*` beside `KARTA_STORAGE_*`. A new install with the bundled RustFS gets them by itself, and RustFS's root key (`KARTA_STORAGE_ADMIN_*`) stays with the set-up. Policies for AWS are in `deploy/storage/`. Existing installs go on with their one key and need no change; [how to move over](docs/operations.md#move-an-existing-install-to-limited-keys).
- **Webhooks of someone who stops being an admin** (D-224). When you take the admin role from a person, disable or delete them, Karta lists the webhooks they set up and offers to turn them off with the same click. Otherwise they keep sending, as before. The webhooks page shows who set up each one, and marks those whose person is no active admin any more. In the API: `turnOffWebhooks` on `PATCH` and `DELETE /api/users/{id}`, and `createdBy` and `createdByActiveAdmin` on a webhook.
- **A large layer says why its map is slow or empty, and offers the way out.** A live layer is read from the table for every tile, and seen whole a large one answers slowly or not at all (measured: 2.5 million polygons ran into the 15 second limit). From 32 MB of table, about 100,000 polygons, the layer's page, the job of its upload and the map editor now say so in a line, with **Publish this layer** for whoever manages it. A layer with row rules is sent to the Publishing tab, which asks about each team first. Nothing changes without a click. In the API a layer has `dataSize` (`features` and `bytes`, PostgreSQL's estimate) and `hasRowRules`.
- `GET /api/health` and `/pub/health` say under `storage` whether karta-app's key may do what it needs, and what is missing. The worker says it in its log.
- `?page` at the end of a map's address in the panel opens the editor with the visitor's page shown.
- **Size from a field** in the style form: a circle's radius and a line's width can follow a number, from a smallest to a largest size. Karta takes the range from the data, and you can change both ends. Circles are sized by area, lines in proportion. Small circles are drawn over large ones. The legend shows three graded circles or lines with their values, in the panel and for visitors.
- **Grow when zooming in** in the style form: circles, lines, outlines and icons are drawn larger from one zoom to another, by a factor you choose. It works together with size from a field and with every colouring. Both are stored as plain MapLibre expressions.
- **Go back to an earlier version of a map** (D-217). Karta keeps what a map was after each save, for 30 days and at least the last 50; one with a name stays. A restore never changes who sees the map, and asks before it opens a private layer that visitors don't see now.
- **Delete an earlier version of a map** (D-228). If a text or a picture was saved to a map by mistake, whoever may edit the map can now delete the versions that hold it, under **History**. It can't be undone, and the map itself stays as it is. A picture that only that version used is deleted a day later. In the API: `DELETE /api/maps/{id}/versions/{versionId}`.
- **You can check a release before you run it** (D-222). The images and the deploy bundle are signed by the workflow that built them, and each image has a signed list of what is in it. [How to check them](docs/operations.md#check-a-release-before-running-it), and what that proves.
- **A weekly look for known vulnerabilities** in Karta's dependencies, in the images of the latest release and in the other images of the Compose files (D-222). The result is in one public issue.
- **Upgrades are tested.** CI takes a database as 0.6.0 left it, with content of every kind, runs this version's migrations on it and asks the API for all of it again: every layer, map, key, permission and person.
- **The size of the visitor's page is watched.** `pnpm size` measures what a browser downloads to show a map at `/m/…`: 552 kB after gzip now, most of it MapLibre, and 42 kB more that comes only when a map needs it. CI warns when a change adds more than 5%.
- `GET /api/layers` takes `id`, one or up to 100 ids, and `include=styles`, which adds each layer's styles to it (D-226). You get only the layers you read, as before.
- `GET /api/maps` pages, searches, filters and sorts (D-226): `limit` and `offset`, `q`, `sort`, and `owner`, `visibility`, `listed` and `editable`. The answer has `total`, the maps that match. Without `limit` you get every map, as before.

### Changed

- **A new installation has a `KARTA_SECRETS_KEY`.** `.env.example` has it as a `change-me` value, and `scripts/fill-secrets.sh` makes the key with the other secrets, so the first webhook, remote layer with a secret or schedule with a header no longer answers `409 secrets_key_missing`. On a public address Karta doesn't start with the example, as with the other secrets. An installation that has no key works as before, and one that has a key keeps it.
- **A row rule on a layer that public maps show** (D-225). A row rule is for one team, and a public map goes on showing every row to everyone. The panel now names those maps before it saves the rule, and you choose: make them private with the same click, leave them public, or cancel. Before, it named them only after the rule was saved. Karta never makes a map private by itself. In the API: `publicMaps: "makePrivate"` on `PUT /api/layers/{id}/permissions/{teamId}`, with `madePrivate` in the answer; a request without it works as before. `GET /api/layers/{id}/maps` is promised now.
- **The map editor asks for the styles of all its layers in one request,** not in one for each (D-226). A map with 100 layers made 100 requests when it opened.
- **The Maps page shows 50 maps at a time,** as grid or list, and the server searches, filters and sorts them (D-226). The dashboard, the command palette and the sample data's offer ask for the few maps they show; before, each took the whole list. The command palette now finds a map by its description and keywords too. In the address of the Maps page the sort is `-updated` or `-created`; an address with the old `-updatedAt` shows the usual order.
- **A map opens about a second sooner on a slow phone.** Its page now asks for the viewer's files at once, not only after the first script has run. Measured with a slowed processor on slow 4G: something to see after 3.8 s instead of 4.7 s. All the numbers, and what is not fast enough yet, are in [`docs/speed.md`](docs/speed.md).
- **The panel says which version runs:** under the sign-in card, and in the bottom right corner of the dashboard and the pages that the sidebar opens, with a link to that version's notes. On a phone it is at the end of the menu.
- **The bundled Caddy passes on only the bucket on the storage address** (D-221). RustFS's admin interface and its `/health` answer 404 there. If a monitor asks `/health` on the storage address, let it ask Karta's `/api/health`.
- `scripts/restore.sh` checks that it may list and write the storage before it replaces the database. `scripts/backup.sh` names the setting when storage refuses its key.
- **Error messages say what happened and what to do next**, in the API's answers and on failed jobs. What Hatchet or the storage said is now in the server's or the worker's log only. Which codes and statuses changed is in the table above. An answer that something doesn't exist has the id that was sent in a field `id`.
- An unexpected error under `/api` and `/pub` answers `500` as JSON, `internal_error` with a message. It was plain text.
- Under `/ogc` too, in its own shape: an error that happened before the request reached an `/ogc` route answers `{ "code": "ServerError", "description" }`, or `ServerBusy` with `503`. It was plain text.
- A request to `/api` can be at most 4 MB, or 64 MB for a feature; more answers `413 body_too_large`. Files, maps and styles keep their own limits.
- **The Getting started list on the dashboard has four steps** for everyone who can add data: add data, style it, make a map, share it. Each is ticked by what you did yourself. Before, a new layer's own style ticked "Style it", and other people's uploads and maps ticked steps too. `GET /api/stats` has them as `firstSteps`.
- **Messages in the panel and on maps say what to do next,** for example when the server fails, an upload doesn't arrive or a map can't be shown. The one for a failed PNG download no longer blames the layers.
- **On a phone, the opened sheet of a map's page lies over the map.** The map keeps its size, so what it shows stays the same, and so do the numbers and charts that count what is in view. Opening the sheet made the map smaller before. Folded, the sheet takes its room below the map as before. (Since the release candidate.)

### Fixed

- **Search results lie over the map** and no longer push it down, for example on the ready-made page Dashboard. On a phone they open above the search box.
- **On the globe, a circle answers exactly where it is drawn.** A large circle can be clicked everywhere, also near the globe's edge; only a flat part in the middle answered there. And the space beside the globe no longer shows the hand or opens the popup of a circle that is drawn far away, or behind the globe.
- **A view whose key repeats is refused when you register it** (`422 key_not_unique`), with the number of rows. It was registered, and popups and selections showed the wrong feature. A refresh warns when the key repeats by then, and goes on. When counting takes more than 3 seconds, the view is registered and Karta says that it wasn't checked. `POST /api/layers` and `POST /api/layers/{id}/refresh` answer with a new field, `keyCheck`. Your tables are only read.
- **Files › Exports says why a finished export has no Download:** the layer is deleted or closed to you, you may no longer export it, your access changed after it was made, or who asked for it is gone. An export has the reason in a new field, `downloadBlocked`. It doesn't tell a deleted layer from one you can't read any more.
- **A CSV file that is not UTF-8 loads.** One that Excel saved as UTF-16 is read as it is. Any other is read as Windows-1252, the western default of Excel and of the web, and the job says so: if letters look wrong, save the file as UTF-8 and upload it again. Before, the job failed.
- **Empty pages no longer ask for what a person can't do:** making a map without a layer to put on it, or uploading as a publisher who is in no team yet.
- On a phone, the text below a map can be scrolled with a keyboard.
- The notification bell's name says what its badge shows ("9+ unread"), so that voice control finds it.
- A long list with a search box, such as the field that heads a popup, selects the name in it when you go to it: what you type takes its place, where it was added to it and found "No matches". A second Escape in it no longer empties it.
- A new chart or filter, and the ready-made page "Dashboard", start with a field that suits them: one with few values by its name and type (`status`, `magType`, a yes or no) for a chart's parts and a filter's list, and a number that isn't a coordinate, a time or an identifier for a histogram or a sum. An address, a link or a long text comes only when the layer has nothing else. Karta judges by the fields' names and types, not by their values.
- A chart whose heading is its field's name, as on the ready-made page "Dashboard", is named after its new field when you change the field, the kind of chart or the layer. A heading that you wrote stays.
- The settings of a panel or a block open at their top, where they opened as far down as the list before them was scrolled.
- The worker's image has Ubuntu's security updates up to the day of the release (D-222), and no longer Ubuntu's `pebble`, which nothing used.
- "Add filter" lists each field with a plain word for what it holds ("Number", "Date and time"), as the Fields section does, and no longer with the column's type (`double precision`): in a map's filter, the Data tab and exports.
- A range filter on a map's page hints at the smallest and the largest value with the decimals of the field's format ("2.0"), and no longer with all the stored ones.
- In the map editor, "Its colours" of the basemap shows the colours of the basemap that is drawn. Under a dark one it showed those of a light one until a colour was chosen.
- A job's page names its layers by their titles, for every kind of job and also after a layer's data was replaced from another file. It said "Layer 5539a24c", a piece of the id, where it didn't know the title. `GET /api/jobs/{id}`, and a retry and a cancel, answer `layers` beside `job` for that: the id, slug and title of each layer you can read.
- **Everyone can duplicate a map they see,** from its ⋯ menu on the Maps page; the copy is their own private map. Only admins had the item, although the API copied a map for anyone. When the map shows a layer that none of your teams reads, the panel says so.
- **Replacing a layer's data says no before the file is sent.** That another replace or build of the layer runs, that photos would be lost or that the file is of the wrong kind was said only after the whole file had arrived. In the API: `replaceLayerId` and `dropAttachments` on `POST /api/uploads` ask for the same checks there; `/complete` still makes them.
- **A row rule's time is the time you typed.** The builder took a time without saying in which zone, and the server read it as UTC: in Jakarta, “from 12:00” let a team see rows from 19:00 on. Now the builder says “In your time zone (…)”, and keeps the moment. A rule saved before means what it meant, UTC, and the builder shows that moment in your zone: look at the rules on columns with a time zone, and set the time you meant. A column without a time zone is compared as its data is written, and the builder says so.
- **The browser's Back and Forward buttons ask before unsaved changes are lost**, in the same dialog as a link does: in the style editor, the fields, the data table, the catalogue settings, the map editor and the photo import. Staying keeps the page as it was, with its own address; "Leave" goes where you wanted, however far. Before, the change was gone without a question.
- On **My exports**, with everyone's exports shown, the table was wider than its box on a laptop, and the delete button at the end of each row was half cut off. (Since the release candidate.)
- **A tap on a phone no longer opens the hover label under the popup.** A finger doesn't hover, but the browser sends a mouse move after each tap, and the viewer answered it. A mouse on the same device still gets the label and the highlight. (Since the release candidate.)

### Security

From our own review before 1.0 (D-223). The urgent ones came out in [0.8.2](#082---2026-12-26). Upgrade `karta-app` and the worker together. Before you do, look for values that begin with `change-me` in your `.env`, and read the points on `KARTA_WORKER_MEMORY` and `KARTA_HSTS_SECONDS` below.

- **A person's name has at most 100 characters in the database too.** Migration 0063 shortens longer ones.
- **Changing your password also revokes your API keys that can write,** as a reset link does, and always ends your other sessions. Give your scripts new keys afterwards.
- A sign-in with the old password at the very moment a new one is set leaves no session.
- Single sign-on takes no ID token without the way through the provider's page.
- The audit log shows when someone set a password through a link or changed it.
- Limits count an IPv6 network (/64) as one client. After many wrong passwords for one person, each client has fewer tries for them; nobody is locked out.
- Requests to sign in, to open a link or for a forgotten password can be at most 16 KB.
- **A map's page design no longer names layers that the reader can't see.** The map's owner sees "Hidden block" in place of a block about one, and saving keeps it.
- **"My exports" no longer tells the title of a layer that the person can't read any more,** or whether it changed.
- **A map's own CSS loads nothing from other addresses any more,** only `data:` addresses and pictures that the page shows in a picture block. Such a line is left out, and the Look drawer names it. If your CSS has a background picture from elsewhere, add it to the page as a picture.
- **A map's own CSS can't reach beyond the map's page,** neither over the panel nor with its keyframes. A browser without `@scope` (Chrome before 118, Safari before 17.4, Firefox before 146) shows the page without own CSS.
- `karta-app` sends `Referrer-Policy` with its pages, and `Cross-Origin-Opener-Policy` with the panel's, behind any proxy.
- **`/ogc/collections` no longer names public layers that no admin lists** to people without rights on them (D-223). They still open at their own address. To list a layer, use "List it in the public catalogue".
- **`?map=` with a private map that the caller can't read** now answers exactly as for a map that doesn't exist (D-223).
- **A page of features ends at 10 MiB** (D-223), with a `next` link for the rest, as at `limit`. A client that follows `next` links notices nothing.
- **The tile cache no longer keeps empty tiles outside a layer's extent** (D-223), so it can't be filled with them. Errors of `/ogc` and `/pub` are never kept by caches, and an address with `%00` is a 400.
- **One person's schedules no longer keep the others' waiting:** at most two of the four reloads at once are of schedules that the same person set.
- **The secret of a remote layer goes only where an admin said.** If a TileJSON names tiles on another server, Karta asks before that server gets the secret (`options.secretOrigin` in the API). The secret is forgotten when the layer's address moves to another server, so enter it again then.
  - Layers you have already keep working; their Proxy section says if the secret goes to another server.
  - **One kind stops:** a TileJSON on https whose tiles are http, with a secret. Karta no longer sends the secret unencrypted. Its Proxy section says so.
- **Logs no longer hold the values of database queries.** When a query failed, `karta-app` could log it with its values, among them session tokens and email addresses. If you keep or pass on logs of earlier versions, treat them as confidential.
- Azure's and Google Cloud's platform addresses `168.63.129.16` and `fd20:ce::254` are refused for outgoing requests, also when `KARTA_PROXY_ALLOW_PRIVATE` covers them.
- Remote PMTiles files with a directory over 4 MB and WMS services with more than 50,000 layers and styles are refused, with a message that says so.
- A basemap whose style takes longer than five seconds to check is refused. Before, such a style could hold up the server.
- **A layer in a file whose name starts with a dash** is loaded under that name; GDAL took it for an option.
- **One person's uploads no longer hold up everyone else's.** The worker loads 4 files of one person at once (`KARTA_USER_LOAD_CONCURRENCY`), and the others wait. A person can have 100 unfinished loads (`KARTA_USER_UNFINISHED_LOADS`); more answer `409 too_many_loads`.
- **Only plain tables become layers.** A table in `karta_data` with a trigger, a rule, a policy or anything else that runs code isn't loaded, served or changed. Tables that Karta made have none; the log names a layer that has. Your registered tables are not affected.
- **The worker's container has fewer rights:** no capabilities, a read-only image, a new volume `worker-tmp` for temporary files, and at most 4096 processes.
- **The worker may use 3 GB of memory** instead of all there is. If you process large rasters or layers on a larger server, set `KARTA_WORKER_MEMORY`; `0` is no limit, as before.
- **Karta no longer starts with the example secrets on a public address.** `karta-app` and `karta-worker` refuse every value that still begins with `change-me`, unless `KARTA_PUBLIC_APP_URL` is `localhost` or a loopback address. Before the upgrade, look for them: `grep change-me .env`. If there are any, replace them as [Replace a secret](docs/operations.md#replace-a-secret) says, first the database passwords in PostgreSQL, then `.env`. Do it soon also without the upgrade: these values are public. If the first admin still has the example password, change it in the panel.
- **New: `scripts/fill-secrets.sh`** gives every secret in a new `.env` a random value and makes the file readable only for you. On an installation with data it changes nothing. `chmod 600 .env` does the second part there.
- **Hatchet's token no longer ends unnoticed.** Those that `create-token.sh` made last 90 days, and after that no job starts. Karta now warns admins from 30 days before, on the dashboard, in the log and in `/api/health` (`hatchetToken`), and new tokens last 5 years. **Renew yours at this upgrade:** `deploy/hatchet/create-token.sh --force`, then `docker compose up -d`. With Hatchet Cloud, look at your token's end in its dashboard.
- **Nobody can make an account in the bundled Hatchet's dashboard by themselves.** Look there for members you don't know. To add someone, see `HATCHET_ALLOW_SIGNUP` in `.env.example`.
- **The bundled Caddy sends HSTS on `https://` addresses:** browsers then use only HTTPS for these two hosts, on every port, for a year. If another service on the same host name needs plain HTTP, set `KARTA_HSTS_SECONDS=0` before the upgrade.
- [What to do after a leak](docs/operations.md#after-a-leak), secret by secret.

## [0.8.2] - 2026-12-26

Security fixes from a review of our own code, before 1.0 (D-223). **Upgrade soon if strangers can reach your Karta,** and above all if people can sign themselves up. We know of no case where any of this was used. No migration. Upgrade `karta-app` and the worker together; coming from 0.6.0, follow the steps of [0.7.0](#070---2026-12-26).

### Upgrading from 0.8.1

- Behind a proxy of your own, check that `KARTA_TRUST_PROXY` is `true`. If not, all visitors count as one address, and now share one place in the queue.
- If Karta reaches an internal host by a name that only the system knows, such as one of mDNS, list that name in `KARTA_PROXY_ALLOW_PRIVATE`. Names from DNS, the hosts file and Docker work as before.
- A tile or a page of features of a live or cached layer may take 15 seconds, no longer 30. Publish a layer that needs longer, or set `KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS`; with Docker Compose that takes this version's files in `deploy/` too.
- "Refresh" on a cached layer removes a tile of replaced data that is still kept.
- With the bundled PostgreSQL, take this version's files in `deploy/` for the last fix below. `docker compose up -d` makes its container anew, with the same data. If you run PostgreSQL in a container of your own, start it with `--init`.
- Look in your `.env` for values that still begin with `change-me`, and replace them: anyone can read them in our repository. From 0.9.0, Karta doesn't start with them on a public address.

### Security

- **Many or slow requests from outside can no longer keep people from signing in,** or stop the panel and the jobs. Tiles, features, search and totals have a part of the database connections to themselves, shared fairly between addresses. When too much is asked for, the answer is `503` with `Retry-After`.
- **Invite and reset links that don't work are refused before any slow work,** and each client has 10 tries a minute.
- **Slow name servers no longer hold up the server.** Names of other servers are looked up apart from everything else, and for a few seconds only. One person can have two new schedule addresses checked at once; more answer `429 too_many_checks`.
- **A zip can no longer fill the worker's memory** with its list of files. It may hold 100,000 files and folders.
- **The server of a vector basemap could put words, links and a design on maps that use it,** and be sent the short-lived token that reads tiles. Now it gives only the basemap, and the token goes to this Karta alone.
- **A map's picture is only for people who read all of its layers whole.** It could show rows that a row rule hides. An owner who is under a rule sees an older picture again after saving the map.
- **An export's estimated number of features is no longer shown to people under a row rule.** It was about the whole table.
- **A cached layer never shows replaced data again.** A tile that someone asked for in the moment its data was replaced, or a field was changed, could stay until its maximum age.
- **Routes of the sign-in library that Karta doesn't use are closed.** Through one, a person's name could be of any length.
- **The bundled PostgreSQL no longer restarts by itself** when a stray program in its container ends with an error, which closed all connections for a moment.

## [0.8.1] - 2026-12-26

Fixes for charts, tiles and waiting jobs. Nothing to do when upgrading from 0.8.0: no migration, no new setting; coming from 0.6.0, follow the steps of [0.7.0](#070---2026-12-26). Upgrade the worker too, or jobs still wait only five minutes.

### Fixed

- **Numbers and charts that follow the map could stay empty** until the visitor moved it. It happened when they were ready before the map had loaded all of its tiles.
- **Vector tiles are compressed behind any proxy** (D-218), not only behind the bundled Caddy. Large tiles of live and cached layers, and of remote servers, are now less than half the size elsewhere.
- **A chart has the map's colour for every value,** also for one that the style only colours as "all others", and for each value of a class that has several. They were grey in the chart.
- **A job that waited more than five minutes to start never ran** (D-215). Hatchet dropped it, and Karta showed it as queued until its check for lost jobs marked it as failed. It happened while the worker was stopped or restarting for that long, and with a low `KARTA_WORKER_SLOTS`. Jobs now wait up to a day.

## [0.8.0] - 2026-12-26

Numbers, charts and filters on a map's page: visitors see how many there are and of what, and narrow the map down for themselves.

### Upgrading from 0.7.2

Nothing to do: one migration (0059) runs when `karta-app` starts, and no setting has to change. It lets the worker read and change the design of maps, so upgrade `karta-app` before or together with the worker, or a field can't be renamed until then. To change `KARTA_TOTALS_TIMEOUT_SECONDS`, take the new Compose files too. Coming from 0.6.0, follow the steps of [0.7.0](#070---2026-12-26) and go straight to 0.8.0.

### Added

- **Numbers, charts and filters on a map's page** (D-211 to D-214), as blocks in the Layout drawer. A number counts rows, or gives the sum, average, smallest or largest of a field. Charts are bars, a pie, a ring, one bar in parts, a histogram or a line over time. They follow what is in view.
- **Visitors can filter a map** by values, numbers, dates or a switch, or with a click on a part of a chart. The map, the numbers and the other charts follow, and the address keeps the choice.
- The ready-made page Dashboard starts with a number, a chart and a filter of the map's layers.
- `KARTA_TOTALS_TIMEOUT_SECONDS` (3): how long a number or a chart may take to work out before it is refused.
- `GET /pub/maps/{slug}/data/{block}`: what a block shows, for the map's own page.

### Changed

- Renaming a field renames it in the pages of maps too, and removing one says how many maps' pages use it.

## [0.7.2] - 2026-12-26

Fixes for the map builder. Nothing to do when upgrading from 0.7.1; coming from 0.6.0, follow the steps of [0.7.0](#070---2026-12-26).

### Fixed

- **Long texts in a bar at the top or bottom of a map's page** go on in the next line. They were cut off at the edge, for visitors too, for example with the ready-made page Poster.
- The title of the ready-made page Minimal has a background, so it can be read on dark maps. A map that uses the page already keeps its title as it is: turn on the background in the panel's settings.
- **The map editor with the dark theme shows a map's page as visitors get it.** A page without colours of its own looked dark there, though visitors always get the light one, and the scale and the map credits could not be read.

## [0.7.1] - 2026-12-26

Several instances of Karta can share one PostgreSQL server, each with limits of its own. An installation on its own works as before.

### Upgrading from 0.7.0

Nothing to do: there is no migration, and no setting has to change. Coming from 0.6.0, follow the steps of [0.7.0](#070---2026-12-26) and go straight to 0.7.1.

### Added

- **Several instances of Karta on one PostgreSQL server** (D-209): `scripts/db-setup.sh --instance NAME` makes a database and three logins for each, and none can connect to another's database. A single install stays as it is, and can't share a server with instances.
- **Limits for one instance** (D-210): `KARTA_DB_POOL_MAX`, `KARTA_WORKER_SLOTS`, `KARTA_APP_MEMORY` and `KARTA_WORKER_MEMORY`. Unset, nothing changes.

### Fixed

- `scripts/db-setup.sh` works again with an admin role that is not a superuser, as managed PostgreSQL services give. On PostgreSQL 16 and later it stopped with `must be able to SET ROLE`.

## [0.7.0] - 2026-12-26

A map builder. Every map can have a page of its own: your panels, texts, pictures, colours, popups and views, designed in a full-screen editor with a live preview. People who sign up can show their maps to others, and an admin decides what the public catalogue lists.

### Upgrading from 0.6.0

- **Back up first** (`scripts/backup.sh`). The first start runs migrations 0052 to 0058, which add tables and columns. No setting has to change, and maps look as before until someone designs their page.
- **Upgrade `karta-app` and `karta-worker` together.** An older worker that renames a field leaves the old name in the new popup texts and map styles.
- **What publishers make public from now on waits for an admin** before the catalogue, the sitemap and search engines get it. What is public today stays listed. If you trust your publishers, turn on "Also list what publishers make public" in Settings › Catalogue, and all is as before.
- **If people sign up by themselves and should publish maps,** set `KARTA_SSO_NEW_USER_TEAM_PUBLIC=true`. It needs `KARTA_SSO_NEW_USER_TEAM=personal`, and counts for new accounts only: for a personal team that exists already, an admin turns on "Can make public" in the team.

### Added

- **Design a map's page** (D-203): in the editor's new Layout drawer, put panels anywhere around the map and fill them with blocks: title, text, pictures, buttons, layer list, legend, search, basemap switch, map tools, scale and dividers. Click a part to change it, or drag it. Each says whether it shows on wide screens, phones and in embeds; on phones the panels become a sheet from below. The design can be copied as JSON. A map without one looks as before. New: `design` on a map, `POST /api/maps/{id}/images`, `GET /api/maps/{id}/images/{name}` and `GET /pub/maps/{slug}/images/{name}`; `?basemap=` on a map's style takes the basemaps its page offers.
- **A look for each map** (D-204): colours, borders, corners, shadows, transparency, spacing and fonts for the page, a panel or a block, with six looks to start from. Whoever may edit the map can also write CSS for it; it reaches that map's page only.
- **A style for one map** (D-205): choose "For this map only" for a layer and change its colours, labels and legend there. The layer and other maps stay as they are. New in a map's `layers`: `style` and `below`, to draw a layer under the basemap's names or buildings.
- **Your own colours for the basemap, a globe and 3D terrain** (D-205): recolour or hide land, water, roads, buildings, borders and names, adjust a picture basemap, and add a globe, sky, light, or heights from an elevation layer on the map. New: `basemap` and `scene` in a map's `design`, and `?plain=true` on a map's style, which leaves both out.
- **Popups and interaction of your own** (D-206): for each layer of a map, choose what a click does, write the popup's text in Markdown with field values such as `{name}`, and show a label or a highlight under the pointer. New in a map's `layers`: `interaction`.
- **Saved views, an opening flight and limits** (D-206): let visitors go to a place with a button or a list, and keep them within a zoom range or an area.
- **Ready-made pages, and a design copied from another map**, to start from.
- **A live preview of a map** (D-207): Preview in the map editor opens the visitor's page in a new tab, also on another screen or a phone, and it follows every change within a second. It is for signed-in people who may edit the map.
- **People who sign up can publish maps** (D-208): with `KARTA_SSO_NEW_USER_TEAM_PUBLIC=true`, the team that someone gets at their first sign-in may make its layers and maps public. `KARTA_PERSONAL_MAP_NOTE` puts a line of your own under such maps, for example "Made by a visitor". Owners also get the embed code of their public maps.
- **Choose what the catalogue lists** (D-208): a map or layer that a publisher makes public opens by its link, and stays out of the catalogue and search engines until an admin lists it. What an admin makes public is listed at once, and what was public before stays listed. To list everything public, as until now, turn on "Also list what publishers make public" in Settings › Catalogue. New: `listed` on maps and layers, `PUT /api/maps/{id}/listing` and `PUT /api/layers/{id}/listing`.
- **Unsaved map changes are kept** (D-207): close the tab, and the editor offers to go on where you were. Visitors still see nothing until you save.

### Changed

- **A new map editor** (D-202): the map fills the screen, and round buttons at the right open floating drawers for layers, basemap, view and details. New are undo and redo, zoom, scale and coordinates, and a click that says which layer and feature is there.
- **A smaller layer list and legend on the visitor's page**: the panel is as wide as its content, and folds with the arrow beside the title. The pointer becomes a hand over every feature that answers a click.
- **When an admin makes someone's public map private, it stays private** until an admin makes it public again (D-208). New on maps: `takenDown`.
- The viewer link in a map's Share dialog ends in `#key=`, to show where a key goes, and says who can open it. Without a key it works as before.
- `GET /api/layers/{id}/fields/{name}/usage` has `mapStyles`: how many maps have a style of their own that uses the field.

## [0.6.0] - 2026-12-25

Photos, people and a catalogue of your own. Features carry photos and PDFs, registered tables can be corrected, people can sign in with GitHub, and the public catalogue wears your name and colours. It also fixes a security problem in single sign-on.

### Upgrading from 0.5.0

- **Back up first** (`scripts/backup.sh`). The first start runs migrations 0039 to 0051, which add columns, tables and indexes, and remove duplicate sign-in accounts and the tokens that single sign-on had stored.
- **If you use single sign-on, rename its settings** from `KARTA_OIDC_*` to `KARTA_SSO_*` and add `KARTA_SSO_TYPE=oidc`. `karta-app` refuses to start until then and names each one. The redirect address stays the same. The issuer must now be HTTPS, except on localhost. Don't change the issuer in the same step: accounts made before are taken to be from the one set now.
- **If you run replicas with `KARTA_SERVER_ROLE=api`, add one with `background`.** They no longer run schedules, send webhooks or clean up. Without a `background` replica that work stands still, and admins see a warning. In Compose, add `deploy/compose.background.yaml` to `COMPOSE_FILE`, or set the role to `api,background`. With the default, `all`, there is nothing to do.

### Added

- **Photos and PDFs on features, in the API** (D-186, D-187): turned on for each uploaded layer, added by whoever may edit the feature, and shown to whoever reads it, or only to signed-in people who read the layer. Photos are shown in versions without location or other metadata. New settings: `KARTA_ATTACHMENT_MAX_BYTES` and `KARTA_ATTACHMENTS_PER_FEATURE`. Replacing the data of a layer that has any answers `409 attachments_lost` until the request says `dropAttachments: true`.
- **Photos and PDFs in the panel and on maps** (D-186): add them to a feature by choosing or dropping files, give them captions and an order, and restore deleted ones for 30 days. Popups, in the map viewer too, show them with a large view. Each uploaded layer has a Photos and files section to turn them on and to keep them private, and replacing its data asks first when any would be lost. New: `GET /api/attachments/settings`.
- **Many photos at once, from a zip** (D-190): whoever manages a layer sends one zip, and Karta matches the files to features by a field: `A-12_1.jpg` and `A-12/1.jpg` go to the feature A-12, or the field holds the file name. A preview shows what would happen, nothing is added before it is accepted, and an import can be undone for 30 days. Sending the same zip again adds only what is missing. New routes under `/api/layers/{id}/attachment-imports`. `karta-worker` now reads `KARTA_ATTACHMENT_MAX_BYTES` and `KARTA_ATTACHMENTS_PER_FEATURE` too: give it the same values as `karta-app`.
- **Addresses made from a value** (D-188): a field shown as a link or an image can have an address such as `https://photos.example.com/{value}.jpg`, so an asset number is enough to show its photo. Works for text and whole numbers. New in a layer's `fields`: `template`.
- **Markdown fields** (D-189): a text field can be shown with headings, lists, tables and links in popups and the feature panel, and is written with a preview. HTML in it stays text, and pictures become links. New value of `display`: `markdown`.
- **Correct data in registered tables** (D-192, D-193): an admin can unlock a registered PostGIS table once its owner has granted `UPDATE`, for all or some columns. People with edit permission then change existing features; adding and deleting stays with the table's own tools. The unlock shows the table's triggers, a save answers what they made of it, and a restore puts back only what Karta changed. Tables stay locked until someone unlocks them. New: `GET` and `PUT /api/layers/{id}/editing`, `editing` on a layer, `editBlock` values `locked` and `paused`, and `changedElsewhere` and `overwrite` for a restore. A registered table's `editBlock` was `not_upload` before.
- **Sign in with GitHub, or another OAuth 2.0 provider** (D-194), where single sign-on needed OpenID Connect before: `KARTA_SSO_TYPE` is `oidc`, `github` or `oauth2`. Still one provider at a time, beside passwords. Only verified email addresses count, and the provider's tokens are not kept. `sso` in `GET /api/health` has the `type`.
- **A personal team for each new account** (D-195), with `KARTA_SSO_NEW_USER_TEAM=personal`: someone whose account sign-in makes also gets a team of their own, so a publisher can upload at once. Off by default. New: `personal` and `personalUserId` on a team, `personalTeam` on a user.
- **A storage limit per person** (D-196), with `KARTA_USER_STORAGE_MAX_BYTES`, off by default. It counts the files someone uploaded, those their schedules fetched, and the photos and PDFs they added. Admins have no limit. A file that doesn't fit is refused with `409 storage_limit`. An address to upload to now takes a file of the announced size only, so your object store must honour a signed `Content-Length`. Someone who deletes and uploads again and again is held to 3 times the limit until the deleted files are surely gone, about an hour and a half later. Nobody can have more than 20,000 upload addresses open at once, with or without a limit. People see what they use where they add files, and admins see it in People. New: `GET /api/me/storage`, and `storageUsed` and `limit` in `GET /api/users`.
- **Delete a person with their data** (D-197): the dialog that deletes a user can also delete the layers and files of their personal team and the maps they own. It lists what goes and what stays, and asks separately when other people's maps lose layers. Layers that another team manages too always stay. Off by default. New: `GET /api/users/{id}/data`, `data`, `fingerprint`, `othersMaps` and `continue` on `DELETE /api/users/{id}`, and `signsInWith` and `deletionStarted` on a user.
- **Your own look for the public catalogue** (D-199): name, logo, a picture behind the heading and a colour, with a live preview before you save. Links to the catalogue show the picture.
- **Featured maps, an About text and your own links in the catalogue** (D-200). "Sign in" can be hidden there.
- **Markdown in descriptions of maps and layers** (D-201): bold, lists, links and tables. Line breaks in existing ones stay.
- **A role for background work** (D-185): `KARTA_SERVER_ROLE` takes a list, such as `api,tiles`, and has a new value, `background`. Replicas that answer requests can then be stopped and scaled at any time, because no download runs in them. New preset: `deploy/compose.background.yaml`. See [`docs/architecture/05-deployment.md`](docs/architecture/05-deployment.md#option-a-split-services-elsewhere).
- **A warning when background work stands still,** for admins, on the Dashboard and in the bell. For Prometheus: `karta_background_last_round_timestamp_seconds`, with an alert in [`docs/operations.md`](docs/operations.md#when-background-work-stands-still). `GET /api/background` says the same.

### Changed

- Popups cut a long text to about six lines, with "Show more".
- **Scheduled reloads run in Hatchet** (D-185), one task for each file, and show in its dashboard. When a replica is stopped in the middle of a download, another one starts it again. A download that broke, or whose connection failed, is tried again up to 3 times before the schedule counts a failure.
- A schedule that is due starts within 15 seconds; before, it was half a minute. Reload now still starts at once, or within 15 seconds when background work has a replica of its own.
- **Only the reloads themselves use Hatchet** (D-191). Looking for schedules that are due, and cleaning up uploads, are timers in `karta-app`, so an idle Karta adds no runs to Hatchet for them.
- A schedule can be changed or turned off while its run still waits to begin; that drops the run.
- **A calmer panel** (D-198): smaller corners, one menu for a person's actions, and the sign-in provider in People.
- **Jobs, notifications and the Dashboard name the layer or file** a job is about, and job types have plain names, such as "Load data" instead of "Vector ingest".
- **In a layer's Data tab, the selected feature and its form are under the table and the map,** over the whole width, so the map keeps its size while you draw.
- **A shorter Overview for layers.** Fields and the feature settings have a tab of their own, Fields. Photos and files, Editing and Edit history are in Data, under the rows, and the zoom range is in Publishing.
- **Download and Delete in each row of Files › Uploads,** and Abort while a file is being sent. A file that is in use says so. An upload can be downloaded also when no layer uses it any more, at `GET /api/uploads/{id}/download`.
- **Fonts show a sample** of any text you type, and say which characters they lack. Several fonts can be uploaded at once.
- **The shared map viewer** has a calmer look, and on phones it opens with its panel folded, and folds it when a search result is picked. A measurement has a Finish button. Long layer titles in a group no longer push the legend and the group's fold button out of the panel.
- **Basemaps have pictures,** on their page and where you choose one. Adding or editing a basemap shows it on a map first.
- **API keys show when they were last used,** counted from this version on: "Never" says nothing yet about a key from before the upgrade. New personal keys end in 90 days unless you choose otherwise.
- **The audit log can be filtered by person and by days,** and shows details in words. In the API, `GET /api/audit` takes `from` and `to`.
- **The Dashboard** lists failed jobs of the last 7 days only, and running jobs only while there are any.
- The Jobs page names the font or icon set that a job builds.
- **Icon sets are tabs,** one open at a time, with a search over all of them. Icons are shown larger, with their whole name.
- A map without a picture shows the names of its layers.
- The Layers table shows an icon for points, lines, areas or raster.
- The theme (System, Light or Dark) can be changed from the top right of every page of the admin panel, except the map editor.
- The Webhooks page says what to set when the server has no `KARTA_SECRETS_KEY`.

### Security

- **Single sign-on could make an account although `KARTA_OIDC_CREATE_USERS` was off,** when a default role was set or a role map matched. Versions 0.2.0 to 0.5.0 with an OpenID Connect provider are affected; without a default role and a role map they are not. Until you upgrade, remove `KARTA_OIDC_DEFAULT_ROLE`, and look in People for accounts that no admin made.

### Fixed

- **The install steps in the deploy bundle and the deployment guide** started everything before the Hatchet token existed, so a first start ended with an error. Hatchet now starts first. `.env.example` says which passwords Hatchet accepts.
- A scheduled download that waited more than 30 seconds for the database at its start could be given up without a word.
- An admin could disable, demote or delete themselves, also as the last admin, through the API with their id in upper case.
- A sign-in at the very moment an admin disabled the person could leave a session that worked again once they were enabled.
- **The panel could stop loading** after about six page loads, or with six tabs open, on a server without HTTPS: pages that were left and hidden tabs kept their live connection open.
- On phones, the Dashboard's cards and a team's members ran off the screen.
- **`karta-app` stops within 8 seconds.** Before, a panel left open kept it running until Compose killed it, which cut the requests under way.

## [0.5.0] - 2026-12-24

Data that stays fresh and is easier to correct. Layers reload themselves from a web address, webhooks tell other systems, maps have groups and filters, and an uploaded layer's fields and features can be changed in the panel without a new file.

### Upgrading from 0.4.0

- **Back up first** (`scripts/backup.sh`). The first start runs migrations 0033 to 0038, which only add tables, columns, triggers and grants.
- **Rebuild published point layers** (Layer › Publishing › Rebuild) to get back the points that were missing when zoomed out.
- **`KARTA_SECRETS_KEY`** is needed for webhooks and for a header on a reload address, as it is for proxied layers.
- **Scripts that a proxy adds to the pages,** such as an analytics tag, are now blocked by the security policy.
- **New settings,** all optional: `KARTA_SCHEDULE_TIMEOUT_MS`, `KARTA_EDIT_HISTORY_DAYS` (edits older than 365 days are now deleted; `0` keeps them), `KARTA_METRICS_TOKEN`.

### Added

- **Layer groups on maps** (D-174): titled groups in the map editor, which visitors can fold and switch on or off at once. `PUT /api/maps/{id}` takes `groups` and each layer's `groupId`; a map's style has `karta:groups`, and `group` in `karta:layers`.
- **Filters per map** (D-175): a map can show only some rows of a layer. This is for display, not a permission. Layers of `PUT /api/maps/{id}` take `filter`, and the map's search follows it.
- **Layers that keep themselves up to date** (D-176): an uploaded layer reloads from a web address every hour, day or week, or when you press Reload now. It keeps its styles, permissions and maps, and nothing happens when the file hasn't changed. A registered table is refreshed on the same schedules. Failures show on the layer and in the bell. New setting: `KARTA_SCHEDULE_TIMEOUT_MS`.
- **Webhooks** (D-177): admins can have Karta tell another system when a layer or map changes or a job fails, with signed messages that are sent again when they fail. See [`docs/webhooks.md`](docs/webhooks.md).
- **Fields of an uploaded layer** (D-178) can be added, renamed and removed, without a new file. A rename follows into styles, field settings, map filters, row rules and the edit history. A field that a row rule or a map filter uses can't be removed. Registered tables are never changed.
- **A layer can start empty** (D-179): choose a geometry type and fields, then draw.
- **Rules for fields** (D-180) of an uploaded layer: required, a list of choices with labels, minimum and maximum, longest text, and a default for new features. They are checked when a feature is added or changed (`422 rules_broken`), not when a file is loaded; the Data tab can show the rows that break one (`broken=true` on `/api/layers/{id}/items`). Popups, tables and legends show a choice's label. `PATCH /api/layers/{id}` takes `rules` in `fields`, and `previousFields`, the list as it was read, so that nobody undoes what someone else saved (`409 fields_changed`). The list can take at most 256 KB.
- **Restore one feature** (D-181): each edit in a layer's history can be undone, which also brings back a deleted feature. A feature has its own history in its panel. Edits made before this version can't be restored. The history is kept for `KARTA_EDIT_HISTORY_DAYS`, 365 by default.
- **Undo and redo while drawing** (D-181), with buttons and with Ctrl or ⌘ + Z.
- **A Content Security Policy** (D-182): pages run only Karta's own scripts, and only the map viewer can be embedded in other sites. A script that a proxy adds to the pages, such as an analytics tag, is blocked.
- **Metrics for Prometheus** (D-183) at `/api/metrics`, once `KARTA_METRICS_TOKEN` is set. See [`docs/operations.md`](docs/operations.md).
- The edit history names the API key that an edit was made with.
- `GET /api/jobs?routine=false` leaves out successful jobs that nobody started.

### Fixed

- **Drawing beside the tools:** clicks on the map to the right of the drawing tools were lost.
- **Published point layers keep their points when zoomed out.** A build dropped most points below its maximum zoom, however few there were: of 60 points, 6 were left at zoom 11. Now points are dropped only where a tile would be too large. Rebuild published point layers to get them back (Layer › Publishing › Rebuild). Files of large point layers get bigger: about three times, in a test with a million points.

## [0.4.0] - 2026-12-24

Readable maps and real teams. Popups with named fields, legends, better filters and sorting; four fixed roles with teams that say who works with which layers; publishers who load and publish their team's data without an admin; and API keys for scripts.

### Upgrading from 0.3.0

**Back up the database first** ([`docs/operations.md`](docs/operations.md#back-up)): migrations `0028` to `0032` turn roles into teams and add publishing and key access when `karta-app` starts, and can't be undone.

- People with an admin role get the Admin role. Every other role becomes a team with the same permissions, row rules, map shares and people; those people become Editors if the role could edit a layer, else Viewers.
- With single sign-on, change `.env` before the start: `KARTA_OIDC_ROLE_MAP` must name only `admin`, `publisher`, `editor` or `viewer`, and `KARTA_OIDC_DEFAULT_ROLE` only `publisher`, `editor` or `viewer`, or `karta-app` does not start. To put people in teams, use the new `KARTA_OIDC_TEAM_MAP`.
- If `KARTA_OIDC_ROLE_MAP` named roles of your own, set `KARTA_OIDC_TEAM_MAP` for the teams they became. Without it, people stay in those teams when they leave the provider's group, so leaving a group no longer removes their access.
- Teams whose names differ only by case are renamed: the oldest keeps its name, the others become "name (2)" and so on. Check the names in `KARTA_OIDC_TEAM_MAP` against them.
- Maps an admin shared keep giving the same layers. An export or write permission without a read, which never did anything, is removed.
- Public maps keep showing every layer on them.
- Nobody becomes a Publisher by the upgrade. Give people that role, and give their teams "Can manage" on the layers they should look after. Files uploaded before the upgrade belong to no team, so only admins see them.
- API keys you already have can only read, but now on `/api` as well as on `/ogc` and `/pub`: whatever their user can read there. Revoke those you no longer need.
- Scripts that use `/api/roles` must use `/api/teams` (see Changed).

### Added

- **API keys that write** (D-172): a personal key now works on `/api` too, as `Authorization: Bearer`, with its user's rights. It is made to read, or to read and write layers, styles, maps, features, uploads, exports and jobs; a write key must expire within a year. No key, an admin's included, manages people, teams, permissions, sharing, visibility, keys or settings. [`docs/automation.md`](docs/automation.md) loads and replaces a layer's data with `curl`.
- **The audit log names the API key** a change was made with (D-173): `key` in `GET /api/audit`.
- **Publishing without an admin** (D-169): people with the Publisher role upload files into one of their teams and manage the layers that come of it: details, fields, styles, data, serving mode, builds, and deleting them. Admins can give a team "Can manage" on any layer. A publisher sees their teams' uploads, their own jobs and those of layers they manage. Only an admin removes a row rule or gives a team access to a layer.
- **"Can make public" per team** (D-170), off by default: its publishers can make the layers it manages public, and their own maps of them. Such a map opens only those layers: another team's public layer leaves it when that team makes it private. An owner can always make their map private or delete it, unless a map key or an admin's share holds it.
- **In the API**: `POST /api/uploads` takes `teamId`, and uploads have `team`. Teams have `canMakePublic`, and layer permissions `manage`. Layers have `canManage`, `canMakePublic` and `managedBy`; maps have `canMakePublic` and `canEditWithoutClosed`, and their layers `closed`; a layer's `title`, `slug` and `kind` on a map are null for an owner who can't read it any more. Layers have `canDownloadOriginal`. `GET /api/layers/{id}/maps` adds `otherMaps`, how many maps the caller can't read, with `blocksDelete` and `opensLayer` on each map and `otherOpening`. Storing a row rule answers `publicMaps`, the public maps that still show the layer whole.
- **Teams and four fixed roles** (D-165, D-166): a person's role, Admin, Publisher, Editor or Viewer, says what they may do; their teams say with which layers and maps. A person can be in up to 20 teams and gets what any of them allows. People has the tabs Users and Teams, and a team's page shows its members, layers and shared maps. `/api/teams` lists, makes, changes and deletes teams, and adds and removes members.
- **Teams from single sign-on** (D-167): `KARTA_OIDC_TEAM_MAP` maps the provider's groups to teams at each sign-in. It adds and removes people only in the teams it names.
- **Rows that can be read but not edited** (D-166): items of `/api/layers/{id}/items` say `editable`, and changing a row that isn't answers 403 `row_not_editable`. The Data tab says why a row is read-only.
- **CQL2 filters** (D-162): `/ogc/collections/{id}/items` takes `filter`, `filter-lang` (`cql2-text` or `cql2-json`) and `filter-crs`, so QGIS and other clients can ask for only the rows they need. The caller's row rule always applies too. An attribute with one of these names can no longer be filtered with `?name=value`.
- **Better filters on the Data tab** (D-163): is, is not, contains, one of, more or less than, between, is empty, combined with "Match all" or "Match any", on the Data tab and in the Export dialog. `/api/layers/{id}/items` and `/items/count` take `filter` too.
- **Sortable columns on the Data tab** (D-164): `sort` on `/api/layers/{id}/items`, for indexed columns and for tables up to `KARTA_SORT_MAX_ROWS` rows (new setting, 500,000 by default).
- **Legend** (D-160, D-161): each layer's legend, read from the style that is drawn, in the shared viewer, the map and style editors, the catalogue's layer page and the downloaded PNG. A style can hide it or give it a title and row labels, in `metadata["karta:legend"]`. `karta:layers` gains `legend`, and `/pub/layers/{slug}/style.json` now has `karta:layers` too, with one entry.
- **Field settings and readable popups** (D-158, D-159): labels, descriptions, order, number and date formats, links and images per field, and a popup title, with a live preview on Layer detail. The shared viewer's popups, the panel, the catalogue and the OGC queryables use them. `PATCH /api/layers/{id}` takes `fields` and `popupTitle`; a map's style carries them in `karta:layers`. Hiding a field from popups does not remove it from tiles, the API or exports.
- **Delete uploaded files** (D-156): `DELETE /api/uploads/{id}`, on Files › Uploads and on an upload's page, for files no layer or running job uses. Deleting a layer can delete its file too (`?deleteUpload=<upload id>`); by default the file stays.

### Changed

- **`/api/roles` is replaced by `/api/teams`** (D-165), and `/api/maps/{id}/roles` by `/api/maps/{id}/teams`. `/api/layers/{id}/permissions/{teamId}` takes a team. Users have `role` (one of the four) and `teams`, and `POST` and `PATCH /api/users` take `role` and `teamIds`; `/api/me` adds `abilities`. `POST /api/tile-tokens` takes `asTeam` instead of `asRole`.
- **What each `/api` route needs is in one table** (D-171). A refused non-admin now gets 403 `ability_required` (their role) or `manage_required` (their teams), and 404 `layer_not_found` for a layer they can't read, where many routes answered 403 `admin_required`. That code stays for what only admins may do, and for a map someone may read but not change.
- **An admin's share of a map grants named layers** (D-168): a team that loses its permission on a layer loses it on the map too. Adding a layer to a map shared this way answers 409 `share_grants_layers` until the save says `grantLayers: true`; `GET /api/maps/{id}/teams` lists what each share grants in `granted`.
- `POST /api/tile-tokens` answers a bad key with `invalid_api_key`, not `invalid_key`, and `/api` refuses `?api_key=` (D-172).
- Editing features needs the Editor role or above and a team that may edit the layer (D-165).
- A team can be deleted while it has members; its permissions and map shares go with it (D-165).
- `KARTA_OIDC_ROLE_MAP` and `KARTA_OIDC_DEFAULT_ROLE` name the four roles, regardless of case; another name stops the start instead of refusing people at sign-in (D-167).
- `POST /api/layers/{id}/exports` and its estimate take `filter`, a rule, instead of the `filters` list (D-163).
- Popups leave out empty values, so a click and a search hit show the same popup (D-159).

### Fixed

- **Uploads to Cloudflare R2** (D-154): completing a GeoJSON or JSON upload no longer fails with "Storage has 0 bytes". karta-app asks storage for uncompressed responses, so R2 no longer gzips them and drops their size. The production smoke test accepts R2's answers to its anonymous storage checks.
- A `bbox` much larger than a projected layer's area, such as the whole world on a UTM layer, returned no features or an error; it now returns them.
- A decimal compared with a `real` column, in a filter or a row rule, now matches the value as it is shown.
- **Jobs no longer wait for ever** (D-155): a job whose Hatchet run was lost, for example after restoring a backup, fails with a message instead of staying queued or running. karta-app checks every 10 minutes; a slow job that is still running is left alone.
- **Abandoned uploads are aborted** after 24 hours without a change, and their parts removed from storage (D-155).
- **Unused icon, sprite and font files** are deleted by the worker's cleanup (D-157).
- Aborting an upload at the moment it completes no longer deletes the completed file.
- A retried job can no longer run twice at once after its first run was lost track of, which could drop the table a vector upload had just loaded (D-155).
- Deleting a layer while its data is being replaced no longer drops the wrong table.

## [0.3.0] - 2026-12-23

The third batch: the admin panel and running kartaCMS. A new brand and a warm dark theme, Base UI controls, sortable and paged tables, a dashboard with a command palette, an audit log and live job updates; reworked sign-in, Explore, Maps, Styles and Data pages; recolourable icons; and Compose presets with a deploy bundle that runs a release from the published images. The API gains endpoints and fields; the list endpoints now page (50 rows by default, with `total`) and refuse unknown parameters, and one operation was renamed. Upgrading a 0.2.0 install takes care: the Compose files and `.env` changed, and the new PostgreSQL image can't open a 0.2.0 database (see Changed).

### Added

- **Deployment presets** (D-144): Compose building blocks in `deploy/compose/`, combined into presets in `deploy/`, chosen with `COMPOSE_FILE` in `.env`: `compose.yaml` (everything on one machine, as the old `prod` profile), `compose.dev.yaml` (development), `compose.full.yaml` (karta-app, the worker and Caddy against PostgreSQL, S3 and Hatchet from a provider or other machines), `compose.utils.yaml` (PostgreSQL and RustFS), `compose.hatchet.yaml`, `compose.storage.yaml`, `compose.worker.yaml` and `compose.app.yaml`. Every connection comes from `.env`, and karta-app and the worker wait up to two minutes for their services at start. `scripts/db-setup.sh` prepares a managed PostgreSQL; `scripts/storage-setup.sh` creates a bucket and its CORS rules on any S3.

- **Admin panel overview and tools** (D-145): a dashboard home (`GET /api/stats`) with a getting-started checklist and a guided tour; a command palette (Ctrl+K / ⌘K); page headers with breadcrumbs, status badges and a ⋯ menu; row selection and bulk actions in the Jobs, Uploads, Exports, Layers and Users tables.
- **Audit log** (D-145): every change made through the admin API, and sign-ins, in `karta.audit_events`, shown to admins under Access › Audit log and listed by `GET /api/audit`. The worker's cleanup deletes entries older than `KARTA_AUDIT_RETENTION_DAYS` (default 365; 0 keeps them).
- **Live job updates** (D-145): `GET /api/events` streams job changes as server-sent events, from a trigger on `karta.jobs`; lists refresh as jobs change, and a notification bell lists finished and failed jobs. `GET /api/jobs` takes `mine=true`.

- **Layer › Data** (D-153): the rows and the map side by side with a resizable split; selecting, hovering and clicking link the table and the map; the selected feature under the map (attributes, area or length, Copy as GeoJSON, Edit); rows load as you scroll; resizable and hideable columns, density, filter chips, and "Only rows in the map view" (`bbox` on `GET /api/layers/{id}/items` and `…/count`).
- **Maps page** (D-152): each map's picture, private maps included (`GET /api/maps/{id}/thumbnail`, `panelThumbnailUrl`); search, a "Show" filter and sorting in the URL; a grid or list view, the list with bulk delete; actions in a ⋯ menu with "Open viewer" and "Copy viewer link" for public maps.
- **Explore** (D-150): light and dark themes, the painting behind the heading with counts, a grid or list view, keyword suggestions when nothing matches, "Sign in" and developer links, and on a layer's page breadcrumbs, a wide preview and "Use this layer" (links, QGIS, MapLibre). `GET /pub/catalogue` gains `counts`.
- **Sign-in page** (D-148): a painting after Klee's *Ad Parnassum* beside the form, also on the invitation and reset pages, and a link to the public catalogue when it is on. `GET /api/health` gains `catalogue: { title } | null`.

- **Deploy bundle** (D-147): each release attaches `kartacms-deploy-X.Y.Z.tar.gz`, which runs that version from the published images with Docker alone: the Compose presets, the files they mount, the backup and setup scripts, and an `.env.example` set to the version.

- **Recolourable icons** (D-149): sprite sets are built as signed distance fields by default, so a style can colour their icons (`icon-color`; "Icon colour" in the visual editor). Turn it off per set for logos and other icons with several colours. The Icons page links to the public-domain Temaki icons and states the upload limit, and previews are drawn from the uploaded SVG (`GET /api/sprite-sets/{id}/icons/{iconId}/svg`, signed-in users only).

### Changed

- **Sprite sets built before D-149** become recolourable at their next build. `PATCH /api/sprite-sets/{id}` also takes `sdf`, and its OpenAPI operation is `updateSpriteSet`, not `renameSpriteSet`.

- **The Compose presets pull the published images** (D-147). `karta-app` and `karta-worker` come from GHCR at `KARTA_VERSION` (`latest` when unset); to run your own code, build them with `docker compose -f deploy/compose.build.yaml build` and set `KARTA_APP_IMAGE=kartacms/karta-app:local` and `KARTA_WORKER_IMAGE=kartacms/karta-worker:local`.

- **PostgreSQL + PostGIS is `imresamu/postgis`** (D-147): PostgreSQL 18.7 and PostGIS 3.6.1 on Alpine, for amd64 and arm64. kartaCMS no longer builds or publishes `postgres-postgis`. A database created by the old image (PostGIS 3.7) can't be opened by this one: recreate the `postgres-data` volume. (This entry first offered to keep the old image through `KARTA_POSTGRES_IMAGE`. It was removed from GHCR on 25 December 2026, so that works only with a copy you already have.) The catalogue's keyword list shows each keyword's most common spelling.

- **The maps list moved to `/maps`**; `/` is the dashboard, reached through the logo (D-145, D-146). Bookmarks of `/` now open the dashboard.

- **Compose profiles are gone** (D-144, D-147). Set `COMPOSE_FILE=deploy/compose.dev.yaml` (development) or `COMPOSE_FILE=deploy/compose.yaml` (production) in `.env` instead of `COMPOSE_PROFILES`. `.env` now holds what the containers see: move `KARTA_DATABASE_URL`, `KARTA_MIGRATION_DATABASE_URL`, `KARTA_STORAGE_ENDPOINT`, `HATCHET_CLIENT_HOST_PORT`, `HATCHET_CLIENT_TLS_STRATEGY` and `KARTA_TEST_ADMIN_DATABASE_URL` with host addresses into `.env.dev` (see `.env.dev.example`), which only the dev servers and tests on the host read. karta-app reads Hatchet's REST address from `HATCHET_CLIENT_SERVER_URL`, as the worker does, instead of `HATCHET_CLIENT_API_URL`.

- **Styles page** (D-151): a layer's styles are tabs above the editor, the controls and the preview take half the width each, and the actions on a style are in a ⋯ menu.

- **New brand** (D-139): a tiled lowercase k in earth colours replaces the blue and orange K. Moss is the primary colour, headings are in Plus Jakarta Sans, links in running text are underlined, and the dark theme has a warm palette. Map drawing tools stay blue and the feature highlight orange.

- **List endpoints page** (D-143): `GET /api/jobs`, `/api/uploads`, `/api/exports` and `/api/layers` take `limit` (default 50), `offset`, `sort`, `q` and their filters, and answer `total`; an unknown parameter is `400 invalid_query`. Jobs are no longer capped at the 50 newest. `/api/layers` without `limit` still lists every layer.

### Fixed

- Typing on the sign-in, invitation and reset pages no longer redraws the painting beside the form at every key.
- The production smoke test expects recolourable sprites (D-149), whose icons carry a margin, at twice the 1x size in `sprite@2x.json`.

## [0.2.0] - 2026-12-22

The second batch: what people missed in daily use after 0.1.0. Replace a layer's data, CSV and KML uploads, email, a public catalogue, feature editing, backup and restore, column refresh, maps shared with roles, viewer search and measure, and single sign-on. The API only gains endpoints and fields. A 0.1.0 database can't be upgraded (see Changed).

### Added

- **Published images:** every version tag publishes `karta-app`, `karta-worker` and `postgres-postgis` to GHCR for amd64 and arm64, and creates the GitHub Release. Compose can run them without building: set `KARTA_APP_IMAGE`, `KARTA_WORKER_IMAGE` and `KARTA_POSTGRES_IMAGE`.

- **Replace a layer's data** (D-116 to D-118): upload a new file for an uploaded vector or raster layer from Layer detail. The layer keeps its styles, permissions, maps and URLs. Changes that would break row rules or drawing are refused unless allowed, published layers are rebuilt automatically, and Layer detail lists the files the data came from.

- **CSV, KML and KMZ uploads** (D-119): a CSV with longitude and latitude, x/y or WKT columns becomes a layer, in WGS84 or a coordinate system chosen on upload; rows without coordinates are skipped and counted. KML and KMZ become one layer per folder. Network links in KML are never followed.

- **Email** (D-120, D-121): with `KARTA_SMTP_URL` and `KARTA_MAIL_FROM` set, invite and reset links are emailed (the admin still gets the link, and sees whether sending worked), and the sign-in page offers "Forgot password?". Sign-in, the auth endpoints and forgot password are rate-limited per client address; set `KARTA_TRUST_PROXY=true` behind a proxy (Compose's `prod` profile does). Mailpit joins the `dev` profile.

- **Public catalogue** (D-122 to D-124): `/explore` lists public maps and layers, with search, keyword filters, thumbnails captured in the browser and a preview page per layer, once an admin turns it on in Settings › Catalogue. Layers and maps gain keywords, layers a contact. Pages carry preview tags for search engines and chat apps, and `robots.txt` and `sitemap.xml` follow the setting.

- **Feature editing** (D-125 to D-129): edit the attributes and geometry of upload layers on the Data tab, add and delete features, and draw points, lines and polygons on the map. Admins can always edit; a role gets "Can edit" per layer, limited to the rows its row rule reads. Conflicting edits are refused, every edit is logged in the Edit history, and tiles follow: a saved edit bumps the revision, and published layers are rebuilt. The worker now grants the app row access to the tables it creates (and, at start, to older ones).

- **Backup, restore and upgrade** (D-130, D-131): `scripts/backup.sh` backs up the database, the storage prefix and `.env`; `scripts/restore.sh` restores them onto a fresh or rolled-back machine. [`docs/operations.md`](docs/operations.md) covers both and how to upgrade between versions. CI proves the round trip on every change.

- **Refresh reads a table's columns again** (D-132): a column the table owner adds later reaches the layer. Refresh reports columns added, removed or retyped and styles that read a gone column; it asks before removing a row rule, the feature-id column or the time attribute that uses one. Rebuild on a published layer refreshes first, and the permissions lists mark rules that no longer fit.

- **Share maps with roles** (D-133): the Share dialog has a Roles section. Members of a role see the map in their list and open it read-only, in the panel and in the viewer at `/m/<slug>` with their own account. They read each layer as their role allows, row rules included; an admin's share also lets them read the layers their role can't, after a confirmation that lists them. Map owners can share their own maps with roles that already read every layer.

- **Search, measure and PNG in the map viewer** (D-134 to D-136): admins choose which text attributes of a layer are searchable, and readers of a map find its features by them, as their access allows. Setting `KARTA_GEOCODER_URL` adds place search; Karta calls the geocoder itself and is off by default. The viewer also measures distances and areas and downloads the current view as a PNG.

- **Single sign-on** (D-137): set `KARTA_OIDC_ISSUER`, `KARTA_OIDC_CLIENT_ID` and `KARTA_OIDC_CLIENT_SECRET` to let people sign in with Keycloak, Entra ID, Google Workspace or any OpenID Connect provider. Existing users are matched by verified email; password sign-in stays. Optionally, new users get an account with a non-admin default role, and provider groups map to Karta roles at every sign-in. `GET /api/health` gains `sso`.

### Changed

- **Database migrations rewritten** (D-138): each table, enum and function is now created once, in its final form, in the migration that introduced it: 23 migrations instead of 32, building the same schema. **A 0.1.0 database can't be upgraded:** start 0.2.0 with a new database and storage prefix.

## [0.1.0] - 2026-12-22

The first release. It covers the version 1 scope: publishing spatial data. [`docs/status.md`](docs/status.md) lists what shipped per milestone, the known limitations and what is out of scope.

### Added

- **Layers from PostGIS:** register an existing table or view as a layer without altering it, and serve it as live vector tiles through OGC API Tiles. Tile requests are checked against an in-memory catalog cache, with no extra database round trip.
- **Uploads:** GeoPackage, GeoJSON, FlatGeobuf and zipped Shapefile go straight to object storage. The worker loads each into the `karta_data` schema and registers a layer.
- **Raster layers:** GeoTIFF, JPEG 2000, Erdas Imagine and ASCII grid uploads become a Web Mercator COG and raster PMTiles. Imagery is served as OGC map tiles. Data rasters are coloured in the browser (colour relief, hillshade) with a value readout.
- **Remote layers:** raster XYZ, WMS, vector tile, TileJSON and PMTiles sources. An optional proxy adds an encrypted upstream secret and kartaCMS permissions, and refuses internal and private addresses.
- **Three serving modes per layer:**
  - live;
  - cached in PostgreSQL, with a maximum age and scheduled purging;
  - published as a PMTiles build, with signed download URLs and builds that are never overwritten.
- **Styles:** several MapLibre styles per layer, edited visually or as JSON, plus sprite sheets from icon sets, bundled and uploaded fonts built into glyphs, and read-only styles shaped like the OGC API Styles draft.
- **Maps:** several layers over a chosen basemap, served as one MapLibre style. A map can be public or shared with a map key, and opens in an embeddable viewer at `/m/{slug}`.
- **Users and permissions:** invite links, roles, and layer-level read access. Row rules narrow live layers and are compiled into the tile and feature SQL. Switching a layer with row rules to cached or published fails closed.
- **API keys:** personal and map keys read tiles and can be exchanged for short-lived tile tokens.
- **OGC API Features:** read-only features per layer (Core, CRS, Queryables) under the same access rules as tiles. The admin panel has a Data tab.
- **Exports:** GeoPackage, GeoJSON, CSV, Shapefile, FlatGeobuf and KML. Choose the coordinate system, and narrow by area, rows and attributes. Exports need their own `export` permission, and files are fetched through signed URLs.
- **Jobs:** kartaCMS keeps the job record, and Hatchet runs the work. Activity › Jobs shows progress, with retry and cancel. The `cleanup` and `tile_cache_sweep` schedules can be switched off, which also removes them on Hatchet's side (D-112).
- **API reference:**
  - `/api/openapi.json` and `/pub/openapi.json` are generated from the routes and checked against real responses;
  - one set of error codes and response shapes (D-111);
  - a `/docs/api` page in the panel.
- **Deployment:** one Compose file. The `dev` profile runs the worker against host dev servers; the `prod` profile runs the built images behind Caddy. Database roles are not superusers, and all configuration comes from the environment.
- **Conformance:** the official OGC API Tiles and Features test suites run in CI. One suite defect is an allowed failure (see `docs/status.md`).

### Security

- Access-control review fixes before release (D-113):
  - a map with an active map key is edited only by admins;
  - an export can be downloaded only under the access rule it was made with (admins are exempt);
  - callers under a row rule get no whole-table counts or extents;
  - row-rule validation never throws;
  - an unreadable layer looks the same as a missing one when a map is saved.
- Vulnerabilities are reported privately, as [`SECURITY.md`](SECURITY.md) describes.

[Unreleased]: https://github.com/mikoding9/kartacms/compare/v0.19.0...HEAD
[0.19.0]: https://github.com/mikoding9/kartacms/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/mikoding9/kartacms/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/mikoding9/kartacms/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/mikoding9/kartacms/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/mikoding9/kartacms/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/mikoding9/kartacms/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/mikoding9/kartacms/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/mikoding9/kartacms/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/mikoding9/kartacms/compare/v0.10.3...v0.11.0
[0.10.3]: https://github.com/mikoding9/kartacms/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/mikoding9/kartacms/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/mikoding9/kartacms/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/mikoding9/kartacms/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/mikoding9/kartacms/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/mikoding9/kartacms/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/mikoding9/kartacms/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/mikoding9/kartacms/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/mikoding9/kartacms/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/mikoding9/kartacms/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/mikoding9/kartacms/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/mikoding9/kartacms/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/mikoding9/kartacms/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/mikoding9/kartacms/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/mikoding9/kartacms/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/mikoding9/kartacms/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/mikoding9/kartacms/releases/tag/v0.1.0
