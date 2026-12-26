#!/usr/bin/env bash
# Gives every secret in .env that still has its example value ("change-me…") a random
# one, for a new installation (D-223); KARTA_SECRETS_KEY gets 32 bytes in base64. It
# changes no other line and prints no value, and only you can read .env afterwards. Running it again is safe: it fills what is left.
#
# Usage: scripts/fill-secrets.sh            fill in .env
#        scripts/fill-secrets.sh --check    change nothing; exit 1 if KARTA_PUBLIC_APP_URL
#                                           is not on this machine and an example is left
#
# An installation that has data keeps its passwords: PostgreSQL, storage and Hatchet have
# them too, and a new one in .env alone would lock Karta out. The script takes it for one
# when HATCHET_CLIENT_TOKEN is set, or when Docker has a data volume of this Compose
# project (postgres-data, rustfs-data or hatchet-config). It then changes nothing and
# names what to change by hand: docs/operations.md, "Replace a secret".
#
# It also leaves alone, and names, what belongs to a service that runs elsewhere: the
# database passwords when KARTA_DATABASE_URL or HATCHET_DATABASE_URL is set, and the
# storage keys when KARTA_STORAGE_ENDPOINT is.
set -euo pipefail
cd "$(dirname "$0")/.."

die() {
  echo "fill-secrets: $*" >&2
  exit 1
}

check=false
case "${1:-}" in
  "") ;;
  --check) check=true ;;
  -h | --help)
    sed -n '2,/^set /p' "$0" | sed '$d; s/^# \{0,1\}//'
    exit 0
    ;;
  *) die "unknown option $1 (see --help)" ;;
esac

[[ -f .env ]] || die "no .env here: copy .env.example to .env first"

# The last value of NAME in .env, without quotes, as Compose takes it.
setting() {
  sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$1=//p" .env | tail -n 1 | tr -d "\"'\r" | sed 's/[[:space:]].*$//'
}

# Sets `name` to the setting that a line gives an example value; empty for any other line.
example='^[[:space:]]*(export[[:space:]]+)?([A-Z][A-Z0-9_]*)=["'\'']?[Cc][Hh][Aa][Nn][Gg][Ee]-[Mm][Ee]'
example_in() {
  name=""
  if [[ $1 =~ $example ]]; then name="${BASH_REMATCH[2]}"; fi
}

database_elsewhere="$(setting KARTA_DATABASE_URL)"
hatchet_database_elsewhere="$(setting HATCHET_DATABASE_URL)"
storage_elsewhere="$(setting KARTA_STORAGE_ENDPOINT)"
elsewhere() {
  case "$1" in
    HATCHET_DB_PASSWORD) [[ -n "$hatchet_database_elsewhere" ]] ;;
    KARTA_*_DB_PASSWORD) [[ -n "$database_elsewhere" ]] ;;
    KARTA_*STORAGE_*SECRET_KEY) [[ -n "$storage_elsewhere" ]] ;;
    *) false ;;
  esac
}

fill=()
keep=()
while IFS= read -r line || [[ -n "$line" ]]; do
  example_in "$line"
  if [[ -z "$name" ]]; then continue; fi
  if elsewhere "$name"; then keep+=("$name"); else fill+=("$name"); fi
done <.env

if [[ "$check" == true ]]; then
  host="$(setting KARTA_PUBLIC_APP_URL | sed -E 's#^[A-Za-z]+://##; s#[/?].*$##; s#:[0-9]*$##' | tr '[:upper:]' '[:lower:]')"
  [[ ! "$host" =~ ^(([a-z0-9-]+\.)*localhost|127(\.[0-9]{1,3}){3}|\[::1\])$ ]] || exit 0
  [[ ${#fill[@]} -gt 0 ]] || exit 0
  echo "fill-secrets: these settings in .env still have their example value, which anyone can read:" >&2
  printf '  %s\n' "${fill[@]}" >&2
  exit 1
fi

# From here on only the owner reads the file, whatever else happens.
chmod 600 .env

left_alone() {
  [[ ${#keep[@]} -gt 0 ]] || return 0
  echo "Left as they are, because they belong to a service that runs elsewhere:"
  printf '  %s\n' "${keep[@]}"
  echo "If Karta uses them, put in the values that the service has."
}

if [[ ${#fill[@]} -eq 0 ]]; then
  echo "No secret in .env to fill in."
  left_alone
  exit 0
fi

# --- Is there data already? ------------------------------------------------------------
installed=""
if [[ -n "$(setting HATCHET_CLIENT_TOKEN)" ]]; then
  installed="HATCHET_CLIENT_TOKEN is set"
else
  command -v docker >/dev/null || die "docker is required, to see whether this installation has data. Nothing was changed"
  # Only the project's name is kept: the rest of this output holds the settings.
  project="$(docker compose config 2>/dev/null | sed -n 's/^name: //p')" || project=""
  [[ -n "$project" ]] || die "docker compose can't read this setup (try: docker compose config --quiet). Nothing was changed"
  volumes="$(docker volume ls -q)" || die "Docker does not answer, so this can't see whether there is data. Nothing was changed"
  for volume in postgres-data rustfs-data hatchet-config; do
    if grep -qxF "${project}_$volume" <<<"$volumes"; then installed="Docker has the volume ${project}_$volume"; fi
  done
fi
if [[ -n "$installed" ]]; then
  {
    echo "fill-secrets: nothing was changed. This installation has data ($installed), and its"
    echo "services know the passwords. These settings still have their example value:"
    printf '  %s\n' "${fill[@]}"
    echo 'Change them one by one: docs/operations.md, "Replace a secret".'
  } >&2
  exit 1
fi

# --- Fill in ---------------------------------------------------------------------------
random() {
  local value
  # The key that encrypts stored secrets is 32 bytes in base64, not a password.
  if [[ "$1" == KARTA_SECRETS_KEY ]]; then
    value="$(head -c 32 /dev/urandom | base64 | tr -d ' \n')"
    [[ ${#value} -eq 44 ]] || die "no random numbers from /dev/urandom. Nothing was changed"
    printf '%s' "$value"
    return
  fi
  value="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
  [[ ${#value} -eq 48 ]] || die "no random numbers from /dev/urandom. Nothing was changed"
  # Hatchet wants upper case, lower case and a digit.
  if [[ "$1" == HATCHET_ADMIN_PASSWORD ]]; then value+="Aa1"; fi
  printf '%s' "$value"
}

umask 077
new="$(mktemp .env.XXXXXX)"
trap 'rm -f "$new"' EXIT
while IFS= read -r line || [[ -n "$line" ]]; do
  example_in "$line"
  if [[ -n "$name" ]] && ! elsewhere "$name"; then
    value="$(random "$name")"
    line="$name=$value"
  fi
  printf '%s\n' "$line"
done <.env >"$new"
# Written into the file that is there, so that it keeps its owner, also under sudo.
cat "$new" >.env

echo "Filled in, each with a random value of its own:"
printf '  %s\n' "${fill[@]}"
echo "They are in .env, which only you can read now. Keep a copy somewhere safe."
left_alone
if [[ -f .env.dev ]] && grep -qi 'change-me' .env.dev; then
  echo "Put the same database passwords into .env.dev."
fi
