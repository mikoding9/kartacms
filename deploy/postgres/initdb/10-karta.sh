#!/usr/bin/env bash
# Runs once, as the PostgreSQL superuser, when the data volume is empty.
# It plays the part of the database owner (D-047): it creates kartaCMS's
# roles, the karta and hatchet databases, PostGIS, and the two kartaCMS
# schemas. kartaCMS itself never needs superuser.
set -euo pipefail

: "${KARTA_OWNER_DB_PASSWORD:?}" "${KARTA_APP_DB_PASSWORD:?}" "${KARTA_WORKER_DB_PASSWORD:?}" "${HATCHET_DB_PASSWORD:?}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  --set=owner_pw="$KARTA_OWNER_DB_PASSWORD" \
  --set=app_pw="$KARTA_APP_DB_PASSWORD" \
  --set=worker_pw="$KARTA_WORKER_DB_PASSWORD" \
  --set=hatchet_pw="$HATCHET_DB_PASSWORD" \
  --set=data_schema="${KARTA_DATA_SCHEMA:-karta_data}" <<'SQL'
CREATE ROLE karta_owner  LOGIN PASSWORD :'owner_pw';
CREATE ROLE karta_app    LOGIN PASSWORD :'app_pw';
CREATE ROLE karta_worker LOGIN PASSWORD :'worker_pw';
CREATE ROLE hatchet      LOGIN PASSWORD :'hatchet_pw';

CREATE DATABASE karta;
CREATE DATABASE hatchet OWNER hatchet;

-- Nobody connects to a database unless granted; Hatchet cannot reach karta.
REVOKE ALL ON DATABASE karta FROM PUBLIC;
REVOKE ALL ON DATABASE hatchet FROM PUBLIC;
GRANT CONNECT ON DATABASE karta TO karta_owner, karta_app, karta_worker;
-- The migration role creates kartaCMS's schemas (CREATE SCHEMA IF NOT EXISTS
-- checks this privilege even when the schema exists).
GRANT CREATE ON DATABASE karta TO karta_owner;
GRANT CONNECT ON DATABASE hatchet TO hatchet;

\connect karta
CREATE EXTENSION IF NOT EXISTS postgis;

-- kartaCMS's own schemas, owned by the migration role.
CREATE SCHEMA karta AUTHORIZATION karta_owner;
CREATE SCHEMA :"data_schema" AUTHORIZATION karta_owner;

GRANT USAGE ON SCHEMA karta TO karta_app, karta_worker;
GRANT USAGE ON SCHEMA :"data_schema" TO karta_app;
GRANT USAGE, CREATE ON SCHEMA :"data_schema" TO karta_worker;

-- Tables the worker creates from uploads are readable by the app (D-050),
-- and their rows editable, never their structure (D-127).
ALTER DEFAULT PRIVILEGES FOR ROLE karta_worker IN SCHEMA :"data_schema"
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO karta_app;
ALTER DEFAULT PRIVILEGES FOR ROLE karta_worker IN SCHEMA :"data_schema"
  GRANT USAGE ON SEQUENCES TO karta_app;
SQL
