#!/usr/bin/env bash
# Makes the upgrade test's fixture again: a database as kartaCMS 0.13.0 leaves it, the
# oldest version that can be upgraded to this one (D-270).
#
#   scripts/upgrade-test/make-fixture.sh            everything: up, fill, dump, down
#   scripts/upgrade-test/make-fixture.sh up|fill|dump|down   one step, to look around
#
# Nothing in the fixture is written by hand. The script checks out the tag v0.13.0 beside
# this checkout, and runs that code: its Compose files for PostgreSQL, RustFS, Hatchet
# Lite and its worker (the dev image, built from the tag), its migrations and seed, and
# its karta-app from source on this machine. fill.py then makes content of every
# kind through 0.13.0's API, and pg_dump writes fixture/0.13.0.sql.gz, with the roles (no
# passwords) in fixture/0.13.0-roles.sql and what the test must know in fixture/0.13.0.json.
#
# The secrets in fixture/0.13.0.env are throwaway ones for this stack, and public: the
# upgraded server needs the same ones to read what 0.13.0 encrypted or hashed with them.
#
# Needs docker, git, pnpm and Node as .node-version says, and python3. The stack has its
# own Compose project (karta-upgrade-fixture) and ports from 55430, so it runs beside a
# development setup. UPGRADE_FIXTURE_DIR is where the tag is checked out (a temporary
# directory by default; `down` removes it).
set -euo pipefail
cd "$(dirname "$0")/../.."

ROOT="$PWD"
HERE="$ROOT/scripts/upgrade-test"
TAG=v0.13.0
FROM="${TAG#v}"
PROJECT=karta-upgrade-fixture
SRC="${UPGRADE_FIXTURE_DIR:-${TMPDIR:-/tmp}/karta-upgrade-fixture}"
APP_PORT=55430
PG_PORT=55432
HATCHET_GRPC_PORT=55477
HATCHET_PORT=55488
STORAGE_PORT=55490
APP_URL="http://localhost:$APP_PORT"
# The tag's dev worker image is built under a name of its own, so that it replaces
# nobody's. UPGRADE_FIXTURE_WORKER_IMAGE names one that exists instead, where a build is
# not possible; it must be a dev image with 0.13.0's dependencies (its source is mounted).
BUILT_IMAGE="kartacms/karta-worker:upgrade-fixture-${TAG#v}"
WORKER_IMAGE="${UPGRADE_FIXTURE_WORKER_IMAGE:-$BUILT_IMAGE}"

compose() { (cd "$SRC" && docker compose "$@"); }
# psql and pg_dump inside the database's container, as the superuser.
pg() { compose exec -T postgres "$@"; }

up() {
  if [[ ! -e $SRC/.git ]]; then
    git rev-parse -q --verify "refs/tags/$TAG" >/dev/null || git fetch --quiet origin "refs/tags/$TAG:refs/tags/$TAG"
    git worktree add --detach "$SRC" "$TAG"
  fi
  cd "$SRC"
  [[ "$(git describe --tags --exact-match)" == "$TAG" ]] || { echo "$SRC is not at $TAG" >&2; exit 1; }
  pnpm install --frozen-lockfile
  mkdir -p .upgrade-fixture
  printf 'services:\n  karta-worker-dev:\n    image: %s\n' "$WORKER_IMAGE" > .upgrade-fixture/compose.yaml
  set -a
  # shellcheck disable=SC1091
  . "$HERE/fixture/$FROM.env"
  set +a
  python3 -I scripts/ci-env.py \
    COMPOSE_PROJECT_NAME="$PROJECT" \
    COMPOSE_FILE=deploy/compose.dev.yaml:.upgrade-fixture/compose.yaml \
    KARTA_POSTGRES_PORT="$PG_PORT" \
    KARTA_RUSTFS_PORT="$STORAGE_PORT" \
    KARTA_RUSTFS_CONSOLE_PORT="$((STORAGE_PORT + 1))" \
    KARTA_HATCHET_PORT="$HATCHET_PORT" \
    KARTA_HATCHET_GRPC_PORT="$HATCHET_GRPC_PORT" \
    KARTA_PORT="$APP_PORT" \
    KARTA_PUBLIC_APP_URL="$APP_URL" \
    KARTA_PUBLIC_STORAGE_URL="http://localhost:$STORAGE_PORT" \
    KARTA_STORAGE_CORS_ORIGINS="$APP_URL" \
    KARTA_STORAGE_PREFIX=fixture/ \
    KARTA_ADMIN_EMAIL="$KARTA_ADMIN_EMAIL" \
    KARTA_ADMIN_PASSWORD="$KARTA_ADMIN_PASSWORD" \
    KARTA_AUTH_SECRET="$KARTA_AUTH_SECRET" \
    KARTA_TILE_TOKEN_SECRET="$KARTA_TILE_TOKEN_SECRET" \
    KARTA_SECRETS_KEY="$KARTA_SECRETS_KEY" \
    KARTA_PROXY_ALLOW_PRIVATE=127.0.0.1/32 \
    KARTA_OUTBOUND_ALLOW_PRIVATE=true > /dev/null
  # The addresses as this machine sees them.
  sed -i.bak \
    -e "s/127\.0\.0\.1:5432/127.0.0.1:$PG_PORT/" \
    -e "s/127\.0\.0\.1:9000/127.0.0.1:$STORAGE_PORT/" \
    -e "s/localhost:7077/localhost:$HATCHET_GRPC_PORT/" .env.dev
  rm .env.dev.bak
  [[ $WORKER_IMAGE != "$BUILT_IMAGE" ]] || docker compose build karta-worker-dev
  docker compose up -d --wait postgres rustfs hatchet-lite
  docker compose up rustfs-init
  for _ in $(seq 1 30); do deploy/hatchet/create-token.sh && break; sleep 2; done
  grep -qE '^HATCHET_CLIENT_TOKEN=.+' .env
  docker compose up -d karta-worker-dev
  # A table of the database owner's, to register (rule 1: Karta never makes one).
  pg psql -q -v ON_ERROR_STOP=1 -U postgres -d karta <<'SQL'
CREATE SCHEMA IF NOT EXISTS city;
CREATE TABLE IF NOT EXISTS city.benches (
  id integer PRIMARY KEY, name text, material text, seats integer, checked date,
  geom geometry(Point, 4326) NOT NULL);
INSERT INTO city.benches VALUES
  (1, 'Harbour bench', 'wood', 3, '2026-11-02', 'SRID=4326;POINT(4.895 52.370)'),
  (2, 'Park bench', 'steel', 4, '2026-11-15', 'SRID=4326;POINT(4.880 52.360)'),
  (3, 'Station bench', 'wood', 2, '2026-12-01', 'SRID=4326;POINT(4.900 52.379)'),
  (4, 'Canal bench', 'stone', 3, NULL, 'SRID=4326;POINT(4.887 52.367)')
  ON CONFLICT DO NOTHING;
CREATE INDEX IF NOT EXISTS benches_geom ON city.benches USING gist (geom);
ANALYZE city.benches;
GRANT USAGE ON SCHEMA city TO karta_app, karta_worker;
GRANT SELECT, UPDATE (name, material, seats, checked) ON city.benches TO karta_app;
GRANT SELECT ON city.benches TO karta_worker;
SQL
  pnpm --filter @karta/server db:migrate
  (
    cd apps/karta-app/server
    nohup node_modules/.bin/tsx --env-file=../../../.env --env-file=../../../.env.dev src/main.ts \
      > "$SRC/.upgrade-fixture/karta-app.log" 2>&1 &
    echo $! > "$SRC/.upgrade-fixture/karta-app.pid"
  )
  for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:$APP_PORT/api/health" >/dev/null && break; sleep 1; done
  curl -sf "http://127.0.0.1:$APP_PORT/api/health" >/dev/null || { tail -n 30 "$SRC/.upgrade-fixture/karta-app.log" >&2; exit 1; }
  echo "kartaCMS ${TAG#v} runs at $APP_URL"
}

fill() {
  (
    set -a
    # shellcheck disable=SC1091
    . "$HERE/fixture/$FROM.env"
    set +a
    python3 -I "$HERE/fill.py" main "$APP_URL" "$SRC" "$SRC/.upgrade-fixture/manifest.json"
    # Without a worker, a job stays queued: one is cancelled, one still waits in the dump.
    compose stop karta-worker-dev
    python3 -I "$HERE/fill.py" last "$APP_URL" "$SRC" "$SRC/.upgrade-fixture/manifest.json"
  )
}

stop_app() {
  local pidfile="$SRC/.upgrade-fixture/karta-app.pid"
  [[ -f $pidfile ]] || return 0
  kill "$(cat "$pidfile")" 2>/dev/null || true
  rm "$pidfile"
}

dump() {
  # Nothing writes while the dump is taken.
  stop_app
  compose stop karta-worker-dev
  # The roles as 0.13.0's setup made them, without passwords and without the superuser.
  pg pg_dumpall -U postgres --roles-only --no-role-passwords |
    grep -Ev '^(CREATE|ALTER) ROLE (postgres|hatchet)\b|^--|^\\(un)?restrict |^$' > "$HERE/fixture/$FROM-roles.sql"
  # --create: the database's own grants and settings come along.
  pg pg_dump -U postgres --create --quote-all-identifiers karta |
    grep -Ev '^\\(un)?restrict ' | gzip -9 -n > "$HERE/fixture/$FROM.sql.gz"
  # What the test compares with: the rows of every table, as 0.13.0 left them.
  pg psql -X -At -v ON_ERROR_STOP=1 -U postgres -d karta < "$HERE/facts.sql" > "$SRC/.upgrade-fixture/facts.json"
  python3 -I - "$SRC/.upgrade-fixture/manifest.json" "$SRC/.upgrade-fixture/facts.json" "$HERE/fixture/$FROM.json" <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1], encoding="utf-8"))
manifest["rows"] = json.load(open(sys.argv[2], encoding="utf-8"))["rows"]
with open(sys.argv[3], "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY
  ls -l "$HERE/fixture"
}

down() {
  stop_app
  if [[ -f $SRC/.env ]]; then compose down -v --remove-orphans; fi
  if [[ -e $SRC/.git ]]; then git worktree remove --force "$SRC"; fi
  docker image rm "$BUILT_IMAGE" >/dev/null 2>&1 || true
}

case "${1:-all}" in
  up) up ;;
  fill) fill ;;
  dump) dump ;;
  down) down ;;
  all)
    trap down EXIT
    up
    fill
    dump
    ;;
  *) sed -n '2,6p' "$0"; exit 2 ;;
esac
