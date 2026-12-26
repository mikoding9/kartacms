#!/usr/bin/env bash
# A throwaway kartaCMS for the browser tests: everything on one machine, with its own
# Compose project, ports and secrets, so it can run beside a development setup.
#
#   scripts/browser-tests-stack.sh up      start it, and print what the tests need
#   scripts/browser-tests-stack.sh down    remove it, with its data
#
# It lives in .browser-tests/ (ignored by git). The images are the released ones
# unless KARTA_APP_IMAGE and KARTA_WORKER_IMAGE name others:
#
#   docker compose -f deploy/compose.build.yaml build
#   KARTA_APP_IMAGE=kartacms/karta-app:local KARTA_WORKER_IMAGE=kartacms/karta-worker:local \
#     scripts/browser-tests-stack.sh up
#
# A second one beside it, from another checkout: BROWSER_TESTS_PROJECT,
# BROWSER_TESTS_APP_PORT and BROWSER_TESTS_STORAGE_PORT (it and the four after it).
set -euo pipefail
cd "$(dirname "$0")/.."

ROOT="$PWD"
DIR="$ROOT/.browser-tests"
APP_PORT="${BROWSER_TESTS_APP_PORT:-3310}"
STORAGE_PORT="${BROWSER_TESTS_STORAGE_PORT:-9310}"
# localhost, not app.localhost: not every browser resolves names under localhost.
APP_URL="http://localhost:$APP_PORT"

down() {
  [[ -f $DIR/.env ]] || return 0
  (cd "$DIR" && docker compose down -v --remove-orphans)
  rm -r "$DIR/deploy" "$DIR/.env" "$DIR/.env.example"
}

case "${1:-}" in
  up)
    down
    mkdir -p "$DIR"
    cp -R deploy "$DIR/deploy"
    cp .env.example "$DIR/.env.example"
    cd "$DIR"
    python3 -I "$ROOT/scripts/ci-env.py" \
      COMPOSE_PROJECT_NAME="${BROWSER_TESTS_PROJECT:-karta-browser-tests}" \
      COMPOSE_FILE=deploy/compose.yaml \
      KARTA_VERSION="${KARTA_VERSION:-latest}" \
      KARTA_APP_IMAGE="${KARTA_APP_IMAGE:-}" \
      KARTA_WORKER_IMAGE="${KARTA_WORKER_IMAGE:-}" \
      KARTA_APP_PORT="$APP_PORT" \
      KARTA_RUSTFS_PORT="$STORAGE_PORT" \
      KARTA_RUSTFS_CONSOLE_PORT="$((STORAGE_PORT + 1))" \
      KARTA_POSTGRES_PORT="$((STORAGE_PORT + 2))" \
      KARTA_HATCHET_PORT="$((STORAGE_PORT + 3))" \
      KARTA_HATCHET_GRPC_PORT="$((STORAGE_PORT + 4))" \
      KARTA_PUBLIC_APP_URL="$APP_URL" \
      KARTA_PUBLIC_STORAGE_URL="http://localhost:$STORAGE_PORT" \
      KARTA_STORAGE_CORS_ORIGINS="$APP_URL" > "$DIR/ci-env.log"
    # The lines that hide the new secrets in a GitHub Actions log.
    [[ -z ${GITHUB_ACTIONS:-} ]] || cat "$DIR/ci-env.log"
    rm "$DIR/ci-env.log"
    chmod 600 .env
    docker compose up -d --wait hatchet-lite
    for _ in $(seq 1 30); do deploy/hatchet/create-token.sh && break; sleep 2; done
    grep -qE '^HATCHET_CLIENT_TOKEN=.+' .env
    # Without Caddy: the tests talk to karta-app itself.
    docker compose up -d --wait karta-app karta-worker
    echo "Ready at $APP_URL. Now: pnpm test:browsers"
    ;;
  down) down ;;
  logs) cd "$DIR" && docker compose logs --no-color karta-app karta-worker hatchet-lite rustfs postgres ;;
  *) sed -n '2,8p' "$0"; exit 2 ;;
esac
