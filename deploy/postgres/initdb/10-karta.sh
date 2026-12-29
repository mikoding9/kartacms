#!/usr/bin/env bash
# Runs once, as the PostgreSQL superuser, when the data volume is empty: the
# database owner's setup (/karta/setup.sql, mounted from deploy/postgres).
set -euo pipefail

: "${KARTA_OWNER_DB_PASSWORD:?}" "${KARTA_APP_DB_PASSWORD:?}" "${KARTA_WORKER_DB_PASSWORD:?}" "${HATCHET_DB_PASSWORD:?}"

# The passwords go to psql on its input, never as arguments: every user of the machine
# that runs Docker can read a command line (`ps`). Inside single quotes psql reads \'
# as a quote and \\ as a backslash.
quote() {
  local q="'" bs='\' v
  v=${1//"$bs"/"$bs$bs"}
  v=${v//"$q"/"$bs$q"}
  printf "'%s'" "$v"
}
{
  echo "\\set owner_pw $(quote "$KARTA_OWNER_DB_PASSWORD")"
  echo "\\set app_pw $(quote "$KARTA_APP_DB_PASSWORD")"
  echo "\\set worker_pw $(quote "$KARTA_WORKER_DB_PASSWORD")"
  echo "\\set hatchet_pw $(quote "$HATCHET_DB_PASSWORD")"
  echo "\\set data_schema $(quote "${KARTA_DATA_SCHEMA:-karta_data}")"
  cat /karta/setup.sql
} | psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres
