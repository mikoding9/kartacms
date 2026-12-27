#!/usr/bin/env bash
# The stack for the speed tests: the browser tests' throwaway stack with the
# production Caddy configuration in front.
#
#   KARTA_APP_IMAGE=… KARTA_WORKER_IMAGE=… scripts/speed-test/stack.sh up
#   scripts/browser-tests-stack.sh down      removes it, with its data
#
# The public address stays http://localhost:3310 and is Caddy's now; karta-app itself
# answers two ports above it in the single-replica setup. SPEED_REPLICAS=2 leaves
# both app replicas behind Caddy and shares PostgreSQL, storage and the worker.
set -euo pipefail
cd "$(dirname "$0")/../.."

replicas="${SPEED_REPLICAS:-1}"
case "${1:-}:$replicas" in
  up:1|up:2) [[ -f .browser-tests/.env ]] || scripts/browser-tests-stack.sh up ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
cd .browser-tests
port=$(sed -n 's/^KARTA_APP_PORT=//p' .env)
cat > speed.yaml <<YAML
services:
  caddy:
    ports: !override
      - 127.0.0.1:$port:$port
  karta-app:
YAML
if [[ $replicas == 1 ]]; then
  cat >> speed.yaml <<YAML
    ports: !override
      - 127.0.0.1:$((port + 2)):3000
YAML
else
  echo '    ports: !reset []' >> speed.yaml
fi

# Keep the production proxy settings in this throwaway copy. Resolve all app
# replicas through Compose DNS and report which upstream served each request.
awk '
  $1 == "reverse_proxy" && $2 == "karta-app:3000" {
    print "\treverse_proxy {"
    print "\t\tdynamic a karta-app 3000"
    print "\t\tlb_policy round_robin"
    print "\t\theader_down X-Karta-Speed-Upstream {http.reverse_proxy.upstream.address}"
    print "\t}"
    found = 1
    next
  }
  { print }
  END { if (!found) exit 1 }
' ../deploy/caddy/Caddyfile > deploy/caddy/Caddyfile.speed
mv deploy/caddy/Caddyfile.speed deploy/caddy/Caddyfile

grep -q '^COMPOSE_FILE=.*speed.yaml' .env ||
  sed -i.bak 's|^COMPOSE_FILE=.*|&:speed.yaml|' .env && rm -f .env.bak
docker compose up -d --wait --scale "karta-app=$replicas" karta-app
docker compose up -d --wait --no-deps --force-recreate caddy
echo "Ready at http://localhost:$port, behind Caddy ($replicas app replica(s))."
if [[ $replicas == 1 ]]; then
  echo "karta-app itself: http://localhost:$((port + 2))"
fi
