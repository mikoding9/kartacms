#!/usr/bin/env bash
# Sets up kartaCMS's database on a PostgreSQL someone else runs (a provider's,
# or your own), as the bundled one does at its first start (D-144): the roles
# karta_owner, karta_app and karta_worker with the passwords from .env, the
# karta database with PostGIS and the two schemas, and the hatchet role and
# database for Hatchet Lite. It runs deploy/postgres/setup.sql, which changes
# nothing that exists, so running it again is safe.
#
# Usage: KARTA_DB_ADMIN_URL=postgresql://admin:...@host:5432/postgres?sslmode=require \
#          scripts/db-setup.sh [--no-hatchet]
#
#   KARTA_DB_ADMIN_URL  a role that may create roles and databases, and the
#                       PostGIS extension (the provider's admin role). Taken from
#                       the environment so the password stays off command lines.
#   --no-hatchet        no hatchet role and database (Hatchet keeps its data
#                       elsewhere, e.g. Hatchet Cloud).
#
# psql runs in the official postgres image. A server on this machine is
# host.docker.internal, not localhost.
#
# Then point .env at it: KARTA_DATABASE_URL, KARTA_MIGRATION_DATABASE_URL and
# KARTA_WORKER_DATABASE_URL (and HATCHET_DATABASE_URL), as .env.example shows.
set -euo pipefail
cd "$(dirname "$0")/.."

die() {
  echo "error: $*" >&2
  exit 1
}

hatchet=true
for arg in "$@"; do
  case "$arg" in
    --no-hatchet) hatchet=false ;;
    -h | --help)
      sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option $arg (see --help)" ;;
  esac
done

command -v docker >/dev/null || die "docker is required"
[[ -n "${KARTA_DB_ADMIN_URL:-}" ]] || die "set KARTA_DB_ADMIN_URL to an admin role's postgresql:// URL (see --help)"
[[ -f .env ]] || die "no .env here; copy .env.example to .env and set the passwords first"
set -a
# shellcheck disable=SC1091
. ./.env
set +a
for name in KARTA_OWNER_DB_PASSWORD KARTA_APP_DB_PASSWORD KARTA_WORKER_DB_PASSWORD; do
  [[ -n "${!name:-}" ]] || die "$name is not set in .env"
done
[[ "$hatchet" == false || -n "${HATCHET_DB_PASSWORD:-}" ]] ||
  die "HATCHET_DB_PASSWORD is not set in .env (or pass --no-hatchet)"
data_schema="${KARTA_DATA_SCHEMA:-karta_data}"
[[ "$data_schema" =~ ^[a-z_][a-z0-9_]*$ ]] || die "KARTA_DATA_SCHEMA must be a plain lower-case name"

# psql from the bundled database's image (KARTA_POSTGRES_IMAGE, or the
# postgres block's default).
image="${KARTA_POSTGRES_IMAGE:-$(sed -n 's/^ *image: ${KARTA_POSTGRES_IMAGE:-\(.*\)}$/\1/p' deploy/compose/postgres.yaml)}"
[[ -n "$image" ]] || die "no PostgreSQL image in deploy/compose/postgres.yaml"

# psql variables on stdin, ahead of the setup, never on a command line.
# Inside single quotes psql reads \' as a quote and \\ as a backslash.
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
  echo "\\set data_schema $data_schema"
  [[ "$hatchet" == true ]] && echo "\\set hatchet_pw $(quote "$HATCHET_DB_PASSWORD")"
  cat deploy/postgres/setup.sql
} | docker run --rm -i --add-host host.docker.internal:host-gateway \
  -e KARTA_DB_ADMIN_URL "$image" \
  sh -c 'exec psql -X -q -v ON_ERROR_STOP=1 "$KARTA_DB_ADMIN_URL"'

echo "kartaCMS's roles, databases and schemas are set up."
