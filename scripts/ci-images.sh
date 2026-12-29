#!/usr/bin/env bash
# Builds images from this checkout in two steps, so that CI can keep the first one's
# result between runs (.github/actions/build-images). Elsewhere, use Docker Compose:
# `docker compose -f deploy/compose.build.yaml build`.
#
#   scripts/ci-images.sh tools                     compile the map tools into .map-tools/
#   scripts/ci-images.sh build <file> [service…]   build a Compose file's images with them
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in
  tools)
    rm -rf .map-tools
    # The stages that hold nothing but the programs.
    docker buildx build -f apps/karta-worker/Dockerfile --target map-tools --output .map-tools/worker . &
    worker=$!
    docker buildx build -f apps/karta-app/Dockerfile --target glyph-tool --output .map-tools/app .
    wait "$worker"
    ;;
  build)
    file="${2:?which Compose file?}"
    shift 2
    # A build context with the name of a stage takes that stage's place. Without the
    # programs the images would be built, and fail much later.
    test -x .map-tools/worker/tippecanoe
    test -x .map-tools/app/build_pbf_glyphs
    # Compose says what to build; only bake can add a build context to it.
    docker compose -f "$file" build --print "$@" |
      docker buildx bake -f - --load --allow "fs.read=$PWD" \
        --set "*.contexts.map-tools=$PWD/.map-tools/worker" \
        --set "*.contexts.glyph-tool=$PWD/.map-tools/app"
    ;;
  *) sed -n '2,8p' "$0"; exit 2 ;;
esac
