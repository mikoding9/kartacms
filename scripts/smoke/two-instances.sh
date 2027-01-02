#!/usr/bin/env bash
# Several instances of kartaCMS on one PostgreSQL server (D-209): scripts/db-setup.sh
# --instance makes two on a throwaway server, as an admin who is not a superuser, and this
# checks that both work, each with a job queue of its own (D-279), and that neither reaches
# the other. Then --remove-instance removes
# one (D-255), and the other must still work. Needs docker and `pnpm install`.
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
trap 'docker rm -f "$name" "$name-ps" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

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

# script DIR: a copy of db-setup.sh and what it reads, away from this checkout.
script() {
  local dir="$1"
  mkdir -p "$dir/scripts" "$dir/deploy/postgres" "$dir/deploy/compose"
  cp "$root/scripts/db-setup.sh" "$dir/scripts/"
  cp "$root/deploy/postgres/setup.sql" "$root/deploy/postgres/remove-instance.sql" "$dir/deploy/postgres/"
  cp "$root/deploy/compose/compose.postgres.yaml" "$dir/deploy/compose/"
  # The server's own network, so that it needs no published address.
  sed -i.bak 's/^  docker run --rm -i .*/  docker run --rm -i --network "container:$KARTA_TEST_PG" \\/' "$dir/scripts/db-setup.sh"
  grep -q 'container:\$KARTA_TEST_PG' "$dir/scripts/db-setup.sh" || {
    echo "two-instances: db-setup.sh has no \"docker run --rm -i\" line to point at the test server" >&2
    exit 1
  }
}
# setup NAME ARGS...: db-setup.sh with the .env of NAME.
setup() {
  local dir="$work/$1"
  shift
  script "$dir"
  [[ -f "$dir/.env" ]] || for role in OWNER APP WORKER; do
    echo "KARTA_${role}_DB_PASSWORD=$(openssl rand -hex 16)"
  done >"$dir/.env"
  KARTA_TEST_PG="$name" KARTA_DB_ADMIN_URL="postgresql://provider:$provider@127.0.0.1:5432/postgres" "$dir/scripts/db-setup.sh" "$@"
}
# remove ARGS...: db-setup.sh --remove-instance, as the same admin, with no .env and no terminal.
remove() {
  script "$work/remover"
  KARTA_TEST_PG="$name" KARTA_DB_ADMIN_URL="postgresql://provider:$provider@127.0.0.1:5432/postgres" \
    "$work/remover/scripts/db-setup.sh" "$@" </dev/null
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

# While db-setup.sh runs, no password is on a command line, which every user of a machine
# can read: a container that sees all processes of the machine that runs Docker (docker's
# own and psql's in its container) lists their command lines the whole time, and keeps
# each list that has db-setup.sh's psql (the [P] keeps its own line out). Only here: the checks further down put passwords on command
# lines themselves.
docker run -d --name "$name-ps" --pid=host "$image" sh -c \
  'while [ ! -e /tmp/stop ]; do cat /proc/[0-9]*/cmdline 2>/dev/null | tr "\0\n" "  "; echo; done | grep -a "ON_ERROR_STO[P]" >/tmp/seen; touch /tmp/done; sleep 600' >/dev/null
for i in one two; do check "$i: set up by an admin who is not a superuser" setup "$i" --instance "$i" --connection-limit 20; done
check "one: setting up again changes nothing" setup one --instance one
check "an instance that is not there is looked for" remove --remove-instance ghost --confirm ghost
docker exec "$name-ps" touch /tmp/stop
for _ in $(seq 1 20); do
  docker exec "$name-ps" test -e /tmp/done && break
  sleep 0.5
done
# The passwords reach grep on its input.
if ! docker exec "$name-ps" grep -q -F -e 'psql -X -q -v ON_ERROR_STOP=1' /tmp/seen; then
  fail "the command lines were watched: db-setup.sh's psql was never seen"
elif {
  echo "$provider"
  for i in one two; do for role in OWNER APP WORKER; do password "$i" "$role"; done; done
} | docker exec -i "$name-ps" grep -q -F -f - /tmp/seen; then
  fail "no password on a command line while db-setup.sh runs: one was seen"
else
  ok "no password on a command line while db-setup.sh runs"
fi
docker rm -f "$name-ps" >/dev/null
migrate one >"$work/one.log" 2>&1 &
first=$!
if migrate two >"$work/two.log" 2>&1; then ok "two: migrates"; else fail "two: migrates: $(tail -n 5 "$work/two.log")"; fi
if wait "$first"; then ok "one: migrates, at the same time"; else fail "one: migrates: $(tail -n 5 "$work/one.log")"; fi

# queue_rights ROLE PASSWORD DATABASE
queue_rights() {
  docker exec -i "$name" psql -X -qAt -v ON_ERROR_STOP=1 "postgresql://$1:$2@127.0.0.1/$3" <scripts/smoke/queue-rights.sql
}
# works ME [OTHER]: the instance ME does all it should and no more, and can't reach OTHER.
# It can run again: the worker makes its table anew.
works() {
  local me="$1" other="${2:-}" role pw app worker
  for role in owner app worker; do
    pw="$(password "$me" "$(tr '[:lower:]' '[:upper:]' <<<"$role")")"
    check "${me}_$role: connects to $me" sql "${me}_$role" "$pw" "$me" 'SELECT 1'
    [[ -z "$other" ]] || refuse "${me}_$role: can't connect to $other" 'does not have CONNECT privilege' \
      sql "${me}_$role" "$pw" "$other" 'SELECT 1'
    refuse "${me}_$role: no superuser" 'permission denied' sql "${me}_$role" "$pw" "$me" 'SELECT * FROM pg_authid'
  done
  app=("${me}_app" "$(password "$me" APP)" "$me")
  worker=("${me}_worker" "$(password "$me" WORKER)" "$me")
  check "$me: the worker makes a table" sql "${worker[@]}" \
    "DROP TABLE IF EXISTS karta_data.t; CREATE TABLE karta_data.t (id int GENERATED BY DEFAULT AS IDENTITY, v text); INSERT INTO karta_data.t (v) VALUES ('$me')"
  check "$me: the app changes its rows" sql "${app[@]}" \
    "INSERT INTO karta_data.t (v) VALUES ('new'); UPDATE karta_data.t SET v = v || '!'; DELETE FROM karta_data.t WHERE v = 'new!'"
  refuse "$me: the app can't change its structure" 'must be owner' sql "${app[@]}" 'ALTER TABLE karta_data.t ADD COLUMN x int'
  refuse "$me: the app can't make tables" 'permission denied' sql "${app[@]}" 'CREATE TABLE karta_data.u (id int)'
  check "$me: the app reads the catalog" sql "${app[@]}" 'SELECT count(*) FROM karta.layers'
  refuse "$me: the app can't read the migration journal" 'permission denied' sql "${app[@]}" 'SELECT * FROM karta.schema_migrations'
  for role in app worker; do
    check "${me}_$role: has the rights that the job queue needs, and no more" queue_rights "${me}_$role" \
      "$(password "$me" "$(tr '[:lower:]' '[:upper:]' <<<"$role")")" "$me"
  done
  check "$me: the worker writes the catalog" sql "${worker[@]}" 'UPDATE karta.layers SET title = title WHERE false'
}
works one two
works two one
refuse "the group karta_app can't log in" 'not permitted to log in' sql karta_app x one 'SELECT 1'
[[ "$(as_super postgres "SELECT string_agg(rolconnlimit::text, ',' ORDER BY rolname) FROM pg_roles WHERE rolname LIKE 'one\_%'")" == "20,-1,20" ]] &&
  ok "one: the connection limit is on the app and the worker" || fail "one: the connection limit"

as_super postgres 'CREATE DATABASE theirs'
refuse "a database that is not an instance is left alone" 'not a kartaCMS instance' setup theirs --instance theirs

refuse "no single install beside instances" 'has instances of kartaCMS' setup single
[[ -z "$(as_super postgres "SELECT datname FROM pg_database WHERE datname = 'karta'")" ]] &&
  ok "and it made no karta database" || fail "a refused single install made a karta database"

# A backup of one instance comes back beside the other. As in scripts/backup.sh, without the
# queue: the next migration makes it again.
docker exec "$name" sh -c 'pg_dump -U postgres -Fc -N workhorse -d two -f /tmp/two.dump'
as_super postgres 'DROP DATABASE two WITH (FORCE)'
check "two: a dump restores" docker exec "$name" pg_restore -U postgres --exit-on-error --create -d postgres /tmp/two.dump
[[ "$(sql two_app "$(password two APP)" two 'SELECT v FROM karta_data.t' 2>&1)" == 'two!' ]] &&
  ok "two: the app reads its rows after the restore" || fail "two: the app reads its rows after the restore"
refuse "one_app: can't connect to the restored two" 'does not have CONNECT privilege' sql one_app "$(password one APP)" two 'SELECT 1'
check "two: migrates again after the restore" migrate two
check "two_worker: the queue is there again" queue_rights two_worker "$(password two WORKER)" two

# Removing one (D-255), as the admin that made it: only an instance, only with its name
# given, and only while nobody is connected.
has_database() { [[ -n "$(as_super postgres "SELECT 1 FROM pg_database WHERE datname = '$1'")" ]]; }
logins_of() { as_super postgres "SELECT count(*) FROM pg_roles WHERE rolname LIKE '$1\_%'"; }
sessions_on() { as_super postgres "SELECT count(*) FROM pg_stat_activity WHERE datname = '$1'"; }
refuse "one: not removed without its name" 'needs --confirm one' remove --remove-instance one
refuse "one: not removed with another name" 'error: --confirm says two, not one: nothing removed' \
  remove --remove-instance one --confirm two
refuse "a database that is not an instance is not removed" '"theirs" is not an instance made by --instance' \
  remove --remove-instance theirs --confirm theirs
refuse "a reserved name is not removed" "can't be called postgres" remove --remove-instance postgres --confirm postgres
refuse "removing goes alone" 'goes alone' remove --remove-instance one --confirm one --instance one
as_super postgres 'CREATE ROLE half_owner LOGIN; CREATE ROLE half_app LOGIN; CREATE ROLE half_worker LOGIN'
refuse "three logins that are in no group are not removed" 'half_app is not a member of the group karta_app' \
  remove --remove-instance half --confirm half
refuse "what another role made is not removed" 'only the role that made the instance' \
  env KARTA_TEST_PG="$name" KARTA_DB_ADMIN_URL="postgresql://two_owner:$(password two OWNER)@127.0.0.1:5432/two" \
  "$work/remover/scripts/db-setup.sh" --remove-instance one --confirm one
docker exec -d "$name" psql -X -q "postgresql://one_app:$(password one APP)@127.0.0.1/one?application_name=held-open" \
  -c 'SELECT pg_sleep(600)'
for _ in $(seq 1 30); do
  [[ "$(sessions_on one)" -gt 0 ]] && break
  sleep 1
done
refuse "one: not removed while a session is open" 'as one_app, application held-open' remove --remove-instance one --confirm one
refuse "one: and it says to stop the containers" 'docker compose stop karta-app karta-worker' \
  remove --remove-instance one --confirm one
has_database one && [[ "$(logins_of one)" == 3 ]] &&
  ok "one: all of it is still there" || fail "one: a refused removal took something"
as_super postgres "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'one'" >/dev/null
for _ in $(seq 1 30); do
  [[ "$(sessions_on one)" == 0 ]] && break
  sleep 1
done
if out="$(remove --remove-instance one --confirm one 2>&1)" && grep -q 'The instance one is removed' <<<"$out"; then
  ok "one: removed by an admin who is not a superuser"
else
  fail "one: removed: $(tail -n 5 <<<"$out")"
fi
! has_database one && [[ "$(logins_of one)" == 0 ]] &&
  ok "one: no database and no logins are left" || fail "one: something is left"
if out="$(remove --remove-instance one 2>&1)" && grep -q 'Nothing is left of the instance one' <<<"$out"; then
  ok "one: removing again finds nothing, and asks nothing"
else
  fail "one: removing again: $(tail -n 3 <<<"$out")"
fi
[[ "$(sql two_app "$(password two APP)" two 'SELECT v FROM karta_data.t' 2>&1)" == 'two!' ]] &&
  ok "two: its rows are there after one is removed" || fail "two: its rows are there after one is removed"
works two
[[ "$(as_super postgres "SELECT string_agg(g.rolname, ',' ORDER BY g.rolname) FROM pg_auth_members m
  JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
  WHERE u.rolname IN ('two_app', 'two_worker') AND NOT g.rolcanlogin")" == "karta_app,karta_worker" ]] &&
  ok "the groups are there, with two's logins in them" || fail "the groups after one is removed"

# The name is free again.
check "one: set up again under the removed name" setup one --instance one
check "one: migrates again" migrate one
works one two
works two one

# The logins alone, as a run that stopped half way leaves them.
as_super postgres 'DROP DATABASE one WITH (FORCE)'
if out="$(remove --remove-instance one --confirm one 2>&1)" && grep -q 'Its database was already gone' <<<"$out"; then
  ok "one: its logins are removed when the database is gone"
else
  fail "one: its logins alone: $(tail -n 5 <<<"$out")"
fi
[[ "$(logins_of one)" == 0 ]] && ok "one: no logins are left" || fail "one: logins are left"

# A single install and instances never share a server. The groups go by hand.
check "two: removed too" remove --remove-instance two --confirm two
as_super postgres 'DROP ROLE half_owner, half_app, half_worker, karta_app, karta_worker'
check "a single install, by an admin who is not a superuser" setup single
refuse "no instance beside a single install" 'has a single install' setup late --instance late

if [[ $failures -gt 0 ]]; then
  echo "two-instances: $failures check(s) FAILED"
  exit 1
fi
echo "two-instances: all checks passed"
