#!/usr/bin/env bash
# Builds the deploy bundle a release attaches (D-147): what running kartaCMS
# from the published images needs, without the repository. The Compose
# presets and blocks (not the development ones), the Caddy, PostgreSQL, RustFS
# and Hatchet files they mount, the operations scripts, and .env.example set to
# deploy/compose.yaml and this version's images.
#
# Usage: scripts/deploy-bundle.sh VERSION [OUT_DIR]
#   Writes OUT_DIR/kartacms-deploy-VERSION.tar.gz (OUT_DIR defaults to dist),
#   which unpacks into kartacms-VERSION/.
set -euo pipefail
export COPYFILE_DISABLE=1 # no macOS metadata files in the archive

die() { echo "deploy-bundle: $*" >&2; exit 1; }

version="${1:-}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || die "usage: $0 X.Y.Z [OUT_DIR]"
out="${2:-dist}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

files=(
  LICENSE
  deploy/compose.yaml deploy/compose.external-s3.yaml deploy/compose.full.yaml deploy/compose.utils.yaml
  deploy/compose.hatchet.yaml deploy/compose.storage.yaml
  deploy/compose.worker.yaml deploy/compose.app.yaml deploy/compose.background.yaml
  deploy/compose.tool-example.yaml
  deploy/compose/compose.postgres.yaml deploy/compose/compose.storage.yaml deploy/compose/compose.hatchet.yaml
  deploy/compose/compose.worker.yaml deploy/compose/compose.app.yaml deploy/compose/compose.background.yaml
  deploy/compose/compose.caddy.yaml
  deploy/caddy deploy/postgres deploy/rustfs deploy/storage deploy/hatchet
  scripts/backup.sh scripts/restore.sh scripts/backup-lib.sh
  scripts/fill-secrets.sh scripts/db-setup.sh scripts/storage-setup.sh
)

name="kartacms-$version"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/$name"
tar -cf - "${files[@]}" | tar -xf - -C "$stage/$name"

# .env.example: the singlepack preset, this version's images, and the
# production-like check's addresses until the operator sets real ones.
env_out="$stage/$name/.env.example"
sed -e 's#^COMPOSE_FILE=.*#COMPOSE_FILE=deploy/compose.yaml#' \
  -e "s#^\# KARTA_VERSION=.*#KARTA_VERSION=$version#" \
  -e 's#^KARTA_PUBLIC_APP_URL=.*#KARTA_PUBLIC_APP_URL=http://app.localhost#' \
  -e 's#^KARTA_PUBLIC_STORAGE_URL=.*#KARTA_PUBLIC_STORAGE_URL=http://storage.localhost#' \
  -e 's#^KARTA_STORAGE_CORS_ORIGINS=.*#KARTA_STORAGE_CORS_ORIGINS=http://app.localhost#' \
  .env.example >"$env_out"
for want in "COMPOSE_FILE=deploy/compose.yaml" "KARTA_VERSION=$version" \
  "KARTA_PUBLIC_APP_URL=http://app.localhost" \
  "KARTA_STORAGE_CORS_ORIGINS=http://app.localhost"; do
  grep -qx "$want" "$env_out" || die ".env.example has no line to set $want"
done

cat >"$stage/$name/README.md" <<EOF
# kartaCMS $version, deploy bundle

Runs kartaCMS with Docker Compose from the published images, without the
source. Run every command from this directory.

1. \`cp .env.example .env\`, then \`scripts/fill-secrets.sh\`: it replaces every
   \`change-me\` value with a random one, and makes the key that encrypts
   stored secrets (\`KARTA_SECRETS_KEY\`). With them, Karta starts only on a
   \`localhost\` address. Your first sign-in is \`KARTA_ADMIN_EMAIL\` and
   \`KARTA_ADMIN_PASSWORD\` in \`.env\`: change the email to yours.
   Set \`KARTA_PUBLIC_APP_URL\`, \`KARTA_PUBLIC_STORAGE_URL\` and
   \`KARTA_STORAGE_CORS_ORIGINS\` (an \`https://\` address gets a certificate
   from Caddy). The \`*.localhost\` values work as they are, on this machine.
2. \`docker compose pull\`, then \`docker compose up -d hatchet-lite\`.
3. \`deploy/hatchet/create-token.sh\`, once: Karta needs this token to start. It
   waits until Hatchet is ready.
4. \`docker compose up -d\` starts the rest.

With Hatchet elsewhere, leave out \`hatchet-lite\` and step 3, and set
\`HATCHET_CLIENT_TOKEN\` to a token from its dashboard.

\`COMPOSE_FILE\` in \`.env\` chooses the shape: \`deploy/compose.yaml\` runs
everything on one machine; the other presets in \`deploy/\` run Karta against
a provider's PostgreSQL, S3 or Hatchet. To upgrade, unpack the next bundle's
files over these, keep \`.env\`, set \`KARTA_VERSION\`, then pull and start.

Deployment guide:
https://github.com/mikoding9/kartacms/blob/v$version/docs/architecture/05-deployment.md
Operations (backups, upgrades):
https://github.com/mikoding9/kartacms/blob/v$version/docs/operations.md
EOF

mkdir -p "$out"
tar -czf "$out/kartacms-deploy-$version.tar.gz" -C "$stage" "$name"
echo "$out/kartacms-deploy-$version.tar.gz"
