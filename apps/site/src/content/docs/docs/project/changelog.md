---
title: Changelog
description: What each release of Karta added, in short, with links to the full notes.
---

What each release added, newest first. The [full changelog](https://github.com/mikoding9/kartacms/blob/release/CHANGELOG.md) has every change, the API changes, and what to do before you upgrade. **Read its upgrade notes and make a backup before each upgrade.**

## 0.19.3

3 January 2027. Layers styled in QGIS keep their look.

- **Bring your QGIS styles.** Save your layers with their styles in one GeoPackage and upload it. Colours, categories, classes, outlines, widths and dashes come along, as normal styles that you can change. [How to do it](/docs/guides/upload-a-file/#styles-from-qgis).
- **You see what didn't come along,** layer by layer. Labels, rule-based styles and patterns are not copied yet.
- **Before you upgrade:** from 0.19.0 or later, set the new version, then pull and start. Nothing else changes.

## 0.19.2

2 January 2027. Loading a file works in more cases.

- **Choose the coordinate system** of any vector file, by name or EPSG number. You rarely need it: most files name theirs.
- **No `.prj`? No second upload.** When a file doesn't say which system it uses, Karta asks, and then loads the file it already has.
- **GeoJSON in metres** is no longer read as longitude and latitude. Karta asks for its system instead.
- **GeoJSON with mixed fields.** A file failed to load when one field had numbers in some places and text in others. Now that field becomes text.
- **Before you upgrade:** from 0.19.0 or 0.19.1, set the new version, then pull and start. Nothing else changes.

## 0.19.1

2 January 2027. A small fix for the worker.

- **A stop is always heard.** When Docker stopped or restarted the worker, it sometimes didn't react and was killed after 10 seconds. A running job then lost one of its attempts. Now the worker hands its jobs back.
- **Before you upgrade:** from 0.19.0, set the new version, then pull and start. Nothing else changes.

## 0.19.0

2 January 2027. Karta needs one service less. The job queue is now in its own PostgreSQL.

- **Two services instead of three:** PostgreSQL with PostGIS, and S3-compatible storage. Hatchet, which kept the queue until now, is gone. Karta now uses [Workhorse](https://github.com/stablemates/workhorse), an open-source library that keeps its jobs in PostgreSQL.
- **An easier first start.** There is no access token to make. After `.env`, it is `docker compose up -d`.
- **Less work at rest.** While nothing happened, PostgreSQL had 2.6 transactions a second in our test, instead of 52 with 0.18.0.
- **A job and its record are written together,** so neither can be there without the other.
- **Jobs survive a restart of PostgreSQL.** They wait for it, or begin again.
- **Taking turns.** When several people load files or build layers, one long list no longer holds up the others.
- **Before you upgrade:** this version needs [a few steps more than usual](/docs/operate/backup-restore-and-upgrade/#from-0180-or-older-to-0190). Make a backup first. Jobs that have not finished are marked as failed, and you can start them again.

## 0.18.0

2 January 2027. Karta works on AWS, and asks much less of a server while nothing happens.

- **AWS:** Karta runs with Amazon S3 and Amazon RDS. The address for S3 in our guide was wrong, and `karta-app` didn't accept the certificate of RDS. Both are fixed, and there is a [preset for storage at a provider](/docs/operate/docker-compose/).
- **Less work at rest.** An open admin panel, webhooks and the bundled Hatchet ask the database less often.
- **News arrives sooner.** The bell shows a failed schedule or a stopped webhook within about a second.
- **Moving through a heavy live layer** costs the database less: tiles that nobody waits for any more are stopped.
- **A slow database** no longer makes a running job fail.
- **Before you upgrade:** take the new files in `deploy/`. If a database address has `sslmode=require`, read the [upgrade notes](https://github.com/mikoding9/kartacms/blob/release/CHANGELOG.md).

## 0.17.0

1 January 2027. Small fixes on the map, newer parts, and less old code.

- **Popups on dark maps** have an arrow in their own colour. It was white.
- **An area under the pointer is lit evenly,** without darker stripes inside it.
- **Custom tools** are no longer marked "Experimental" in the panel. How Karta speaks with a tool can still change before 1.0.
- **Before you upgrade:** if your version is older than 0.13.0, upgrade to 0.16.0 first and start it once. Otherwise there is nothing to do.

## 0.16.0

30 December 2026. An example, a template and a guide for building custom tools of your own.

- **Build a tool with an AI agent.** The guide [Write a custom tool](/docs/guides/write-a-custom-tool/) has a text to give to your agent, sample data, and a small example to copy. Custom tools are experimental, and for a Karta that you run yourself.
- **Areas stay areas.** A GeoJSON file that mixes areas of one part and of several, such as countries with islands, was taken as a layer of mixed shapes. Upload such a file as a new layer to change it.
- **See the visitor's page of every map** in the editor, as on a desktop or a phone.
- **Integrations** is one page for webhooks and tools.
- **Before you upgrade:** the tool "Available land for wind or solar" now comes from [karta-energy](https://github.com/mikoding9/karta-energy). [If you use it](/docs/operate/custom-tools/#upgrade-or-remove-it), change two lines.

## 0.15.0

30 December 2026. Custom tools speak a published standard, and a map leads back to where you were.

- **Back to your map.** Maps in the menu brings you back to the map you were working on, with the changes you haven't saved.
- **Upload data from the map editor.** Add layers has Upload data, and when the upload is done, one click puts the new layer on your map.
- **Custom tools** (experimental) use OGC API - Processes, a published standard, to speak with Karta.
- **Safer CSV files.** Text that a spreadsheet would run as a formula now gets an apostrophe in front.
- **Before you upgrade:** if you use custom tools, upgrade them together with Karta. Without them there is nothing to do.

## 0.14.0

30 December 2026. A storage limit for a whole installation.

- **One limit for everyone together.** Whoever runs a Karta can set the most that it may store. When it is full, new files are refused with a clear message, and what is there stays.
- **See what is used.** Admins get a Storage card on the dashboard, and the numbers are in the metrics too.
- **Scripts can ask how much room is left** before they send a file, with an API key.
- **Safer setup scripts.** They no longer show database passwords to other people who have a login on the same machine.
- **Before you upgrade:** upgrade the app and the worker together, and take the new deploy files and scripts.

## 0.13.0

30 December 2026. Layers from rasters, recipes to share, and custom tools.

- **Which land isn't too steep?** A recipe can now start from a raster of heights. It works out how steep the ground is, and draws areas or lines at the values you choose. [An example](/docs/guides/make-a-layer-from-other-layers/#a-second-example-land-that-isnt-too-steep) goes through it.
- **Numbers from a raster.** Add the average height, or how steep it is, to each district or field.
- **Use a recipe again.** Save it as a file, and open it with other layers, also in another Karta.
- **Custom tools, experimental.** Whoever runs a Karta can add calculations of their own as steps. [Add a custom tool](/docs/operate/custom-tools/) starts with one for wind and solar, and [Write a custom tool](/docs/guides/write-a-custom-tool/) shows how to make one.

- **Files that nothing uses are easy to find.** The Uploads page shows which layers use each file, and what can go. Deleting a layer now deletes its file too, unless you untick the box.
- **For those who run Karta for others:** several installations can share one Hatchet, an instance can be removed again, and the first password can be temporary.
- **Before you upgrade:** older files of layers whose data was replaced more than once are deleted a day after the upgrade. The present file and the one before stay. Over HTTPS, everyone signs in once more.

## 0.12.0

29 December 2026. New layers from the ones you have.

- **Make a layer from other layers.** Which schools are within 2 km of a flood zone? How many trees does each park have? Choose the steps, and Karta makes a layer with the answer. [Make a layer from other layers](/docs/guides/make-a-layer-from-other-layers/) goes through an example.
- **It stays current.** When one of its layers changes, Karta makes it again. Its styles, maps and permissions stay.
- **You see where it came from.** The layer's page names its sources and says whether it is up to date.
- **Your AI agent can do it too,** with one new tool.
- **For scripts,** this part of the API is marked experimental: you can use it, and it may still change.

## 0.11.0

29 December 2026. Maps made with an AI agent of your own.

- **Your AI agent can make maps.** Give it your server's address and an API key, and tell it what the map should show. Every Karta has a guide for agents, and the API keys page has the text to copy. New maps are private until you share them. [Make maps with an AI agent](/docs/guides/make-maps-with-an-agent/) has the guide.
- **Or connect it over MCP,** so that it has tools for layers, styles and maps. An agent can't delete anything, and it can't change what is public. [Connect an agent](/docs/guides/connect-an-agent/) says how.
- **Popups fit on a phone,** and numbers in them read as they were written: 5.2, not 5.199999809265137.
- **Links in a map's texts** can lead to your other maps, or change the filters of the same map.
- **Safer on a server.** A lost database connection no longer stops Karta, and a job that starts again isn't disturbed by its first run.
- **Cached tiles take less work and less space.** The cache is emptied once when you upgrade, and fills again by itself.

## 0.10.3

28 December 2026. Faster maps, and less work for the server.

- **Maps show something at once.** The title comes first, then the panels, then the data. On a slow phone, the data comes more than a second sooner.
- **Large layers open from far.** In live and cached layers of more than about 100,000 polygons, those smaller than a pixel are thinned out. Zoom in to see them all.
- **Published layers load less.** A visitor's browser keeps their tiles for a week. A rebuild still shows at once.
- **The panel opens with a third less to download,** and says when the worker has stopped.
- **Uploads load faster,** and publishing many layers no longer starts all the work together.
- **Less disk space.** The images are smaller, and logs and old job records are limited.

After the upgrade, you can remove the images of the old version. [Upgrade Karta](/docs/operate/backup-restore-and-upgrade/) says how.

## 0.10.2

28 December 2026. What three people new to Karta stumbled over.

- **The worker starts again after the machine restarts.** Before, it stayed off, and uploads and publishing waited. The fix is in the new files, so unpack them too.
- **A warning for a field that isn't there.** When a style or a map reads a field that the layer doesn't have, Karta saves it and says so.
- **The exact area of a layer** for tables up to 64 MB. A point in the wrong place no longer keeps the map zoomed out after you delete it and refresh the layer.
- **Unsaved details are not lost.** Karta asks before you leave a layer's page.
- **An easier first start.** The step that makes Hatchet's token waits until Hatchet is ready.

## 0.10.1

28 December 2026. For larger installations, and a quieter restart for all.

- **Two copies of the app share the work.** With the bundled Caddy, one of them got nearly every request before. If one stops, the other takes over.
- **A quick restart is no longer seen.** Caddy holds requests for up to 5 seconds instead of answering with an error.
- **Metrics for busy maps.** They say how long public requests wait for the database, and why some are turned away.

After unpacking the new files, restart Caddy once: `docker compose restart caddy`.

## 0.10.0

28 December 2026. Maps made by hand: what a map needed JSON for can now be set in the forms.

- **Several drawings in one style.** A glow under a line, a white edge around a shape, names from a certain zoom. Each drawing has its own features, zooms and place in the legend.
- **Better labels and lines.** Labels have a place, a second line and an order for when there is no room for all. Lines can be dashed, dotted, soft or beside their own place.
- **Raised buildings and heat maps,** without JSON.
- **Colours as you want them.** Type the edges of classes, change any colour by hand, let colours run smoothly, and give up to 50 values a colour. Charts can have colours of their own.
- **A neater map editor.** The drawers stand in the order you work in, and choices that belong together look like it. The arrow keys move a panel on the page.
- **Your own picture for a map.** Saving the map no longer replaces it.
- In Safari, a map's page with panels at the side and a globe is no longer drawn stretched.

Styles and maps from earlier versions stay as they are.

## 0.9.0

27 December 2026. Quality before 1.0: an API you can build on, safer defaults, and fewer traps.

- **An API you can build on.** The reference says which operations are stable, and they change only by additions from now on. Some names changed to get there, so scripts written for 0.8 need a look.
- **Safer by default.** A new installation gets random passwords from one command. Karta doesn't start on a public address with an example password. Storage keys can each do only what their work needs. Release images are signed.
- **Maps made by hand.** Size from a field and size that grows with zoom in the style form, earlier versions of a map to go back to, and many rough edges of the editor gone.
- **Fewer traps.** The Back button asks before it loses changes. Karta asks before a row rule leaves a public map showing every row. A large layer says why its map is empty and offers to publish it. A CSV from Excel loads.
- **Faster.** A map opens about a second sooner on a slow phone, and a large map opens in the editor in half the time.
- **Phones.** A tap no longer opens the hover label under the popup, and the opened sheet of a map's page lies over the map and leaves its size alone.
- A row rule on a time was applied in UTC, not in your time zone. Look at such rules after the upgrade.

Read the upgrade notes in the full changelog first. There are more of them than usual.

## 0.8.2

26 December 2026. Security fixes. Upgrade soon if strangers can reach your Karta.

- Many or slow requests from outside no longer keep people from signing in, and made-up invite links or slow name servers no longer hold up the server.
- An uploaded zip can no longer fill the worker's memory.
- The server of a vector basemap gives only the basemap: it can't add words or links to your map, and gets no token.
- A map's picture and an export's estimate no longer tell people under a row rule about rows that they can't see.
- A cached layer never shows replaced data again.
- The bundled PostgreSQL no longer restarts by itself.

Read the upgrade notes in the full changelog first, above all if you have a proxy of your own.

## 0.8.1

26 December 2026. Fixes.

- Numbers and charts that follow the map no longer stay empty until the visitor moves it.
- Large vector tiles are compressed behind any proxy, not only behind the bundled Caddy.
- A chart has the map's colour for every value, also for one the style colours as "all others".
- A job waits up to a day for a free worker. After five minutes it was dropped.

## 0.8.0

26 December 2026. Numbers, charts and filters on a map's page.

- [Add numbers and charts](/docs/guides/design-a-map/#add-numbers-charts-and-filters) of a layer to a map's page: bars, a pie, a ring, one bar in parts, a histogram or a line over time. They follow what is in view.
- Visitors can filter the map by values, numbers, dates or a switch, or with a click on a part of a chart, and send the filtered map as a link.
- The ready-made page Dashboard starts with a number, a chart and a filter of your layers.
- Renaming a field renames it in the pages of maps too.

## 0.7.2

26 December 2026. Fixes for the map builder.

- Long texts in a bar at the top or bottom of a map's page are no longer cut off.
- The title of the ready-made page Minimal can be read on dark maps.
- With the dark theme on, the map editor shows a map's page as your visitors see it.

## 0.7.1

26 December 2026. Several Karta instances can share one PostgreSQL server.

- `scripts/db-setup.sh --instance NAME` gives each instance a database and logins of its own. None can reach another's data.
- Optional limits for one instance: database connections, tasks at once, and memory.
- `scripts/db-setup.sh` works again on managed PostgreSQL services, where the admin is not a superuser.

If you run one Karta, nothing changes.

## 0.7.0

26 December 2026. A map builder: every map can have a page of its own.

- A full-screen map editor with undo and redo, and a live preview in another tab or on your phone.
- Panels anywhere around the map, with titles, texts, pictures, buttons, a layer list, a legend and more.
- Colours, fonts and CSS for each map, with ready-made pages and looks to start from.
- Layers and basemaps can look different on each map. A map can also have a globe or 3D terrain.
- Popups in your own words, saved views, and an opening flight.
- Unsaved changes to a map are kept, so you can close the tab and go on later.
- People who sign up can publish their maps, if you allow it. An admin chooses what the public catalogue lists.

**Before you upgrade:** what a publisher makes public from now on is listed in the catalogue only after an admin says so. To list everything public as before, turn on **Also list what publishers make public** in **Settings › Catalogue**.

## 0.6.0

25 December 2026. Photos on features, sign-in with GitHub, a catalogue that looks like yours, and a calmer panel.

- Features can carry photos and PDFs, added one by one or many at once from a zip.
- People can correct data in registered PostGIS tables, after the owner of the table and an admin allow it.
- Sign-in with GitHub or another OAuth 2.0 provider, besides OpenID Connect.
- A team of their own for each new account, and a storage limit for each person. Both are off by default.
- A person can be deleted together with their data.
- The public catalogue takes your name, logo, picture and colour, featured maps, an About text and links.
- Descriptions and text fields can use Markdown.
- The admin panel is easier to read. A layer has a **Fields** tab, API keys show when they were last used, and basemaps have pictures.
- Background work can run in a container of its own.

**Before you upgrade:** if you use single sign-on, rename its settings from `KARTA_OIDC_*` to `KARTA_SSO_*` and add `KARTA_SSO_TYPE=oidc`. Karta does not start until you do. If you run replicas with the role `api`, one replica needs the role `background`.

This release also closes a hole in single sign-on. In versions 0.2.0 to 0.5.0, with a default role or a role map, signing in could make an account although that was turned off. The full changelog says what to check.

## 0.5.0

24 December 2026. Data that stays fresh and is easier to correct.

- A layer can reload from a web address every hour, day or week.
- Webhooks tell other systems when a layer or map changes.
- Maps have layer groups, and can show only some rows of a layer.
- The fields of an uploaded layer can be added, renamed and removed, and can have rules such as "required" or a list of choices.
- A layer can start empty, for you to draw in.
- An edit to a feature can be undone from its history.
- A Content Security Policy, and metrics for Prometheus.

After upgrading, rebuild published point layers. Before this release they lost points when zoomed out.

## 0.4.0

24 December 2026. Maps that are easier to read, and real teams.

- Popups with readable field names, and a legend for each layer.
- Four fixed roles, and teams that say who works with which layers. The roles of 0.3.0 become teams.
- Publishers load and publish their team's data without an admin.
- API keys that can change data, for scripts.
- Better filters and sorting on the Data tab, and filters in OGC API – Features.

## 0.3.0

23 December 2026. The admin panel, and running Karta.

- A new look, with a dark theme.
- A dashboard, a command palette, an audit log and live job updates.
- Compose files for one machine or several, and a download with each release that runs Karta without the source code.

A 0.2.0 database cannot be opened by the included PostgreSQL of this release. The full changelog says what you can do.

## 0.2.0

22 December 2026. What people missed after the first release.

- Replace a layer's data and keep its styles, permissions and addresses.
- CSV, KML and KMZ uploads.
- Feature editing, a public catalogue, and maps shared with groups of people.
- Search, measuring and picture downloads in the map viewer.
- Email, single sign-on, and backup and restore.

A 0.1.0 database cannot be upgraded. Start with a new one.

## 0.1.0

22 December 2026. The first release: layers from PostGIS and from files, three ways to serve them, styles, maps, sharing, permissions, exports, and the OGC APIs.
