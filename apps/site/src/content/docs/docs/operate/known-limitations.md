---
title: Known limitations
description: "What is missing or limited in the current version."
---

What Karta does not do, or does only in part, so that you can plan for it. The [full list](https://github.com/mikoding9/kartacms/blob/release/docs/status.md#known-limitations-and-open-items) in the product repository has every detail, and says for each point whether it will change.

## Not in version 1

- Serving WMS or WMTS.
- Map pictures made on the server.
- Tiles in a projection other than Web Mercator.
- Several separate organisations in one installation.
- A Helm chart for Kubernetes.
- Styles in the SLD format.

## Data

- In a registered table, features can be corrected, not added or deleted.
- A replaced or reloaded file removes the edits, photos and PDFs of the layer. Karta asks first.
- Excel files are not read. Save them as CSV.
- A CSV file that is not UTF-8 is read as Windows-1252. You cannot choose another encoding. If letters look wrong, save the file as UTF-8.
- For a large database view, Karta may not be able to check that the key column is unique, and says so. A key that repeats gives wrong popups.
- From KML, only the name, the description and the shape are read.
- A file with several tables needs the table's name, typed by hand, when it replaces a layer's data.
- One export holds one layer. Remote layers cannot be exported.
- Rasters in NetCDF or HDF are refused. A new raster layer cannot be made from a web address.
- A [layer made from other layers](/docs/guides/make-a-layer-from-other-layers/) has no preview before it is made. It is always points, lines or areas, never a raster.
- Areas made from a raster have edges like steps, along its cells.
- Such a layer keeps all its rows when a source gets a row rule later. Karta names it before the rule is saved.
- A renamed field in a source stops the recipe that uses it, until someone edits the recipe.
- A layer made from a registered table sees changes by other programs only after that table's layer is refreshed.
- Field rules guide the form. A replaced file can bring values that break them.
- The storage limit counts the files people send, and layers they make from other layers. A person can pass it once, by at most one such layer. Other tables, tiles and exports come on top: plan for 3 to 5 times the files.
- The limit for a whole installation counts the same, of everyone together. It is not a limit on the disk. Files sent again after they were deleted can take up to 3 times the limit for about an hour and a half, and layers made from other layers for several people at the same moment can each take the room that was left.
- The figure for object storage in the metrics is an estimate from Karta's records. Karta does not measure the bucket.
- An uploaded file that no layer uses is kept, and counts, until someone deletes it. `KARTA_UNUSED_UPLOAD_DAYS` deletes such files after a number of days, and is off by default.
- Nothing finds a file in the storage that has no record in Karta, which a crash during an upload can leave.

## Serving

- Row rules work on live layers only, and cannot refer to the person who is looking.
- A row rule does not close public maps that show the layer. Karta names them and offers to make them private. If you leave them public, they show every row.
- Live tiles are database queries. For many visitors at once, use cached or published mode.
- A large live layer of points or lines, from about a million features, can stay empty when seen whole. Karta says so and offers to publish the layer.
- Each edit of a published layer builds the whole file again.
- Remote and raster layers have no cached mode.
- The tile cache has no size limit. It empties by age.
- In large published layers of points, tiles far out show only some of the points.
- In live and cached layers of more than about 100,000 polygons, tiles far out leave out many of those smaller than a pixel. A map's filter works on what is left. Zoom in to see them all.
- The OGC API is read only, and cannot sort.
- Without internet access, maps have no background until you add a basemap of your own.

## Maps

- A filter on a map is for display, and does not protect data.
- The legend and the starting view follow the whole layer, not the filter.
- Remote and picture layers have no legend.
- Uploaded fonts do not work on top of a vector basemap. The basemaps that come with Karta are vector basemaps.
- Chinese, Japanese and Korean, and scripts such as Devanagari and Khmer, are drawn in a font of the reader's device, whatever font the style names.
- A map has a globe or 3D terrain, not both.
- The style form cannot choose an icon by a field.
- Nobody can click a heat map or read a popup from it.
- Flat drawings lie under raised shapes, and labels stand at the height of the ground.
- A line with a large offset can be cut where two map tiles meet.
- Numbers and charts are added up from the table at each new view. On layers of many millions of rows, the larger charts can take too long and are refused.
- Numbers and charts of a published layer come from its table, which can be newer than the map.
- There is no time slider, and no chart of two fields against each other.
- Two people cannot edit one map at the same time.
- Earlier versions of a map are deleted one at a time.

## People

- There are four fixed roles. You cannot make your own.
- Someone can be in at most 20 teams, and only admins manage teams.
- One sign-in provider at a time.
- A change of teams can take up to 5 minutes to reach open maps.
- The access level of an API key cannot be changed. Make a new key.

## Running it

- The scripts back up the included PostgreSQL only. They do not encrypt or rotate backups.
- The included PostgreSQL and storage do not encrypt their connections. Keep them on one machine or a private network.
- Karta limits sign-in attempts, password guesses, bad API keys and the searches of the map viewer. Each copy of `karta-app` counts for itself. For tiles and everything else, use what stands in front of Karta.
- Karta cannot tell whether the numbers of a [custom tool](/docs/operate/custom-tools/) are right, and a tool can fill the disk. How Karta speaks with tools can still change before version 1.0.
- Email that cannot be sent is not tried again.
- The job queue has no page of its own. The panel shows the jobs, and [a query](/docs/operate/monitoring/#look-into-the-job-queue) shows the queue.
- The job queue depends on [Workhorse](https://github.com/stablemates/workhorse), a young library: its first release was in September 2026. Karta uses one fixed version of it, which is tested with each release.
- If a worker cannot reach PostgreSQL for more than a minute, another one takes its job. Both can then work on it for a while. Only one result is kept.
- An installation from before 0.9.0 has no `KARTA_SECRETS_KEY` unless you set it. Without it, a webhook, a remote layer with a secret and a schedule with a header are refused. Set it as [Settings](/docs/operate/settings/) says.
- After a restore, a registered table that you had unlocked for editing can be locked again. Unlock it again.
- [Memory](/docs/operate/requirements/#memory) was measured on a Mac with limits and on two small servers at AWS, not with other providers. Both tests were made before 0.19.0, with a separate job queue. There are no figures for processor use.
- Before version 1.0.0, a release can change the API. The changelog says how.
