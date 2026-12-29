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
#          scripts/db-setup.sh --instance NAME [--connection-limit N]
#          scripts/db-setup.sh --remove-instance NAME [--confirm NAME]
#
#   KARTA_DB_ADMIN_URL  a role that may create roles and databases, and the
#                       PostGIS extension (the provider's admin role). Taken from
#                       the environment so the password stays off command lines:
#                       psql gets it apart from the address, in its environment.
#                       In the password, write @ : / ? # % and a space percent-encoded
#                       (%40 %3A %2F %3F %23 %25 %20). A string of keywords
#                       (host=... user=...) is taken too, when it has no password.
#   --no-hatchet        no hatchet role and database (Hatchet keeps its data
#                       elsewhere, e.g. Hatchet Cloud).
#   --instance NAME     one of several instances of kartaCMS on this server (D-209):
#                       the database NAME and the logins NAME_owner, NAME_app and
#                       NAME_worker, which reach no other instance. Run it once per
#                       instance, each with its own .env. Not on a server that has a
#                       single install. Every login on the server can see the name.
#                       Hatchet is not set up: give each instance its own tenant.
#   --connection-limit N  with --instance: at most N connections for NAME_app and for
#                       NAME_worker each. Run it again with another N to change it.
#   --remove-instance NAME  drop the database NAME and its three logins, as --instance
#                       made them (D-255). It can't be undone: dump the database first.
#                       Stop the instance's containers before: it refuses while anyone
#                       is connected. It asks you to type the name; without a terminal,
#                       pass --confirm NAME. It needs no .env, and runs as the role that
#                       made the instance or as a superuser. The groups karta_app and
#                       karta_worker stay, as do the instance's files in object storage,
#                       its Hatchet tenant, its backups and its .env.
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

# The name of an instance: room for _worker within PostgreSQL's 63 characters, and
# quotes are never needed.
instance_name() {
  [[ "$2" =~ ^[a-z][a-z0-9_]{0,55}$ ]] ||
    die "$1 needs a name of lower-case letters, digits and _, starting with a letter, at most 56 characters"
  case "$2" in
    karta | hatchet | postgres | template* | pg_*) die "$1 can't be called $2" ;;
  esac
}

hatchet=true
no_hatchet=false
instance=""
connection_limit=""
remove=""
confirm=""
confirm_given=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-hatchet)
      hatchet=false
      no_hatchet=true
      ;;
    --instance)
      instance="${2:-}"
      instance_name --instance "$instance"
      hatchet=false
      shift
      ;;
    --remove-instance)
      remove="${2:-}"
      instance_name --remove-instance "$remove"
      shift
      ;;
    --confirm)
      [[ $# -ge 2 ]] || die "--confirm needs the name of the instance"
      confirm="$2"
      confirm_given=true
      shift
      ;;
    --connection-limit)
      connection_limit="${2:-}"
      [[ "$connection_limit" =~ ^[1-9][0-9]{0,4}$ ]] || die "--connection-limit needs a number from 1"
      shift
      ;;
    -h | --help)
      # The comment at the top, up to the first line of code.
      sed -n '2,/^set /p' "$0" | sed '$d; s/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
  shift
done
[[ -z "$connection_limit" || -n "$instance" ]] || die "--connection-limit goes with --instance"
if [[ -n "$remove" ]]; then
  [[ -z "$instance" && -z "$connection_limit" && "$no_hatchet" == false ]] ||
    die "--remove-instance goes alone: not with --instance, --connection-limit or --no-hatchet"
else
  [[ "$confirm_given" == false ]] || die "--confirm goes with --remove-instance"
fi

command -v docker >/dev/null || die "docker is required"
[[ -n "${KARTA_DB_ADMIN_URL:-}" ]] || die "set KARTA_DB_ADMIN_URL to an admin role's postgresql:// URL (see --help)"

# psql from the bundled database's image (KARTA_POSTGRES_IMAGE, which the setup
# also takes from .env, or the postgres block's default). Its input is the SQL to
# run; its arguments go to psql.
#
# The admin's password is never on a command line, where every user of a machine can
# read it (`ps`): not on docker's, and not on psql's inside the container, which the
# machine that runs Docker lists too. psql gets the address without the password, and
# the password as PGPASSWORD in its environment, which only its own user and root can
# read. Docker takes both from this script's environment (-e NAME, without a value).
admin_psql() {
  local image
  local -a pass=(-e KARTA_PSQL_URL)
  local -x KARTA_PSQL_URL="$admin_url"
  if [[ -n "$admin_password" ]]; then
    local -x PGPASSWORD="$admin_password"
    pass+=(-e PGPASSWORD)
  fi
  image="${KARTA_POSTGRES_IMAGE:-$(sed -n 's/^ *image: ${KARTA_POSTGRES_IMAGE:-\(.*\)}$/\1/p' deploy/compose/compose.postgres.yaml)}"
  [[ -n "$image" ]] || die "no PostgreSQL image in deploy/compose/compose.postgres.yaml"
  docker run --rm -i --add-host host.docker.internal:host-gateway \
    "${pass[@]}" "$image" \
    sh -c 'exec psql -X -q -v ON_ERROR_STOP=1 "$@" "$KARTA_PSQL_URL"' psql "$@"
}

# without_password URL: the address without its password in $admin_url, and the password
# in $admin_password (empty when the address has none). It reads the address as libpq
# does: the password is between the first ":" and the first "@", when that "@" comes
# before any "/", or it is the value of `password` after the "?". Either way it is
# percent-encoded. Everything else stays as it is, for libpq to read.
without_password() {
  local url="$1" scheme rest info query kept="" part encoded="" found=false
  admin_url="$url"
  admin_password=""
  case "$url" in
    postgresql://*) scheme=postgresql:// ;;
    postgres://*) scheme=postgres:// ;;
    *)
      # A string of keywords (host=... dbname=...) goes to psql as it is.
      [[ ! "$url" =~ (^|[[:space:]])password[[:space:]]*= ]] ||
        die "KARTA_DB_ADMIN_URL has a password but is no postgresql:// URL: write it as postgresql://user:password@host:port/database"
      return 0
      ;;
  esac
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
        # As in libpq, this one wins over the one before the "@".
        encoded="${part#password=}"
        found=true
      elif [[ -n "$part" ]]; then
        kept="$kept${kept:+&}$part"
      fi
    done
    rest="$rest${kept:+?$kept}"
  fi
  [[ "$found" == true ]] || return 0
  if [[ "$encoded" =~ %([^0-9A-Fa-f]|[0-9A-Fa-f][^0-9A-Fa-f]|[0-9A-Fa-f]?$) || "$encoded" == *%00* ]]; then
    die "the password in KARTA_DB_ADMIN_URL has a % that is not followed by two hexadecimal digits: write % itself as %25"
  fi
  [[ ! "$encoded" =~ [[:space:]] ]] ||
    die "the password in KARTA_DB_ADMIN_URL has a space: write it as %20"
  admin_url="$scheme$rest"
  # %b reads \xHH; a backslash of the password itself is doubled first.
  encoded="${encoded//\\/\\\\}"
  printf -v admin_password '%b' "${encoded//%/\\x}"
}
without_password "$KARTA_DB_ADMIN_URL"

if [[ -n "$remove" ]]; then
  logins="${remove}_owner, ${remove}_app and ${remove}_worker"
  # remove_sql [remove]: look at the instance, and with `remove` drop it. The answer
  # is in $out, as deploy/postgres/remove-instance.sql describes, and psql's status
  # in $status.
  remove_sql() {
    status=0
    out="$({
      echo "\\set instance $remove"
      if [[ "${1:-}" == remove ]]; then echo "\\set remove 1"; fi
      cat deploy/postgres/remove-instance.sql
    } | admin_psql -At 2>&1)" || status=$?
    # The last state counts: with `remove`, sessions comes after database.
    state="$(sed -n 's/^state=//p' <<<"$out" | tail -n 1)"
    refusal="$(sed -n 's/^refuse://p' <<<"$out" | head -n 1)"
    step="$(sed -n 's/^step=//p' <<<"$out" | tail -n 1)"
  }
  # What PostgreSQL said, without the lines that are the script's own.
  said() { grep -v -e '^state=' -e '^step=' <<<"$out" || true; }
  stop_first() {
    cat >&2 <<EOF
Stop this instance's containers on every machine that runs one
(docker compose stop karta-app karta-worker, and karta-background where there is one),
close any psql or pooler that is connected to the database, and run this again.
EOF
  }
  # What every run finds first, and refuses before it asks or changes anything.
  look() {
    remove_sql "$@"
    if [[ "$state" == nothing ]]; then
      echo "Nothing is left of the instance $remove: no database and no logins."
      exit 0
    fi
    [[ -z "$refusal" ]] || die "\"$remove\" is not an instance made by --instance: $refusal. Nothing removed."
    case "$state" in
      connected)
        die "KARTA_DB_ADMIN_URL connects to the database $remove itself; connect to another one, such as postgres. Nothing removed."
        ;;
      not-owner)
        die "only the role that made the instance $remove, or a superuser, can remove it. Nothing removed."
        ;;
      database | logins | sessions) ;;
      *)
        said >&2
        die "could not look at the instance $remove. Nothing removed."
        ;;
    esac
  }

  look
  [[ "$status" -eq 0 ]] || {
    said >&2
    die "could not look at the instance $remove. Nothing removed."
  }
  if [[ "$state" == database ]]; then
    what="the database $remove with all its data, and the logins $logins"
  else
    what="the logins $logins (the database $remove is already gone)"
  fi
  if [[ "$confirm_given" == false ]]; then
    [[ -t 0 ]] || die "without a terminal, --remove-instance $remove needs --confirm $remove: nothing removed"
    echo "This drops $what. It can't be undone."
    read -r -p "Type $remove to remove it: " confirm
  fi
  [[ "$confirm" == "$remove" ]] || {
    [[ "$confirm_given" == true ]] || die "that is not $remove: nothing removed"
    die "--confirm says $confirm, not $remove: nothing removed"
  }

  look remove
  if [[ "$state" == sessions ]]; then
    echo "error: the database $remove has open sessions. Nothing removed." >&2
    said >&2
    stop_first
    exit 1
  fi
  if [[ "$status" -ne 0 ]]; then
    case "$step" in
      database)
        said >&2
        if grep -q 'is being accessed by other users' <<<"$out"; then
          echo "error: a session opened on the database $remove meanwhile. Nothing removed." >&2
          stop_first
          exit 1
        fi
        die "PostgreSQL would not drop the database $remove. Nothing removed."
        ;;
      logins)
        if [[ "$state" == database ]]; then
          echo "error: the database $remove is removed, but its logins are not." >&2
        else
          echo "error: the logins of $remove are not removed." >&2
        fi
        said >&2
        if grep -q 'some objects depend on it' <<<"$out"; then
          cat >&2 <<EOF
The logins are still used in the databases that PostgreSQL names above. In each of
them, as its owner or a superuser, give what they own to another role
(REASSIGN OWNED BY ... TO ...) and revoke what they were granted. Then run this
again: it finishes the removal.
EOF
        else
          echo "Mend what PostgreSQL names above, then run this again: it finishes the removal." >&2
        fi
        exit 1
        ;;
      *)
        said >&2
        die "could not remove the instance $remove. Nothing removed."
        ;;
    esac
  fi
  [[ "$step" == done ]] || {
    said >&2
    die "could not tell whether the instance $remove is removed; run this again to see what is left"
  }
  if [[ "$state" == database ]]; then
    echo "The instance $remove is removed: its database and the logins $logins."
  else
    echo "The instance $remove is removed: the logins $logins. Its database was already gone."
  fi
  echo "Not removed: its files in object storage, its Hatchet tenant, its backups and its .env."
  exit 0
fi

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
  if [[ "$hatchet" == true ]]; then echo "\\set hatchet_pw $(quote "$HATCHET_DB_PASSWORD")"; fi
  if [[ -n "$instance" ]]; then echo "\\set instance $instance"; fi
  if [[ -n "$connection_limit" ]]; then echo "\\set connection_limit $connection_limit"; fi
  cat deploy/postgres/setup.sql
} | admin_psql

if [[ -n "$instance" ]]; then
  cat <<EOF
The instance $instance is set up. Its three addresses in .env, with this server's host and port:
  KARTA_DATABASE_URL            role ${instance}_app, KARTA_APP_DB_PASSWORD
  KARTA_MIGRATION_DATABASE_URL  role ${instance}_owner, KARTA_OWNER_DB_PASSWORD
  KARTA_WORKER_DATABASE_URL     role ${instance}_worker, KARTA_WORKER_DB_PASSWORD
each postgresql://<role>:<password>@<host>:<port>/$instance
EOF
else
  echo "kartaCMS's roles, databases and schemas are set up."
fi
