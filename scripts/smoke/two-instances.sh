#!/usr/bin/env bash
# Several instances of kartaCMS on one PostgreSQL server (D-209): scripts/db-setup.sh
# --instance makes two on a throwaway server, as an admin who is not a superuser, and this
# checks that both work and that neither reaches the other. Needs docker and `pnpm install`.
# It starts and removes one container, and never reads this checkout's .env.
#
#   scripts/smoke/two-instances.sh
#
# Prints one `ok`/`FAIL` line per check and exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"

name="karta-two-instances-$$"
work="$(mktemp -d)"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

failures=0
ok() { echo "ok    $*"; }
fail() {
  echo "FAIL  $*"
  failures=$((failures + 1))
}
# check WHAT COMMAND...: the command must succeed; refuse: it must fail with PATTERN.
check() {
  local what="$1" out
  shift
  if out="$("$@" 2>&1)"; then ok "$what"; else fail "$what: $(tail -n 3 <<<"$out")"; fi
}
refuse() {
  local what="$1" pattern="$2" out
  shift 2
  if out="$("$@" 2>&1)"; then
    fail "$what: it was allowed"
  elif grep -q "$pattern" <<<"$out"; then
    ok "$what"
  else
    fail "$what: refused, but with: $(tail -n 3 <<<"$out")"
  fi
}

super="$(openssl rand -hex 16)"
provider="$(openssl rand -hex 16)"
image="$(sed -n 's/^ *image: ${KARTA_POSTGRES_IMAGE:-\(.*\)}$/\1/p' deploy/compose/compose.postgres.yaml)"
docker run -d --init --name "$name" -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$super" "$image" -c fsync=off >/dev/null
port="$(docker port "$name" 5432/tcp | sed 's/.*://')"
for _ in $(seq 1 60); do
  docker exec "$name" psql -h 127.0.0.1 -U postgres -c 'SELECT 1' "password=$super" >/dev/null 2>&1 && break
  sleep 1
done

# sql ROLE PASSWORD DATABASE STATEMENT, over TCP, so passwords and CONNECT count.
sql() {
  docker exec "$name" psql -X -qAt -v ON_ERROR_STOP=1 "postgresql://$1:$2@127.0.0.1/$3" -c "$4"
}
as_super() { docker exec "$name" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d "$1" -c "$2"; }

# A provider's admin: may create roles and databases, and PostGIS, without being a superuser.
as_super postgres "CREATE ROLE provider LOGIN CREATEROLE CREATEDB PASSWORD '$provider'"
docker exec "$name" sh -c 'echo "trusted = true" >> "$(pg_config --sharedir)/extension/postgis.control"'

# setup NAME ARGS...: db-setup.sh with the .env of NAME, away from this checkout.
setup() {
  local dir="$work/$1"
  shift
  mkdir -p "$dir/scripts" "$dir/deploy/postgres" "$dir/deploy/compose"
  cp "$root/scripts/db-setup.sh" "$dir/scripts/"
  cp "$root/deploy/postgres/setup.sql" "$dir/deploy/postgres/"
  cp "$root/deploy/compose/compose.postgres.yaml" "$dir/deploy/compose/"
  [[ -f "$dir/.env" ]] || for role in OWNER APP WORKER; do
    echo "KARTA_${role}_DB_PASSWORD=$(openssl rand -hex 16)"
  done >"$dir/.env"
  # The server's own network, so that it needs no published address.
  sed -i.bak 's/^} | docker run --rm -i .*/} | docker run --rm -i --network "container:$KARTA_TEST_PG" \\/' "$dir/scripts/db-setup.sh"
  KARTA_TEST_PG="$name" KARTA_DB_ADMIN_URL="postgresql://provider:$provider@127.0.0.1:5432/postgres" "$dir/scripts/db-setup.sh" "$@"
}
password() { sed -n "s/^KARTA_$2_DB_PASSWORD=//p" "$work/$1/.env"; }
migrate() {
  local url="127.0.0.1:$port/$1"
  KARTA_DATABASE_URL="postgresql://$1_app:$(password "$1" APP)@$url" \
    KARTA_MIGRATION_DATABASE_URL="postgresql://$1_owner:$(password "$1" OWNER)@$url" \
    KARTA_PUBLIC_APP_URL=http://localhost:5173 KARTA_PUBLIC_STORAGE_URL=http://localhost:9000 \
    KARTA_STORAGE_ENDPOINT=http://127.0.0.1:9000 KARTA_STORAGE_BUCKET=karta \
    KARTA_STORAGE_ACCESS_KEY=unused KARTA_STORAGE_SECRET_KEY=unused \
    KARTA_AUTH_SECRET=not-used-by-migrations-0000000000000000 \
    KARTA_TILE_TOKEN_SECRET=not-used-by-migrations-0000000000000000 \
    pnpm --filter @karta/server db:migrate
}

for i in one two; do check "$i: set up by an admin who is not a superuser" setup "$i" --instance "$i" --connection-limit 20; done
check "one: setting up again changes nothing" setup one --instance one
migrate one >"$work/one.log" 2>&1 &
first=$!
if migrate two >"$work/two.log" 2>&1; then ok "two: migrates"; else fail "two: migrates: $(tail -n 5 "$work/two.log")"; fi
if wait "$first"; then ok "one: migrates, at the same time"; else fail "one: migrates: $(tail -n 5 "$work/one.log")"; fi

for me in one two; do
  [[ "$me" == one ]] && other=two || other=one
  for role in owner app worker; do
    pw="$(password "$me" "$(tr '[:lower:]' '[:upper:]' <<<"$role")")"
    check "${me}_$role: connects to $me" sql "${me}_$role" "$pw" "$me" 'SELECT 1'
    refuse "${me}_$role: can't connect to $other" 'does not have CONNECT privilege' \
      sql "${me}_$role" "$pw" "$other" 'SELECT 1'
    refuse "${me}_$role: no superuser" 'permission denied' sql "${me}_$role" "$pw" "$me" 'SELECT * FROM pg_authid'
  done
  app=("${me}_app" "$(password "$me" APP)" "$me")
  worker=("${me}_worker" "$(password "$me" WORKER)" "$me")
  check "$me: the worker makes a table" sql "${worker[@]}" \
    "CREATE TABLE karta_data.t (id int GENERATED BY DEFAULT AS IDENTITY, v text); INSERT INTO karta_data.t (v) VALUES ('$me')"
  check "$me: the app changes its rows" sql "${app[@]}" \
    "INSERT INTO karta_data.t (v) VALUES ('new'); UPDATE karta_data.t SET v = v || '!'; DELETE FROM karta_data.t WHERE v = 'new!'"
  refuse "$me: the app can't change its structure" 'must be owner' sql "${app[@]}" 'ALTER TABLE karta_data.t ADD COLUMN x int'
  refuse "$me: the app can't make tables" 'permission denied' sql "${app[@]}" 'CREATE TABLE karta_data.u (id int)'
  check "$me: the app reads the catalog" sql "${app[@]}" 'SELECT count(*) FROM karta.layers'
  refuse "$me: the app can't read the migration journal" 'permission denied' sql "${app[@]}" 'SELECT * FROM karta.schema_migrations'
  check "$me: the worker writes the catalog" sql "${worker[@]}" 'UPDATE karta.layers SET title = title WHERE false'
done
refuse "the group karta_app can't log in" 'not permitted to log in' sql karta_app x one 'SELECT 1'
[[ "$(as_super postgres "SELECT string_agg(rolconnlimit::text, ',' ORDER BY rolname) FROM pg_roles WHERE rolname LIKE 'one\_%'")" == "20,-1,20" ]] &&
  ok "one: the connection limit is on the app and the worker" || fail "one: the connection limit"

as_super postgres 'CREATE DATABASE theirs'
refuse "a database that is not an instance is left alone" 'not a kartaCMS instance' setup theirs --instance theirs

refuse "no single install beside instances" 'has instances of kartaCMS' setup single --no-hatchet
[[ -z "$(as_super postgres "SELECT datname FROM pg_database WHERE datname = 'karta'")" ]] &&
  ok "and it made no karta database" || fail "a refused single install made a karta database"

# A backup of one instance comes back beside the other.
docker exec "$name" sh -c 'pg_dump -U postgres -Fc -d two -f /tmp/two.dump'
as_super postgres 'DROP DATABASE two WITH (FORCE)'
check "two: a dump restores" docker exec "$name" pg_restore -U postgres --exit-on-error --create -d postgres /tmp/two.dump
[[ "$(sql two_app "$(password two APP)" two 'SELECT v FROM karta_data.t' 2>&1)" == 'two!' ]] &&
  ok "two: the app reads its rows after the restore" || fail "two: the app reads its rows after the restore"
refuse "one_app: can't connect to the restored two" 'does not have CONNECT privilege' sql one_app "$(password one APP)" two 'SELECT 1'
check "two: migrates again after the restore" migrate two

# Deleting one leaves the other, and its groups, working.
as_super postgres 'DROP DATABASE one WITH (FORCE)'
as_super postgres 'DROP ROLE one_owner, one_app, one_worker'
[[ "$(sql two_app "$(password two APP)" two 'SELECT v FROM karta_data.t' 2>&1)" == 'two!' ]] &&
  ok "two: works after one is deleted" || fail "two: works after one is deleted"

# A single install and instances never share a server.
as_super postgres 'DROP DATABASE two WITH (FORCE)'
as_super postgres 'DROP ROLE two_owner, two_app, two_worker, karta_app, karta_worker'
check "a single install, by an admin who is not a superuser" setup single --no-hatchet
refuse "no instance beside a single install" 'has a single install' setup late --instance late

if [[ $failures -gt 0 ]]; then
  echo "two-instances: $failures check(s) FAILED"
  exit 1
fi
echo "two-instances: all checks passed"
