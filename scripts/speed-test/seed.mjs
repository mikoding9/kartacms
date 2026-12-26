// Many small layers and maps, for the panel and for the map with 100 layers. The layers are
// tables in the stack's own PostgreSQL, registered through the API as the database's
// owner would have them: 200 points each, every table in its own cell of a grid.
import { row, sql } from "./lib.mjs";

export const COLOUR = "#e0007a";
const name = (n) => `places_${String(n).padStart(3, "0")}`;
const title = (n) => `Speed ${String(n).padStart(3, "0")}`;

/** The cell of table `n`: 25 in a row, 4 degrees apart, the first at 50°W 38°S. */
export const cell = (n) => [-50 + ((n - 1) % 25) * 4, -38 + Math.floor((n - 1) / 25) * 4];

/** Makes sure there are `count` layers "Speed 001" to "Speed NNN", and gives them in that order. */
export async function seedLayers(api, count) {
  const all = [];
  for (let offset = 0; ; offset += 200) {
    const page = await api.call("GET", `/api/layers?limit=200&offset=${offset}&q=Speed`);
    all.push(...page.layers);
    if (all.length >= page.total) break;
  }
  const have = new Map(all.map((l) => [l.title, l]));
  const missing = [];
  for (let n = 1; n <= count; n++) if (!have.has(title(n))) missing.push(n);
  if (missing.length) {
    sql(`
      CREATE SCHEMA IF NOT EXISTS speed;
      ${missing
        .map((n) => {
          const [x, y] = cell(n);
          return `CREATE TABLE IF NOT EXISTS speed.${name(n)} AS
            SELECT i AS id, 'Place ' || i AS name, (random() * 1000)::int AS people,
              ST_SetSRID(ST_MakePoint(${x} + random() * 3, ${y} + random() * 3), 4326)::geometry(Point, 4326) AS geom
            FROM generate_series(1, 200) AS i;
            ALTER TABLE speed.${name(n)} ADD PRIMARY KEY (id);
            CREATE INDEX IF NOT EXISTS ${name(n)}_geom ON speed.${name(n)} USING gist (geom);`;
        })
        .join("\n")}
      ANALYZE;
      GRANT USAGE ON SCHEMA speed TO karta_app;
      GRANT SELECT ON ALL TABLES IN SCHEMA speed TO karta_app;`);
    for (const n of missing) {
      const body = { schema: "speed", table: name(n), title: title(n) };
      const { layer } = await api.call("POST", "/api/layers", body);
      const { styles } = await api.call("GET", `/api/layers/${layer.id}/styles`);
      const circle = {
        id: "circle",
        type: "circle",
        paint: { "circle-color": COLOUR, "circle-radius": 5 },
      };
      await api.call("PATCH", `/api/layers/${layer.id}/styles/${styles[0].id}`, {
        spec: { layers: [circle] },
      });
      have.set(title(n), layer);
    }
  }
  return Array.from({ length: count }, (_, i) => have.get(title(i + 1)));
}

/** Makes sure there are `count` maps "Speed map 001" to "…NNN", of 1 to 5 of the layers each. */
export async function seedMaps(api, layers, count) {
  const have = new Set((await api.call("GET", "/api/maps")).maps.map((m) => m.title));
  for (let n = 1; n <= count; n++) {
    const mapTitle = `Speed map ${String(n).padStart(3, "0")}`;
    if (have.has(mapTitle)) continue;
    const layerIds = Array.from(
      { length: 1 + (n % 5) },
      (_, i) => layers[(n * 7 + i * 13) % layers.length].id,
    );
    await api.call("POST", "/api/maps", { title: mapTitle, layerIds });
  }
}

export { row };
