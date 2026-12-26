#!/usr/bin/env bash
# Restores a backup made by scripts/backup.sh onto this machine's Compose deployment
# (D-131). See docs/operations.md.
#
#   scripts/restore.sh BACKUP_DIR [--yes] [--force]
#
#   --yes     do not ask for confirmation (for scripts and CI)
#   --force   restore into a storage prefix that already holds objects, and over an
#             .env whose KARTA_AUTH_SECRET or KARTA_SECRETS_KEY differ from the backup's
#
# karta-app, karta-background and the worker must be stopped. The karta database is
# replaced: a whole-database backup drops and re-creates it, a --karta-only one replaces
# the karta and data schemas. Hatchet starts fresh with a new token; jobs that were
# queued or running when the backup was taken are marked failed, to be retried.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/backup-lib.sh
. scripts/backup-lib.sh

backup=""
yes=false
force=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes) yes=true; shift ;;
    --force) force=true; shift ;;
    -h | --help)
      sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*) die "unknown option $1 (see --help)" ;;
    *)
      [[ -z "$backup" ]] || die "give one backup directory"
      backup="$1"
      shift
      ;;
  esac
done
[[ -n "$backup" ]] || die "usage: scripts/restore.sh BACKUP_DIR [--yes] [--force]"
backup="$(cd "$backup" && pwd)" || die "no directory $backup"
[[ -f "$backup/manifest.json" && -f "$backup/karta.dump" && -d "$backup/storage" ]] ||
  die "$backup is not a kartaCMS backup (manifest.json, karta.dump and storage/ expected)"
command -v docker >/dev/null || die "docker is required"

manifest() { python3 -I -c 'import json,sys; print(eval(sys.argv[2], {"m": json.load(open(sys.argv[1]))}))' "$backup/manifest.json" "$1"; }
[[ "$(manifest 'm["format"]')" == 1 ]] || die "unknown backup format"
scope="$(manifest 'm["scope"]')"

# --- .env ----------------------------------------------------------------------------
if [[ ! -f .env ]]; then
  [[ -f "$backup/env" ]] || die "no .env here and none in the backup: write .env first"
  cp "$backup/env" .env
  chmod 600 .env
  say "took .env from the backup"
elif [[ -f "$backup/env" ]]; then
  same="$(python3 -I - .env "$backup/env" <<'PY'
import sys
def read(path):
    out = {}
    for line in open(path, encoding="utf-8"):
        key, sep, value = line.strip().partition("=")
        if sep and not key.startswith("#"):
            out[key.strip()] = value.strip().strip('"').strip("'")
    return out
a, b = read(sys.argv[1]), read(sys.argv[2])
keys = [k for k in ("KARTA_AUTH_SECRET", "KARTA_SECRETS_KEY") if a.get(k, "") != b.get(k, "")]
print(" ".join(keys))
PY
)"
  if [[ -n "$same" && "$force" != true ]]; then
    die ".env and the backup's env differ in $same; sessions or stored proxy secrets would break. Use the backup's env, or --force"
  fi
fi
load_env .env
[[ "$(manifest 'm["dataSchema"]')" == "$data_schema" ]] ||
  die "the backup's data schema is $(manifest 'm["dataSchema"]'), .env says $data_schema"

# --- Preconditions -------------------------------------------------------------------
need_bundled_postgres
# karta-background would send old webhook messages and start schedules before their files
# are back. CI checks that this list has every service of kartaCMS's.
up=()
for service in karta-app karta-background karta-worker karta-worker-dev; do
  if running "$service"; then up+=("$service"); fi
done
[[ ${#up[@]} -eq 0 ]] || die "kartaCMS is running; stop it first: docker compose stop ${up[*]}"

say "starting PostgreSQL and storage"
if bundled rustfs; then
  docker compose up -d --wait postgres rustfs >/dev/null
  docker compose up rustfs-init >/dev/null 2>&1 || true
else
  docker compose up -d --wait postgres >/dev/null
fi

target="$(storage_path | sed 's/^karta://')"
present="$(rclone_run "$backup/storage" lsf --max-depth 1 "$(storage_path)")" ||
  storage_refused "list the files, or storage does not answer (see above)"
if [[ "$force" != true && -n "$present" ]]; then
  die "the storage prefix $target already holds objects; restore into an empty one, or --force"
fi

if [[ "$yes" != true ]]; then
  echo "This replaces the karta database ($scope backup from $(manifest 'm["created"]')) and copies"
  echo "$(manifest 'm["storage"]["objects"]') objects into $target."
  read -r -p "Type restore to go on: " answer
  [[ "$answer" == restore ]] || die "not restored"
fi

# One of the files first: a key that may not write must stop this before the database goes.
# With `copy`, which looks through the list: a limited key gets no 404 for a missing file.
first="$(cd "$backup/storage" && find . -type f | sed 's#^\./##' | grep -E '^[A-Za-z0-9._/-]+$' | sed -n 1p)" || true
if [[ -n "$first" ]]; then
  rclone_run "$backup/storage" copy /data "$(storage_path)" --include "/$first" --checksum -q ||
    storage_refused "write files (see above)"
fi

# --- Database ------------------------------------------------------------------------
if [[ "$scope" == full ]]; then
  say "re-creating the karta database from the dump"
  psql_super -d postgres -c 'DROP DATABASE IF EXISTS karta WITH (FORCE)'
  docker compose exec -T postgres pg_restore -U postgres --exit-on-error --create -d postgres <"$backup/karta.dump"
else
  say "replacing the karta and $data_schema schemas from the dump"
  psql_super -d karta -c "DROP SCHEMA IF EXISTS karta CASCADE; DROP SCHEMA IF EXISTS \"$data_schema\" CASCADE;"
  docker compose exec -T postgres pg_restore -U postgres --exit-on-error -d karta <"$backup/karta.dump"
fi
interrupted="$(psql_super -d karta -Atc "WITH j AS (UPDATE karta.jobs SET status = 'failed',
  error = 'Interrupted by a restore. Retry it.', finished_at = now(), updated_at = now()
  WHERE status IN ('queued', 'running') RETURNING 1) SELECT count(*) FROM j")"
say "  $(psql_super -d karta -Atc 'SELECT count(*) FROM karta.layers') layers, $(psql_super -d karta -Atc 'SELECT count(*) FROM karta.maps') maps; $interrupted interrupted jobs marked failed"

# --- Storage -------------------------------------------------------------------------
say "copying $(manifest 'm["storage"]["objects"]') objects into $target"
rclone_run "$backup/storage" copy /data "$(storage_path)" --checksum -q

# --- Hatchet -------------------------------------------------------------------------
if ! bundled hatchet-lite; then
  say "restored. Hatchet runs elsewhere: keep its token in .env. Start the stack: docker compose up -d"
  exit 0
fi
say "starting Hatchet and creating the worker's token"
docker compose up -d --wait hatchet-lite >/dev/null 2>&1
# A fresh Hatchet answers healthy before hatchet-admin can use its config, and the
# token from the backup is still in .env, so success is checked, not the file.
token_made=false
for _ in $(seq 1 60); do
  if deploy/hatchet/create-token.sh --force >/dev/null 2>&1; then
    token_made=true
    break
  fi
  sleep 2
done
[[ "$token_made" == true ]] ||
  die "could not create a Hatchet token; run deploy/hatchet/create-token.sh --force, then start the stack"

say "restored. Start the stack: docker compose up -d"
