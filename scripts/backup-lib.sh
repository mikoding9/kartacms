# Shared by scripts/backup.sh and scripts/restore.sh (D-130, D-131). Sourced, not run.
# Reads the Compose deployment's settings from .env without printing them.

# The rclone image, pinned (D-130): one static binary that speaks to any S3-compatible store.
RCLONE_IMAGE="rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134"

die() {
  echo "error: $*" >&2
  exit 1
}
say() { echo "==> $*"; }

# load_env FILE: exports the settings in FILE (a .env) into this shell.
load_env() {
  [[ -f "$1" ]] || die "no $1 here; run from the repository's directory with its .env"
  # As in Compose, COMPOSE_FILE and COMPOSE_PROJECT_NAME set in the shell win over the file.
  local shell_file="${COMPOSE_FILE-}" shell_project="${COMPOSE_PROJECT_NAME-}"
  set -a
  # shellcheck disable=SC1090
  . "$1"
  set +a
  [[ -z "$shell_file" ]] || export COMPOSE_FILE="$shell_file"
  [[ -z "$shell_project" ]] || export COMPOSE_PROJECT_NAME="$shell_project"
  : "${KARTA_STORAGE_BUCKET:?KARTA_STORAGE_BUCKET is not set in $1}"
  # The backup's own key reads, lists and writes under the prefix (D-221). Without one,
  # the one key that a small install has for everything.
  if [[ -n "${KARTA_BACKUP_STORAGE_ACCESS_KEY:-}${KARTA_BACKUP_STORAGE_SECRET_KEY:-}" ]]; then
    backup_key_name=KARTA_BACKUP_STORAGE_ACCESS_KEY
    : "${KARTA_BACKUP_STORAGE_ACCESS_KEY:?KARTA_BACKUP_STORAGE_ACCESS_KEY is not set in $1, but its secret is}"
    : "${KARTA_BACKUP_STORAGE_SECRET_KEY:?KARTA_BACKUP_STORAGE_SECRET_KEY is not set in $1, but its access key is}"
  else
    backup_key_name=KARTA_STORAGE_ACCESS_KEY
    KARTA_BACKUP_STORAGE_ACCESS_KEY="${KARTA_STORAGE_ACCESS_KEY:?KARTA_STORAGE_ACCESS_KEY is not set in $1}"
    KARTA_BACKUP_STORAGE_SECRET_KEY="${KARTA_STORAGE_SECRET_KEY:?KARTA_STORAGE_SECRET_KEY is not set in $1}"
  fi
  data_schema="${KARTA_DATA_SCHEMA:-karta_data}"
  [[ "$data_schema" =~ ^[a-z_][a-z0-9_]*$ ]] || die "KARTA_DATA_SCHEMA must be a plain lower-case name"
}

# bundled SERVICE: true when the Compose files in use (COMPOSE_FILE, D-144) hold SERVICE.
bundled() {
  local services
  # Captured first: grep -q stopping early would fail the pipeline under pipefail.
  services="$(docker compose config --services 2>/dev/null)" || return 1
  grep -qx "$1" <<<"$services"
}

# need_bundled_postgres: stops unless this Compose setup runs PostgreSQL itself.
need_bundled_postgres() {
  bundled postgres ||
    die "PostgreSQL is not part of this Compose setup (COMPOSE_FILE); back up and restore a PostgreSQL someone else runs with their tools (docs/operations.md)"
}

# running SERVICE: true when the Compose service has a running container.
running() {
  [[ -n "$(docker compose ps --status running -q "$1" 2>/dev/null)" ]]
}

# psql_super ARGS...: psql as the PostgreSQL superuser inside the postgres container.
psql_super() {
  docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -X -q -U postgres "$@"
}

# The Docker network of the postgres container, where rustfs resolves by name.
compose_network() {
  local id
  id="$(docker compose ps -q postgres)"
  [[ -n "$id" ]] || die "the postgres service is not running"
  docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$id" | head -n 1
}

# The storage endpoint as rclone sees it from the Compose network: the bundled RustFS
# by its service name when it runs and KARTA_STORAGE_ENDPOINT is unset or points at it,
# otherwise KARTA_STORAGE_ENDPOINT (a provider's S3). KARTA_BACKUP_STORAGE_ENDPOINT
# overrides both.
storage_endpoint() {
  if [[ -n "${KARTA_BACKUP_STORAGE_ENDPOINT:-}" ]]; then
    echo "$KARTA_BACKUP_STORAGE_ENDPOINT"
  elif running rustfs && [[ -z "${KARTA_STORAGE_ENDPOINT:-}" || "${KARTA_STORAGE_ENDPOINT:-}" =~ ^https?://(127\.0\.0\.1|localhost|rustfs)(:[0-9]+)?/?$ ]]; then
    echo "http://rustfs:9000"
  else
    [[ -n "${KARTA_STORAGE_ENDPOINT:-}" ]] ||
      die "the bundled RustFS is not running and KARTA_STORAGE_ENDPOINT is not set"
    echo "$KARTA_STORAGE_ENDPOINT"
  fi
}

# The bucket and prefix as an rclone path on the `karta` remote, never the bucket root
# unless the prefix is empty (rule 5). It ends with "/": without it rclone first asks
# whether the prefix is a file, and the backup's key may only ask for what is under it.
storage_path() {
  local prefix="${KARTA_STORAGE_PREFIX:-}"
  prefix="${prefix#/}"
  prefix="${prefix%/}"
  if [[ -n "$prefix" ]]; then
    echo "karta:$KARTA_STORAGE_BUCKET/$prefix/"
  else
    echo "karta:$KARTA_STORAGE_BUCKET/"
  fi
}

# rclone LOCAL_DIR ARGS...: runs rclone in a container with LOCAL_DIR mounted at /data.
# Credentials travel as environment variables, never on a command line.
rclone_run() {
  local dir="$1"
  shift
  RCLONE_CONFIG_KARTA_TYPE=s3 \
    RCLONE_CONFIG_KARTA_PROVIDER=Other \
    RCLONE_CONFIG_KARTA_ACCESS_KEY_ID="$KARTA_BACKUP_STORAGE_ACCESS_KEY" \
    RCLONE_CONFIG_KARTA_SECRET_ACCESS_KEY="$KARTA_BACKUP_STORAGE_SECRET_KEY" \
    RCLONE_CONFIG_KARTA_REGION="${KARTA_STORAGE_REGION:-us-east-1}" \
    RCLONE_CONFIG_KARTA_ENDPOINT="$(storage_endpoint)" \
    RCLONE_CONFIG_KARTA_FORCE_PATH_STYLE=true \
    RCLONE_CONFIG_KARTA_NO_CHECK_BUCKET=true \
    docker run --rm --network "$(compose_network)" --user "$(id -u):$(id -g)" \
    -e RCLONE_CONFIG_KARTA_TYPE -e RCLONE_CONFIG_KARTA_PROVIDER \
    -e RCLONE_CONFIG_KARTA_ACCESS_KEY_ID -e RCLONE_CONFIG_KARTA_SECRET_ACCESS_KEY \
    -e RCLONE_CONFIG_KARTA_REGION -e RCLONE_CONFIG_KARTA_ENDPOINT \
    -e RCLONE_CONFIG_KARTA_FORCE_PATH_STYLE -e RCLONE_CONFIG_KARTA_NO_CHECK_BUCKET \
    -e RCLONE_CONFIG=/tmp/rclone.conf -e HOME=/tmp \
    -v "$dir:/data" "$RCLONE_IMAGE" "$@"
}

# storage_refused WHAT: stops, naming the setting and never the key.
storage_refused() {
  die "the key in $backup_key_name may not $1. Backups need a key that lists, reads and writes under the prefix: KARTA_BACKUP_STORAGE_ACCESS_KEY (docs/operations.md, \"Storage keys\")"
}
