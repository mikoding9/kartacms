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
  set -a
  # shellcheck disable=SC1090
  . "$1"
  set +a
  : "${KARTA_STORAGE_BUCKET:?KARTA_STORAGE_BUCKET is not set in $1}"
  : "${KARTA_STORAGE_ACCESS_KEY:?KARTA_STORAGE_ACCESS_KEY is not set in $1}"
  : "${KARTA_STORAGE_SECRET_KEY:?KARTA_STORAGE_SECRET_KEY is not set in $1}"
  data_schema="${KARTA_DATA_SCHEMA:-karta_data}"
  [[ "$data_schema" =~ ^[a-z_][a-z0-9_]*$ ]] || die "KARTA_DATA_SCHEMA must be a plain lower-case name"
}

# running SERVICE: true when the Compose service has a running container (any profile).
running() {
  [[ -n "$(docker compose --profile prod --profile dev ps --status running -q "$1" 2>/dev/null)" ]]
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
# by its service name when it runs and .env points at it on this machine, otherwise
# KARTA_STORAGE_ENDPOINT. KARTA_BACKUP_STORAGE_ENDPOINT overrides both.
storage_endpoint() {
  if [[ -n "${KARTA_BACKUP_STORAGE_ENDPOINT:-}" ]]; then
    echo "$KARTA_BACKUP_STORAGE_ENDPOINT"
  elif running rustfs && [[ "${KARTA_STORAGE_ENDPOINT:-}" =~ ^https?://(127\.0\.0\.1|localhost|rustfs)(:[0-9]+)?/?$ ]]; then
    echo "http://rustfs:9000"
  else
    [[ -n "${KARTA_STORAGE_ENDPOINT:-}" ]] || die "KARTA_STORAGE_ENDPOINT is not set"
    echo "$KARTA_STORAGE_ENDPOINT"
  fi
}

# The bucket and prefix as an rclone path on the `karta` remote, never the bucket root
# unless the prefix is empty (rule 5).
storage_path() {
  local prefix="${KARTA_STORAGE_PREFIX:-}"
  prefix="${prefix#/}"
  prefix="${prefix%/}"
  if [[ -n "$prefix" ]]; then
    echo "karta:$KARTA_STORAGE_BUCKET/$prefix"
  else
    echo "karta:$KARTA_STORAGE_BUCKET"
  fi
}

# rclone LOCAL_DIR ARGS...: runs rclone in a container with LOCAL_DIR mounted at /data.
# Credentials travel as environment variables, never on a command line.
rclone_run() {
  local dir="$1"
  shift
  RCLONE_CONFIG_KARTA_TYPE=s3 \
    RCLONE_CONFIG_KARTA_PROVIDER=Other \
    RCLONE_CONFIG_KARTA_ACCESS_KEY_ID="$KARTA_STORAGE_ACCESS_KEY" \
    RCLONE_CONFIG_KARTA_SECRET_ACCESS_KEY="$KARTA_STORAGE_SECRET_KEY" \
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
