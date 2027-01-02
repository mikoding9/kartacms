#!/usr/bin/env bash
# Backs up a Compose deployment of kartaCMS (D-130): the karta database, every object
# under the storage prefix, and .env, into a new directory. See docs/operations.md.
#
#   scripts/backup.sh [--out DIR] [--karta-only] [--no-env]
#
#   --out DIR      where the backup directory is made (default: ./backups)
#   --karta-only   dump only the karta and data schemas, not users' own tables
#   --no-env       leave .env out (keep KARTA_AUTH_SECRET and KARTA_SECRETS_KEY elsewhere)
#
# Runs with the stack up: the database is dumped first, then storage is copied. Build
# artefacts are never overwritten (rule 7), so the copy holds every file the dump
# references as long as it finishes within KARTA_BUILD_GRACE_PERIOD (24 hours by default).
# The job queue (the schema workhorse) is left out: karta.jobs is the record of the jobs,
# and karta-app makes the queue again when it starts.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/backup-lib.sh
. scripts/backup-lib.sh

out=backups
scope=full
with_env=true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      [[ $# -ge 2 ]] || die "--out needs a directory"
      out="$2"
      shift 2
      ;;
    --karta-only) scope=karta-only; shift ;;
    --no-env) with_env=false; shift ;;
    -h | --help)
      sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

command -v docker >/dev/null || die "docker is required"
load_env .env
need_bundled_postgres
running postgres || die "the postgres service is not running: docker compose up -d postgres"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$out"
dir="$(cd "$out" && pwd)/karta-backup-$stamp"
mkdir -m 700 "$dir"
mkdir "$dir/storage"
trap 'echo "error: the backup in $dir is incomplete; delete it" >&2' ERR

# --- Database ------------------------------------------------------------------------
say "dumping the karta database ($scope)"
dump_args=(-U postgres -d karta -Fc --exclude-table-data=karta.tile_cache --exclude-schema=workhorse)
if [[ "$scope" == karta-only ]]; then
  dump_args+=(-n karta -n "$data_schema")
fi
docker compose exec -T postgres pg_dump "${dump_args[@]}" >"$dir/karta.dump"
entries="$(docker compose exec -T postgres pg_restore -l <"$dir/karta.dump" | grep -cv '^;')"
migrations="$(psql_super -d karta -Atc 'SELECT count(*) FROM karta.schema_migrations')"
say "  $(du -h "$dir/karta.dump" | cut -f1) with $entries entries, $migrations migrations applied"

# --- Storage -------------------------------------------------------------------------
say "copying storage from $(storage_path | sed 's/^karta://')"
rclone_run "$dir/storage" lsf --max-depth 1 "$(storage_path)" >/dev/null ||
  storage_refused "list the files, or storage does not answer (see above)"
rclone_run "$dir/storage" copy "$(storage_path)" /data --checksum -q
objects="$(find "$dir/storage" -type f | wc -l | tr -d ' ')"
bytes="$(du -sk "$dir/storage" | cut -f1)"
say "  $objects objects, $((bytes / 1024)) MiB"

# --- .env ----------------------------------------------------------------------------
if [[ "$with_env" == true ]]; then
  cp .env "$dir/env"
  chmod 600 "$dir/env"
  say "copied .env: this backup holds secrets; store it as you store .env"
fi

python3 -I - "$dir/manifest.json" "$stamp" "$scope" "$data_schema" "$KARTA_STORAGE_BUCKET" \
  "${KARTA_STORAGE_PREFIX:-}" "$migrations" "$objects" "$with_env" <<'PY'
import json, sys
path, stamp, scope, schema, bucket, prefix, migrations, objects, env = sys.argv[1:]
json.dump({
    "format": 1,
    "created": stamp,
    "scope": scope,
    "dataSchema": schema,
    "storage": {"bucket": bucket, "prefix": prefix, "objects": int(objects)},
    "migrations": int(migrations),
    "env": env == "true",
}, open(path, "w"), indent=2)
PY
trap - ERR
echo "$dir"
