#!/usr/bin/env bash
# Creates the bucket on an S3-compatible store someone else runs, and sets the
# CORS rules browsers need, as rustfs-init does for the bundled RustFS (D-144).
# kartaCMS itself never manages bucket settings (rule 5); this is the
# deployment's side. Skip it if you set the bucket up in the provider's console.
#
# Usage: scripts/storage-setup.sh [--rustfs-keys]
#
#   --rustfs-keys   the endpoint is a RustFS: also make the limited keys that .env names
#                   (D-221), as rustfs-init does. Run it once for each instance, with
#                   that instance's .env, where several share one RustFS.
#
# Reads from .env: KARTA_STORAGE_ENDPOINT, KARTA_STORAGE_BUCKET,
# KARTA_STORAGE_REGION, KARTA_STORAGE_CORS_ORIGINS and a key that may create the
# bucket and set its CORS rules: KARTA_STORAGE_ADMIN_ACCESS_KEY and
# KARTA_STORAGE_ADMIN_SECRET_KEY, or else KARTA_STORAGE_ACCESS_KEY and its secret.
# AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in the environment go before both, for
# an admin key that is kept nowhere. The AWS CLI runs in a container.
set -euo pipefail
cd "$(dirname "$0")/.."

die() {
  echo "error: $*" >&2
  exit 1
}

export RUSTFS_KEYS=false
case "${1:-}" in
  "") ;;
  --rustfs-keys) RUSTFS_KEYS=true ;;
  *) die "unknown option $1; the only one is --rustfs-keys" ;;
esac
command -v docker >/dev/null || die "docker is required"
[[ -f .env ]] || die "no .env here; copy .env.example to .env first"
admin_key="${AWS_ACCESS_KEY_ID:-}"
admin_secret="${AWS_SECRET_ACCESS_KEY:-}"
set -a
# shellcheck disable=SC1091
. ./.env
set +a
for name in KARTA_STORAGE_ENDPOINT KARTA_STORAGE_BUCKET KARTA_STORAGE_CORS_ORIGINS; do
  [[ -n "${!name:-}" ]] || die "$name is not set in .env"
done
export S3_ENDPOINT="$KARTA_STORAGE_ENDPOINT"
admin_key="${admin_key:-${KARTA_STORAGE_ADMIN_ACCESS_KEY:-}}"
admin_secret="${admin_secret:-${KARTA_STORAGE_ADMIN_SECRET_KEY:-}}"
export AWS_ACCESS_KEY_ID="${admin_key:-${KARTA_STORAGE_ACCESS_KEY:?KARTA_STORAGE_ACCESS_KEY is not set in .env}}"
export AWS_SECRET_ACCESS_KEY="${admin_secret:-${KARTA_STORAGE_SECRET_KEY:?KARTA_STORAGE_SECRET_KEY is not set in .env}}"
export AWS_DEFAULT_REGION="${KARTA_STORAGE_REGION:-us-east-1}"
# AWS wants the region named when a bucket is created outside us-east-1.
if [[ "$AWS_DEFAULT_REGION" != us-east-1 ]]; then
  export S3_LOCATION_CONSTRAINT="$AWS_DEFAULT_REGION"
fi

# The same AWS CLI image as rustfs-init.
image="$(sed -n 's/^    image: \(amazon\/aws-cli:.*\)$/\1/p' deploy/compose/compose.storage.yaml)"
[[ -n "$image" ]] || die "no aws-cli image in deploy/compose/compose.storage.yaml"

keys=()
if [[ "$RUSTFS_KEYS" == true ]]; then
  for side in STORAGE WORKER_STORAGE BACKUP_STORAGE; do
    keys+=(-e "KARTA_${side}_ACCESS_KEY" -e "KARTA_${side}_SECRET_KEY")
  done
fi
docker run --rm --add-host host.docker.internal:host-gateway \
  -e S3_ENDPOINT -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION \
  -e S3_LOCATION_CONSTRAINT -e KARTA_STORAGE_BUCKET -e KARTA_STORAGE_CORS_ORIGINS \
  -e RUSTFS_KEYS -e KARTA_STORAGE_PREFIX ${keys[@]+"${keys[@]}"} \
  -v "$PWD/deploy/rustfs/init.sh:/init.sh:ro" -v "$PWD/deploy/storage:/policies:ro" \
  --entrypoint /bin/sh "$image" /init.sh
