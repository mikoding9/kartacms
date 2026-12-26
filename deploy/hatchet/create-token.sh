#!/usr/bin/env bash
# Creates a Hatchet API token for kartaCMS and stores it in .env as
# HATCHET_CLIENT_TOKEN. Run once, after `docker compose up -d hatchet-lite` and
# before the rest: karta-app and karta-worker don't start without a token. Re-run
# with --force to replace an existing token.
set -euo pipefail
cd "$(dirname "$0")/../.."

TENANT_ID="707d0855-80ab-4e1f-a156-f1c4546cbf52" # Hatchet's default tenant
ENV_FILE=.env

[[ -f $ENV_FILE ]] || { echo "No .env file: copy .env.example to .env first." >&2; exit 1; }

services="$(docker compose config --services 2>/dev/null)" || services=""
grep -qx hatchet-lite <<<"$services" || {
  echo "Hatchet Lite is not part of this Compose setup (COMPOSE_FILE in .env). With Hatchet" >&2
  echo "elsewhere (e.g. Hatchet Cloud), create the token there and set HATCHET_CLIENT_TOKEN." >&2
  exit 1
}

if grep -qE '^HATCHET_CLIENT_TOKEN=.+' "$ENV_FILE" && [[ ${1:-} != --force ]]; then
  echo "HATCHET_CLIENT_TOKEN is already set in .env (use --force to replace it)."
  exit 0
fi

# karta-app refuses the secrets of .env.example on a public address, but it doesn't see
# all of them: not PostgreSQL's superuser, Hatchet's dashboard and the storage's root key
# (D-223). A restore and a renewal (--force) go on, with the warning. The throwaway
# stacks of the tests copy deploy/ without the script.
if [[ -x scripts/fill-secrets.sh ]] && ! scripts/fill-secrets.sh --check && [[ ${1:-} != --force ]]; then
  echo "No token was made. If this is a new installation without any data of yours, start over:" >&2
  echo "  docker compose down --volumes && scripts/fill-secrets.sh" >&2
  echo "Otherwise change them one by one: docs/operations.md, \"Replace a secret\"." >&2
  exit 1
fi

token=$(docker compose exec -T hatchet-lite /hatchet-admin token create \
  --config /config --tenant-id "$TENANT_ID" --name kartacms | tail -n 1 | tr -d '\r')
[[ $token == ey* ]] || { echo "Unexpected output from hatchet-admin: $token" >&2; exit 1; }

tmp=$(mktemp)
grep -vE '^HATCHET_CLIENT_TOKEN=' "$ENV_FILE" > "$tmp" || true
printf 'HATCHET_CLIENT_TOKEN=%s\n' "$token" >> "$tmp"
mv "$tmp" "$ENV_FILE"
echo "Wrote HATCHET_CLIENT_TOKEN to .env. Now start the rest with it: docker compose up -d"
