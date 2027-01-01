---
title: Make a live earthquake map with the API
description: "The same shared globe as by hand, made by a script: upload, style, map and page through Karta's API."
label: With the API
date: 2026-12-30
version: 0.13.0
cover: ../../assets/blog/earth-with-api-page.webp
coverAlt: "The map that the script made: a dark globe with earthquakes as circles. Beside it, the strongest magnitude, the number in view, a chart, a filter and buttons to four places."
map: https://demo.kartacms.com/m/the-earth-this-month
other: live-earthquake-map-by-hand
---

In [the first post](/blog/live-earthquake-map-by-hand/) you made a live map of earthquakes with the mouse. Here a script makes it. That pays off when you need the same map for ten cities, want to keep it in Git, or have to make it again on another server.

The data is the same: the earthquakes of the last 30 days, a [CSV file of the U.S. Geological Survey](https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_month.csv) in the public domain.

## Before you start

You need `bash`, `curl` and `jq`, and a Karta where you are a **Publisher** or an **Admin**. Go to **API keys** and make a key with **Read and write**. Then set the address and the key in your terminal:

```sh
export KARTA_URL=https://maps.example.org
export KARTA_KEY='karta_…'
```

Put the pieces below into one file, `earth.sh`, one after the other. Run it with `bash earth.sh` when it is complete.

## 1. A helper for every call

It sends the key in a header and prints the answer. If Karta refuses something, the reason goes to the screen and the script stops.

```bash
set -euo pipefail

# api PATH [CURL OPTIONS]
api() {
  local answer
  answer=$(curl -sS --fail-with-body -H 'Content-Type: application/json' \
    -K <(printf 'header = "Authorization: Bearer %s"\n' "$KARTA_KEY") \
    "$KARTA_URL$1" "${@:2}") || { echo "$1: $answer" >&2; return 1; }
  printf '%s\n' "$answer"
}
```

The key goes through `-K`, so that it doesn't show in the list of running programs.

## 2. Upload the file

An upload has three steps: say what is coming, send the file, and say that it is there. The last answer names a job, and the job makes the layer.

```bash
curl -fsS --retry 5 --retry-all-errors -o earthquakes.csv \
  https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_month.csv

team=$(api /api/me | jq -r '.user.teams[0].id')
upload=$(jq -n --argjson size "$(wc -c < earthquakes.csv)" --arg team "$team" \
  '{filename: "earthquakes.csv", size: $size, contentType: "text/csv", teamId: $team}' |
  api /api/uploads -d @-)

curl -sS --fail-with-body -o /dev/null -T earthquakes.csv -H 'Content-Type: text/csv' \
  "$(jq -r .url <<< "$upload")"
id=$(jq -r .upload.id <<< "$upload")
job=$(api "/api/uploads/$id/complete" -d '{}' | jq -r .job.id)

while true; do
  answer=$(api "/api/jobs/$job")
  case $(jq -r .job.status <<< "$answer") in
    succeeded) break ;;
    failed | cancelled) jq .job.error <<< "$answer" >&2; exit 1 ;;
  esac
  sleep 2
done
layer=$(jq -r '.job.layerIds[0]' <<< "$answer")
echo "layer: $KARTA_URL/layers/$layer"
```

The script takes your first team. It gets the layer, and its publishers can change it.

## 3. Describe the layer

One call sets the title, the credit, the labels and formats of the fields, and what the search looks in:

```bash
api "/api/layers/$layer" -X PATCH -d @- << 'JSON' > /dev/null
{
  "title": "Earthquakes, last 30 days",
  "attribution": "U.S. Geological Survey",
  "licence": "Public domain",
  "popupTitle": "place",
  "searchAttributes": ["place"],
  "fields": [
    { "name": "time", "label": "Time", "format": { "date": "medium" } },
    { "name": "depth", "label": "Depth", "format": { "decimals": 0, "suffix": " km" } },
    { "name": "mag", "label": "Magnitude", "format": { "decimals": 1 } }
  ]
}
JSON
```

## 4. Colour for depth, size for strength

A style is a list of [MapLibre layers](https://maplibre.org/maplibre-style-spec/layers/) without their source, which Karta fills in. Read the lists in pairs: at magnitude 5 the radius is 6 pixels, at 7 it is 18.

```bash
style=$(api "/api/layers/$layer/styles" -d @- << 'JSON' | jq -r .style.id
{
  "name": "By depth and strength",
  "spec": {
    "layers": [{
      "id": "quakes",
      "type": "circle",
      "layout": { "circle-sort-key": ["-", 0, ["coalesce", ["get", "mag"], 0]] },
      "paint": {
        "circle-radius": ["interpolate", ["linear"], ["coalesce", ["get", "mag"], 2.5],
          2.5, 1.5, 4, 3, 5, 6, 6, 11, 7, 18, 8, 29],
        "circle-color": ["step", ["coalesce", ["get", "depth"], 0],
          "#ffd25a", 70, "#f2703f", 300, "#9d8cff"],
        "circle-opacity": 0.7,
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 0.5
      }
    }]
  }
}
JSON
)
```

`circle-sort-key` draws the strong ones first. The small ones then lie on top, where people can still click them. `coalesce` gives a value to an earthquake that has none yet.

## 5. Make the map and its page

A new map is empty and private. The second call saves everything in it: the layer with its style, a filter that leaves out the few explosions in the list, the globe, four places to visit, and the page around the map.

```bash
map=$(api /api/maps -d '{"title": "The Earth, this month"}' | jq .map)
id=$(jq -r .id <<< "$map")
dark=$(api /api/basemaps | jq -r 'first(.basemaps[] | select(.name | test("Dark")).id)')

changes=$(cat << JSON
{
  "description": "Earthquakes of about magnitude 2.5 and more, from the last 30 days.",
  "basemapId": "$dark",
  "view": { "center": [175, 3], "zoom": 1.9, "bearing": 0, "pitch": 0 },
  "layers": [{
    "layerId": "$layer", "styleId": "$style", "visible": true, "opacity": 1,
    "filter": { "attr": "type", "op": "eq", "value": "earthquake" },
    "interaction": {
      "click": "popup", "hover": "highlight",
      "text": "**Magnitude {mag}**\n\n{place}\n\n{time}\n\n{depth} below the ground"
    }
  }],
  "design": {
    "version": 1,
    "look": { "background": "#0f172a", "text": "#e2e8f0", "accent": "#ffd25a", "border": "#1e293b" },
    "scene": { "globe": true, "background": "#05080f" },
    "views": [
      { "id": "pacific", "name": "Pacific", "center": [175, 3], "zoom": 1.9 },
      { "id": "indonesia", "name": "Indonesia", "center": [119, -3], "zoom": 3.9 },
      { "id": "japan", "name": "Japan", "center": [140, 38], "zoom": 4.2 },
      { "id": "andes", "name": "Andes", "center": [-71, -21], "zoom": 3.3 }
    ],
    "panels": [
      { "id": "side", "place": "dock-left", "width": 320, "blocks": [
        { "id": "title", "type": "title", "size": "l" },
        { "id": "strongest", "type": "number", "layer": "$layer", "rows": "all", "size": "xl",
          "measure": { "of": "max", "field": "mag" }, "text": "{value} is the strongest" },
        { "id": "count", "type": "number", "layer": "$layer", "size": "m", "text": "{value} earthquakes in view" },
        { "id": "days", "type": "chart", "form": "line", "layer": "$layer", "field": "time",
          "every": "day", "color": "#ffd25a", "heading": "Earthquakes per day" },
        { "id": "magnitude", "type": "filter", "form": "range", "layer": "$layer", "field": "mag" },
        { "id": "places", "type": "views", "heading": "Go to", "direction": "row" },
        { "id": "legend", "type": "legend" }
      ] },
      { "id": "tools", "place": "top-right", "width": "auto", "plain": true, "blocks": [
        { "id": "buttons", "type": "tools", "tools": ["zoom", "fit"], "direction": "column" }
      ] }
    ]
  }
}
JSON
)

jq --argjson changes "$changes" '. + $changes' <<< "$map" |
  api "/api/maps/$id" -X PUT -d @- |
  jq '{page: "\(env.KARTA_URL)/m/\(.map.slug)", warnings}'
```

`PUT` replaces the whole map. That is why the last command starts from the map as Karta gave it, and puts the changes on top. Look at `warnings` in the answer: a misspelled field name shows up there.

![The page that the script made, with its buttons to four places.](../../assets/blog/earth-with-api-place.webp)

## 6. Two things are left for you

A key can't share anything, and it can't set a schedule. A script with a mistake, or a key in the wrong hands, then never makes your data public. So do these two while signed in:

1. **Every hour, by itself.** Open the layer at the address that the script printed. Under **Keep up to date**, choose **Set up…**, paste the address of the USGS file, and choose **Every hour**.
2. **Share.** Open the map in Karta, choose **Share**, then **Public**.

After this the map takes care of itself. The style and the page stay, and only the earthquakes change.

## Change it later

Don't run the whole script again: it would make a second layer and a second map. Keep the map's `id`, read the map with `GET /api/maps/{id}`, change what you want, and send it back with `PUT`. If someone changed it in between, Karta answers `409 map_changed`, and nothing is lost.

A map that is public can be saved by a key only if one of its user's teams has **Can make public**. An admin sets that on the team's page.

## By hand or with the API?

| | By hand | With the API |
|---|---|---|
| **You need** | A browser | A terminal, and some JSON |
| **Good for** | One map, trying out colours, seeing each change at once | Many maps of one kind, maps kept in Git, a second server |
| **Afterwards** | Everything can be changed in the editor | The page too. A style with its own expressions opens as JSON |

You can mix them. Make a map by hand until you like it, then read it with `GET /api/maps/{id}` and use the answer as the start of your script. Or let an AI agent write the script: [this guide](/docs/guides/make-maps-with-an-agent/) is made for it.

*Data: U.S. Geological Survey, public domain. The list can miss earthquakes below about magnitude 4.5 outside the USA, and it is not for warnings or safety decisions. Basemap: OpenFreeMap © OpenMapTiles, data from OpenStreetMap.*
