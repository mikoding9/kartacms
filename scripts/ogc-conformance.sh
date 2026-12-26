#!/usr/bin/env bash
# Runs an OGC CITE Executable Test Suite (TEAM Engine) against a running kartaCMS
# /ogc endpoint, headless, and fails on any failed or unexpectedly skipped test:
# OGC API - Tiles 1.0 (OGC_ETS_SUITE=tiles, the default) or OGC API - Features
# Part 1 1.0 with Part 2 CRS (OGC_ETS_SUITE=features, D-088).
#
# Usage:
#   scripts/ogc-conformance.sh [IUT_URL] [OUTPUT_DIR]
#
# Environment (arguments win over OGC_IUT_URL and OGC_ETS_OUTPUT_DIR):
#   OGC_ETS_SUITE          tiles (default) or features.
#   OGC_IUT_URL            Landing page of the API under test, as the suite container
#                          sees it, e.g. http://host.docker.internal:8787/ogc. Required.
#   OGC_ETS_OUTPUT_DIR     Where the raw results go (default ./ogc-conformance-results).
#   OGC_ETS_IMAGE          Suite image (default: the pinned digest of the suite below).
#   OGC_ETS_NETWORK        bridge (default) or host. bridge publishes the suite on
#                          127.0.0.1:$OGC_ETS_PORT and maps host.docker.internal to the
#                          host gateway, so the server must listen on an address the
#                          container can reach (KARTA_HOST=0.0.0.0 on Linux). host uses
#                          the host network (Linux only); the suite is then on port 8080.
#   OGC_ETS_PORT           Host port for the suite in bridge mode (default 8081).
#   OGC_ETS_ALLOWED_SKIPS  Space-separated test method names allowed to be skipped
#                          (default: the suite's list below). Any other skip fails the
#                          run, because the suites skip tests when they cannot reach a
#                          resource.
#   OGC_ETS_STARTUP_TIMEOUT  Seconds to wait for TEAM Engine (default 180).
#   OGC_ETS_RUN_TIMEOUT    Seconds the suite may run (default 900 for tiles, 3600 for
#                          features; the image runs under emulation on arm64).
#
# Tiles only:
#   OGC_TILE_URL_TEMPLATE  Tile URL template for the mandatory Core tests, with
#                          {tileMatrix}, {tileRow} and {tileCol}, e.g.
#                          $OGC_IUT_URL/collections/<id>/tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}
#                          A tile token can go in it as ?token=... Required.
#   OGC_TILE_MATRIX, OGC_MIN_TILE_ROW, OGC_MAX_TILE_ROW, OGC_MIN_TILE_COL, OGC_MAX_TILE_COL
#                          The tile range the Core tests fetch (default 0 for all).
#                          Every tile in it must answer 200 (not 204), so it must hold data.
#   OGC_TMS_URI            Tile matrix set definition URI (default WebMercatorQuad).
#
# Features only:
#   OGC_FEATURES_COLLECTIONS  How many collections the suite tests: a number, or -1 for
#                          all (default -1). Every tested collection must hold features,
#                          with an integer or text id; the suite reads /collections
#                          anonymously, so they must be public and listed.
#
# Allowed skips, and why:
#   tiles     landingPageRetrieval: the Dataset Tilesets class, which kartaCMS does not
#             declare (tiles are per collection).
#   features  validateFeaturesResponse_NumberMatched,
#             validateFeaturesWithLimitResponse_NumberMatched,
#             validateFeaturesWithBoundingBoxResponse_NumberMatched: items pages carry no
#             numberMatched, because counting on every page is costly (D-088); the
#             suite skips the checks of a member that is absent.
#             Not a skip but worth knowing: ETS 1.9 reads extent.temporal as a bare
#             [begin, end] list (an old draft), not the standard {interval, trs}, so
#             it generates no datetime response tests for any collection.
#
# Allowed failures (a known suite defect, matched on the test's parameters):
#   features  verifyBboxCrsParameter with bbox-crs EPSG:4326 only. The suite turns
#             the collection extent into an EPSG:4326 box with proj4j, which puts
#             longitude first, while OGC API Features Part 2 and kartaCMS read
#             EPSG:4326 as latitude first. Its check then compares the first page
#             of ids from two requests that select different areas. The suite's
#             own issue calls these checks invalid:
#             https://github.com/opengeospatial/ets-ogcapi-features10/issues/249
#             The same test with EPSG:3857 and CRS84 must still pass.
#
# Exit status: 0 when no test failed and no unexpected test was skipped; 1 otherwise;
# 2 on a usage or setup error.
set -euo pipefail

# The images are published for linux/amd64 only; on arm64 they run under emulation.
# OGC API - Tiles ETS 1.2 on TEAM Engine 6.0.0-RC2 (tag 1.2-teamengine-6.0.0-RC2).
TILES_IMAGE="ogccite/ets-ogcapi-tiles10@sha256:af8e8ab4f8c131c71ca02a4b05419007657e49cef6c668ecfdbe02b58c002ffc"
# OGC API - Features ETS 1.9 on TEAM Engine 6.0.0-RC2 (tag 1.9-teamengine-6.0.0-RC2):
# Part 1 Core and Part 2 CRS by Reference. Its run arguments are iut and
# noofcollections (-1 for all).
FEATURES_IMAGE="ogccite/ets-ogcapi-features10@sha256:a1c1345acff1f671a6ca6aefc36a85551c855223973aff3d40c4e75611c7e55e"
WEBMERCATOR="http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad"
# TEAM Engine's default account in the ogccite images.
TE_USER="ogctest"
TE_PASSWORD="ogctest"

die() {
  echo "ogc-conformance: $*" >&2
  exit 2
}

suite_kind="${OGC_ETS_SUITE:-tiles}"
case "$suite_kind" in
  tiles)
    SUITE="ogcapi-tiles-1.0"
    default_image="$TILES_IMAGE"
    default_skips="landingPageRetrieval"
    run_timeout="${OGC_ETS_RUN_TIMEOUT:-900}"
    ;;
  features)
    SUITE="ogcapi-features-1.0"
    default_image="$FEATURES_IMAGE"
    # numberMatched is left out of items pages (D-088), so the suite skips its checks.
    default_skips="validateFeaturesResponse_NumberMatched validateFeaturesWithLimitResponse_NumberMatched validateFeaturesWithBoundingBoxResponse_NumberMatched"
    run_timeout="${OGC_ETS_RUN_TIMEOUT:-3600}"
    ;;
  *) die "OGC_ETS_SUITE must be tiles or features, not '$suite_kind'" ;;
esac

iut="${1:-${OGC_IUT_URL:-}}"
output_dir="${2:-${OGC_ETS_OUTPUT_DIR:-ogc-conformance-results}}"
template="${OGC_TILE_URL_TEMPLATE:-}"
image="${OGC_ETS_IMAGE:-$default_image}"
network="${OGC_ETS_NETWORK:-bridge}"
port="${OGC_ETS_PORT:-8081}"
startup_timeout="${OGC_ETS_STARTUP_TIMEOUT:-180}"
allowed_skips="${OGC_ETS_ALLOWED_SKIPS-$default_skips}"
collections="${OGC_FEATURES_COLLECTIONS:--1}"

[[ -n "$iut" ]] || die "set OGC_IUT_URL or pass the landing page URL as the first argument"
if [[ "$suite_kind" == tiles ]]; then
  [[ -n "$template" ]] || die "set OGC_TILE_URL_TEMPLATE (the Core tests need it)"
  for v in '{tileMatrix}' '{tileRow}' '{tileCol}'; do
    [[ "$template" == *"$v"* ]] || die "OGC_TILE_URL_TEMPLATE lacks $v"
  done
else
  [[ "$collections" =~ ^(-1|[1-9][0-9]*)$ ]] || die "OGC_FEATURES_COLLECTIONS must be -1 or a positive number"
fi
command -v docker >/dev/null || die "docker is required"
command -v curl >/dev/null || die "curl is required"
command -v python3 >/dev/null || die "python3 is required"

docker_args=(run --detach --platform linux/amd64)
case "$network" in
  bridge)
    docker_args+=(--publish "127.0.0.1:${port}:8080" --add-host=host.docker.internal:host-gateway)
    ets_url="http://127.0.0.1:${port}/teamengine"
    ;;
  host)
    docker_args+=(--network host)
    ets_url="http://127.0.0.1:8080/teamengine"
    ;;
  *) die "OGC_ETS_NETWORK must be bridge or host, not '$network'" ;;
esac

mkdir -p "$output_dir"
results="$output_dir/testng-results.xml"
container_log="$output_dir/teamengine.log"

container=""
cleanup() {
  if [[ -n "$container" ]]; then
    docker logs "$container" >"$container_log" 2>&1 || true
    docker rm --force "$container" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "ogc-conformance: starting $image"
container="$(docker "${docker_args[@]}" --name "karta-ogc-ets-$$" "$image")"

echo "ogc-conformance: waiting for TEAM Engine at $ets_url"
started=$SECONDS
until [[ "$(curl -s -o /dev/null -w '%{http_code}' -u "$TE_USER:$TE_PASSWORD" "$ets_url/rest/suites/$SUITE" || true)" == 200 ]]; do
  if [[ "$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null)" != true ]]; then
    die "the suite container exited; see $container_log"
  fi
  ((SECONDS - started < startup_timeout)) || die "TEAM Engine not ready after ${startup_timeout}s"
  sleep 2
done
echo "ogc-conformance: TEAM Engine ready after $((SECONDS - started))s"

# The suite dereferences the IUT before any test; check it from inside the container,
# where a wrong host name or a server bound to 127.0.0.1 shows up clearly.
if ! docker exec "$container" curl -sf -o /dev/null -H 'Accept: application/json' "$iut"; then
  die "the suite container cannot fetch $iut (is the server listening on an address the container can reach?)"
fi

echo "ogc-conformance: running $SUITE against $iut"
run_args=(--data-urlencode "iut=$iut")
if [[ "$suite_kind" == tiles ]]; then
  run_args+=(
    --data-urlencode "tilematrixsetdefinitionuri=${OGC_TMS_URI:-$WEBMERCATOR}"
    --data-urlencode "urltemplatefortiles=$template"
    --data-urlencode "tilematrix=${OGC_TILE_MATRIX:-0}"
    --data-urlencode "mintilerow=${OGC_MIN_TILE_ROW:-0}"
    --data-urlencode "maxtilerow=${OGC_MAX_TILE_ROW:-0}"
    --data-urlencode "mintilecol=${OGC_MIN_TILE_COL:-0}"
    --data-urlencode "maxtilecol=${OGC_MAX_TILE_COL:-0}"
  )
else
  run_args+=(--data-urlencode "noofcollections=$collections")
fi
http_code="$(curl -sS -G -u "$TE_USER:$TE_PASSWORD" -H 'Accept: application/xml' \
  --max-time "$run_timeout" -o "$results" -w '%{http_code}' \
  "$ets_url/rest/suites/$SUITE/run" "${run_args[@]}")"
[[ "$http_code" == 200 ]] || die "TEAM Engine answered HTTP $http_code; response saved in $results"
echo "ogc-conformance: TestNG results saved to $results"

# Summarise and decide. python3 -I: isolated mode, nothing from the working directory.
python3 -I - "$results" "$allowed_skips" <<'PY'
import sys
import xml.etree.ElementTree as ET

path, allowed = sys.argv[1], set(sys.argv[2].split())
try:
    root = ET.parse(path).getroot()
except ET.ParseError as e:
    print(f"ogc-conformance: cannot parse {path}: {e}", file=sys.stderr)
    sys.exit(1)
if root.tag != "testng-results":
    print(f"ogc-conformance: {path} is not a TestNG results document", file=sys.stderr)
    sys.exit(1)

# (method, parameter value) pairs allowed to fail: see "Allowed failures" above.
ALLOWED_FAILURES = {
    ("verifyBboxCrsParameter", "http://www.opengis.net/def/crs/EPSG/0/4326"),
}

rows = []  # (status, test group, method, message, parameter values)
for test in root.iter("test"):
    for m in test.iter("test-method"):
        if m.get("is-config") == "true":
            continue
        message = (m.findtext("exception/message") or "").strip()
        params = {(v.text or "").strip() for v in m.iter("value")}
        rows.append((m.get("status"), test.get("name"), m.get("name"), message, params))

def count(status):
    return sum(1 for r in rows if r[0] == status)

passed, failed, skipped = count("PASS"), count("FAIL"), count("SKIP")
print(f"ogc-conformance: {len(rows)} tests: {passed} passed, {failed} failed, {skipped} skipped")
unexpected = []
for status, group, name, message, params in rows:
    if status == "PASS":
        continue
    first_line = message.splitlines()[0] if message else ""
    if status == "SKIP" and name in allowed:
        print(f"  skipped (allowed)  {group} / {name}: {first_line}")
        continue
    if status == "FAIL" and any((name, p) in ALLOWED_FAILURES for p in params):
        print(f"  failed (allowed)   {group} / {name}: known suite defect, see the script header")
        continue
    unexpected.append(name)
    print(f"  {status:<18} {group} / {name}")
    for line in message.splitlines()[:10]:
        print(f"      {line}")

if not rows:
    print("ogc-conformance: the results hold no tests", file=sys.stderr)
    sys.exit(1)
if unexpected:
    print(f"ogc-conformance: FAILED ({len(unexpected)} failed or unexpectedly skipped)")
    sys.exit(1)
print("ogc-conformance: PASSED")
PY
