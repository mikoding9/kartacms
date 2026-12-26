#!/usr/bin/env bash
# The stack for the speed tests: the browser tests' throwaway stack, with Caddy in front
# as in a real installation, because Caddy is what compresses the answers.
#
#   KARTA_APP_IMAGE=… KARTA_WORKER_IMAGE=… scripts/speed-test/stack.sh up
#   scripts/browser-tests-stack.sh down      removes it, with its data
#
# The public address stays http://localhost:3310 and is Caddy's now; karta-app itself
# answers on the port after it, for comparing with and without Caddy.
set -euo pipefail
cd "$(dirname "$0")/../.."

case "${1:-}" in
  up) [[ -f .browser-tests/.env ]] || scripts/browser-tests-stack.sh up ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
cd .browser-tests
port="${BROWSER_TESTS_APP_PORT:-3310}"
cat > speed.yaml <<YAML
services:
  caddy:
    ports: !override
      - 127.0.0.1:$port:$port
  karta-app:
    ports: !override
      - 127.0.0.1:$((port + 2)):3000
YAML
grep -q '^COMPOSE_FILE=.*speed.yaml' .env ||
  sed -i.bak 's|^COMPOSE_FILE=.*|&:speed.yaml|' .env && rm -f .env.bak
docker compose up -d --wait karta-app caddy
echo "Ready at http://localhost:$port, behind Caddy. karta-app itself: http://localhost:$((port + 2))"
