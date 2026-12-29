#!/usr/bin/env bash
# Starts PostgreSQL with a limit on the memory of each of its processes (D-253), then does
# what the image does. PostGIS computes outside work_mem: one union of many crossing shapes
# can take all there is. The system then kills that process, and PostgreSQL takes that for
# a crash and restarts, for everyone. With a limit only the statement fails.
#
# The limit is on address space (ulimit -v): two fifths of the container's memory or of the
# machine's, whichever is smaller. A worker runs two heavy jobs at once at most, so a fifth
# is left for everything else. A small machine gives up to half: merging 100,000 circles
# takes 0.9 GB.
# KARTA_POSTGRES_PROCESS_MEMORY sets another one (512m, 4g); 0 is no limit.
set -euo pipefail

mb=$((1024 * 1024))

# In MB. The machine's, unless the container has less (cgroup 2, then 1).
memory() {
  local kb bytes file
  kb="$(sed -n 's/^MemTotal: *\([0-9]*\) kB$/\1/p' /proc/meminfo)"
  bytes=$((kb * 1024))
  for file in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
    # "max", or a number too long to compare, is no limit.
    if [[ -r "$file" && "$(<"$file")" =~ ^[0-9]{1,18}$ ]] && ((BASH_REMATCH[0] < bytes)); then
      bytes="${BASH_REMATCH[0]}"
    fi
  done
  echo $((bytes / mb))
}

set_to="${KARTA_POSTGRES_PROCESS_MEMORY:-}"
case "$set_to" in
  "")
    all="$(memory)"
    half=$((all / 2))
    limit=$((all * 2 / 5))
    ((limit >= 1024)) || limit=$((half < 1024 ? half : 1024))
    # shared_buffers and the libraries are in it: with less, ordinary work would fail.
    ((limit >= 512)) || limit=512
    ;;
  0) limit=0 ;;
  *)
    if [[ ! "$set_to" =~ ^([1-9][0-9]{0,6})([mMgG])$ ]]; then
      echo "KARTA_POSTGRES_PROCESS_MEMORY must be like 512m or 4g, or 0 for no limit; it is \"$set_to\"" >&2
      exit 1
    fi
    limit="${BASH_REMATCH[1]}"
    [[ "${BASH_REMATCH[2]}" == [mM] ]] || limit=$((limit * 1024))
    ;;
esac

if ((limit > 0)); then
  echo "Each PostgreSQL process may use up to $limit MB of memory (KARTA_POSTGRES_PROCESS_MEMORY)."
  # For the server only: gosu, which the image starts it with, can't run with a limit. The
  # image starts the first `postgres` it finds, which is this one.
  bin="$(mktemp -d)"
  chmod 755 "$bin"
  printf '#!/bin/sh\nulimit -v %d\nexec "%s" "$@"\n' $((limit * 1024)) "$(command -v postgres)" >"$bin/postgres"
  chmod 755 "$bin/postgres"
  export PATH="$bin:$PATH"
fi
exec docker-entrypoint.sh "$@"
