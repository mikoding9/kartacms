# Main user flow: from a file to a shared map

The person is a Publisher working in one of their teams, or an admin (D-169). Where the two differ, the table says so.

| Step | What the person does | What kartaCMS does |
|---|---|---|
| 1. Add a layer | Layers › Add layer: choose a file to upload, and the team that gets the layer: one of their own for a publisher, any or none for an admin | `karta-app` signs an upload address, and the browser sends the file straight to storage |
| 2. Watch the job | Jobs: progress and any errors | The job is recorded and queued; `karta-worker` loads the file into a new table in the `karta_data` schema |
| 3. Check the layer | Layer detail: metadata and data table | In the same transaction that completes the job, the worker registers the new table as a private layer in live mode, with a starting style, and gives the team `read`, `export`, `manage` and, for vectors, `write` on it |
| 4. Style it | Layer detail › Styles: edit, with a live preview over the default basemap | The style is saved as JSONB. Preview tiles come live from PostGIS; no map has to exist yet |
| 5. Build a map | Map editor: add the layer, pick a basemap, set the order | `karta-app` assembles the map's style document on top of the basemap |
| 6. Choose how it is served (optional) | Layer detail › Publishing: live, cached, or PMTiles | For PMTiles, `karta-worker` builds the file and the layer switches to the new build. If the layer has row rules, only an admin can switch it to cached or PMTiles: that removes them after a confirmation, and each affected team loses access unless the admin grants it whole-layer read |
| 7. Share | Map editor › Share: with teams, public, or by key. A publisher shares with teams that already read every layer, and makes the map public when their team may (D-170); keys, and shares that open layers to a team, are for admins | The map is shared with a team, becomes public, or gets a key; its layers become readable through it |
| 8. Someone opens it | Shared map viewer: anyone with the link or key, or a signed-in member of the team | The viewer gets a short-lived tile token for the map (none for a public map) and loads the map's style from `/pub`; each tile then follows the tile request flow |

Decisions behind the flow:

- A new layer starts in live mode, so it is visible at once with no build. New layers and maps are private (D-054).
- Another team reads the new layer only when an admin gives it access (D-169).
- A new layer gets a starting style automatically, a plain default by geometry type.
- The layer preview draws the layer over the default basemap. It needs a basemap, but not a saved map.
- The admin panel uses an exchanged tile token for previews, never its session (D-044).
