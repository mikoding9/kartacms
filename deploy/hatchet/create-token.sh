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
set -euo pipefail
cd "$(dirname "$0")/../.."

TENANT_ID="707d0855-80ab-4e1f-a156-f1c4546cbf52" # Hatchet's default tenant
ENV_FILE=.env

force=false
days=1825 # Hatchet's own default is 90 days, and it doesn't say when a token ends.
while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) force=true ;;
    --days)
      days="${2:-}"
      [[ $days =~ ^[1-9][0-9]{0,4}$ ]] || { echo "--days needs a number from 1 to 99999" >&2; exit 2; }
      shift
      ;;
    *) echo "Unknown option $1. Usage: $0 [--force] [--days N]" >&2; exit 2 ;;
  esac
  shift
done

[[ -f $ENV_FILE ]] || { echo "No .env file: copy .env.example to .env first." >&2; exit 1; }

services="$(docker compose config --services 2>/dev/null)" || services=""
grep -qx hatchet-lite <<<"$services" || {
  echo "Hatchet Lite is not part of this Compose setup (COMPOSE_FILE in .env). With Hatchet" >&2
  echo "elsewhere (e.g. Hatchet Cloud), create the token there and set HATCHET_CLIENT_TOKEN." >&2
  exit 1
}

if grep -qE '^HATCHET_CLIENT_TOKEN=.+' "$ENV_FILE" && [[ $force != true ]]; then
  echo "HATCHET_CLIENT_TOKEN is already set in .env (use --force to replace it)."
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

# Just after its first start Hatchet writes its settings and fills its database, and refuses
# until then. So this tries again for two minutes, and shows only what the last try said.
said=$(mktemp)
trap 'rm -f "$said"' EXIT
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

tmp=$(mktemp)
grep -vE '^HATCHET_CLIENT_TOKEN=' "$ENV_FILE" > "$tmp" || true
printf 'HATCHET_CLIENT_TOKEN=%s\n' "$token" >> "$tmp"
mv "$tmp" "$ENV_FILE"
echo "Wrote HATCHET_CLIENT_TOKEN to .env, for $days days. Now start the rest with it: docker compose up -d"
