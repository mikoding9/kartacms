#!/usr/bin/env bash
# Builds the bundled fonts' glyphs for development (D-064): Noto Sans Regular,
# Bold and Italic, pinned with their sha256 in deploy/fonts/fonts.json.
#
# Usage:
#   scripts/build-glyphs.sh
#
# Runs deploy/fonts/build_glyphs.py in the worker's dev image
# (kartacms/karta-worker:dev, which has build_pbf_glyphs; built with Compose
# when missing). The TTFs are downloaded once into the cache and checked
# against their checksums every time; nothing downloaded is executed.
#
# Output: apps/karta-app/server/glyphs/<Font Name>/<start>-<end>.pbf (gitignored),
# where karta-app finds them by default (KARTA_GLYPHS_DIR).
#
# Environment:
#   KARTA_FONT_CACHE   Where the TTFs are kept (default ~/.cache/kartacms/fonts).
#   KARTA_WORKER_IMAGE The image to run (default kartacms/karta-worker:dev).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cache="${KARTA_FONT_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/kartacms/fonts}"
out="$root/apps/karta-app/server/glyphs"
image="${KARTA_WORKER_IMAGE:-kartacms/karta-worker:dev}"

mkdir -p "$cache" "$out"

if ! docker image inspect "$image" >/dev/null 2>&1; then
  echo "building $image"
  (cd "$root" && docker compose -f deploy/compose.dev.yaml build karta-worker-dev)
fi

# As the calling user, so the files on the host belong to them.
docker run --rm \
  --user "$(id -u):$(id -g)" \
  --entrypoint python3 \
  -v "$root/deploy/fonts:/fonts:ro" \
  -v "$cache:/cache" \
  -v "$out:/out" \
  "$image" \
  -I /fonts/build_glyphs.py --cache /cache --out /out --download

echo "glyphs in $out"
