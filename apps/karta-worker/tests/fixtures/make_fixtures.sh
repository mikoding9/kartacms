#!/usr/bin/env bash
# Rebuilds the ingest test fixtures (a few KB each). Needs GDAL, so run it in the
# worker container and copy the files out, e.g.:
#   docker compose cp apps/karta-worker/tests/fixtures/make_fixtures.sh karta-worker-dev:/tmp/
#   docker compose exec karta-worker-dev bash /tmp/make_fixtures.sh /tmp/fx
#   docker compose cp karta-worker-dev:/tmp/fx/. apps/karta-worker/tests/fixtures/
set -euo pipefail
OUT=${1:?usage: make_fixtures.sh <output directory>}
rm -rf "$OUT" && mkdir -p "$OUT/work" && cd "$OUT/work"
cat > rivers.geojson <<'J'
{"type":"FeatureCollection","features":[
{"type":"Feature","properties":{"name":"Ciliwung","length_km":119.5},"geometry":{"type":"LineString","coordinates":[[106.80,-6.60],[106.82,-6.40],[106.83,-6.20]]}},
{"type":"Feature","properties":{"name":"Cisadane","length_km":138.0},"geometry":{"type":"LineString","coordinates":[[106.70,-6.60],[106.65,-6.30],[106.62,-6.10]]}}]}
J
cat > parks.geojson <<'J'
{"type":"FeatureCollection","features":[
{"type":"Feature","properties":{"name":"Monas"},"geometry":{"type":"Polygon","coordinates":[[[106.82,-6.18],[106.83,-6.18],[106.83,-6.17],[106.82,-6.17],[106.82,-6.18]]]}}]}
J
cat > notes.csv <<'J'
id,text
1,hello
J
# GeoPackage: two spatial layers (one in UTM 48S) and one attribute table.
ogr2ogr -f GPKG ../two_layers.gpkg rivers.geojson -nln rivers -t_srs EPSG:32748
ogr2ogr -f GPKG -update ../two_layers.gpkg parks.geojson -nln "Parks Area"
ogr2ogr -f GPKG -update ../two_layers.gpkg notes.csv -nln notes
# Smaller pages keep the file small.
python3 -c "import sqlite3; c = sqlite3.connect('../two_layers.gpkg'); c.execute('PRAGMA page_size=512'); c.execute('VACUUM')"
cat > ../points.geojson <<'J'
{"type":"FeatureCollection","features":[
{"type":"Feature","properties":{"name":"Café Batavia","rating":4.5},"geometry":{"type":"Point","coordinates":[106.8133,-6.1352]}},
{"type":"Feature","properties":{"name":"Monas","rating":4.7},"geometry":{"type":"Point","coordinates":[106.8272,-6.1754]}},
{"type":"Feature","properties":{"name":"Kota Tua","rating":4.4},"geometry":{"type":"Point","coordinates":[106.8133,-6.1376]}}]}
J
ogr2ogr -f FlatGeobuf ../districts.fgb parks.geojson -nln districts -t_srs EPSG:3857
mkdir shp noprj
ogr2ogr -f "ESRI Shapefile" shp/roads.shp rivers.geojson
ogr2ogr -f "ESRI Shapefile" noprj/roads.shp rivers.geojson && rm noprj/roads.prj
python3 - <<'P'
import zipfile, glob, os
def z(path, files, arc=lambda f: os.path.basename(f)):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for f in sorted(files):
            zf.write(f, arc(f))
z("../roads_shp.zip", glob.glob("shp/roads.*"))
z("../roads_noprj.zip", glob.glob("noprj/roads.*"))
P
# A VRT disguised as GeoJSON: reads a local file and a URL if VRT were allowed.
cat > ../hostile.geojson <<'J'
<OGRVRTDataSource>
  <OGRVRTLayer name="passwd">
    <SrcDataSource relativeToVRT="0">CSV:/etc/passwd</SrcDataSource>
  </OGRVRTLayer>
  <OGRVRTLayer name="remote">
    <SrcDataSource>/vsicurl/http://169.254.169.254/latest/meta-data/</SrcDataSource>
  </OGRVRTLayer>
</OGRVRTDataSource>
J
head -c 1024 ../two_layers.gpkg > ../corrupt.gpkg
# A corrupt file: the start of a GeoPackage, then noise.
python3 -c "
import random; random.seed(7)
open('../corrupt.gpkg','ab').write(bytes(random.randrange(256) for _ in range(2048)))"
# A tiny PMTiles archive (zooms 1-5) for the header parser; needs tippecanoe.
printf '%s\n' \
  '{"type":"Feature","properties":{"__karta_fid":7,"name":"a"},"geometry":{"type":"Point","coordinates":[10,20]}}' \
  '{"type":"Feature","properties":{"__karta_fid":8,"name":"b"},"geometry":{"type":"Point","coordinates":[11,21]}}' \
  > tiny.geojsonl
tippecanoe -q -o ../tiny.pmtiles -l tiny -Z 1 -z 5 --force --use-attribute-for-id=__karta_fid tiny.geojsonl
cd .. && rm -rf work && ls -l "$OUT"
