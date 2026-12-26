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

## To be fixed before version 1.0

These are small, and they catch people. Until they are fixed, here is what to do.

- The browser's Back button leaves a page without asking about unsaved changes. Save first.
- A new installation has no `KARTA_SECRETS_KEY`. Without it, a webhook, a remote layer with a secret and a schedule with a header are refused. Set it as [Settings](/docs/operate/settings/) says.
- A row rule added to a layer does not close public maps that show the layer. They still show all of it. Make those maps private, or take the layer off them.
- A large live layer, from about a million features, can stay empty when seen whole. Zoom in, or publish the layer.
- A CSV file must be UTF-8. Save it as "CSV UTF-8" first.
- Only admins see Duplicate on a map.
- **Files**, **Exports** hides Download without a reason when an export has expired or your access has changed.
- A time in a row rule has no time zone shown.
- For a database view, Karta does not check that the key column is unique. A key that repeats gives wrong popups.
- An earlier version of a map cannot be deleted by hand. It goes by age.
- The map viewer was tested in three browser engines and at phone sizes, but not yet on a real phone.

## Data

- In a registered table, features can be corrected, not added or deleted.
- A replaced or reloaded file removes the edits, photos and PDFs of the layer. Karta asks first.
- Excel files are not read. Save them as CSV.
- From KML, only the name, the description and the shape are read.
- A file with several tables needs the table's name, typed by hand, when it replaces a layer's data.
- One export holds one layer. Remote layers cannot be exported.
- Rasters in NetCDF or HDF are refused. A new raster layer cannot be made from a web address.
- Field rules guide the form. A replaced file can bring values that break them.
- The storage limit counts the files people send. Tables, tiles and exports come on top: plan for 3 to 5 times the files.

## Serving

- Row rules work on live layers only, and cannot refer to the person who is looking.
- Live tiles are database queries. For many visitors at once, use cached or published mode.
- Each edit of a published layer builds the whole file again.
- Remote and raster layers have no cached mode.
- The tile cache has no size limit. It empties by age.
- In large published layers of points, tiles far out show only some of the points.
- The OGC API is read only, and cannot sort.
- Without internet access, maps have no background until you add a basemap of your own.

## Maps

- A filter on a map is for display, and does not protect data.
- The legend and the starting view follow the whole layer, not the filter.
- Remote and picture layers have no legend.
- Uploaded fonts do not work on top of a vector basemap. The basemaps that come with Karta are vector basemaps.
- Chinese, Japanese and Korean, and scripts such as Devanagari and Khmer, are drawn in a font of the reader's device, whatever font the style names.
- A map has a globe or 3D terrain, not both.
- Numbers and charts are added up from the table at each new view. On layers of many millions of rows, the larger charts can take too long and are refused.
- Numbers and charts of a published layer come from its table, which can be newer than the map.
- There is no time slider, and no chart of two fields against each other.
- Two people cannot edit one map at the same time.

## People

- There are four fixed roles. You cannot make your own.
- Someone can be in at most 20 teams, and only admins manage teams.
- One sign-in provider at a time.
- A change of teams can take up to 5 minutes to reach open maps.
- The access level of an API key cannot be changed. Make a new key.

## Running it

- The scripts back up the included PostgreSQL only. They do not encrypt or rotate backups.
- The included PostgreSQL, storage and Hatchet do not encrypt their connections. Keep them on one machine or a private network.
- Karta limits sign-in attempts, password guesses, bad API keys and the searches of the map viewer. Each copy of `karta-app` counts for itself. For tiles and everything else, use what stands in front of Karta.
- Email that cannot be sent is not tried again.
- [Memory](/docs/operate/requirements/#memory) was measured on a Mac with limits, not on a rented server. There are no figures for processor use.
- Before version 1.0.0, a release can change the API. The changelog says how.
