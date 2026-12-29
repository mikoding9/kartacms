#!/usr/bin/env bash
# Development only. Loads Natural Earth sample data (public domain) into a
# `sample` schema, as a database owner would: kartaCMS's roles get read access,
# and kartaCMS then registers these tables like any other user table.
#   sample.countries: polygons in EPSG:4326
#   sample.places:    points in EPSG:3035 (Europe), to test tiles from a projected table
set -euo pipefail

# Without the password: libpq takes it from PGPASSWORD, and a command line can be read
# by every user of the machine (`ps`).
: "${PGPASSWORD:?}"
PG="PG:host=${PGHOST} port=${PGPORT:-5432} dbname=${PGDATABASE} user=${PGUSER}"
NE="https://naciscdn.org/naturalearth"

ogrinfo "$PG" -q -sql "CREATE SCHEMA IF NOT EXISTS sample"

ogr2ogr -f PostgreSQL "$PG" "/vsizip//vsicurl/${NE}/110m/cultural/ne_110m_admin_0_countries.zip" \
  -nln sample.countries -nlt PROMOTE_TO_MULTI -t_srs EPSG:4326 \
  -lco GEOMETRY_NAME=geom -lco FID=id -overwrite \
  -select NAME,ISO_A3,CONTINENT,POP_EST

ogr2ogr -f PostgreSQL "$PG" "/vsizip//vsicurl/${NE}/110m/cultural/ne_110m_populated_places.zip" \
  -nln sample.places -t_srs EPSG:3035 -spat -25 34 45 72 \
  -lco GEOMETRY_NAME=geom -lco FID=id -overwrite \
  -select NAME,ADM0NAME,POP_MAX

for role in karta_app karta_worker; do
  ogrinfo "$PG" -q -sql "GRANT USAGE ON SCHEMA sample TO ${role}"
  ogrinfo "$PG" -q -sql "GRANT SELECT ON ALL TABLES IN SCHEMA sample TO ${role}"
done
echo "Loaded sample.countries and sample.places."
