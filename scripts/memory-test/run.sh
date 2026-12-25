#!/usr/bin/env bash
# Runs a released kartaCMS inside a memory limit and measures what it uses.
# docs/benchmarks.md has the results and says what they do not prove.
#
# Usage: scripts/memory-test/run.sh VERSION MEMORY_MB SWAP_MB [SERVICE ...]
#   e.g. scripts/memory-test/run.sh 0.7.0 1600 0
#        scripts/memory-test/run.sh 0.7.0 650 2048 karta-app karta-worker
#
#   The named services share the memory limit and 2 processor cores; the others
#   run beside them without a limit. Without names, everything is limited.
#
# It downloads the release's deploy bundle and images, makes the test data, and
# runs its own Compose project, karta-mem, on 127.0.0.1. It DELETES that
# project's containers and volumes before and after. It needs Docker with cgroup
# v2 and the right to start a privileged container (which sets the limit), GDAL
# on the host, Node, and port 80 free. One run takes about 6 minutes.
#
# Environment:
#   MEMORY_TEST_DIR  Where the bundle, data and results go
#                    (default: karta-memory-test in the temporary directory).
set -euo pipefail

version="${1:?usage: $0 VERSION MEMORY_MB SWAP_MB [SERVICE ...]}"
memory=$((${2:?MEMORY_MB is missing} * 1048576))
swap=$((${3:?SWAP_MB is missing} * 1048576))
label="$2-$3"
shift 3
limited=("$@")
[[ ${#limited[@]} -gt 0 ]] ||
  limited=(postgres rustfs rustfs-init hatchet-lite karta-worker karta-app caddy)

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="${MEMORY_TEST_DIR:-${TMPDIR:-/tmp}/karta-memory-test}"
bundle="$dir/kartacms-$version"
name="$label-${#limited[@]}-services"
helper=alpine/socat:latest # any small image with a shell
mkdir -p "$dir/data" "$dir/results"

export COMPOSE_PROJECT_NAME=karta-mem COMPOSE_FILE=deploy/compose.yaml:limit.yaml

cgroup() {
  docker run --rm --privileged --cgroupns=host -v /sys/fs/cgroup:/cg:rw --entrypoint sh "$helper" -c "$1"
}
clean() {
  docker rm -f karta-mem-watch >/dev/null 2>&1 || true
  (cd "$bundle" && docker compose down --volumes >/dev/null 2>&1) || true
  sleep 1
  cgroup '[ ! -d /cg/karta-mem ] || rmdir /cg/karta-mem' || true
}

if [[ ! -d "$bundle" ]]; then
  file="kartacms-deploy-$version.tar.gz"
  curl -fsSL -o "$dir/$file" "https://github.com/mikoding9/kartacms/releases/download/v$version/$file"
  tar -xzf "$dir/$file" -C "$dir"
fi
[[ -f "$dir/data/photo.tif" ]] || "$here/data.sh" "$dir/data"

cd "$bundle"
{
  echo "services:"
  for service in "${limited[@]}"; do
    printf '  %s:\n    cgroup_parent: /karta-mem\n' "$service"
  done
} >limit.yaml
python3 -I "$here/../ci-env.py" KARTA_PUBLIC_BIND_ADDRESS=127.0.0.1 KARTA_POSTGRES_PORT=15432 \
  KARTA_RUSTFS_PORT=19000 KARTA_RUSTFS_CONSOLE_PORT=19001 KARTA_HATCHET_PORT=18888 \
  KARTA_HATCHET_GRPC_PORT=17077 KARTA_APP_PORT=13000 >/dev/null
docker compose pull -q --policy missing

trap clean EXIT
clean
cgroup "mkdir -p /cg/karta-mem && cd /cg/karta-mem && echo $memory > memory.max &&
  echo $swap > memory.swap.max && echo '200000 100000' > cpu.max"
# Twice a second: time, memory, page cache, swap, processes killed for memory.
docker run -d --name karta-mem-watch --cgroupns=host -v /sys/fs/cgroup:/cg:ro --entrypoint sh "$helper" -c '
  cd /cg/karta-mem
  while :; do
    echo $(date +%s) $(cat memory.current) $(awk "/^file /{print \$2}" memory.stat) \
      $(cat memory.swap.current) $(awk "/^oom_kill /{print \$2}" memory.events)
    sleep 0.5
  done' >/dev/null

echo "kartaCMS $version, $label MB (memory-swap): ${limited[*]}"
docker compose up -d hatchet-lite >/dev/null 2>&1 || true
for _ in $(seq 45); do deploy/hatchet/create-token.sh </dev/null >/dev/null 2>&1 && break; sleep 2; done
docker compose up -d >"$dir/results/$name.up.log" 2>&1 || echo "Compose could not start everything"
for _ in $(seq 90); do curl -sf -m 3 http://app.localhost/api/health >/dev/null && break; sleep 1; done

node "$here/work.mjs" "$bundle/.env" "$dir/data" | tee "$dir/results/$name.txt" || true
docker compose logs --no-color >"$dir/results/$name.log" 2>&1
echo "Results: $dir/results/$name.txt"
