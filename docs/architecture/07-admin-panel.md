# Admin panel: screens and navigation

The agreed structure. Each heading is one item in the sidebar, in order. Visual design is left for the implementation phase.

## Before login

- **Login**: email and password (better-auth). The first admin comes from env variables at first start.
- **Shared map viewer**: a public page for a shared map.

## Maps (home screen)

- **Maps list**. On a new install it prompts to add a layer. New maps are private until shared (D-054).
- **Map editor**: live preview canvas; layers (order, visibility, opacity, style); basemap picker; share (public or by key).

## Layers

- **Layers list**
- **Add layer**: from a PostGIS table, an upload, or a remote source. The PostGIS list shows only the tables kartaCMS's database roles can read, and when it finds none it says that the database owner must grant access (D-047).
- **Layer detail**: metadata; data table; styles and style editor, with a live preview over the default basemap; publishing (mode, builds, cache and its maximum age); permissions; exports.
  - A **Refresh** button bumps the layer's revision after data was changed outside kartaCMS (D-042).
  - Switching a layer that has row rules to cached or published asks for confirmation and fails closed (D-055). The dialog lists the affected roles: each loses access to the layer, unless the admin grants it whole-layer read in the same dialog. Only admins can do it.
  - While a layer is cached or published, adding a row rule is disabled, with the reason shown.

## Assets

- **Icons and sprite sets**: upload SVG icons.
- **Fonts**: built-in and uploaded.
- **Basemaps**: vector styles and raster tiles, including ones that need a key. A new install has OpenFreeMap Liberty (default), Positron and Dark (D-046). The last default cannot be removed.

## Activity

- **Jobs**: status, progress, errors, retry.
- **Uploads**

## Access (admins only)

- **Users**
- **Roles and permissions**: per layer, with row rules for layers in live mode.
- **API keys**. Where a key is revoked, the screen states that it stops working within about 5 minutes at worst, usually within seconds (D-044).

## Settings (admins only)

- **Instance**: public addresses, storage, default basemap.
- **About**: version, licence.

The map editor and the layer detail are where most of the work, and most of the frontend effort, will be.

## Built so far (Milestone 1)

The SPA is `apps/karta-app/web`. Milestone 1 has Login, the Maps home screen (empty until maps exist), the Layers list, Add layer from a PostGIS table, and the Layer detail without styles, publishing, permissions or exports. The sidebar shows only the screens that exist.

- **Session**: `/api/me` decides whether you are signed in. Any later `/api` answer of 401 means the session ended and sends you to the login page, which returns you to where you were (`?next=`, same-origin paths only). Accounts are created by an admin; there is no sign-up.
- **Admins and others**: every change needs an admin (D-045). Other users see the same screens with the change actions hidden or disabled.
- **Add layer**: the list shows what the server's introspection reports, and explains problems before you register: no SRID, no or a composite primary key, a view that needs a key column, several geometry columns.
- **Map preview** (MapLibre GL JS) loads `/pub/layers/{slug}/style.json`, with a basemap picker remembered for the browser session, a fit-to-layer button and a popup with the clicked feature's properties.
  - **Tile token** (D-044): the SPA exchanges its session once for a tile token, shares it between maps and refreshes it a minute before it expires. MapLibre sends it as `Authorization: Bearer` only to `/ogc/` and `/pub/` on the SPA's own origin, never to a basemap's host. A 401 on the style or the layer's tiles fetches a new token and retries once.
  - The style's tile URLs are absolute on the public app URL, so **the public app URL must be the origin the SPA is served from**. In development that is the Vite server (`http://localhost:5173`); otherwise private layers do not draw.
  - MapLibre is loaded only on screens with a map, as its own chunk. Its worker is passed to MapLibre as an asset URL (`setWorkerUrl`), because neither Vite's dev pre-bundling nor the build keeps it beside the module where MapLibre looks for it.

### Milestone 2

Milestone 2 adds uploads and the Activity section (Jobs and Uploads) to the sidebar.

- **Add layer › Upload a file**: drop a file or choose one. Only admins can upload; others see the option disabled with the reason.
  - The SPA checks the extension and size against `GET /api/uploads/settings` before sending anything.
  - The browser sends the bytes straight to storage (D-060): one PUT for a small file, or parts of the given size for a large one, four at a time. Part URLs are requested in batches as they are needed, because they expire.
  - A failed part is tried twice more, with a fresh URL. A cancel, a failure or leaving the page stops the requests and calls `/abort`.
  - Multipart needs the bucket's CORS settings to expose the `ETag` header; without it the upload stops with a message that says so.
  - After `/complete`, the SPA opens the ingest job's page.
  - The logic is in `src/uploads/uploadFile.ts`, apart from the UI.
- **Jobs**: the list and each job's page poll every 2 s while a job is queued or running, and stop when none is (D-061). A job's page shows the full error, the upload, and the layers a finished ingest created. Admins can retry a failed or cancelled job and cancel a queued or running one (after a confirmation).
- **Uploads**: the list, and each upload with its jobs and the layers made from it.
- **Upload layers**: the layer detail shows the source as an uploaded file, with a link to the upload. Deleting the layer says that its data table is dropped too; for a registered table it still says the table is not touched.

### Milestone 3

Milestone 3 adds the Styles tab to the layer detail, and the Assets section (Icons and Fonts) to the sidebar, between Layers and Activity.

- **Layer detail tabs**: Overview (`/layers/:id`) and Styles (`/layers/:id/styles/:styleId?`). Raster layers have no Styles tab.
- **Styles**: the layer's styles, the default first and marked. Admins create, duplicate, rename, delete and make a style the default. The default cannot be deleted. Others see the styles read-only.
- **Style editor**: a Visual and a JSON mode, Save and Discard, and a live preview beside the form.
  - The preview loads the assembled style with `?style=<id>` and replaces the layer's own layers (`karta:<slug>:*`) with the unsaved ones, at the same position. Nothing is sent to the server until Save.
  - Leaving with unsaved changes asks first: in-app links show a dialog, and closing the tab shows the browser's question. The browser's back button is not caught.
- **Visual mode**: one colour, categories by attribute value, or classes on a numeric attribute (equal interval or quantile, 2 to 10 classes, a colour ramp), plus labels and, for points, an icon.
  - Category values and class breaks come from the attribute stats endpoint. At most 12 categories get their own colour; the rest use the "other" colour.
  - Label fonts are the assembled style's `metadata["karta:fonts"]`, or the bundled fonts until the map has loaded.
  - Icons are for one-colour styles only. Categories and classes draw circles.
  - The model is saved in `metadata["karta:editor"]` as `{version: 1, kind, …}`, and the layers are written from it (`src/styles/model.ts`). Other metadata is kept.
  - A style without a model that is clearly one of the four starting styles is read into a simple model. Any other style is JSON-only: the Visual mode says so and offers "Start a visual style", which replaces the layers.
- **JSON mode**: a plain textarea with the whole `{layers, metadata?}`. Parse errors and a wrong outline show under it, and Save stays off. The server's `invalid_style` message is shown when saving fails.
  - JSON written from the model and left unchanged still saves as a visual style. Edited JSON saves without `karta:editor`, so the style becomes JSON-only (D-062). When the stored style was visual, a dialog says so first.
- **Icons** (`/assets/icons`): the sprite sets and their icons. Each icon is drawn from the set's built 1x sheet, using the positions in `sprite.json`. An icon not yet in the sheet shows a dashed box.
  - Admins create, rename and delete sets (not `default`), upload several SVGs at once, and rename and delete icons. The SPA checks the extension and the 256 KB limit before sending.
  - The list polls every 2 s while a set's build job is queued or running, and shows a failed build's error.
- **Fonts** (`/assets/fonts`): the bundled and uploaded fonts with their status and build job. Admins upload a TTF or OTF (at most 20 MB) and delete uploaded fonts. The list polls while a font is building. There is no font sample yet.

### Milestone 4

Milestone 4 adds maps: the Maps home screen, the map editor, and a Settings section with Basemaps. In this version maps are private, and only admins see and change them (D-067). Other users see a short notice instead, and Settings is not in their sidebar.

- **Maps** (`/`): one card per map, most recently updated first. A card shows the title, the number of layers, the basemap ("No basemap" when there is none) and when the map was last updated.
  - New map asks for a title and opens the editor. Duplicate asks for a title, with "(copy)" added. Rename changes the title only. Delete asks first.
  - With no maps, the screen asks for a layer first if there are no layers, and otherwise offers New map.
- **Map editor** (`/maps/:id`): the map on the left and a side panel on the right. It fills the content area, without the usual padding.
  - The canvas loads `/pub/maps/{slug}/style.json` once, with the tile token. After that, every change rebuilds the kartaCMS sources and layers in the browser (`src/maps/overlay.ts`): order, chosen style, visibility and opacity. Nothing goes to the server until Save.
  - The style layers come from `GET /api/layers/:id/styles`. Opacity is multiplied into the opacity properties by the same rules as the server (`src/maps/opacity.ts`).
  - A layer added in the editor is not in the loaded style yet. Its source comes from `/pub/layers/{slug}/style.json?basemap=none`, which also gives the server's starting style for a layer with no style of its own.
  - Another basemap loads the style again with `?basemap=`, keeps the camera and applies the draft again.
  - **Layers**: the top layer is listed first. The API order is bottom first, and Save sends it that way. "Add layers" has a search and checkboxes; layers already on the map, and raster layers, cannot be picked. New layers go on top.
  - A layer row has a drag handle, Move up and Move down, visibility, opacity (a slider and a number), the style ("Default (name)" or another), Zoom to layer and Remove. Alt+Up and Alt+Down move the focused row. A screen reader hears where a layer moved.
  - **Basemap**: "Instance default (name)", a basemap, or None.
  - **Initial view**: "Use current view" saves the map's centre, zoom, bearing and pitch, rounded. "Fit to layers" clears the view, so viewers see the layers' extent, and fits the map to it now.
  - **Details**: title, slug and description. A changed slug shows that old links stop working (D-069).
  - **Save** sends the whole draft with the revision it started from. If someone else saved first (`409 map_changed`), a dialog offers to reload (the changes are lost) or to keep editing. The same dialog appears when a layer, style or basemap on the map was deleted meanwhile.
  - Leaving with unsaved changes asks first, as in the style editor.
- **Settings › Basemaps** (`/settings/basemaps`): the basemaps, with the default marked and how many maps chose each.
  - Admins add and edit basemaps. Check fetches the URL through the server and fills an empty name and attribution from it. Saving runs the same check.
  - When the URL has a query string, the form says that a key in it reaches every viewer's browser, and that the key is limited at the provider (D-070).
  - Make default swaps the default. The default cannot be deleted, and its Delete button says why. Deleting another basemap says how many maps switch to the default.
- **Layer detail**: "New map with this layer" makes a map with the layer's title and opens it. The delete dialog lists the maps the layer is removed from.
- **Styles**: deleting a style that maps use says that they switch to the layer's default style.
