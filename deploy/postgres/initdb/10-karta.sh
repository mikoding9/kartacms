#!/usr/bin/env bash
# Runs once, as the PostgreSQL superuser, when the data volume is empty: the
# database owner's setup (/karta/setup.sql, mounted from deploy/postgres).
set -euo pipefail

: "${KARTA_OWNER_DB_PASSWORD:?}" "${KARTA_APP_DB_PASSWORD:?}" "${KARTA_WORKER_DB_PASSWORD:?}" "${HATCHET_DB_PASSWORD:?}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  --set=owner_pw="$KARTA_OWNER_DB_PASSWORD" \
  --set=app_pw="$KARTA_APP_DB_PASSWORD" \
  --set=worker_pw="$KARTA_WORKER_DB_PASSWORD" \
  --set=hatchet_pw="$HATCHET_DB_PASSWORD" \
  --set=data_schema="${KARTA_DATA_SCHEMA:-karta_data}" \
  -f /karta/setup.sql
