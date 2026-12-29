#!/usr/bin/env bash
# Creates a Hatchet API token for kartaCMS and stores it in .env as
# HATCHET_CLIENT_TOKEN. Run once, after `docker compose up -d hatchet-lite` and
# before the rest: karta-app and karta-worker don't start without a token.
#
#   deploy/hatchet/create-token.sh [--force] [--days N]
#
#   --force     make a new token although there is one, to renew it or after a leak. The
#               old one goes on working until it is revoked in Hatchet's dashboard.
#   --days N    how long the token lasts: 1825 (5 years) by default. Karta warns admins
#               from 30 days before the end (D-223).
#
# Several instances of kartaCMS on this Hatchet Lite, each in a tenant of its own (D-256).
# Run these here, where Hatchet Lite runs, with its .env:
#
#   deploy/hatchet/create-token.sh --tenant NAME [--env-file PATH] [--force] [--days N]
#   deploy/hatchet/create-token.sh --remove-tenant NAME [--confirm NAME]
#
#   --tenant NAME   find the tenant NAME, or make it, and make a token for it. The token
#                   is printed, alone, on standard output. NAME is as for
#                   `scripts/db-setup.sh --instance`: lower-case letters, digits and _.
#                   Each run makes one more token; the earlier ones go on working.
#   --env-file PATH write the token into that file as HATCHET_CLIENT_TOKEN, and print
#                   nothing secret: the instance's .env, never this server's. When the
#                   file has a token already, nothing is made without --force.
#   --remove-tenant NAME  revoke every token of the tenant, then remove it. It asks for
#                   the name; without a terminal, pass --confirm NAME. Stop the
#                   instance first: its karta-app and karta-worker are refused within
#                   a few minutes. The tenant's runs stay in Hatchet's database until
#                   its retention drops them. Nothing brings a removed tenant back.
#
# Both sign in to Hatchet as its admin, with ADMIN_EMAIL and ADMIN_PASSWORD as the running
# container has them (HATCHET_ADMIN_EMAIL and HATCHET_ADMIN_PASSWORD in .env). A token
# reaches its own tenant only; the admin's sign-in sees them all.
# Hatchet lets one address sign in 10 times at once, then once every 30 seconds: past that
# both wait as long as Hatchet says, for up to two minutes.
set -euo pipefail
caller_dir="$PWD"
cd "$(dirname "$0")/../.."

TENANT_ID="707d0855-80ab-4e1f-a156-f1c4546cbf52" # Hatchet's default tenant
ENV_FILE=.env

usage="[--force] [--days N] | --tenant NAME [--env-file PATH] [--force] [--days N] | --remove-tenant NAME [--confirm NAME]"
force=false
days=1825 # Hatchet's own default is 90 days, and it doesn't say when a token ends.
tenant=""
remove=""
confirm=""
env_file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) force=true ;;
    --days)
      days="${2:-}"
      [[ $days =~ ^[1-9][0-9]{0,4}$ ]] || { echo "--days needs a number from 1 to 99999" >&2; exit 2; }
      shift
      ;;
    --tenant | --remove-tenant)
      name="${2:-}"
      # The rule of scripts/db-setup.sh --instance, so that one name serves both.
      [[ $name =~ ^[a-z][a-z0-9_]{0,55}$ ]] || {
        echo "$1 needs a name of lower-case letters, digits and _, starting with a letter, at most 56 characters" >&2
        exit 2
      }
      # Hatchet's own two: the single install's, and the one it keeps for itself.
      case "$name" in
        default | internal) echo "$1 can't be called $name: that tenant is Hatchet's own" >&2; exit 2 ;;
      esac
      if [[ $1 == --tenant ]]; then tenant="$name"; else remove="$name"; fi
      shift
      ;;
    --env-file)
      env_file="${2:-}"
      [[ -n $env_file ]] || { echo "--env-file needs a path" >&2; exit 2; }
      [[ $env_file == /* ]] || env_file="$caller_dir/$env_file"
      shift
      ;;
    --confirm)
      confirm="${2:-}"
      [[ -n $confirm ]] || { echo "--confirm needs the tenant's name" >&2; exit 2; }
      shift
      ;;
    *) echo "Unknown option $1. Usage: $0 $usage" >&2; exit 2 ;;
  esac
  shift
done
[[ -z $tenant || -z $remove ]] || { echo "--tenant and --remove-tenant don't go together" >&2; exit 2; }
[[ -z $env_file || -n $tenant ]] || { echo "--env-file goes with --tenant" >&2; exit 2; }
[[ -z $confirm || -n $remove ]] || { echo "--confirm goes with --remove-tenant" >&2; exit 2; }
if [[ -n $remove ]] && { [[ $force == true ]] || [[ $days != 1825 ]]; }; then
  echo "--force and --days don't go with --remove-tenant" >&2
  exit 2
fi

[[ -f $ENV_FILE ]] || { echo "No .env file: copy .env.example to .env first." >&2; exit 1; }

services="$(docker compose config --services 2>/dev/null)" || services=""
grep -qx hatchet-lite <<<"$services" || {
  echo "Hatchet Lite is not part of this Compose setup (COMPOSE_FILE in .env). With Hatchet" >&2
  if [[ -n $tenant$remove ]]; then
    echo "elsewhere (e.g. Hatchet Cloud), make and remove tenants and their tokens there." >&2
  else
    echo "elsewhere (e.g. Hatchet Cloud), create the token there and set HATCHET_CLIENT_TOKEN." >&2
  fi
  exit 1
}

said=$(mktemp)
trap 'rm -f "$said" "$said.slow"' EXIT

# as_admin ACTION NAME: Hatchet's REST API as its admin, for what `hatchet-admin` can't do
# (D-256). It runs inside Hatchet's container: there the address is localhost:8888 whatever
# the published port and the cookie's domain are, the admin's email and password are in the
# environment, and so is the database's address. Nothing secret is on a command line.
#   tenant NAME  prints the id of the admin's tenant with that slug, after making it
#   find NAME    prints the id, or nothing
#   remove NAME  revokes the tenant's tokens, removes it, and prints how many tokens
# It ends with 75 when Hatchet does not answer yet, with 76 when Hatchet asks to slow
# down, and with 64 when it refuses.
as_admin() {
  docker compose exec -T hatchet-lite bash -s -- "$@" <<'INSIDE'
set -euo pipefail
action="$1" name="$2"
api=http://localhost:8888/api/v1
umask 077
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
die() { echo "$*" >&2; exit 64; }
[[ -n "${ADMIN_EMAIL:-}" && -n "${ADMIN_PASSWORD:-}" ]] ||
  die "Hatchet's container has no ADMIN_EMAIL and ADMIN_PASSWORD: set HATCHET_ADMIN_EMAIL and HATCHET_ADMIN_PASSWORD in .env, then docker compose up -d hatchet-lite"
: >"$dir/session"

# call METHOD PATH [BODY_FILE]: the status is in $code, the answer in $dir/out.
# Hatchet limits how often one address may sign in: 10 times at once, then once every
# 30 seconds (SERVER_API_RATE_LIMIT in SERVER_API_RATE_LIMIT_WINDOW, 10 in 300s). Past
# that it answers 429 with Retry-After. Whatever call gets a 429, this ends with 76 and
# says how long Hatchet asks to wait, and the script waits and starts the action again.
call() {
  code="$(curl -sS -o "$dir/out" -D "$dir/headers" -w '%{http_code}' --max-time 20 -X "$1" \
    -H "@$dir/session" ${3:+-H "Content-Type: application/json" --data-binary "@$3"} "$api$2" 2>"$dir/error" || true)"
  if [[ "$code" == 429 ]]; then
    echo "retry-after: $(sed -n 's/^[Rr]etry-[Aa]fter: *\([0-9]\{1,\}\).*/\1/p' "$dir/headers" | tail -n 1)" >&2
    exit 76
  fi
}
answer() { head -c 300 "$dir/out" | tr '\n' ' '; }
quoted() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }

printf '{"email":"%s","password":"%s"}' "$(quoted "$ADMIN_EMAIL")" "$(quoted "$ADMIN_PASSWORD")" >"$dir/login"
call POST /users/login "$dir/login"
# A wrong email or password is 400 "invalid credentials" at this version of Hatchet.
wrong=false
case "$code" in 401 | 403) wrong=true ;; esac
if [[ "$code" == 400 ]] && grep -q 'invalid credentials' "$dir/out"; then wrong=true; fi
case "$code" in
  200) ;;
  000 | 5*) echo "Hatchet does not answer yet ($code): $(cat "$dir/error")" >&2; exit 75 ;;
  *)
    [[ $wrong == true ]] ||
      die "Hatchet answered $code to its admin's sign-in, which is not what it says to a wrong password: $(answer)"
    die "Hatchet refused its admin's sign-in ($code: $(answer)). It takes HATCHET_ADMIN_EMAIL and HATCHET_ADMIN_PASSWORD from .env; if the password was changed in the dashboard, set it there too, then docker compose up -d hatchet-lite."
    ;;
esac
# The cookie by hand, so that its domain (SERVER_AUTH_COOKIE_DOMAIN) never matters.
cookie="$(sed -n 's/^[Ss]et-[Cc]ookie: *\(hatchet=[^;]*\).*/\1/p' "$dir/headers" | tail -n 1 | tr -d '\r')"
[[ -n "$cookie" ]] || die "Hatchet's sign-in gave no session cookie"
printf 'Cookie: %s\n' "$cookie" >"$dir/session"

# The id of the admin's tenant with this slug, or nothing. A tenant in the list is an
# object with one object inside it, its metadata; a removed one is not in the list.
find_tenant() {
  call GET /users/memberships
  [[ "$code" == 200 ]] || die "Hatchet did not list the admin's tenants ($code: $(answer))"
  {
    grep -o '"tenant":{[^{}]*"metadata":{[^{}]*}[^{}]*}' "$dir/out" |
      grep -F "\"slug\":\"$name\"" |
      sed -n 's/.*"metadata":{[^{}]*"id":"\([0-9a-f-]\{36\}\)".*/\1/p' | head -n 1
  } || true
}

id="$(find_tenant)"
case "$action" in
  find) echo "$id" ;;
  tenant)
    if [[ -z "$id" ]]; then
      call GET /meta
      grep -q '"allowCreateTenant":true' "$dir/out" ||
        die "This Hatchet makes no tenants: SERVER_ALLOW_CREATE_TENANT is off."
      printf '{"name":"%s","slug":"%s"}' "$name" "$name" >"$dir/tenant"
      call POST /tenants "$dir/tenant"
      if [[ "$code" != 200 ]]; then
        if grep -q 'already exists' "$dir/out"; then
          die "Hatchet has a tenant $name already, and its admin is not a member of it."
        fi
        die "Hatchet made no tenant $name ($code: $(answer))"
      fi
      id="$(sed -n 's/.*"metadata":{[^{}]*"id":"\([0-9a-f-]\{36\}\)".*/\1/p' "$dir/out" | head -n 1)"
      [[ -n "$id" ]] || die "Hatchet made the tenant $name, but its answer has no id: $(answer)"
      echo "Made the tenant $name in Hatchet." >&2
    fi
    echo "$id"
    ;;
  remove)
    [[ -n "$id" ]] || die "Hatchet has no tenant $name of its admin's"
    [[ -n "${DATABASE_URL:-}" ]] || die "Hatchet's container has no DATABASE_URL to reach its database with"
    # The database's password is never on psql's command line, which every user of the
    # machine that runs Docker can read (`ps`): psql gets the address without it, and
    # the password as PGPASSWORD in its environment, which only its own user and root
    # can read. This reads the address as libpq does, like scripts/db-setup.sh.
    url="$DATABASE_URL" scheme="" encoded="" found=false kept=""
    case "$url" in
      postgresql://*) scheme=postgresql:// ;;
      postgres://*) scheme=postgres:// ;;
      *) [[ ! "$url" =~ (^|[[:space:]])password[[:space:]]*= ]] || die "Hatchet's DATABASE_URL has a password but is no postgresql:// URL, so the tenant can't be removed from here. Nothing was removed." ;;
    esac
    if [[ -n "$scheme" ]]; then
      rest="${url#"$scheme"}"
      info="${rest%%[@/]*}"
      if [[ "$rest" == "$info@"* && "$info" == *:* ]]; then
        encoded="${info#*:}"
        found=true
        rest="${info%%:*}@${rest#"$info@"}"
      fi
      if [[ "$rest" == *\?* ]]; then
        query="${rest#*\?}"
        rest="${rest%%\?*}"
        while [[ -n "$query" ]]; do
          part="${query%%&*}"
          if [[ "$query" == *"&"* ]]; then query="${query#*&}"; else query=""; fi
          if [[ "$part" == password=* ]]; then
            encoded="${part#password=}"
            found=true
          elif [[ -n "$part" ]]; then
            kept="$kept${kept:+&}$part"
          fi
        done
        rest="$rest${kept:+?$kept}"
      fi
      if [[ "$found" == true ]]; then
        if [[ "$encoded" =~ %([^0-9A-Fa-f]|[0-9A-Fa-f][^0-9A-Fa-f]|[0-9A-Fa-f]?$) || "$encoded" == *%00* ]]; then
          die "The password in Hatchet's DATABASE_URL has a % that is not followed by two hexadecimal digits. Nothing was removed."
        fi
        [[ ! "$encoded" =~ [[:space:]] ]] ||
          die "The password in Hatchet's DATABASE_URL has a space: write it as %20. Nothing was removed."
        url="$scheme$rest"
        encoded="${encoded//\\/\\\\}"
        printf -v password '%b' "${encoded//%/\\x}"
        export PGPASSWORD="$password"
      fi
    fi
    call GET "/tenants/$id/api-tokens"
    [[ "$code" == 200 ]] || die "Hatchet did not list the tokens of $name ($code: $(answer))"
    # Every id in this list is a token's.
    tokens="$(grep -o '"id":"[0-9a-f-]\{36\}"' "$dir/out" | cut -d'"' -f4 || true)"
    count=0
    for token in $tokens; do
      call POST "/api-tokens/$token"
      [[ "$code" == 204 ]] || die "Hatchet did not revoke a token of $name ($code: $(answer)). Nothing was removed; run this again."
      count=$((count + 1))
    done
    # Hatchet has no removal of a tenant at this version: no command and no route. This is
    # its own statement, DeleteTenant in pkg/repository/sqlcv1/tenants.sql, which nothing
    # of its tooling calls. CHECK IT against Hatchet's source at each new version of the
    # image in deploy/compose/compose.hatchet.yaml, and run scripts/smoke/two-tenants.sh.
    removed="$(psql -X -qAt -v ON_ERROR_STOP=1 -v id="$id" "$url" <<'SQL'
UPDATE "Tenant"
SET "deletedAt" = NOW(),
    slug = slug || '_deleted_' || gen_random_uuid()
WHERE "id" = :'id'::uuid
RETURNING "id";
SQL
    )" || die "The tokens of $name are revoked, but the tenant was not removed from Hatchet's database. Run this again."
    [[ "$removed" == "$id" ]] || die "The tokens of $name are revoked, but Hatchet's database has no such tenant to remove."
    echo "$count"
    ;;
esac
INSIDE
}

# admin ACTION NAME: as_admin, waiting up to two minutes for a Hatchet that just started,
# and as long again when Hatchet asks to slow down (429).
# Prints what it printed; what it said in error is shown when it fails.
admin() {
  local out status end=$((SECONDS + 120))
  local slow_start=$SECONDS slow_for=120 pause left step=2
  while true; do
    status=0
    out="$(as_admin "$@" 2>"$said")" || status=$?
    if [[ $status -eq 0 ]]; then
      # What it says beside the answer, such as that it made the tenant.
      cat "$said" >&2
      printf '%s\n' "$out"
      return 0
    fi
    if [[ $status -eq 76 ]]; then
      # As long as Hatchet says (Retry-After), or 2, 4, 8… seconds when it says nothing.
      pause="$(sed -n 's/^retry-after: \([0-9]\{1,4\}\)$/\1/p' "$said" | tail -n 1)"
      if [[ -z $pause || $pause -eq 0 ]]; then
        pause=$step
        step=$((step * 2))
      fi
      left=$((slow_for - (SECONDS - slow_start)))
      if ((left <= 0)); then
        echo "Hatchet still answers 'too many requests' after $((SECONDS - slow_start)) seconds. Wait a minute and run this again." >&2
        return 1
      fi
      # Said once, also when the script signs in twice: a file, as this runs in a subshell.
      [[ -e $said.slow ]] || echo "Hatchet asks to slow down; waiting…" >&2
      : >"$said.slow"
      if ((pause > left)); then pause=$left; fi
      sleep "$pause"
      continue
    fi
    # 64: Hatchet refused, and would again. Not even started, or stopped again: nothing
    # to wait two minutes for. Anything else: it is starting.
    if [[ $status -eq 64 ]]; then end=0; fi
    if grep -q "is not running" "$said" && ((SECONDS >= 15)); then end=0; fi
    if ((SECONDS >= end)); then
      cat "$said" >&2
      [[ $status -eq 64 ]] || echo "Hatchet did not answer. See: docker compose logs hatchet-lite" >&2
      return 1
    fi
    [[ -n ${waiting:-} ]] || echo "Waiting for Hatchet to start…" >&2
    waiting=true
    sleep 2
  done
}

if [[ -n $remove ]]; then
  id="$(admin find "$remove")" || { echo "Nothing was removed." >&2; exit 1; }
  if [[ -z $id ]]; then
    echo "Hatchet has no tenant $remove: nothing is left to remove."
    exit 0
  fi
  if [[ -n $confirm ]]; then
    [[ $confirm == "$remove" ]] || { echo "--confirm names $confirm, not $remove. Nothing was removed." >&2; exit 1; }
  elif [[ -t 0 ]]; then
    echo "This revokes every token of the Hatchet tenant $remove and removes the tenant."
    read -r -p "Type $remove to remove it: " typed
    [[ $typed == "$remove" ]] || { echo "Nothing was removed." >&2; exit 1; }
  else
    echo "Without a terminal, pass --confirm $remove. Nothing was removed." >&2
    exit 1
  fi
  count="$(admin remove "$remove")" || exit 1
  echo "Removed the Hatchet tenant $remove, and revoked its tokens ($count)."
  echo "Hatchet refuses its tokens within a few minutes. Its runs stay in Hatchet's database"
  echo "until the retention drops them. The name is free for a new tenant."
  exit 0
fi

if [[ -n $tenant ]]; then
  if [[ -n $env_file ]]; then
    [[ -d $(dirname "$env_file") ]] || { echo "No directory for $env_file." >&2; exit 1; }
    # Each instance has a tenant and a file of its own; this one is the default tenant's.
    if [[ $env_file -ef $ENV_FILE ]]; then
      echo "--env-file names this Hatchet server's own .env: give the instance's file." >&2
      exit 1
    fi
  fi
  ENV_FILE="$env_file"
fi

if [[ -n $ENV_FILE && -f $ENV_FILE ]] && grep -qE '^HATCHET_CLIENT_TOKEN=.+' "$ENV_FILE" && [[ $force != true ]]; then
  if [[ -n $tenant ]]; then
    echo "HATCHET_CLIENT_TOKEN is already set in $ENV_FILE (use --force to replace it)."
  else
    echo "HATCHET_CLIENT_TOKEN is already set in .env (use --force to replace it)."
  fi
  exit 0
fi

# karta-app refuses the secrets of .env.example on a public address, but it doesn't see
# all of them: not PostgreSQL's superuser, Hatchet's dashboard and the storage's root key
# (D-223). A restore and a renewal (--force) go on, with the warning. The throwaway
# stacks of the tests copy deploy/ without the script.
if [[ -x scripts/fill-secrets.sh ]] && ! scripts/fill-secrets.sh --check && [[ $force != true ]]; then
  echo "No token was made. If this is a new installation without any data of yours, start over:" >&2
  echo "  docker compose down --volumes && scripts/fill-secrets.sh" >&2
  echo "Otherwise change them one by one: docs/operations.md, \"Replace a secret\"." >&2
  exit 1
fi

if [[ -n $tenant ]]; then
  TENANT_ID="$(admin tenant "$tenant")" || { echo "No token was made." >&2; exit 1; }
  [[ $TENANT_ID =~ ^[0-9a-f-]{36}$ ]] || { echo "Hatchet gave no tenant $tenant." >&2; exit 1; }
fi

# Just after its first start Hatchet writes its settings and fills its database, and refuses
# until then. So this tries again for two minutes, and shows only what the last try said.
token=""
end=$((SECONDS + 120))
while true; do
  token=$(docker compose exec -T hatchet-lite /hatchet-admin token create \
    --config /config --tenant-id "$TENANT_ID" --name kartacms --expiresIn "$((days * 24))h" \
    2>"$said" </dev/null | tail -n 1 | tr -d '\r') || true
  [[ $token == ey* ]] && break
  # Not even started, or stopped again: nothing to wait two minutes for.
  if grep -q "is not running" "$said" && ((SECONDS >= 15)); then end=0; fi
  if ((SECONDS >= end)); then
    cat "$said" >&2
    echo "Hatchet made no token. See: docker compose logs hatchet-lite" >&2
    exit 1
  fi
  [[ -n ${waiting:-} ]] || echo "Waiting for Hatchet to start…" >&2
  waiting=true
  sleep 2
done

if [[ -n $tenant && -z $ENV_FILE ]]; then
  echo "A token of the tenant $tenant, for $days days: set it as HATCHET_CLIENT_TOKEN in the instance's .env." >&2
  printf '%s\n' "$token"
  exit 0
fi

tmp=$(mktemp)
if [[ -f $ENV_FILE ]]; then grep -vE '^HATCHET_CLIENT_TOKEN=' "$ENV_FILE" > "$tmp" || true; fi
printf 'HATCHET_CLIENT_TOKEN=%s\n' "$token" >> "$tmp"
mv "$tmp" "$ENV_FILE"
if [[ -n $tenant ]]; then
  echo "Wrote HATCHET_CLIENT_TOKEN to $ENV_FILE, for $days days, for the tenant $tenant."
else
  echo "Wrote HATCHET_CLIENT_TOKEN to .env, for $days days. Now start the rest with it: docker compose up -d"
fi
