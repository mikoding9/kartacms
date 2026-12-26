# Admin panel: screens and navigation

The agreed structure. Each heading is one item in the sidebar, in order. Visual design is left for the implementation phase.

## Before login

- **Frame** (D-148): sign in, invitation and password reset share `AuthLayout`: a painting after Klee's *Ad Parnassum* beside the form (a band on top on narrow screens), and "Browse the public catalogue →" when the catalogue is on.
- **Login**: email and password (better-auth). The first admin comes from env variables at first start. With single sign-on configured (D-137), "Sign in with <provider>" sits above the password form, and a refused sign-in is explained on the page.
- **Shared map viewer**: a public page for a shared map.

## Dashboard (home screen, D-145)

- **Dashboard** at `/`: stat tiles, what needs attention (jobs that failed in the last 7 days), running jobs while there are any, recent uploads, recently edited layers and maps, and a getting-started checklist. Jobs and uploads are for publishers and admins; others get their exports instead. The checklist has four steps for admins and publishers alike: add data, style it, make a map, share it. Each is ticked by what the person did themselves, never by the style a layer starts with or by other people's work. A publisher sees it once they are in a team; without one they are told to wait for a team instead of being asked to upload. A guided tour (driver.js) runs once per user and can be replayed. The logo is the way back to it; there is no Dashboard item in the sidebar (D-146).

## Maps

- **Maps list** (`/maps`). On a new install it prompts to add a layer. New maps are private until shared (D-054). Cards show each map's picture through `GET /api/maps/:id/thumbnail`, whatever the visibility, for those who read all its layers whole (D-223); search, "Show" and sort in the URL; grid or list, the list with bulk delete; actions in a ⋯ menu (D-152).
- **Map editor**: live preview canvas; layers (order, visibility, opacity, style); basemap picker; share (with teams, public or by key).

## Layers

- **Layers list**
- **Add layer**: from a PostGIS table, an upload, a remote source, or **Start empty**; a publisher gets the upload and Start empty (D-169, D-179). An upload asks for a **Team**, which reads, exports and edits the new layers and whose publishers manage them: a publisher picks one of theirs (already chosen when there is one), an admin any team or none. A publisher in no team is told to ask an admin. The PostGIS list shows only the tables kartaCMS's database roles can read, and when it finds none it says that the database owner must grant access (D-047).
  - **Start empty** (D-179) asks for a title, the team, points, lines or areas, and the fields with their types. It follows the job in place, then opens the layer's Data tab with the first feature ready to draw (`?draw=1`).
- **Layer detail**: metadata; data table; styles and style editor, with a live preview over the default basemap; publishing (mode, builds, cache and its maximum age); permissions (per team: none, whole layer, or a row rule built in a form and shown in plain words, with a preview "View as a team"); exports. Under the title it names the teams that manage it: all of them for admins, only their own for others.
  - Whoever manages the layer (an admin, or a publisher in a team with "Can manage", D-169) changes everything here except Permissions, which only admins see, and where a remote layer's tiles come from. Actions a person can't do are hidden, and one line says why the layer is read-only.
  - **Visibility** can be changed by admins, and by a publisher when the managing team "Can make public" (D-170); others read what it is.
  - **Delete** is offered to a publisher only for a layer made from an upload. It is refused while someone else's map uses the layer, saying how many, or while a team has a row rule on it.
  - **Fields** (a tab of its own since D-198, with **Features** under it, for whoever manages the layer): each attribute's label, order, format and place in the popup (D-158). On an uploaded layer, whoever manages it also gets **Add field**, and **Rename field** and **Remove field** in a menu per row (D-178). The rename dialog says first that a label is enough for wording. The remove dialog lists the styles and settings that use the field, and names the row rules, map filters or feature id that keep it from being removed. A published layer's field can't be renamed, and the menu says so. On an uploaded layer each field also has **Rules** (D-180): required, a list of choices with labels, limits and a default. **Show as** makes a text a link, an image or Markdown, and a whole number a link or an image. A link or an image can have an **Address** with `{value}` in it (D-188), which a number needs; the preview uses a real feature and says when its value gives no address.
    - Each change is a job. The section shows its progress and how it ended, and the page follows without a reload, on every tab. One change runs at a time.
    - What is unsaved stays through a change, and follows a renamed field to its new name: field settings, feature settings, the Data tab's filters and an open feature form. The Save of both settings sections waits until the change is done, so that they never send old names. Styles opened meanwhile wait too. A save refused because a field or the style changed elsewhere (`fields_changed`, `style_changed`) keeps the edits, says so, and offers to load what is saved. In the field settings only what was edited is kept: every other setting is the one saved now.
  - **Editing** (Data tab, admins, registered tables, D-192): whether people may change the table's features. It is locked at first. **Allow changes…** says what people will be able to do (change existing features, nothing else), which fields stay read-only and why, which teams can edit straight away, and that the edit history keeps copies. When the table has triggers, it names them, and the admin ticks having read what they do. When the findings changed meanwhile, nothing is unlocked and the new ones are shown to read again. **Lock** asks first; teams keep their right for next time.
    - Without the database owner's grant, it gives the SQL to copy, for the whole table or only for the layer's fields. What else rules a table out is listed, with **Check again**.
    - When something no longer fits, the section says that editing is paused and why. It also tells of a trigger added after the unlock, with **Review**, and of a table that was dropped and made again, which is locked.
  - **Photos and files** (Data tab, uploaded layers with a feature id, D-186): whoever manages the layer turns them on and may keep them private, and sees how many there are. A layer has either these or a schedule that loads a file; each section says how to get out of the way of the other. In the Data tab, people who may edit a feature add, describe, order, delete and restore its photos and PDFs under the feature form; everyone who reads the feature sees them in its panel.
    - **Add many photos…** (D-190) opens a page of its own, `/layers/:id/photos`, in three steps: choose a zip, check, add. Where an import is comes from the server, so one can leave and come back at any step (`/layers/:id/photos/:importId`), except while the zip is being sent, which asks before leaving. The section shows the last imports with what they did, and leads back to one that isn't over.
    - *Check* asks one question, which field matches the file names, with Karta's suggestion chosen. It says in one sentence what will happen, shows a few files with the feature each goes to, and lists the files left out by reason, also as a CSV. Another way of matching (by the file's name, by its folder, by a field that lists the files) is offered only when it matches something else. The button adds exactly what was shown; if the result has changed since, nothing is added and the new one is shown.
    - *Add* can be stopped; what was added stays. The report has the same groups and **Undo this import**.
  - A **Refresh** button bumps the layer's revision after data was changed outside kartaCMS (D-042), and reads the table's columns again (D-132). Its notice lists columns added, gone or retyped and styles that read a gone column. When a row rule, the feature-id column or the time attribute uses a gone column, a dialog names them and **Remove them and refresh** removes them; a team loses that access rather than gaining the whole layer. A publisher can't remove a row rule: they are told to ask an admin. A row rule that no longer fits is marked **No longer fits** on the Permissions tab and the team's page.
  - Switching a layer that has row rules to cached, or publishing it, asks for confirmation and fails closed (D-055, D-086). The dialog lists the affected teams: each loses access to the layer, unless the admin grants it whole-layer read in the same dialog. Making such a layer public removes its rules, after the same kind of confirmation. Only admins can do it; a publisher is told to ask one (D-169).
  - While a layer is cached, published, public or being built, adding a row rule is disabled, with the reason shown.
  - **Export** (D-097): format, coordinate system, an area, the Data tab's filters and the attributes, with an estimate against the limit (none for someone under a row rule, who can count exactly). The Data tab's "Export these rows" opens it with its filters. Whoever manages an uploaded layer can also download its original file, a publisher when it is their team's and they manage every layer made from it (D-101, D-169).
- **Files › Exports** (every user, `/files/exports`): their exports with status, progress, size, features and expiry; Download, Cancel and Delete. Admins can show everyone's.

## Assets

- **Icons and sprite sets**: upload SVG icons.
- **Fonts**: built-in and uploaded.
- **Basemaps** (`/assets/basemaps`, D-141): vector styles and raster tiles, including ones that need a key. A new install has OpenFreeMap Liberty (default), Positron and Dark (D-046). The last default cannot be removed.

## Activity

- **Jobs** (publishers, admins): status, progress, errors, retry. Admins see every job; publishers their own and those of layers they manage (D-169).
- **Uploads** (publishers, admins): admins see every upload, publishers their teams', with the team of each.

## Access

- **Users** (admins): add a user with a name, email, role (Viewer, Editor, Publisher or Admin, each with a line on what it may do) and teams, then copy the invite link kartaCMS shows. With email on (D-120) the link is also emailed, and the panel says whether it went out. Change role and teams, disable, issue a new invite or reset link, delete. The last active admin cannot be disabled, demoted or deleted, and admins cannot do these to themselves.
- **Teams** (admins, D-165): create, edit (name, description and **Can make public**, off by default: its publishers may open the layers it manages, and their maps of them, to everyone; D-170), delete, also with members. A team's page has its members, to add and remove, its layer permissions and the maps shared with it. Permissions themselves are set on each layer's Permissions tab: none, the whole layer, or the rows matching a row rule (D-083, D-084), with **Can export**, **Can edit** and **Can manage** beside them. Saving a row rule on a layer that public maps show whole first opens a dialog that names those maps: **Make … private and save**, **Save and leave public**, or Cancel (D-225). Someone in several teams gets what any of them allows (D-166).
- **API keys**. Admins see every key; other users see and make only their own personal keys (D-085). Where a key is revoked, the screen states that it stops working within about 5 minutes at worst, usually within seconds (D-044). The list shows when each key was last used, up to 10 minutes behind (D-198).
- **Audit log** (admins, `/access/audit`, D-145): who changed what and when, searchable and filtered by person, action, item type and days; each entry links to the item while it exists, and shows the API key it was made with, if any (D-173), and its details in words, with the raw data folded below.
- **Account** (everyone): name and password, and the role and teams they have. The invite and password-reset pages (`/invite/:token`, `/reset-password/:token`) are outside the signed-in shell.

## What non-admin users see (D-085, D-169)

Maps (their own, those shared with their teams, and public ones), Layers they can read (with the preview; read-only unless they manage the layer), Files › Exports, their personal API keys and Account. They create and edit their own private maps from layers they can read; map keys stay with admins.

Publishers also see Jobs, Files › Uploads and Add layer, change the layers their teams manage, and make those and their own maps public where a team of theirs may (D-170). Registering tables, remote layers, permissions, shares that open layers to a team, basemaps, icons, fonts, people, teams and settings stay with admins. Editing features also needs the Editor role or above, in a team that may edit the layer (D-165). Someone in no team sees on the dashboard and the Layers list "You're not in a team yet, so you see public layers only." A publisher also reads that they can upload once an admin adds them to one.

## Settings (admins only)

- **Instance**: public addresses, storage, default basemap.
- **About**: version, licence.

The map editor and the layer detail are where most of the work, and most of the frontend effort, will be.

## Built so far (Milestone 1)

The SPA is `apps/karta-app/web`. Milestone 1 has Login, the Maps home screen (empty until maps exist), the Layers list, Add layer from a PostGIS table, and the Layer detail without styles, publishing, permissions or exports. The sidebar shows only the screens that exist.

- **Session**: `/api/me` decides whether you are signed in. Any later `/api` answer of 401 means the session ended and sends you to the login page, which returns you to where you were (`?next=`, same-origin paths only). Accounts are created by an admin; there is no sign-up.
- **Admins and others**: people see the same screens, without the actions they can't do. Since Milestone 28b that follows what they may do with each layer or map, not only whether they are an admin (D-169).
- **Add layer**: the list shows what the server's introspection reports, and explains problems before you register: no SRID, no or a composite primary key, a view that needs a key column, several geometry columns.
- **Map preview** (MapLibre GL JS) loads `/pub/layers/{slug}/style.json`, with a basemap picker remembered for the browser session, a fit-to-layer button and a popup with the clicked feature's properties.
  - **Tile token** (D-044): the SPA exchanges its session once for a tile token, shares it between maps and refreshes it a minute before it expires. MapLibre sends it as `Authorization: Bearer` only to `/ogc/` and `/pub/` on the SPA's own origin, never to a basemap's host. A 401 on the style or the layer's tiles fetches a new token and retries once.
  - The style's tile URLs are absolute on the public app URL, so **the public app URL must be the origin the SPA is served from**. In development that is the Vite server (`http://localhost:5173`); otherwise private layers do not draw.
  - MapLibre is loaded only on screens with a map, as its own chunk. Its worker is passed to MapLibre as an asset URL (`setWorkerUrl`), because neither Vite's dev pre-bundling nor the build keeps it beside the module where MapLibre looks for it.

### Milestone 2

Milestone 2 adds uploads, and the Jobs and Uploads screens (since D-141, **Jobs** at `/jobs` and **Files › Uploads** at `/files/uploads`).

- **Add layer › Upload a file**: drop a file or choose one. Admins and publishers can upload, a publisher into one of their teams (D-169).
  - The SPA checks the extension and size against `GET /api/uploads/settings` before sending anything.
  - The browser sends the bytes straight to storage (D-060): one PUT for a small file, or parts of the given size for a large one, four at a time. Part URLs are requested in batches as they are needed, because they expire.
  - A failed part is tried twice more, with a fresh URL. A cancel, a failure or leaving the page stops the requests and calls `/abort`.
  - Multipart needs the bucket's CORS settings to expose the `ETag` header; without it the upload stops with a message that says so.
  - After `/complete`, the SPA opens the ingest job's page.
  - The logic is in `src/uploads/uploadFile.ts`, apart from the UI.
- **Jobs**: the list and each job's page poll every 2 s while a job is queued or running, and stop when none is (D-061). A job's page shows the full error, the upload, and the layers a finished ingest created. Whoever sees a job can cancel it while it is queued or running (after a confirmation), and retry it when it failed or was cancelled; the server refuses a publisher's retry of work they could no longer start. When the upload's team was deleted meanwhile, the page says that only admins can see the layer.
- **Uploads**: the list, and each upload with its jobs and the layers made from it.
- **Upload layers**: the layer detail shows the source as an uploaded file, with a link to the upload. Deleting the layer says that its data table is dropped too; for a registered table it still says the table is not touched.

### Milestone 3

Milestone 3 adds the Styles tab to the layer detail, and the Assets section (Icons and Fonts) to the sidebar, between Layers and Activity.

- **Layer detail tabs** (D-198): Overview (`/layers/:id`), Data, Fields, Styles (`/layers/:id/styles/:styleId?`), Publishing and Permissions, each only where it applies. Overview says what the layer is and where it comes from; what is set up sits in the tab it belongs to.
- **Styles** (D-151): the layer's styles as a row of tabs, each with its own URL, the default first and marked with a star. Whoever manages the layer creates, duplicates, renames, deletes and makes a style the default. The default cannot be deleted. Others see the styles read-only.
- **Style editor**: a toolbar (Visual or JSON, Discard, Save, and a ⋯ menu with Rename, Duplicate, Make default and Delete) over the form and a live preview, half the width each. The preview stays in view while the form scrolls; on narrow windows it is above the form. Vector and raster styles share this frame (`src/styles/EditorFrame.tsx`).
  - The preview loads the assembled style with `?style=<id>` and replaces the layer's own layers (`karta:<slug>:*`) with the unsaved ones, at the same position. Nothing is sent to the server until Save.
  - Leaving with unsaved changes asks first: in-app links show a dialog, and closing the tab shows the browser's question. The browser's back button is not caught.
- **Visual mode**: one colour, categories by attribute value, or classes on a numeric attribute (equal interval or quantile, 2 to 10 classes, a colour ramp), plus labels and, for points, an icon.
  - Category values and class breaks come from the attribute stats endpoint. At most 12 categories get their own colour; the rest use the "other" colour.
  - Label fonts are the assembled style's `metadata["karta:fonts"]`, or the bundled fonts until the map has loaded.
  - Icons are for one-colour styles only. Categories and classes draw circles.
  - The model is saved in `metadata["karta:editor"]` as `{version: 1, kind, …}`, and the layers are written from it (`src/styles/model.ts`). Other metadata is kept.
  - A style without a model that is clearly one of the four starting styles is read into a simple model. Any other style is JSON-only: the Visual mode says so and offers "Start a visual style", which replaces the layers.
- **Legend** (D-160, D-161): under the controls in both modes, and for raster styles: "Show in the legend", a title, a label per row, and the legend as readers will see it, worked out from the draft (`src/styles/LegendSection.tsx`, `src/legend/`).
  - The texts are saved in `metadata["karta:legend"]` and are part of the draft, so Discard and the question before leaving cover them. A text is trimmed, an empty one goes back to the default, and labels whose row is gone are dropped at the next change to the legend.
  - In the JSON mode the section writes into the text, and it is off while the JSON does not parse. A change to the legend alone, there or by hand, keeps a visual style visual.
  - Changing only the legend of a style whose visual settings were read from its layers leaves those layers as they are.
- **JSON mode**: a plain textarea with the whole `{layers, metadata?}`. Parse errors and a wrong outline show under it, and Save stays off. The server's `invalid_style` message is shown when saving fails.
  - JSON written from the model and left unchanged still saves as a visual style. Edited JSON saves without `karta:editor`, so the style becomes JSON-only (D-062). When the stored style was visual, a dialog says so first.
- **Icons** (`/assets/icons/:slug?`): the sprite sets as the tabs of a web browser, one open at a time, with + for a new one (D-198). A tab shows how many icons its set has, or how many match the search, which looks in every set, and whether its build runs or failed. Each icon is drawn from its uploaded SVG (D-149). One not yet in the built sheet is dimmed and marked.
  - Admins create, rename and delete sets (not `default`), upload several SVGs at once, and rename and delete icons. The SPA checks the extension and the 256 KB limit before sending.
  - The list polls every 2 s while a set's build job is queued or running, and shows a failed build's error.
- **Fonts** (`/assets/fonts`): the bundled and uploaded fonts, each with a sample line drawn from its glyph files, so as a label looks (D-198). The text can be typed; the page says which characters a font lacks (labels leave them out) and which maps draw in the reader's own font whatever the label's font (Chinese, Japanese, Korean, and scripts from Devanagari to Khmer, as MapLibre does). A font shows its status, with its job, only while it is building or has failed. Admins upload TTF or OTF files, several at once (at most 20 MB each), and delete uploaded fonts. The list polls while a font is building. A note says that a vector basemap brings its own fonts (D-028).

### Milestone 4

Milestone 4 adds maps: the Maps home screen, the map editor, and a Settings section with Basemaps. At that point maps were private, and only admins saw and changed them (D-067); sharing came with Milestone 5, and other users' own maps with Milestone 8. Settings is not in other users' sidebar.

- **Maps** (`/`): one card per map, most recently updated first. A card shows the title, the number of layers, the basemap ("No basemap" when there is none) and when the map was last updated.
  - New map asks for a title and opens the editor. Duplicate asks for a title, with "(copy)" added. Rename changes the title only. Delete asks first.
  - With no maps, the screen asks for a layer first if there are no layers, and otherwise offers New map.
- **Map editor** (`/maps/:id`, D-202): a full-screen map in the content area. A column of buttons from the top right corner down (keys 1 to 9) opens drawers that float over it, one at a time; on narrow screens the buttons are at the bottom and the drawer above them. A bar has Undo, Redo, Discard, Share and Save. Zoom, scale and coordinates are at the bottom, and a click shows the layer and feature that is there. A button with a dot has something to fix before Save.
  - **The draft is kept on the server** (D-207, `web/src/maps/editor/useServerDraft.ts`): half a second after a change, one request at a time. When the editor opens and finds changes that were not saved, it asks whether to go on with them. If another tab changed the draft, this one stops sending until the author chooses "Go on here". Leaving asks only while something is not kept yet.
  - **Preview** opens `/preview/<draft>` in a new tab: `PreviewApp` draws the viewer's own page (`ViewerMap`) with the style of the draft and takes over each new one in place. With "Preview follows my view" it goes where the editor looks. A small note says that it is a preview, whether it is saved, and which layers visitors don't get.
  - **Layout** (D-203, `web/src/maps/editor/LayoutDrawer.tsx`): the panels and blocks of the map's page as a list, and one level deeper the settings of one. While it is open, the visitor's page is drawn around the same map in a frame beside the drawer (`EditorPage.tsx`), on request as wide as a phone. Its controls do nothing there: a click chooses a part, and dragging moves it (`PageEditing.tsx`; `dropPlace.ts` finds the nearest of nine places, or the edge to dock at). The panels and blocks themselves are in `web/src/page/`, which the visitor's page loads only for a map with a design.
  - **Look** (D-204, `LookDrawer.tsx`): six looks to start from, then colours, border, corners, shadow, transparency, spacing and fonts for the page; a panel and a block have the same settings in the Layout drawer. A look becomes CSS custom properties (`web/src/page/look.ts`). Text that is hard to read gets a warning. Below it is own CSS (`web/src/page/ownCss.ts`), with the list of names it can use.
  - **A style for this map** (D-205, `MapStyleEditor.tsx`): "For this map only" in a layer's style list copies the present style and opens the layer's own style editor in the drawer (`useStyleDraft` and `StyleControls` in `web/src/styles/`). There is no Save of its own: each change goes into the map's draft. Without `manage` on the layer, values and classes come from the features on the map (`shownStats.ts`). "Drawn" puts a layer under the basemap's names or buildings.
  - **Basemap** (D-205, `BasemapDrawer.tsx`): a colour for each group of a vector basemap, or sliders for one of pictures, then globe, sky, light and terrain. The canvas changes them in place (`canvasScene.ts`). MapLibre keeps pictures of the ground on terrain, so terrain is set anew after a change (`web/src/map/redrawTerrain.ts`).
  - **Interaction** (D-206, `InteractionDrawer.tsx`): for each layer, what a click does (popup, panel at the side, nothing), its own text with field values, and a label or highlight under the pointer. **View** also has the saved views, the opening flight, and limits to zoom and area (`ViewSettings.tsx`).
  - **Numbers, charts and filters** (D-211 to D-214): `DataSettings.tsx` has the settings of these blocks and `dataSource.ts` which layers and fields suit them. They are drawn by `web/src/page/data/`, loaded only where a page has one: `rows.ts` asks and drops old answers, `DataBlocks.tsx` and `Plots.tsx` draw, `FilterView.tsx` has the filters, and `filterMap.ts` puts the choices on the map. In the editor they show real numbers and filter nothing.
  - **History** (D-217, `HistoryDrawer.tsx`): the map's versions, newest first, for whoever may change the map. Each has its time or name, who made it, and View, Restore, Name and Delete this version (D-228; not on the current one), which asks first and says that it can't be undone.
    - View opens `/preview/<version>`, the same page as for a draft; its note says which version it is and how many layers are left out.
    - Restore asks first, saves the map as it was and says what could not come back. It is a step for Undo, so unsaved changes aren't lost. If someone saved meanwhile, nothing changes and the editor offers to reload.
    - If visitors would then see private layers that they can't see now, the dialog names them and asks again.
    - A restore takes the map's picture away. The editor takes a new one when the canvas shows the saved map: styles loaded, layers drawn, tiles there (`captureSettled` in `MapCanvas.tsx`). With unsaved changes on the canvas it waits. If the editor is closed before that, the map has no picture until the next save.
  - **Ready-made pages** in the Layout drawer, and **Copy from another map**, which brings its pictures along and leaves out its saved views and layers.
  - Every change to the draft is a step for Undo (Ctrl/⌘+Z, Shift+Ctrl/⌘+Z or Ctrl+Y; 100 steps, `src/maps/editor/useDraftHistory.ts`). In text fields the keys are the browser's own.
  - The canvas loads `/pub/maps/{slug}/style.json` once, with the tile token. After that, every change rebuilds the kartaCMS sources and layers in the browser (`src/maps/overlay.ts`): order, chosen style, visibility and opacity. Nothing goes to the server until Save.
  - The style layers come from `GET /api/layers/:id/styles`. Opacity is multiplied into the opacity properties by the same rules as the server (`src/maps/opacity.ts`).
  - A layer added in the editor is not in the loaded style yet. Its source comes from `/pub/layers/{slug}/style.json?basemap=none`, which also gives the server's starting style for a layer with no style of its own.
  - Another basemap loads the style again with `?basemap=`, keeps the camera and applies the draft again.
  - **Layers**: the top layer is listed first. The API order is bottom first, and Save sends it that way. "Add layers" has a search and checkboxes; layers already on the map, and raster layers, cannot be picked. New layers go on top.
  - A layer row is one line: drag handle, visibility, a lone swatch, the title, and a menu with Zoom to layer, Move up, Move down and Remove. A click on the title opens its settings: the style ("Default (name)" or another), opacity, where it is drawn, group, filter and legend. Alt+Up and Alt+Down move the focused row. A screen reader hears where a layer moved.
  - **Groups** (D-174): New group adds a titled block that folds, moves as one, and can be removed without its layers. Layers move in and out of open groups by drag, keyboard or the row's Group list. A group left folded starts folded for visitors.
  - **Filter** (D-175): a button on each layer row opens the Data tab's filter controls for this map only, with a line saying it isn't a permission. The canvas draws it before it is saved.
  - **Legend** (D-160): under each visible layer, for the style chosen on this map and at its opacity. It can be closed. A lone swatch is beside the title instead.
  - **Basemap**: "Instance default (name)", a basemap, or None.
  - **View**: "Use current view" saves the map's centre, zoom, bearing and pitch, rounded. "Fit to layers" clears the view, so viewers see the layers' extent, and fits the map to it now.
  - **Details**: title, slug and description. A changed slug shows that old links stop working (D-069).
  - **Save** sends the whole draft with the revision it started from. If someone else saved first (`409 map_changed`), a dialog offers to reload (the changes are lost) or to keep editing. The same dialog appears when a layer, style or basemap on the map was deleted meanwhile.
  - Leaving with unsaved changes asks first, as in the style editor.
- **Assets › Basemaps** (`/assets/basemaps`): a card per basemap with its picture, the default marked, and how many maps chose it (D-198). A search appears with more than eight.
- **Editing** (Milestone 20, D-125 to D-129): on an upload layer's Data tab, people who can edit open a row's form (attributes by type, an Empty choice for null, Delete) or Add feature, and the map beside it gets terra-draw tools: select and reshape, and draw a point, line or polygon by the layer's geometry type. Save sends attributes and geometry together; a conflict offers "Load their version". Selecting a row draws its real geometry. The form shows the fields' rules (D-180): a mark for required, a list for choices, limits as hints, defaults in a new feature, and each problem at its field; a number that the column may round to within a limit is left to the server; a Markdown field (D-189) is a text box with Write and Preview; "Breaks a rule" above the rows shows those that don't meet them, with a count. A row the person reads but may not edit has no Edit button, and the panel says why it is read-only (D-166). The Permissions tab has "Can edit" per team; Overview shows the Edit history to whoever manages the layer. Restore on an edit (D-181) opens a dialog that says what will happen, how many later edits go with it and which fields are left out; the feature panel has the feature's own History, with Restore, for whoever may edit it. Before saving, Undo and Redo (buttons, Ctrl/⌘+Z, Shift+Ctrl/⌘+Z, Ctrl+Y) step through the points of the line or polygon being drawn, and otherwise through finished changes, using terra-draw's own undo; the keys do nothing in text fields and dialogs, and each save or newly opened feature starts afresh.
- **Editing a registered table** (D-192, D-193): the same form, without Add feature and Delete. Fields that can't be changed are shown, marked read-only and never sent; when the shape can't be changed there are no drawing tools, and the form says why. On a locked or paused table the feature panel says so, with a link to Editing for admins. A change that the table refuses, or a row that another program holds, is told above the buttons with what was typed kept. After a save the feature shows as the table has it, with what triggers made of it. The Restore dialog lists what was changed outside Karta since, now → restored, each with an unticked checkbox: what isn't ticked stays. The Permissions tab offers "Can edit" once the table is unlocked; a team that has it keeps it while locked. Photos and files stay off. The Edit history shows once there are edits.
- **Layer › Data** (D-153): the rows (left) and the map (right) side by side, with a handle between them and a button to hide the map. The rows load as the table scrolls; filters are chips with operators per type, matching all or any (D-163); a header sorts its column, or says why it can't (D-164); "Only rows in the map view" sends the map's box. Selecting a row (click, ↑/↓) outlines and zooms to it; hovering one outlines it lightly; clicking a feature on the map selects its row. The selected feature shows under the map with its attributes, size, Zoom to, Copy as GeoJSON and Edit.
- **Explore** (D-150): `/explore` follows the panel's theme choice (a menu in its top bar), opens on the *Ad Parnassum* painting with the counts, search and keywords, lists results as a grid or a list, and a layer's page has "Use this layer" (links, QGIS, MapLibre) and breadcrumbs back to the last search.
- **Settings › Catalogue** (Milestone 19, admins): turn the public catalogue at `/explore` on or off, and see how many public maps and layers it would list (D-122). Beside a live preview, for desktop or phone, light or dark: its name, logos, title, intro, background and colour (D-199), and its featured items, About text and links (D-200). Descriptions of maps and layers are written in Markdown, with a preview (D-201). Keywords are edited with a layer's or map's title; a layer also has a contact. The map editor captures a thumbnail on Save, and Layer detail can use its preview as the thumbnail (D-123).
- **Settings › Webhooks** (Milestone 31, admins, D-177): the list shows each webhook's state (On, Failing, Stopped, Off), host, events, layers, who set it up and last delivery. A webhook whose person is no active admin any more is marked; the dialogs that take the role away, disable or delete a person offer to turn theirs off (D-224). New webhook and Edit are a dialog; the signing secret is shown once, after adding and after **New secret**. A webhook's page (`/settings/webhooks/:id`) has **Send a test**, on and off, delete, and the deliveries of the last 30 days, 50 at a time, each with **Send again**. An address may hold a secret, so only the Edit dialog shows it whole: the list shows its host, the page leaves out its query.
  - Admins add and edit basemaps. Preview fetches the URL through the server, fills an empty name and attribution from it, and shows the basemap on a map. Saving runs the same check, and takes the picture from the preview when there is none yet or the admin moved the map. A new URL or type drops the old picture. The basemaps of a new install have bundled pictures, matched by URL (`web/src/basemaps/`).
  - The basemap pickers of the map editor and the layer preview show the same pictures.
  - When the URL has a query string, the form says that a key in it reaches every viewer's browser, and that the key is limited at the provider (D-070).
  - Make default swaps the default. The default cannot be deleted, and its Delete item says why. Deleting another basemap says how many maps switch to the default.
- **Layer detail**: "New map with this layer" makes a map with the layer's title and opens it. The delete dialog lists the maps the layer is removed from.
- **Styles**: deleting a style that maps use says that they switch to the layer's default style.

### Milestone 5

Milestone 5 adds sharing: the Share dialog in the map editor, badges on the Maps home screen, an Access section with API keys, and the shared map viewer (D-071 to D-073). Map keys are an admin action; a map's owner can share it with teams (D-133), and a publisher can make their own map public where D-170 allows it.

- **Map editor › Share** opens a dialog with four parts. It uses the saved map: if the slug was changed in the draft but not saved, the dialog uses the saved slug and says so.
  - **Visibility**: private or public. It is sent at once with `POST /api/maps/:id/visibility`, apart from the draft and Save. Making a map public first lists its private layers, which become readable through the map at every zoom and over their whole extent, and asks to confirm. Making it private does not ask. A publisher sees this part when they may make the map public (D-170); its confirmation adds that they can change the map while it is public only as long as they may make every layer on it public. While the map is public, admins also choose whether the catalogue lists it, and others read whether it does (D-208).
  - **Teams** (D-133), first: a checkbox per team, with what it reads. Checking a team shares the map with it at once (`PUT /api/maps/:id/teams/:teamId`). When the team can't read some of the map's layers, an admin confirms in a dialog that lists them, since the team then reads them whole through the map; a non-admin owner sees those teams disabled with the reason. Unchecking stops the share. A shared team's line names the layers it reads only through this map, and those it can't read, which an admin can **Grant** (D-168). A non-admin owner opens Share too, and sees only Teams and Link, and Visibility where they may change it. Saving a map with new layers that such a share would open to a team asks the admin first.
  - **Link**: the viewer address `<origin>/m/<slug>#key=`, with Copy. The empty `#key=` shows where a key goes, and the viewer takes it for none. For a private map it works with a key added, or for a signed-in member of a team it is shared with. The text warns against a personal key, which would give others its owner's access.
  - **Keys for this map**: name, prefix, status and expiry. New key asks for a name and an expiry (never, 30 days, 90 days, 1 year, or a date, which ends at the end of that day). The full key is shown once, with the key link `<origin>/m/<slug>#key=<key>`; closing the dialog or Done forgets it. Revoke asks first and says that a key stops working within about 5 minutes at worst, usually within seconds.
  - **Embed**: an `<iframe>` snippet for `<origin>/m/<slug>?embed=1`, for public maps. Right after a key is created, the snippet uses the key link instead.
  - Copy uses the Clipboard API. Where it is missing or refused, the text is selected so it can be copied by hand.
- **Maps home**: a card shows "Public", or for a private map what it is shared with: "Shared with Planning" (up to two teams by name, then "Shared with N teams") and "N keys", or "Shared · N keys" with keys alone. Members of a team see the maps shared with it, read-only.
- **Access › API keys** (`/access/api-keys`): every key for admins, their own personal keys for others (D-085), newest first, with its kind, map (a link) or owner, prefix, status, last use, creation date and expiry. A new personal key ends in 90 days unless another end is chosen. Filters for kind and status show active keys by default.
  - New personal key asks for a name, an access level (Read, or Read and write; D-172) and an expiry, which Read and write needs, at most a year ahead. It then shows the key once with a `curl` line and how to use it in QGIS: the `/ogc` address and the header `Authorization: Bearer <key>`, or `?api_key=` where a client cannot set headers.
  - The list shows each key's access level, says when a write key expires within 14 days, and names those that expired in the last 30 days.
  - A personal key whose owner was deleted is marked as reading nothing. Revoke works as in the Share dialog.
- **Shared map viewer** (`/m/<slug>`): a second page of the web package, `viewer.html` with `src/viewer/main.tsx`. It loads none of the admin panel; it shares only the React, MapLibre and icon chunks and the small `transformRequest` module.
  - The slug comes from the path, and a key from the fragment (`#key=…`). The fragment is never sent to a server, and the viewer never puts the key in a URL or a log.
  - With a key, the viewer exchanges it at `POST /api/tile-tokens` (`Authorization: Bearer <key>`, no cookies) for a map token, and refreshes the token a minute before it expires. MapLibre sends the token only to `/ogc/` and `/pub/` on the same origin. Without a key, the style is fetched anonymously.
  - A malformed key, a refused key (401), and a style that answers 401 or 404 all show the same page: "This map is not available".
  - The page is a full-screen map with a header: the title, the description (it can be hidden) and a layer switcher with a checkbox per layer, from `metadata["karta:layers"]`. The switcher shows and hides each layer's style layers.
  - Layer groups (D-174) are headings in the switcher, from `karta:groups`: each folds, and its checkbox shows or hides all its layers.
  - **Legend** (D-160, D-161), under each layer in the switcher and hidden with it: worked out in the browser from the style layers (`src/legend/`), with the style's own title and labels from `karta:layers`. A lone swatch is beside the title. Over 12 rows, "Show all" opens the rest.
  - Zoom buttons, attribution and a Fit button, which goes back to the style's camera: the map's saved view, or the server's fit to the layers.
  - A click shows the clicked kartaCMS feature's properties in a popup: at most 50, written as text, never as HTML, with the layer's field settings: labels, order, formats, links, images and Markdown (D-158, D-159, D-188, D-189). A long text is cut to about six lines with "Show more". Markdown (`src/fields/markdownNodes.ts`) is built from an allow-list of nodes, with HTML as text and pictures as links; its parser loads only when a popup, the feature panel or a preview has such a field, and the plain text stands there until then. A text over 20,000 characters, or tangled enough to hold the parser up (`isTangled`), stays plain; a very long run of marks or a very long word is only kept away from the parser. The rows on the Data tab and a popup's title show its first line without marks.
  - **Search** (D-134, D-135), under the title when `karta:search` offers it: one box for the map's features and for places. Typing pauses 300 ms, then `/pub/maps/{slug}/search` (with the map token) and `/pub/geocode` run together. Results are a listbox (arrows, Enter, Escape): a feature shows its matched value with the layer and attribute, a place its label. Picking one fits its box (or flies to a point at zoom 16) and opens a popup: a feature's properties come from `/ogc/collections/{layer}/items/{id}?map=<slug>`, so they are what a click would show.
  - **Map tools** (D-136), under the zoom and Fit buttons: Measure distance, Measure area and Download PNG. While measuring, clicks add points instead of opening popups, a line or polygon follows the pointer, and a panel at the bottom shows the great-circle length, or the spherical area with its perimeter. A double-click or Enter ends it, Escape clears it, and a click after the end starts again. Download PNG saves the view with the map's title and the attribution drawn on it, as `<slug>.png`; a basemap whose tiles forbid it shows a notice. When a visible layer has a legend, the button first offers "Include the legend", on by default; it is drawn at the bottom left.
  - `?embed=1` hides the description and makes the header compact, with the layer list closed.
  - In development, a small Vite plugin serves `viewer.html` for `/m/*`. The build has two entries.

### Milestone 6

Milestone 6 adds cached mode and the tile-cache purge to the admin panel (D-074 to D-076).

- **Layer detail › Publishing** (`/layers/:id/publishing`): a tab of vector layers from a table or an upload, after Styles, for whoever manages the layer (D-169).
  - **Mode**: radio cards Live, Cached and Published. Published is disabled ("Coming in a later version."). Cached is disabled for raster and remote layers, with the reason: they get their own modes later.
  - **Maximum age**, shown for Cached: 5 minutes, 1 hour (the default), 6 hours, 1 day, 7 days, or Custom (a number and minutes, hours or days, from 1 minute to 30 days). "Edits made outside kartaCMS show within this time."
  - One Save sends the mode and the maximum age with `PATCH /api/layers/:id`. Switching to Cached always sends the maximum age. Choosing Live on a cached layer says, before saving, that its cached tiles are removed. The server's `mode_not_supported`, `mode_not_available` and `invalid_cache_max_age` get their own messages; the last goes on the field.
  - **Cache**, shown when the layer is cached or still has tiles (from `GET /api/layers/:id/cache`): tiles, current tiles, size, oldest and newest (relative, with the exact time on hover), and the last purge (status, time, deleted count, a link to the job). It polls every 2 s while that purge is queued or running.
  - **Empty the cache** asks first: "This only frees space. Tiles are drawn again when they are next requested." It sends `DELETE /api/layers/:id/cache`, and the answered job becomes the last purge.
- **Refresh** on a cached layer says that cached tiles are drawn again when they are next requested, and reloads the cache statistics.
- **Layers list**: a "Cached" badge beside the title of a cached layer. Live layers have none.
- **Activity › Jobs**: purges are maintenance jobs, hidden by default. "Show maintenance jobs" adds `?maintenance=true`. The type is labelled "Clear cached tiles". Its job page shows the layer, or "All layers (scheduled sweep)", and "Deleted N tiles".

### Milestone 7

Milestone 7 adds published mode to the admin panel: a layer's tiles built into one PMTiles file (D-077 to D-081).

- **Layer detail › Publishing**:
  - **Mode**: Published can now be chosen for the layers that can be cached (vector, from a table or an upload): "Tiles come from a file built from the data. Edits show after a rebuild." Choosing it saves nothing: it shows the Publish section, and says the layer is served as now until the build is done. Only a finished build makes a layer published (D-078). The server's `use_publish` gets its own message.
  - **Publish** (shown when Published is chosen, the layer is published, or a build is running), from `GET /api/layers/:id/builds`:
    - **Maximum zoom**: the layer's minimum zoom up to its maximum, at most 16. It starts at the current build's maximum zoom, or else the layer's capped at 14. "Maps zoom in past it by enlarging the last tiles."
    - The button reads **Publish** without a current build and **Rebuild** with one. It sends `POST /api/layers/:id/publish` with `{ maxZoom }`, and is disabled while a build is queued or running. `invalid_max_zoom` goes on the field; `mode_not_supported` gets its own message.
    - **The build** (`activeJob`): status, progress, a link to its job, and **Cancel build** (asks first; `POST /api/jobs/:id/cancel`). A failed build shows its error, such as the grant the database owner must give. The section polls every 2 s while the build is queued or running. When it stops, the layer, the layers list and the cache statistics are reloaded.
    - **Current build**: size, zoom range, when it was built, and the file address `<origin>/pub/layers/<slug>/build.pmtiles` to copy: "For clients that read PMTiles files. Private layers need a tile token or key."
  - **Build history** (when the layer has builds): up to 20 rows with when each was built (a link to its job), size, zooms, and Current or Replaced with when.
  - Switching a published layer to Live or Cached asks first: "The layer stops serving the published file. The file is deleted after the grace period." It then saves with `PATCH` as before, and reloads the history.
- **Layer overview**: on a published layer, **Refresh** becomes **Rebuild**, which refreshes the columns first (D-132), then publishes again with the current build's maximum zoom and links to the new job. Its note: "Edits made outside Karta, and columns added to the table, show after a rebuild."
- **Layer overview › Keep up to date** (Milestone 31, D-176; whoever manages the layer, not on remote layers): on the overview, beside Data source, because rasters have no Publishing tab. An uploaded layer takes an address, an optional header, and how often: every hour, day or week, or only when someone asks. Times are in UTC, with the reader's own time beside them. **Reload now**, the next and last run, and why the last one failed; Edit, Turn off and Remove are in its menu. A header's value is never shown again, and is asked for again when the address changes. A registered table has the same without an address: **Refresh on a schedule**.
- **Layers list**: a "Published" badge, like "Cached".
- **Activity › Jobs**: the types are labelled "Build map tiles" and "Clean up files". Cleanup is a maintenance job, hidden by default like the purge. A build's job page shows its layer and "Built N features, X MB, zooms a–b"; a cleanup's shows "Deleted N builds and M orphaned files (X MB)".

### Milestone 8

Milestone 8 adds users, permissions and row rules (D-082 to D-086). Its roles became teams, and the four fixed roles came, with Milestone 28a (D-165, D-166).

- **People › Users** (admins): name, email, role, teams, status, and "Invite pending" or "No password yet", with filters by role, team and status. **Add user** asks for a name, email, role and teams, and says that someone without a team sees public layers only, then shows the invite link to copy, with its expiry and, with email on, "Emailed to …" or why sending failed; with email off, a note to copy the link and send it. Row actions: role and teams, a new invite or reset link, disable or enable, delete. The delete dialog offers "Disable instead", and "Also delete their personal team's data and their maps" (D-197): ticked, it lists what goes and what stays, says when public addresses and map keys stop working, and asks separately when other people's maps lose layers. A user whose deletion stopped halfway is marked "Deletion not finished", and the same dialog goes on. The server's refusals for the last admin and for yourself are shown in plain words. The page states that changes to roles and teams apply in the panel at once, and reach map tiles within about 5 minutes.
- **People › Teams** (admins): teams with their description and the number of members, layers and shared maps; create, edit, delete. A team's page has Members (add several people at once, remove one), Layers (what it reads, exports, edits and manages, each linking to the layer's Permissions tab) and Shared maps. The command palette finds teams and has New team.
- **Layer detail › Permissions** (admins): each team with no access, the whole layer, or the rows a rule allows, shown in words. The rule builder has all and any groups, "not", conditions whose operators and value inputs follow the attribute's type, and an area condition from pasted GeoJSON drawn on a small map. It validates as you type with the shared validator and shows the server's errors at the same places. Where rules are not allowed the option is disabled with the reason. **Can manage** (D-169) needs the whole layer, so it is off for a team with a row rule, and saving a rule takes it away, which the editor says first. **View as a team** draws the layer as someone in only that team sees it, with a tile token for it.
- **Fail-closed dialogs**: switching to cached, Publish and Rebuild list the teams whose row rules would be removed, each with "Give whole-layer read instead"; making the layer public explains that its rules are removed. The Make public map confirmation also lists the row rules of the map's private layers.
- **Invite and reset pages** (`/invite/:token`, `/reset-password/:token`): set a password, then sign in. **Account**: name, password, role and teams, and a link to API keys.
- **Non-admin users** see Maps, Layers, Access › API keys and Account. Layers they don't manage are read-only, with "Rows limited" where a rule applies. They make and edit their own private maps; others' public maps open read-only. Publishers get more (see [above](#what-non-admin-users-see-d-085-d-169)). Admin pages reached by address say "Only admins can see this.", and Jobs, Uploads and Add layer "Only publishers and admins can see this."

### Milestone 9

Milestone 9 adds the data table (D-090) and the feature settings (D-089, D-088).

- **Layer detail › Data** (everyone who can read the layer; vector layers from a table or upload): a preview above a paged table of the registered attributes, 50 rows a page, with the feature id first and the geometry type with a zoom-to button. A filter row under the headers (contains or equals for text; equality for numbers, dates, timestamps and uuids; true or false for booleans) applies after typing stops, shown as removable chips, with the server's message inline when a value is refused. "About N rows" is PostgreSQL's estimate; **Count rows** runs an exact count and shows its time. Clicking a row outlines its bounding box on the preview and zooms to it. Under a row rule the tab says "Showing only the rows your teams can read." Without a feature id it says single features cannot be linked, and points whoever manages the layer to the setting. **Features URL** gives `<origin>/ogc/collections/<slug>/items` to copy for QGIS and other clients.
- **Fields tab › Features** (whoever manages the layer): the feature id column (the primary key by default, or a unique column the server offers) and the optional time attribute, each with the reason when there is no choice. Milestone 22c adds **Searchable in the map viewer**: a checkbox per text attribute, up to 10 (D-134).

### Milestone 12

Milestone 12 adds raster layers (D-102 to D-106).

- **Upload**: raster files are accepted; a zip asks "Vector data or a raster?". The job page shows the processing steps and links the layer.
- **Raster layer page**: tabs Overview, Styles and Permissions, with badges Raster and Imagery, Data or Multiband. The overview shows the raster (size, bands, system, resolution, extent, zooms) and, for whoever manages it, Processing: the settings, the proposal, file sizes, **Reprocess**, the build history, **Download COG** (anyone who can export) and the original.
- **Styles of a data raster**: a colour-relief editor (six ramp presets, value and colour rows, Continuous or Classes, nodata transparent, a legend) and a hillshade toggle. The preview shows "≈ value" under the cursor, decoded from the tile.
- **Export** of a raster offers only the COG. Data rasters can be added to maps.

### Milestone 13

Milestone 13 adds the API reference (D-108 to D-110).

- **`/docs/api`**, readable without signing in, outside the panel's layout. It shows the three OpenAPI documents with Scalar (`@scalar/api-reference-react`): Admin API, OGC API and Public delivery, switchable, with the choice kept in the URL.
- **Nothing external**: Scalar's hosted proxy, CDN fonts and telemetry are off. The page is a lazily loaded chunk, so the panel's own bundle does not grow.
- **Try it**: calls to `/api` use the session. For `/ogc` and `/pub`, a signed-in user can fetch a tile token with one button; signed out, public data needs no token.
- **Theme**: the panel's colours and fonts, light or dark with the panel (D-115).
- The sidebar links to it as **API reference**.


### Sidebar layout (after 0.1.0; D-141)

- **Order** (Audit log added by D-145): Maps, Layers, **Files**, Jobs; **Assets** (Basemaps, Icons, Fonts); **Access** (**People**, API keys); **Settings** (Catalogue, Webhooks, Account); and, at the bottom, **API reference** (marked as leaving the panel) above **Sign out**. Admins see 14 items; publishers Maps, Layers, Files, Jobs, API keys and Account; others the same without Jobs. The logo leads to the dashboard (D-146). A section with no item for the user is hidden.
- **Pages with tabs** (`PageTabs`, links with their own URLs, as on Layer detail):
  - **Files** (`/files` opens the first tab): Uploads (`/files/uploads`, publishers and admins), then Exports (`/files/exports`, everyone). Someone without the Uploads tab sees no tab row.
  - **People** (admins): Users (`/access/users`) and Teams (`/access/teams`).
- **No user block**: the name, email and role are on the Account page, not in the sidebar.
- **Collapse**: from the `md` width up, a button beside the logo (or Ctrl+B / ⌘B, ignored while typing) shrinks the sidebar to icons, with each label as a tooltip and still as the link's accessible name. The choice is kept in the browser. The map editor keeps its own choice, collapsed by default to give the map room.
- **Narrow screens**: below `md`, a top bar with a menu button opens the sidebar as a drawer, which closes after following a link.
- **Theme** (D-115): System, Light or Dark, turned to the next with the spinner in the top right corner of every page (`web/src/theme/ThemeSpinner.tsx`; in the top bar on narrow screens, not in the map editor, D-198), or chosen on the Account page under Appearance. Kept per browser. The public viewer stays light.

### Tables (D-143)

- **One `DataTable`** (`web/src/ui/DataTable.tsx`, on `@tanstack/react-table`): sortable headers, a search box, filters as Selects, a pager ("1–50 of 1,234", first/previous/next/last, 25/50/100 rows), a Columns menu kept per browser, a sticky header, the loading skeleton, the empty state, and "No matches" with "Clear filters".
- **TanStack Table v9**: `DataTable.tsx` registers the features it uses once (`tableFeatures`: sorting, paging, column visibility, row selection, the sorted and paged row models, and the sort functions "auto" picks from), and its column meta (`className`, `label`). Pages declare columns as `TableColumn<Row>` and never import TanStack themselves.
- **The view is in the URL** (`useTableView`): `q`, `sort`, `page`, `size` and each filter, defaults left out, so links and Back keep it.
- **Server mode**: Jobs, Files › Uploads, Files › Exports and Layers ask the API for one page (`limit`, `offset`, `sort`, `q`, filters; D-143). **Client mode**: Users, Teams and API keys sort and page in the browser. While a table has nothing to list, its search, filters and Columns are hidden.
- **Columns hidden by default** (`defaultHidden`) until the user shows them, e.g. the audit log's Route.
- **Selection and bulk actions** (D-145): see below.
- **Not on it**: icon sprite sets (tabs), the small tables inside cards (builds, edit history, permissions), and the Data tab, which has its own TanStack table for cursor paging (`FeatureTable`, D-153).

### Feedback, loading and decoration (D-142)

- **Toasts** for the result of an action, success or error; errors stay until dismissed. Inline only for a page that could not load, errors inside an open dialog or form, and standing explanations.
- **Skeletons** in place of tables (`TableSkeleton`) and the maps grid (`CardGridSkeleton`); `busy` spinners on buttons; "Saving…" (`Saving`) beside controls that save on change. All motion is `motion-safe:`.
- **Decoration**: a Klee-like mosaic of wavy bands in the main area's bottom-right corner, behind the content, not in the map editor.

### Controls (D-140)

- **Base UI first**: every control is a Base UI component through a wrapper in `web/src/ui/` (`controls.tsx` and `index.tsx`): Select, Checkbox, RadioGroup and Radio (plain, card or segment), Switch, Slider, NumberField with steppers, Toggle and ToggleGroup, Fieldset, Collapsible, Tooltip, IconButton (an icon with its label as a tooltip), Input and Field, Button, AlertDialog for confirmations, Toast. Screens never style Base UI parts directly.
- **Long lists are searchable**: a Select with more than 15 options becomes a Combobox (type to filter), such as attribute or style pickers.
- **Kept native**: `<form>`, file inputs, the colour picker in ColorField, page links styled as tabs, and the map viewer, which is embedded on other sites and stays free of Base UI to keep it light.
- **Tests**: a Select is a button and a listbox, so tests pick an option with `chooseOption` from `ui/testing.ts`.

### Navigation, overview and live updates (D-145)

- **Sidebar**: Maps leads the top items; Access gains Audit log (admins). The dashboard has no item: the logo leads to it, named "Dashboard" with a tooltip, and marked as the current page on `/` (D-146). A "Search… ⌘K" button sits under the logo and the notification bell beside the collapse button; both are also in the narrow screens' top bar.
- **Command palette** (`web/src/palette/`): Ctrl+K / ⌘K, or `/` outside a field. Pages, actions and live results (layers, maps, users, teams, jobs), the last 5 picks first.
- **Page header**: breadcrumbs on nested pages (Layers › layer › tab, Jobs › job, Files › Uploads › file, People › Teams › team, Maps › map in the editor's bar), status badges beside the title, a "⋯ More actions" menu for destructive and secondary actions.
- **Dashboard** (`web/src/dashboard/`) over `GET /api/stats` and the D-143 lists; the getting-started checklist reads its `firstSteps` and is dismissed per user (`karta.dashboard.checklist.dismissed.<user id>`), by hand or once all four steps are done.
  - **Sample data** (D-219, `web/src/sample/`): a card offers it while the person has no map of their own, then shows how the loading goes, and has Remove for as long as there is something to remove. The empty Maps and Layers pages offer it too, and the command palette always. `SampleDialogs`, mounted once in the shell, has both dialogs. Loading asks for a team only when there are several, and opens the map when it is ready (`/maps/:id?page`: the editor with the visitor's page shown), unless the dialog was closed. Removing lists what goes and what stays with the maps that use it, says who loses a public or shared map, offers "Keep a copy" when the map or its data was changed, and shows the server's reason when it is refused.
  - What counts: a file that loaded or a layer they added; a style they made or changed, on a layer or on a map they made (not a copy); a map they own; a map they made public that still is, shared with a team or gave a key. Added layers, changed styles and going public come from the audit log, so they are forgotten after `KARTA_AUDIT_RETENTION_DAYS`.
- **Tour** (`web/src/onboarding/`): driver.js, styled with the theme; its words fit the role; done-state `karta.tour.done.<user id>`; never starts by itself under automation or with `?notour`; no animation with reduced motion.
- **Bulk actions**: tick rows in Jobs, Uploads, Exports, Layers and Users; a bar shows "N selected", the actions and Clear selection. On Layers, each action covers the ticked layers the person may do it to, and one they can do to none is hidden (D-169). One toast reports the result.
- **Live updates** (`web/src/notifications/events.ts`): one `EventSource` on `/api/events` per tab. Polled lists refetch on a matching job event and poll every 30 s while the stream is up.
- **Notifications**: the bell lists the finished and failed jobs you may see (publishers and admins) or your exports (others), with an unread count since you last looked (per browser) and "Mark all read". Your own job ending while you are on another page also shows a toast. Layers you manage whose scheduled refresh failed are listed too, and admins see webhooks that were turned off after failing; what a schedule did without trouble isn't listed (D-176, D-177), and a photo or PDF that was processed is neither listed nor toasted (`routine`, D-186). Whoever sent a zip of photos hears when it is ready to check, or why it couldn't be used, and is led to the import instead of the job (D-190). Admins are also told when the background work has stood still for more than five minutes, in the bell and in a warning on the Dashboard, which says what waits and what to check (D-185).
