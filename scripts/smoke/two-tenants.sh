#!/usr/bin/env bash
# Several instances of kartaCMS on one Hatchet Lite, each in a tenant of its own (D-256):
# deploy/hatchet/create-token.sh --tenant makes two on a throwaway Hatchet Lite, and this
# checks that both instances work at the same time, that each token reaches its own tenant
# only, and that a removed tenant's token is refused while the other instance goes on.
#
# It starts one PostgreSQL, one Hatchet Lite, one RustFS behind a Caddy, and two whole
# instances (scripts/db-setup.sh --instance, a prefix and keys of their own in the bucket),
# each with karta-app and karta-worker. Everything is called karta-two-tenants-<number>
# and is removed at the end, also after a failure. It never reads this checkout's .env.
# Needs docker, curl, python3 and jq, some 4 GB of free memory and about ten minutes.
#
#   scripts/smoke/two-tenants.sh
#
#   KARTA_APP_IMAGE, KARTA_WORKER_IMAGE  the images to run, as in
#                          scripts/browser-tests-stack.sh: the released ones when unset.
#   TWO_TENANTS_PORT       the first of seven ports on 127.0.0.1 (default 3470).
#   TWO_TENANTS_SMOKE      `full` (default): scripts/prod-smoke.sh as it is, for both
#                          instances at once. `upload`: its upload and job alone.
#   TWO_TENANTS_IDLE_SECONDS  leave both instances idle for so long, then print the
#                          memory of Hatchet Lite and PostgreSQL and the connections
#                          (default 0: skipped).
#   TWO_TENANTS_KEEP       `true` leaves everything running at the end, to look at.
#
# Prints one `ok`/`FAIL` line per check and exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"

for tool in docker curl python3 jq openssl; do
  command -v "$tool" >/dev/null || { echo "two-tenants: $tool is required" >&2; exit 2; }
done
port="${TWO_TENANTS_PORT:-3470}"
[[ $port =~ ^[1-9][0-9]{3,4}$ ]] || { echo "two-tenants: TWO_TENANTS_PORT must be a port" >&2; exit 2; }
mode="${TWO_TENANTS_SMOKE:-full}"
case "$mode" in full | upload) ;; *) echo "two-tenants: TWO_TENANTS_SMOKE must be full or upload" >&2; exit 2 ;; esac
idle="${TWO_TENANTS_IDLE_SECONDS:-0}"
[[ $idle =~ ^[0-9]+$ ]] || { echo "two-tenants: TWO_TENANTS_IDLE_SECONDS must be a number" >&2; exit 2; }

p="karta-two-tenants-$$"
# Under the checkout, as the browser tests' stack: Docker mounts files from it.
work="$root/.two-tenants/$$"
storage_port=$((port + 2))
hatchet_port=$((port + 3))
storage_url="http://localhost:$storage_port"
hatchet="http://127.0.0.1:$hatchet_port"
declare -a instances=(one two)
app_port() { if [[ $1 == one ]]; then echo "$port"; else echo $((port + 1)); fi; }

failures=0
ok() { echo "ok    $*"; }
info() { echo "info  $*"; }
fail() {
  echo "FAIL  $*"
  failures=$((failures + 1))
}
check() {
  local what="$1" out
  shift
  if out="$("$@" 2>&1)"; then ok "$what"; else fail "$what: $(tail -n 5 <<<"$out")"; fi
}

# compose DIR ARGS...: docker compose with the .env of that part.
compose() {
  local dir="$work/$1"
  shift
  (cd "$dir" && docker compose "$@")
}
cleanup() {
  local status=$?
  if [[ $status -ne 0 || $failures -gt 0 ]]; then
    for part in shared "${instances[@]}"; do
      [[ -f "$work/$part/.env" ]] || continue
      echo "--- the last lines of $part's logs"
      compose "$part" logs --no-color --tail 25 2>&1 | cut -c1-400 || true
    done
  fi
  if [[ ${TWO_TENANTS_KEEP:-} == true ]]; then
    echo "two-tenants: left running, in $work. To remove it:"
    echo "  for d in one two shared; do (cd $work/\$d && docker compose down -v); done"
    echo "  docker rm -f $p-pg $p-storage; docker network rm $p; rm -rf $work"
    return
  fi
  for part in "${instances[@]}" shared; do
    [[ -f "$work/$part/.env" ]] || continue
    compose "$part" down -v --remove-orphans >/dev/null 2>&1 || true
  done
  docker rm -f "$p-pg" "$p-storage" >/dev/null 2>&1 || true
  docker network rm "$p" >/dev/null 2>&1 || true
  rm -rf "$work"
  rmdir "$root/.two-tenants" 2>/dev/null || true
}
trap cleanup EXIT

# value PART NAME: a setting of that part's .env.
value() { sed -n "s/^$2=//p" "$work/$1/.env" | tail -n 1; }
# part NAME SETTINGS...: a directory with deploy/ and an .env of new secrets, away from
# this checkout. Every part's containers are on the one network, as on a private network.
part() {
  local dir="$work/$1"
  shift
  mkdir -p "$dir/scripts"
  cp -R "$root/deploy" "$dir/deploy"
  cp "$root/.env.example" "$dir/.env.example"
  cat >"$dir/deploy/compose.one-network.yaml" <<YAML
networks:
  default:
    name: $p
    external: true
YAML
  (cd "$dir" && python3 -I "$root/scripts/ci-env.py" "$@" >/dev/null)
}

mkdir -p "$work"
docker network create "$p" >/dev/null

# --- PostgreSQL: a plain server, with Hatchet's database and no single install ----------
super="$(openssl rand -hex 16)"
image="$(sed -n 's/^ *image: ${KARTA_POSTGRES_IMAGE:-\(.*\)}$/\1/p' deploy/compose/compose.postgres.yaml)"
docker run -d --init --name "$p-pg" --network "$p" -e POSTGRES_PASSWORD="$super" "$image" \
  -c fsync=off -c max_connections=200 >/dev/null
for _ in $(seq 1 60); do
  docker exec "$p-pg" psql -h 127.0.0.1 -U postgres -c 'SELECT 1' "password=$super" >/dev/null 2>&1 && break
  sleep 1
done
as_super() { docker exec "$p-pg" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d "$1" -c "$2"; }

# --- Hatchet Lite and RustFS, shared -------------------------------------------------------
part shared COMPOSE_PROJECT_NAME="$p-shared" \
  COMPOSE_FILE=deploy/compose.hatchet.yaml:deploy/compose.storage.yaml:deploy/compose.one-network.yaml \
  KARTA_HATCHET_PORT="$hatchet_port" KARTA_HATCHET_GRPC_PORT=$((port + 4)) \
  KARTA_RUSTFS_PORT=$((port + 5)) KARTA_RUSTFS_CONSOLE_PORT=$((port + 6)) \
  KARTA_STORAGE_CORS_ORIGINS="http://localhost:$(app_port one),http://localhost:$(app_port two)"
as_super postgres "CREATE ROLE hatchet LOGIN PASSWORD '$(value shared HATCHET_DB_PASSWORD)'"
as_super postgres 'CREATE DATABASE hatchet OWNER hatchet'
echo "HATCHET_DATABASE_URL=postgresql://hatchet:$(value shared HATCHET_DB_PASSWORD)@$p-pg:5432/hatchet?sslmode=disable" >>"$work/shared/.env"
check "shared: Hatchet Lite and RustFS start" compose shared up -d --wait hatchet-lite rustfs

# Caddy in front of RustFS with the storage site of deploy/caddy, as browsers reach it.
caddy="$(sed -n 's/^ *image: \(caddy:.*\)$/\1/p' deploy/compose/compose.caddy.yaml)"
printf '(hsts) {\n\theader -Server\n}\nimport storage-on.caddy\n' >"$work/Caddyfile"
cp deploy/caddy/storage-on.caddy "$work/storage-on.caddy"
docker run -d --name "$p-storage" --network "$p" -p "127.0.0.1:$storage_port:$storage_port" \
  -e KARTA_PUBLIC_STORAGE_URL="$storage_url" -e KARTA_STORAGE_BUCKET="$(value shared KARTA_STORAGE_BUCKET)" \
  -v "$work/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$work/storage-on.caddy:/etc/caddy/storage-on.caddy:ro" \
  "$caddy" >/dev/null

# --- Two instances ----------------------------------------------------------------------------
# db_setup NAME: scripts/db-setup.sh --instance with the instance's .env, on the server's
# own network, so that it needs no published address.
db_setup() {
  local dir="$work/$1"
  cp "$root/scripts/db-setup.sh" "$dir/scripts/"
  sed -i.bak 's/^  docker run --rm -i .*/  docker run --rm -i --network "container:$KARTA_TEST_PG" \\/' "$dir/scripts/db-setup.sh"
  grep -q 'container:\$KARTA_TEST_PG' "$dir/scripts/db-setup.sh" || {
    echo "two-tenants: db-setup.sh has no \"docker run --rm -i\" line to point at the test server" >&2
    return 1
  }
  KARTA_TEST_PG="$p-pg" KARTA_DB_ADMIN_URL="postgresql://postgres:$super@127.0.0.1:5432/postgres" \
    "$dir/scripts/db-setup.sh" --instance "$1" --connection-limit 30
}
# storage_keys NAME: the instance's prefix and limited keys in the shared bucket (D-221).
storage_keys() {
  KARTA_STORAGE_PREFIX="$(value "$1" KARTA_STORAGE_PREFIX)" \
    KARTA_STORAGE_ACCESS_KEY="$(value "$1" KARTA_STORAGE_ACCESS_KEY)" \
    KARTA_STORAGE_SECRET_KEY="$(value "$1" KARTA_STORAGE_SECRET_KEY)" \
    KARTA_WORKER_STORAGE_ACCESS_KEY="$(value "$1" KARTA_WORKER_STORAGE_ACCESS_KEY)" \
    KARTA_WORKER_STORAGE_SECRET_KEY="$(value "$1" KARTA_WORKER_STORAGE_SECRET_KEY)" \
    KARTA_BACKUP_STORAGE_ACCESS_KEY="" KARTA_BACKUP_STORAGE_SECRET_KEY="" \
    compose shared run --rm rustfs-init
}
create_token() { (cd "$work/shared" && deploy/hatchet/create-token.sh "$@"); }

for i in "${instances[@]}"; do
  part "$i" COMPOSE_PROJECT_NAME="$p-$i" \
    COMPOSE_FILE=deploy/compose.worker.yaml:deploy/compose.app.yaml:deploy/compose.one-network.yaml \
    KARTA_VERSION="${KARTA_VERSION:-latest}" \
    KARTA_APP_IMAGE="${KARTA_APP_IMAGE:-}" KARTA_WORKER_IMAGE="${KARTA_WORKER_IMAGE:-}" \
    KARTA_APP_PORT="$(app_port "$i")" KARTA_TRUST_PROXY=false \
    KARTA_PUBLIC_APP_URL="http://localhost:$(app_port "$i")" KARTA_PUBLIC_STORAGE_URL="$storage_url" \
    KARTA_STORAGE_PREFIX="$i/" KARTA_STORAGE_ACCESS_KEY="$i-app" KARTA_WORKER_STORAGE_ACCESS_KEY="$i-worker"
  for role in app owner worker; do
    upper="$(tr '[:lower:]' '[:upper:]' <<<"$role")"
    name="KARTA_${upper}_DATABASE_URL"
    [[ $role == app ]] && name=KARTA_DATABASE_URL
    [[ $role == owner ]] && name=KARTA_MIGRATION_DATABASE_URL
    echo "$name=postgresql://${i}_$role:$(value "$i" "KARTA_${upper}_DB_PASSWORD")@$p-pg:5432/$i"
  done >>"$work/$i/.env"
  check "$i: a database and logins of its own" db_setup "$i"
  check "$i: a prefix and keys of its own in the bucket" storage_keys "$i"
done

# The token of one goes into its .env; that of two is printed, alone.
check "one: a tenant, and its token written to the instance's .env" create_token --tenant one --env-file "$work/one/.env"
if printed="$(create_token --tenant two 2>"$work/two.said")" && [[ $printed =~ ^ey[A-Za-z0-9_.-]+$ ]]; then
  ok "two: a tenant, and its token printed alone"
  echo "HATCHET_CLIENT_TOKEN=$printed" >>"$work/two/.env"
else
  fail "two: a tenant, and its token printed alone: $(tail -n 3 "$work/two.said")"
fi
[[ "$(create_token --tenant one --env-file "$work/one/.env" 2>&1)" == *"already set"* ]] &&
  ok "one: asking again makes no second token" || fail "one: asking again makes no second token"
[[ -z "$(value shared HATCHET_CLIENT_TOKEN)" ]] &&
  ok "the shared server's own .env got no token" || fail "the shared server's own .env got a token"
# The single install's way, beside the tenants: a token of the default tenant.
check "the default tenant's token, as a single install makes it" create_token
if [[ $failures -gt 0 ]]; then
  echo "two-tenants: $failures check(s) FAILED before the instances started"
  exit 1
fi

# token NAME: its token; tenant NAME: the tenant the token names (its `sub`).
token() { if [[ $1 == default ]]; then value shared HATCHET_CLIENT_TOKEN; else value "$1" HATCHET_CLIENT_TOKEN; fi; }
tenant() {
  token "$1" | python3 -I -c '
import base64, json, sys
part = sys.stdin.read().split(".")[1]
print(json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))["sub"])'
}
[[ "$(tenant one)" != "$(tenant two)" && "$(tenant default)" == 707d0855-80ab-4e1f-a156-f1c4546cbf52 ]] &&
  ok "three tenants: one, two and Hatchet's default" || fail "the tokens don't name three tenants"

pids=()
for i in "${instances[@]}"; do
  compose "$i" up -d --wait karta-app karta-worker >"$work/$i.up.log" 2>&1 &
  pids+=("$!")
done
n=0
for i in "${instances[@]}"; do
  if wait "${pids[$n]}"; then ok "$i: karta-app and karta-worker start"; else fail "$i: did not start: $(tail -n 5 "$work/$i.up.log")"; fi
  n=$((n + 1))
done
if [[ $failures -gt 0 ]]; then
  echo "two-tenants: $failures check(s) FAILED: the instances did not start"
  exit 1
fi

# --- Both at work at the same time ------------------------------------------------------------
# smoke NAME [SETTING...]: scripts/prod-smoke.sh against that instance.
upload_only=(SMOKE_ASSETS=false SMOKE_MAPS=false SMOKE_SHARE=false SMOKE_CACHE=false SMOKE_PUBLISH=false
  SMOKE_ROLES=false SMOKE_FEATURES=false SMOKE_EXPORTS=false SMOKE_RASTERS=false SMOKE_REPLACE=false
  SMOKE_FORMATS=false SMOKE_CATALOGUE=false SMOKE_EDITS=false)
smoke() {
  local i="$1"
  shift
  env KARTA_ADMIN_EMAIL="$(value "$i" KARTA_ADMIN_EMAIL)" KARTA_ADMIN_PASSWORD="$(value "$i" KARTA_ADMIN_PASSWORD)" \
    KARTA_STORAGE_BUCKET="$(value "$i" KARTA_STORAGE_BUCKET)" SMOKE_READY_TIMEOUT=120 SMOKE_JOB_TIMEOUT=300 "$@" \
    "$root/scripts/prod-smoke.sh" "http://localhost:$(app_port "$i")" "$storage_url"
}
first=()
[[ $mode == full ]] || first=("${upload_only[@]}")
pids=()
for i in "${instances[@]}"; do
  smoke "$i" ${first[@]+"${first[@]}"} >"$work/$i.smoke.log" 2>&1 &
  pids+=("$!")
done
n=0
for i in "${instances[@]}"; do
  if wait "${pids[$n]}"; then
    ok "$i: scripts/prod-smoke.sh ($mode), while the other runs ($(grep -c '^ok ' "$work/$i.smoke.log") checks)"
  else
    fail "$i: scripts/prod-smoke.sh ($mode): $(grep '^FAIL' "$work/$i.smoke.log" | head -n 5; tail -n 1 "$work/$i.smoke.log")"
  fi
  n=$((n + 1))
done

# --- Each token reaches its own tenant only ---------------------------------------------------
# rest NAME METHOD PATH [BODY]: Hatchet's REST API with that instance's token. Prints the
# status; the answer is in $work/answer.
rest() {
  local who="$1" method="$2" path="$3"
  printf 'header = "Authorization: Bearer %s"\n' "$(token "$who")" |
    curl -sS -K - -o "$work/answer" -w '%{http_code}' --max-time 20 -X "$method" \
      ${4:+-H 'Content-Type: application/json' -d "$4"} "$hatchet/api/v1$path" || true
}
rows() { jq '.rows | length' "$work/answer" 2>/dev/null || echo "?"; }
runs="workflow-runs?since=2020-01-01T00:00:00Z&only_tasks=false&limit=5"
# A run of the instance's own, as its jobs table names it.
a_run() { as_super "$1" "SELECT hatchet_run_id FROM karta.jobs WHERE hatchet_run_id IS NOT NULL ORDER BY created_at DESC LIMIT 1"; }

for me in "${instances[@]}"; do
  [[ $me == one ]] && other=two || other=one
  mine="$(tenant "$me")"
  theirs="$(tenant "$other")"
  code="$(rest "$me" GET "/stable/tenants/$mine/$runs")"
  [[ $code == 200 && "$(rows)" -gt 0 ]] && ok "$me: its runs are in its tenant" || fail "$me: its runs are in its tenant ($code, $(rows) rows)"
  code="$(rest "$me" GET "/tenants/$mine/workflows/crons")"
  [[ $code == 200 && "$(rows)" -gt 0 ]] && ok "$me: its schedules are in its tenant ($(rows))" || fail "$me: its schedules are in its tenant ($code, $(rows) rows)"
  code="$(rest "$me" GET "/tenants/$mine/worker")"
  [[ $code == 200 && "$(rows)" -gt 0 ]] && ok "$me: its worker is in its tenant" || fail "$me: its worker is in its tenant ($code, $(rows) rows)"
  run="$(a_run "$me")"
  their_run="$(a_run "$other")"
  code="$(rest "$me" GET "/stable/workflow-runs/$run")"
  [[ -n $run && $code == 200 ]] && ok "$me: reads a run of its own jobs" || fail "$me: reads a run of its own jobs ($code)"
  code="$(rest "$me" GET "/stable/workflow-runs/$their_run")"
  [[ -n $their_run && $code =~ ^40[34]$ ]] && ok "$me: a run of $other is refused ($code)" || fail "$me: a run of $other is not refused ($code)"
  for where in "$theirs:$other" "$(tenant default):the default tenant"; do
    id="${where%%:*}"
    for path in "/stable/tenants/$id/$runs" "/tenants/$id/workflows/crons" "/tenants/$id/worker" "/tenants/$id/api-tokens"; do
      code="$(rest "$me" GET "$path")"
      [[ $code == 403 ]] || fail "$me: reading ${where#*:} is not refused ($code, ${path%%\?*})"
    done
    code="$(rest "$me" POST "/stable/tenants/$id/workflow-runs/trigger" '{"workflowName":"cleanup","input":{}}')"
    [[ $code == 403 ]] || fail "$me: starting a run in ${where#*:} is not refused ($code)"
    code="$(rest "$me" POST "/stable/tenants/$id/tasks/cancel" '{"externalIds":["'"${their_run:-00000000-0000-4000-8000-000000000000}"'"]}')"
    [[ $code == 403 ]] || fail "$me: cancelling in ${where#*:} is not refused ($code)"
    ok "$me: reading, starting and cancelling in ${where#*:} were tried"
  done
  code="$(rest "$me" POST /tenants '{"name":"stranger","slug":"stranger"}')"
  [[ $code == 403 ]] && ok "$me: a token makes no tenant" || fail "$me: a token made a tenant ($code)"
done
default="$(tenant default)"
code="$(rest default GET "/stable/tenants/$default/$runs")"
[[ $code == 200 && "$(rows)" == 0 ]] && ok "the default tenant has no runs" || fail "the default tenant has runs ($code, $(rows) rows)"
code="$(rest default GET "/tenants/$default/workflows/crons")"
[[ $code == 200 && "$(rows)" == 0 ]] && ok "the default tenant has no schedules" || fail "the default tenant has schedules ($code, $(rows) rows)"
code="$(rest default GET "/tenants/$default/worker")"
[[ $code == 200 && "$(rows)" == 0 ]] && ok "the default tenant has no workers" || fail "the default tenant has workers ($code, $(rows) rows)"

# --- What two idle instances take ---------------------------------------------------------------
if [[ $idle -gt 0 ]]; then
  info "idle: waiting ${idle}s with both instances and their workers connected"
  sleep "$idle"
  lite="$(compose shared ps -q hatchet-lite)"
  for _ in 1 2 3; do
    docker stats --no-stream --format 'info  idle: {{.Name}} memory {{.MemUsage}}, CPU {{.CPUPerc}}' "$lite" "$p-pg"
    info "idle: PostgreSQL connections: $(as_super postgres "SELECT string_agg(datname || ' ' || n, ', ' ORDER BY datname) FROM (SELECT datname, count(*) AS n FROM pg_stat_activity WHERE datname IS NOT NULL GROUP BY 1) s"), all $(as_super postgres 'SELECT count(*) FROM pg_stat_activity')"
    sleep 10
  done
  info "idle: Hatchet's database is $(as_super postgres "SELECT pg_size_pretty(pg_database_size('hatchet'))")"
  info "idle: retention of each tenant: $(as_super hatchet 'SELECT string_agg(slug || '"' '"' || "dataRetentionPeriod", '"', '"' ORDER BY slug) FROM "Tenant"')"
fi

# --- Removing a tenant -----------------------------------------------------------------------------
old_two="$(tenant two)"
if out="$(create_token --remove-tenant two </dev/null 2>&1)"; then
  fail "two: removed without its name being typed"
else
  [[ $out == *"--confirm two"* ]] && ok "two: no removal without its name" || fail "two: no removal without its name: $out"
fi
if out="$(create_token --remove-tenant two --confirm tow 2>&1)"; then fail "two: removed with another name"; else ok "two: no removal with another name"; fi
check "two: removed, with its tokens" create_token --remove-tenant two --confirm two
out="$(create_token --remove-tenant two --confirm two 2>&1)" && [[ $out == *"nothing is left"* ]] &&
  ok "two: removing again finds nothing, without an error" || fail "two: removing again: $out"
[[ "$(as_super hatchet "SELECT count(*) FROM \"Tenant\" WHERE id = '$old_two' AND \"deletedAt\" IS NOT NULL AND slug LIKE 'two\\_deleted\\_%'")" == 1 ]] &&
  ok "two: Hatchet's database has it as deleted" || fail "two: Hatchet's database does not have it as deleted"

# Its token, over REST and then where the worker and karta-app use it (gRPC).
started=$SECONDS
code=""
while ((SECONDS - started < 300)); do
  code="$(rest two GET "/tenants/$old_two/workflows/crons")"
  [[ $code != 200 ]] && break
  sleep 5
done
[[ $code =~ ^40[134]$ ]] && ok "two: its token is refused over REST after $((SECONDS - started))s ($code)" ||
  fail "two: its token still answers $code after $((SECONDS - started))s"
started=$SECONDS
refused=""
while ((SECONDS - started < 300)); do
  logs="$(compose two logs --no-color --since 10m karta-worker karta-app 2>&1 || true)"
  if grep -q 'UNAUTHENTICATED' <<<"$logs"; then
    refused=yes
    break
  fi
  sleep 10
done
[[ -n $refused ]] && ok "two: its worker or karta-app is refused, $((SECONDS - started))s after the token" ||
  fail "two: nothing in its logs says that Hatchet refuses it, after $((SECONDS - started))s"

# The other instance, and the tenants that are left.
check "one: still loads a file, after two is gone" smoke one "${upload_only[@]}"
code="$(rest one GET "/tenants/$(tenant one)/workflows/crons")"
[[ $code == 200 && "$(rows)" -gt 0 ]] && ok "one: its schedules are still there" || fail "one: its schedules are gone ($code)"
if printed="$(create_token --tenant two 2>/dev/null)" && [[ $printed =~ ^ey ]]; then
  new_two="$(python3 -I -c 'import base64, json, sys; part = sys.argv[1].split(".")[1]; print(json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))["sub"])' "$printed")"
  [[ $new_two != "$old_two" ]] && ok "two: the name makes a new, empty tenant" || fail "two: the name gave the removed tenant again"
else
  fail "two: the name can't be used again"
fi

if [[ $failures -gt 0 ]]; then
  echo "two-tenants: $failures check(s) FAILED"
  exit 1
fi
echo "two-tenants: all checks passed"
