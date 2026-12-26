---
title: Register a PostGIS table
description: "Publish a table you already have, without changing it."
---

Show a table that is already in your PostGIS database, without copying it. Karta reads the table where it is and never changes its structure. Only admins can register tables.

## What the table needs

- **A geometry column with a coordinate system.** The column's type must name its SRID, for example `geometry(Point, 4326)`.
- **A primary key of one column.** Views have no primary key, so you name a column with unique values. Karta counts them when you register and at each refresh. It refuses a column whose values repeat, and warns you when they repeat later. On a large view the count can take too long: Karta then registers the view and tells you that it did not check. Values that repeat show the wrong feature in popups and selections.
- **To be in the database that Karta uses.** Karta connects to one database. Tables, partitioned tables, views, materialized views and foreign tables all work.

## 1. Give Karta read access

Karta never grants itself access. The owner of the table runs this, with their own schema and table:

```sql
GRANT USAGE ON SCHEMA myschema TO karta_app, karta_worker;
GRANT SELECT ON myschema.mytable TO karta_app, karta_worker;
```

`karta_app` serves the map. `karta_worker` builds published layers and exports. These are the roles of the included database. If yours has other names, use those.

## 2. Register it

1. Go to **Layers**, choose **Add layer**, then **PostGIS table**.
2. Find the table. The list shows the tables Karta can read, and says what is wrong with those it cannot use.
3. Give the layer a title. For a view, choose the key column.
4. Register it.

The new layer is private and live: its tiles come from the table on every request, so a change in the table shows at once.

![The Add layer page with PostGIS table chosen. It lists three tables, and two of them have a Register button.](../../../../assets/screens/screen-add-table.webp)

## When the table changes

- **Rows changed:** a live layer needs nothing. For a cached or published layer, see [Choose how a layer is served](/docs/guides/choose-how-a-layer-is-served/).
- **Columns changed:** choose **Refresh** on the layer. Karta reads the columns again and tells you which were added or are gone, and which styles use one that is gone.

If a [row rule](/docs/guides/people-teams-and-permissions/#show-a-team-only-some-rows) uses a column that is gone, Karta asks before it removes the rule. The team then loses access. It never gets the whole layer instead.

## Speed

Live tiles are as fast as the query behind them. A spatial index on the geometry column matters most:

```sql
CREATE INDEX ON myschema.mytable USING gist (geom);
```

Karta does not create it for you, because it never changes your tables.

## Correct data in the table

People can fix values and shapes of existing rows in Karta, when both the owner of the table and an admin allow it. See [Edit features](/docs/guides/edit-features/#registered-tables).

## Remove it

Deleting the layer removes it from Karta. Your table stays as it is.
