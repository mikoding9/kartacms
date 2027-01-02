#!/usr/bin/env bash
# The upgrade test (M46): a database as kartaCMS 0.13.0 left it, the oldest version
# that can be upgraded to this one (D-270), is upgraded to this checkout by the written steps alone,
# and asked for everything that was in it.
#
#   scripts/upgrade-test/run.sh [--keep]
#
# 1. An empty PostgreSQL + PostGIS in a container of its own (karta-upgrade-test-pg), and
#    in it fixture/0.13.0.sql.gz with the roles of 0.13.0's setup. The fixture was made by
#    0.13.0's own code: make-fixture.sh says how, and makes it again.
# 2. The one right that an administrator gives once for 0.19, as the changelog says, and
#    the migrations of this checkout, as karta_owner, as `db:migrate` and a starting
#    karta-app run them. The settings are those of the old installation: an upgrade that
#    needs a new one fails here.
# 3. facts.sql before and after: every migration ran, and no table lost a row.
# 4. karta-app from this checkout's source, as karta_app, and check.py: sign-in, every
#    layer and map, tiles, features, keys, permissions and the rest, through the API.
#
# There is no storage and no worker: check.py lists what that leaves out.
# Needs docker, pnpm with the dependencies installed, and python3. About a minute.
# UPGRADE_TEST_PG_PORT (55433) and UPGRADE_TEST_APP_PORT (55431) move it. --keep leaves
# the database and the server running, to look around; run it again to remove them.
set -euo pipefail
cd "$(dirname "$0")/../.."

HERE="$PWD/scripts/upgrade-test"
FROM=0.13.0
NAME=karta-upgrade-test-pg
PG_PORT="${UPGRADE_TEST_PG_PORT:-55433}"
APP_PORT="${UPGRADE_TEST_APP_PORT:-55431}"
APP_URL="http://localhost:$APP_PORT"
WORK="${TMPDIR:-/tmp}"
WORK="${WORK%/}/karta-upgrade-test"
keep=false
[[ ${1:-} != --keep ]] || keep=true

stop() {
  if [[ -f $WORK/karta-app.pid ]]; then kill "$(cat "$WORK/karta-app.pid")" 2>/dev/null || true; fi
  docker rm -f -v "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
finish() {
  local status=$?
  if [[ $status != 0 && -f $WORK/karta-app.log ]]; then
    echo "--- karta-app's log" >&2
    tail -n 60 "$WORK/karta-app.log" >&2
  fi
  if [[ $keep == true ]]; then
    echo "Kept: $APP_URL, the database on port $PG_PORT, logs and facts in $WORK."
  else
    stop
  fi
}
stop # what an earlier run left
mkdir -p "$WORK"
trap finish EXIT

# --- 1. The old installation's database ------------------------------------------
image="$(sed -n 's/^ *image: ${KARTA_POSTGRES_IMAGE:-\(.*\)}$/\1/p' deploy/compose/compose.postgres.yaml)"
secret() { python3 -I -c 'import secrets; print(secrets.token_hex(16))'; }
super="$(secret)" owner_pw="$(secret)" app_pw="$(secret)"
docker run -d --init --name "$NAME" -p "127.0.0.1:$PG_PORT:5432" -e POSTGRES_PASSWORD="$super" "$image" >/dev/null
sql() { docker exec -i -e PGPASSWORD="$super" "$NAME" psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres "$@"; }
# Over TCP: the server that the image's set-up runs first listens on a socket only.
for _ in $(seq 1 60); do sql -d postgres -c 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
{
  cat "$HERE/fixture/$FROM-roles.sql"
  # The passwords are the operator's, from .env: they are in no dump.
  echo "ALTER ROLE karta_owner PASSWORD '$owner_pw'; ALTER ROLE karta_app PASSWORD '$app_pw';"
} | sql -d postgres
gunzip -c "$HERE/fixture/$FROM.sql.gz" | sql -d postgres >/dev/null
facts() { sql -At -d karta < "$HERE/facts.sql" > "$WORK/$1.json"; }
facts before
echo "ok    the database of $FROM is restored"

# --- 2. The upgrade ------------------------------------------------------------------
# The settings of the stack that made the fixture, as its .env had them. Storage is
# not there: a closed port.
set -a
# shellcheck disable=SC1090
. "$HERE/fixture/$FROM.env"
set +a
export KARTA_DATABASE_URL="postgresql://karta_app:$app_pw@127.0.0.1:$PG_PORT/karta"
export KARTA_MIGRATION_DATABASE_URL="postgresql://karta_owner:$owner_pw@127.0.0.1:$PG_PORT/karta"
export KARTA_HOST=127.0.0.1 KARTA_PORT="$APP_PORT" KARTA_SERVER_ROLE=all
export KARTA_PUBLIC_APP_URL="$APP_URL" KARTA_PUBLIC_STORAGE_URL=http://localhost:9
export KARTA_STORAGE_ENDPOINT=http://127.0.0.1:9 KARTA_STORAGE_BUCKET=karta KARTA_STORAGE_PREFIX=fixture/
export KARTA_STORAGE_REGION=us-east-1 KARTA_STORAGE_ACCESS_KEY=unused KARTA_STORAGE_SECRET_KEY=unused
export KARTA_PROXY_ALLOW_PRIVATE=127.0.0.1/32 KARTA_OUTBOUND_ALLOW_PRIVATE=true
# The job queue needs it (D-279). Only the database's owner can give it.
sql -d karta -c 'GRANT TEMPORARY ON DATABASE karta TO karta_owner'
# What `pnpm --filter @karta/server db:migrate` runs, without a developer's .env.
(cd apps/karta-app/server && node --import tsx src/cli/migrate.ts) | tee "$WORK/migrate.log"
facts after
for role in karta_app karta_worker; do
  { echo "SET ROLE $role;"; cat scripts/smoke/queue-rights.sql; } | sql -d karta
  echo "ok    $role has the rights that the job queue needs, and no more"
done

# --- 3. and 4. What is there afterwards ---------------------------------------------
(
  cd apps/karta-app/server
  nohup node --import tsx src/main.ts > "$WORK/karta-app.log" 2>&1 &
  echo $! > "$WORK/karta-app.pid"
)
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:$APP_PORT/api/health" >/dev/null && break; sleep 1; done
migrations="$(find apps/karta-app/server/migrations -maxdepth 1 -name '*.sql' | wc -l | tr -d ' ')"
python3 -I "$HERE/check.py" "$APP_URL" "$HERE/fixture/$FROM.json" "$WORK/before.json" "$WORK/after.json" "$migrations"
# check.py asked for one build. Nobody runs it here, so it waits.
[[ "$(sql -At -d karta -c "SELECT count(*) FROM workhorse.task WHERE task_type = 'vector_tile_build'")" == 1 ]] ||
  { echo "FAIL  the new job is not in the queue"; exit 1; }
echo "ok    the new job waits in the queue"
