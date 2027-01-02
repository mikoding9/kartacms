#!/usr/bin/env bash
# Smoke test of a running production stack (Compose, deploy/compose.yaml): karta-app
# behind Caddy, and RustFS behind Caddy. Checks the SPA, the three route groups,
# session auth, tile delivery and storage through the public URLs.
#
# It deletes what it makes, the uploaded files too (D-258): every file it uploads has a
# name that starts with `smoke_`, and at the end it checks that none of this run is left.
# Files that earlier versions of this script left behind are not touched: find them in
# Files › Uploads with the filter "No layer uses it".
#
# Usage:
#   scripts/prod-smoke.sh <app-url> <storage-url>
#   e.g. scripts/prod-smoke.sh http://app.localhost http://storage.localhost
#
# Needs bash, curl, python3, jq, and docs/automation.md beside scripts/, as in a checkout.
#
# Environment:
#   KARTA_ADMIN_EMAIL, KARTA_ADMIN_PASSWORD  An admin account (required).
#   SMOKE_TABLE           schema.table of a user table karta_app can read. When set,
#                         it is registered as a layer, made public, its tiles and style
#                         are checked, and the layer is deleted again.
#   SMOKE_TABLE_FIELD     A text column of SMOKE_TABLE that karta_app may UPDATE, in a table
#                         made for this test. When set, the table is unlocked, the column
#                         of its first row is changed and restored, adding a feature is
#                         refused, and the table is locked again (M38). It writes to
#                         the table: never set it for real data. Unset: skipped.
#   KARTA_STORAGE_BUCKET  The bucket (default karta).
#   SMOKE_READY_TIMEOUT   Seconds to wait for {app}/api/health (default 60).
#   SMOKE_UPLOAD          `single` (default), `multipart`, `both` or `none`: upload
#                         a generated GeoJSON straight to storage, wait for the
#                         ingest job, fetch a tile of the new layer with a tile
#                         token, delete the layer and wait for its table to be
#                         dropped (M2). `multipart` uploads a file just over the
#                         multipart threshold (about 70 MiB).
#   SMOKE_JOB_TIMEOUT     Seconds to wait for each job (default 180).
#   SMOKE_MAPS            `true` (default) or `false`: with an upload check, make a
#                         map of the uploaded layer, save it with an opacity and a
#                         view, fetch its assembled style, check a stale save is
#                         refused, and delete the map (M4). Also checks a raster
#                         basemap URL without {z}/{x}/{y} is refused.
#   SMOKE_SHARE           `true` (default) or `false`: with the map check, make the
#                         map public and read the private layer's tile through it
#                         anonymously, issue a map key and read through it, then
#                         revoke the key and check it is refused (M5).
#   SMOKE_CACHE           `true` (default) or `false`: with an upload check, switch
#                         the uploaded layer to cached mode, see a tile miss, a hit
#                         and a 304, a miss again after refresh, empty the cache with
#                         a purge job, and switch back to live (M6).
#   SMOKE_PUBLISH         `true` (default) or `false`: with an upload check, publish
#                         the uploaded layer as PMTiles, read a tile and a 304 from
#                         the build, check TileJSON zooms and the signed-URL redirect
#                         with a range read, rebuild, and switch back to live (M7).
#   SMOKE_FEATURES        `true` (default) or `false`: with an upload check, read the
#                         uploaded layer through OGC API Features: refused anonymously,
#                         paged to the end by `next` links, a bbox, an attribute filter,
#                         crs=EPSG:3857, one feature by id, the queryables, an unknown
#                         parameter refused, and the item API with its count (M9).
#   SMOKE_EDITS           `true` (default) or `false`: with an upload check, edit a
#                         feature's attribute and read the change back from OGC API
#                         Features and a changed tile, refuse a stale etag (412) and a
#                         wrong geometry type, add and delete a feature, and read the
#                         edit history (M20).
#   SMOKE_ROLES           `true` (default) or `false`: with an upload check, make a
#                         team and invite a user into it, set their password through the
#                         invite link, check the user reads the private layer only
#                         with a permission and only the rows a row rule allows,
#                         that in a second team they read what either team allows,
#                         that switching to cached is refused until the rules are
#                         dropped, and that a disabled user is signed out (M8).
#                         The user then runs the commands of docs/automation.md with
#                         an API key (M29).
#   SMOKE_REMOTE_HOST     The host name or address under which kartaCMS reaches this
#                         machine (127.0.0.1 for the dev servers, host.docker.internal
#                         for the prod image). When set, a stub tile server is started
#                         here and remote layers are checked: an unproxied one's style,
#                         a proxied one with a secret header and query parameter, the
#                         secret never in a response, client paths and queries never
#                         reaching the stub, and a private address refused (M10). The
#                         server must allow the host in KARTA_PROXY_ALLOW_PRIVATE and
#                         have KARTA_SECRETS_KEY set. Unset: skipped.
#   SMOKE_REMOTE_BIND     Address the stub listens on (default 127.0.0.1; 0.0.0.0 when
#                         kartaCMS runs in a container).
#   SMOKE_SMTP_PORT       The port of the stub SMTP server that kartaCMS's
#                         KARTA_SMTP_URL points at (smtp://<this machine>:<port>, no
#                         user). When set and /api/health says email is on, the stub is
#                         started here and email is checked: the invite email and its
#                         link, a password set from it, and forgot password for a known
#                         and an unknown address (M18). Unset: skipped.
#   SMOKE_CATALOGUE       `true` (default) or `false`: with the share check, turn the
#                         catalogue on, find the public map in /pub/catalogue (and not
#                         the private layer), check the preview tags of /explore and
#                         /m/<slug>, robots.txt and sitemap.xml, then put the setting
#                         back as it was (M19).
#   SMOKE_SMTP_BIND       Address the stub SMTP server listens on (default 127.0.0.1;
#                         0.0.0.0 when kartaCMS runs in a container).
#   SMOKE_EXPORTS         `true` (default) or `false`: with an upload check, export the
#                         uploaded layer in every format (a filter, a box in Web Mercator),
#                         download each file through its signed URL and check its first
#                         bytes, and check that another user can't fetch it; the roles
#                         check then exports as a user under a row rule (M11).
#   SMOKE_RASTERS         `true` (default) or `false`: upload three generated rasters
#                         (RGB imagery, a palette, an elevation grid in a zip), wait for
#                         processing, read imagery tiles on /ogc and data tiles on /pub,
#                         check the styles, the COG download, a reprocess and the export
#                         refusal, then delete them (M12). Needs a worker.
#   SMOKE_REPLACE         `true` (default) or `false`: with an upload check, publish
#                         the uploaded layer, replace its data with a new file (an extra
#                         column), wait for the re-ingest and the automatic rebuild, check
#                         the layer's file history, and check that a file with another
#                         geometry type is refused (M16).
#   SMOKE_FORMATS         `true` (default) or `false`: with an upload check, upload a
#                         CSV with lat/lon (a point layer that serves tiles, rows
#                         without coordinates skipped), a CSV with projected
#                         coordinates (refused, then loaded with a chosen system)
#                         and a KML with two folders (two layers), then delete them
#                         (M17, D-281).
#   SMOKE_ASSETS          `true` (default) or `false`: fetch a bundled glyph range,
#                         make a sprite set with one icon, wait for its build and
#                         fetch the sheets; with an upload check, also give the
#                         uploaded layer a style that uses both, and check the
#                         assembled and OGC styles (M3). Everything is deleted again.
#
# Prints one line per check (`ok`, `FAIL`, or `info` for what is only reported).
# Exit status: 0 when every check passed, 1 otherwise, 2 on a usage error.
# Never prints the password, cookies or tokens.
set -euo pipefail

die() {
  echo "prod-smoke: $*" >&2
  exit 2
}

[[ $# -eq 2 ]] || die "usage: $0 <app-url> <storage-url>"
app="${1%/}"
storage="${2%/}"
[[ -n "${KARTA_ADMIN_EMAIL:-}" ]] || die "set KARTA_ADMIN_EMAIL"
[[ -n "${KARTA_ADMIN_PASSWORD:-}" ]] || die "set KARTA_ADMIN_PASSWORD"
bucket="${KARTA_STORAGE_BUCKET:-karta}"
smoke_table="${SMOKE_TABLE:-}"
smoke_table_field="${SMOKE_TABLE_FIELD:-}"
smoke_upload="${SMOKE_UPLOAD:-single}"
job_timeout="${SMOKE_JOB_TIMEOUT:-180}"
smoke_assets="${SMOKE_ASSETS:-true}"
smoke_maps="${SMOKE_MAPS:-true}"
smoke_share="${SMOKE_SHARE:-true}"
smoke_cache="${SMOKE_CACHE:-true}"
smoke_publish="${SMOKE_PUBLISH:-true}"
smoke_roles="${SMOKE_ROLES:-true}"
smoke_features="${SMOKE_FEATURES:-true}"
smoke_exports="${SMOKE_EXPORTS:-true}"
smoke_rasters="${SMOKE_RASTERS:-true}"
smoke_replace="${SMOKE_REPLACE:-true}"
smoke_formats="${SMOKE_FORMATS:-true}"
smoke_catalogue="${SMOKE_CATALOGUE:-true}"
smoke_edits="${SMOKE_EDITS:-true}"
case "$smoke_edits" in true | false) ;; *) die "SMOKE_EDITS must be true or false" ;; esac
case "$smoke_catalogue" in true | false) ;; *) die "SMOKE_CATALOGUE must be true or false" ;; esac
case "$smoke_formats" in true | false) ;; *) die "SMOKE_FORMATS must be true or false" ;; esac
case "$smoke_replace" in true | false) ;; *) die "SMOKE_REPLACE must be true or false" ;; esac
case "$smoke_rasters" in true | false) ;; *) die "SMOKE_RASTERS must be true or false" ;; esac
case "$smoke_exports" in true | false) ;; *) die "SMOKE_EXPORTS must be true or false" ;; esac
case "$smoke_features" in true | false) ;; *) die "SMOKE_FEATURES must be true or false" ;; esac
case "$smoke_roles" in true | false) ;; *) die "SMOKE_ROLES must be true or false" ;; esac
case "$smoke_publish" in true | false) ;; *) die "SMOKE_PUBLISH must be true or false" ;; esac
case "$smoke_cache" in true | false) ;; *) die "SMOKE_CACHE must be true or false" ;; esac
case "$smoke_share" in true | false) ;; *) die "SMOKE_SHARE must be true or false" ;; esac
case "$smoke_maps" in true | false) ;; *) die "SMOKE_MAPS must be true or false" ;; esac
case "$smoke_assets" in true | false) ;; *) die "SMOKE_ASSETS must be true or false" ;; esac
case "$smoke_upload" in single | multipart | both | none) ;; *) die "SMOKE_UPLOAD must be single, multipart, both or none" ;; esac
ready_timeout="${SMOKE_READY_TIMEOUT:-60}"
if [[ -n "$smoke_table" && "$smoke_table" != *.* ]]; then
  die "SMOKE_TABLE must be schema.table, not '$smoke_table'"
fi
command -v curl >/dev/null || die "curl is required"
command -v python3 >/dev/null || die "python3 is required"
if [[ "$smoke_upload" != none && "$smoke_roles" == true ]]; then
  # The last check needs both: say so now, not after a minute.
  command -v jq >/dev/null || die "jq is required (or set SMOKE_ROLES=false)"
  [[ -f "$(dirname "${BASH_SOURCE[0]}")/../docs/automation.md" ]] ||
    die "docs/automation.md is required beside scripts/: run this from a checkout of the repository (or set SMOKE_ROLES=false)"
fi

tmp="$(mktemp -d)"
jar="$tmp/cookies"
body="$tmp/body"
hdrs="$tmp/headers"
: >"$jar"
chmod 600 "$jar"

failures=0
ok() { echo "ok    $*"; }
fail() {
  echo "FAIL  $*"
  failures=$((failures + 1))
}
info() { echo "info  $*"; }

# req METHOD URL [curl args...]: body to $body, headers to $hdrs, prints the status
# (000 when the request itself failed). Never fails the script.
req() {
  local method="$1" url="$2"
  shift 2
  : >"$body"
  : >"$hdrs"
  curl -sS -X "$method" -o "$body" -D "$hdrs" -w '%{http_code}' --max-time 20 \
    "$@" "$url" 2>"$tmp/curl-error" || true
}

# header NAME: the value of the last NAME header of the last response, or empty.
header() {
  python3 -I - "$hdrs" "$1" <<'PY'
import sys
path, name = sys.argv[1], sys.argv[2].lower()
value = ""
with open(path, encoding="latin-1") as f:
    for line in f:
        key, sep, rest = line.partition(":")
        if sep and key.strip().lower() == name:
            value = rest.strip()
print(value)
PY
}

# json EXPR [ARG...]: evaluates a Python expression over the last response body
# parsed as JSON (`d`), with the extra arguments as the list `a`. Prints the result; exits non-zero (prints nothing) when the body is
# not JSON or the expression fails.
json() {
  python3 -I - "$body" "$@" <<'PY' 2>/dev/null
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
r = eval(sys.argv[2], {"d": d, "a": sys.argv[3:]})
print(str(r).lower() if isinstance(r, bool) else r)
PY
}

# A short description of a failed response, for FAIL lines (no bodies with secrets
# are ever requested on paths that would return them).
why() {
  local code="$1"
  if [[ "$code" == 000 ]]; then
    echo "request failed: $(head -c 200 "$tmp/curl-error")"
  else
    echo "HTTP $code, $(header content-type), $(head -c 200 "$body" | tr '\n' ' ')"
  fi
}

# delete_layer LAYER_ID [JAR]: deletes a layer together with the file its data came from
# (D-156, D-258), as the panel does by default. When the file can't go with it, because
# another layer came from it or it isn't the user's to delete, the layer is deleted alone
# and the sweep at the end takes the file. Prints the status, like req.
delete_layer() {
  local layer="$1" by="${2:-$jar}" code file
  code="$(req GET "$app/api/layers/$layer" -b "$by")"
  file="$(json 'd["layer"].get("uploadId") or ""' || true)"
  if [[ "$code" == 200 && -n "$file" ]]; then
    code="$(req DELETE "$app/api/layers/$layer?deleteUpload=$file" -b "$by" -H "Origin: $app")"
    case "$code" in 403 | 404 | 409) ;; *)
      echo "$code"
      return
      ;;
    esac
  fi
  req DELETE "$app/api/layers/$layer" -b "$by" -H "Origin: $app"
}

# Every file this script uploads has a name that starts with this, so that the end can
# check that none is left (D-258).
upload_prefix="smoke_"
run_started="" # the server's time at sign-in: files made since are this run's
uploads_swept=false

# sweep_uploads: deletes this run's uploaded files that no layer uses any more: those of
# layers deleted without their file, earlier files of replaced data, and files whose load
# failed. Prints how many are left, and their names; an aborted upload has no file.
sweep_uploads() {
  local code id status ids
  [[ -n "$run_started" ]] || return 0
  code="$(req GET "$app/api/uploads?q=$upload_prefix&sort=-created&limit=200" -b "$jar")"
  [[ "$code" == 200 ]] || { echo "unknown (HTTP $code)"; return 0; }
  ids="$(json '" ".join(u["id"] + ":" + u["status"] for u in d["uploads"] if u["filename"].startswith(a[0]) and u["createdAt"] >= a[1])' "$upload_prefix" "$run_started" || true)"
  for id in $ids; do
    status="${id#*:}"
    id="${id%%:*}"
    [[ "$status" == aborted ]] && continue
    if [[ "$status" == pending ]]; then
      req POST "$app/api/uploads/$id/abort" -b "$jar" -H "Origin: $app" >/dev/null
      continue
    fi
    req DELETE "$app/api/uploads/$id" -b "$jar" -H "Origin: $app" >/dev/null
  done
  code="$(req GET "$app/api/uploads?q=$upload_prefix&sort=-created&limit=200" -b "$jar")"
  [[ "$code" == 200 ]] || { echo "unknown (HTTP $code)"; return 0; }
  json '(lambda left: str(len(left)) + (" (" + ", ".join(left[:5]) + ")" if left else ""))([u["filename"] for u in d["uploads"] if u["filename"].startswith(a[0]) and u["createdAt"] >= a[1] and u["status"] != "aborted"])' "$upload_prefix" "$run_started" || echo "unknown"
}

layer_id=""
layer_deleted=false
map_id="" # the map made by the map check
sprite_set_id="" # the sprite set made by the asset checks
sprite_set_slug=""
upload_layers=() # layers made by the upload checks, deleted at the end if still there
team_id=""        # the team made by the roles check
team2_id=""       # its second team
export_ids=()     # exports made by the export check
raster_layers=()  # layers made by the raster check
remote_layers=()  # layers made by the remote check
stub_pid=""       # the stub tile server of the remote check
smtp_pid=""       # the stub SMTP server of the email check
mail_user_id=""   # the user made by the email check
catalogue_before="" # the catalogue setting before the catalogue check, while it is changed
catalogue_saved=""
user_id=""        # the user made by the roles check
signed_in=false
cleanup() {
  catalogue_restore 2>/dev/null || true
  if [[ -n "$layer_id" && "$layer_deleted" != true ]]; then
    # Fallback when the script stopped before its own delete check.
    curl -sS -o /dev/null -X DELETE -b "$jar" -H "Origin: $app" --max-time 20 \
      "$app/api/layers/$layer_id" || true
    echo "info  cleanup: attempted to delete the smoke-test layer"
  fi
  for id in "${upload_layers[@]+"${upload_layers[@]}"}"; do
    [[ -n "$id" ]] || continue
    delete_layer "$id" >/dev/null || true
    echo "info  cleanup: attempted to delete upload layer $id"
  done
  if [[ -n "$map_id" ]]; then
    curl -sS -o /dev/null -X DELETE -b "$jar" -H "Origin: $app" --max-time 20 \
      "$app/api/maps/$map_id" || true
    echo "info  cleanup: attempted to delete the smoke-test map"
  fi
  if [[ -n "$sprite_set_id" ]]; then
    curl -sS -o /dev/null -X DELETE -b "$jar" -H "Origin: $app" --max-time 20 \
      "$app/api/sprite-sets/$sprite_set_id" || true
    echo "info  cleanup: attempted to delete the smoke-test sprite set"
  fi
  for id in "${raster_layers[@]+"${raster_layers[@]}"}"; do
    [[ -n "$id" ]] || continue
    delete_layer "$id" >/dev/null || true
    echo "info  cleanup: attempted to delete raster layer $id"
  done
  for id in "${export_ids[@]+"${export_ids[@]}"}"; do
    [[ -n "$id" ]] || continue
    curl -sS -o /dev/null -X DELETE -b "$jar" -H "Origin: $app" --max-time 20 \
      "$app/api/exports/$id" || true
    echo "info  cleanup: attempted to delete export $id"
  done
  for id in "${remote_layers[@]+"${remote_layers[@]}"}"; do
    [[ -n "$id" ]] || continue
    curl -sS -o /dev/null -X DELETE -b "$jar" -H "Origin: $app" --max-time 20 \
      "$app/api/layers/$id" || true
    echo "info  cleanup: attempted to delete remote layer $id"
  done
  if [[ -n "$stub_pid" ]]; then
    kill "$stub_pid" 2>/dev/null || true
  fi
  if [[ -n "$smtp_pid" ]]; then
    kill "$smtp_pid" 2>/dev/null || true
  fi
  if [[ -n "$mail_user_id" ]]; then
    curl -sS -o /dev/null -X DELETE -b "$jar" -H "Origin: $app" --max-time 20 \
      "$app/api/users/$mail_user_id" || true
    echo "info  cleanup: attempted to delete the email check's user"
  fi
  if [[ -n "$user_id" ]]; then
    curl -sS -o /dev/null -X DELETE -b "$jar" -H "Origin: $app" --max-time 20 \
      "$app/api/users/$user_id" || true
    echo "info  cleanup: attempted to delete the smoke-test user"
  fi
  for id in "$team_id" "$team2_id"; do
    [[ -n "$id" ]] || continue
    curl -sS -o /dev/null -X DELETE -b "$jar" -H "Origin: $app" --max-time 20 \
      "$app/api/teams/$id" || true
    echo "info  cleanup: attempted to delete a smoke-test team"
  done
  if [[ "$signed_in" == true ]]; then
    # Fallback when the script stopped before its own sweep: the layers are gone by now.
    if [[ "$uploads_swept" != true ]]; then
      echo "info  cleanup: uploaded files of this run left: $(sweep_uploads || true)"
    fi
    curl -sS -o /dev/null -X POST -b "$jar" -c "$jar" -H "Origin: $app" \
      -H 'Content-Type: application/json' -d '{}' --max-time 20 \
      "$app/api/auth/sign-out" || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

# --- Readiness ----------------------------------------------------------------
echo "prod-smoke: waiting for $app/api/health (up to ${ready_timeout}s)"
started=$SECONDS
until [[ "$(req GET "$app/api/health")" == 200 ]]; do
  if ((SECONDS - started >= ready_timeout)); then
    fail "readiness: $app/api/health not 200 after ${ready_timeout}s ($(why "$(req GET "$app/api/health")"))"
    exit 1
  fi
  sleep 2
done
ok "readiness: $app/api/health answered after $((SECONDS - started))s"

# --- 1. The admin SPA ---------------------------------------------------------
code="$(req GET "$app/")"
ctype="$(header content-type)"
if [[ "$code" == 200 && "$ctype" == text/html* ]] && grep -q 'id="root"' "$body"; then
  ok "spa: GET / is the SPA (200 $ctype)"
else
  fail "spa: GET / is not the SPA ($(why "$code"))"
fi
asset="$(grep -oE '/assets/[^"'"'"' ]+\.js' "$body" | head -n 1 || true)"
nosniff="$(header x-content-type-options)"
info "headers: X-Content-Type-Options on /: ${nosniff:-<absent>}"
info "headers: Server on /: $(header server)"

code="$(req GET "$app/layers")"
ctype="$(header content-type)"
if [[ "$code" == 200 && "$ctype" == text/html* ]] && grep -q 'id="root"' "$body"; then
  ok "spa: deep link /layers falls back to index.html"
else
  fail "spa: deep link /layers ($(why "$code"))"
fi

if [[ -z "$asset" ]]; then
  fail "spa: no /assets/*.js script in index.html"
else
  code="$(req GET "$app$asset")"
  ctype="$(header content-type)"
  if [[ "$code" == 200 && "$ctype" =~ (text|application)/(javascript|ecmascript) ]]; then
    ok "spa: $asset is 200 $ctype"
  else
    fail "spa: $asset (HTTP $code, ${ctype:-no content type})"
  fi
fi

code="$(req GET "$app/api/nope")"
ctype="$(header content-type)"
if [[ "$code" =~ ^4 && "$ctype" != text/html* ]]; then
  ok "spa: /api/nope is not the SPA (HTTP $code $ctype)"
else
  fail "spa: /api/nope fell through to the SPA or answered 2xx ($(why "$code"))"
fi

# --- 2. Health and the public URL -----------------------------------------------
code="$(req GET "$app/api/health")"
version="$(json 'd.get("version")' || true)"
if [[ "$code" == 200 && -n "$version" && "$version" != None ]]; then
  ok "health: /api/health 200, version $version"
else
  fail "health: /api/health (HTTP $code, version=${version:-?})"
fi
# The storage key may do what karta-app needs (D-221). The first look can take a moment.
for _ in 1 2 3 4 5 6; do
  storage_status="$(json 'd["storage"]["status"]' || true)"
  [[ "$storage_status" == checking ]] || break
  sleep 2
  req GET "$app/api/health" >/dev/null
done
if [[ "$storage_status" == ok ]]; then
  ok "health: karta-app's storage key may do what it needs"
else
  fail "health: storage is ${storage_status:-?}, refused: $(json '", ".join(d["storage"]["refused"])' || true)"
fi
# Single sign-on (D-137): health names the provider, or says null. Off, starting
# it is refused; on, it answers the provider's sign-in URL.
sso="$(json '"off" if d.get("sso", 1) is None else (d["sso"]["name"] if isinstance(d.get("sso"), dict) else "missing")' || true)"
sso_type="$(json 'd["sso"]["type"] if d.get("sso") else "oidc"' || true)"
code="$(req POST "$app/api/auth/sign-in/social" -H 'content-type: application/json' -H "Origin: $app" \
  --data '{"provider":"'"$sso_type"'","callbackURL":"/","errorCallbackURL":"/login"}')"
if [[ "$sso" == off ]]; then
  if [[ "$code" =~ ^4 ]]; then
    ok "sso: off in health, and starting it is refused ($code)"
  else
    fail "sso: off in health, but sign-in/social answered $(why "$code")"
  fi
elif [[ -n "$sso" && "$sso" != missing && "$code" == 200 ]] &&
  [[ "$(json '"code_challenge=" in d.get("url","")' || true)" == true ]]; then
  ok "sso: \"$sso\" in health, sign-in/social answers the provider's URL with PKCE"
else
  fail "sso: health sso=${sso:-?}, sign-in/social $(why "$code")"
fi

# --- 2b. The API reference (D-108 to D-110) ---------------------------------------
# Both generated documents are public, OpenAPI 3.1, carry the release version and
# the public URL; the reference page is the SPA.
for doc in api pub; do
  code="$(req GET "$app/$doc/openapi.json")"
  shape="$(json "d.get('openapi')=='3.1.0' and d['info']['version']==a[0] and d['servers'][0]['url']==a[1] and len(d['paths'])>3" "$version" "$app/$doc" || true)"
  if [[ "$code" == 200 && "$shape" == true ]]; then
    ok "openapi: /$doc/openapi.json without a session, 3.1, version $version, server $app/$doc"
  else
    fail "openapi: /$doc/openapi.json (HTTP $code, shape=${shape:-?})"
  fi
done
code="$(req GET "$app/ogc/api")"
if [[ "$code" == 200 ]] && [[ "$(json "d.get('openapi','').startswith('3.0')" || true)" == true ]]; then
  ok "openapi: /ogc/api is the OGC OpenAPI 3.0 document"
else
  fail "openapi: /ogc/api ($(why "$code"))"
fi
code="$(req GET "$app/docs/api")"
if [[ "$code" == 200 ]] && grep -q 'id="root"' "$body"; then
  ok "openapi: /docs/api serves the SPA"
else
  fail "openapi: /docs/api ($(why "$code"))"
fi

code="$(req GET "$app/pub/health")"
catalog="$(json 'd.get("catalog")' || true)"
if [[ "$code" == 200 && "$catalog" == listening ]]; then
  ok "health: /pub/health 200, catalog listening"
else
  fail "health: /pub/health (HTTP $code, catalog=${catalog:-?})"
fi

code="$(req GET "$app/ogc" -H 'Accept: application/json')"
links_ok="$(json "bool(d['links']) and all(l['href'].startswith(a[0]) for l in d['links'])" "$app/ogc" || true)"
if [[ "$code" == 200 && "$links_ok" == true ]]; then
  ok "ogc: landing page links start with $app/ogc (KARTA_PUBLIC_APP_URL reaches the app)"
else
  first="$(json "d['links'][0]['href']" || true)"
  fail "ogc: landing page (HTTP $code, first link ${first:-?}, expected prefix $app/ogc)"
fi

code="$(req GET "$app/ogc/conformance" -H 'Accept: application/json')"
if [[ "$code" == 200 ]] && json 'd["conformsTo"][0]' >/dev/null; then
  ok "ogc: /ogc/conformance 200"
else
  fail "ogc: /ogc/conformance ($(why "$code"))"
fi

# --- 3. Session auth ---------------------------------------------------------------
code="$(req GET "$app/api/me")"
if [[ "$code" == 401 ]]; then
  ok "auth: anonymous /api/me is 401"
else
  fail "auth: anonymous /api/me (HTTP $code, expected 401)"
fi

credentials="$(python3 -I -c 'import json, os; print(json.dumps({"email": os.environ["KARTA_ADMIN_EMAIL"], "password": os.environ["KARTA_ADMIN_PASSWORD"]}))')"
code="$(req POST "$app/api/auth/sign-in/email" -c "$jar" -b "$jar" -H "Origin: $app" \
  -H 'Content-Type: application/json' --data-binary @- <<<"$credentials")"
unset credentials
if [[ "$code" == 200 ]]; then
  signed_in=true
  # The server's own clock, a minute early: what it records as uploaded from now on is ours.
  run_started="$(python3 -I -c 'import sys
from datetime import timedelta
from email.utils import parsedate_to_datetime
print((parsedate_to_datetime(sys.argv[1]) - timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%S"))' "$(header date)" 2>/dev/null || true)"
  ok "auth: sign-in 200"
else
  # The body of a failed sign-in holds an error message only, never the password.
  fail "auth: sign-in (HTTP $code, $(head -c 200 "$body" | tr '\n' ' '))"
fi

if [[ "$signed_in" == true ]]; then
  code="$(req GET "$app/api/me" -b "$jar")"
  is_admin="$(json '"administer" in d["user"]["abilities"]' || true)"
  if [[ "$code" == 200 && "$is_admin" == true ]]; then
    ok "auth: /api/me 200 with the ability to administer"
  else
    fail "auth: /api/me (HTTP $code, administer=${is_admin:-?})"
  fi

  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H 'Origin: http://evil.example' \
    -H 'Content-Type: application/json' -d '{}')"
  if [[ "$code" == 403 ]]; then
    ok "auth: a change with a foreign Origin is refused (403)"
  else
    fail "auth: a change with a foreign Origin answered HTTP $code, expected 403"
  fi

  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{}')"
  token_len="$(json 'len(d["token"])' || true)"
  if [[ "$code" == 200 && "${token_len:-0}" -gt 0 ]]; then
    ok "auth: tile-token exchange 200 (token not shown)"
  else
    fail "auth: tile-token exchange (HTTP $code)"
  fi
  : >"$body" # the token is no longer needed
fi

# table_edit_check LAYER FIELD: a registered table is locked until an admin unlocks it;
# then a value can be changed and restored, but no feature added (M38, D-192, D-193).
table_edit_check() {
  local layer="$1" field="$2" code fid etag before edit fingerprint change
  local items="$app/api/layers/$layer/items"
  local send=(-b "$jar" -H "Origin: $app" -H 'Content-Type: application/json')
  change="$(python3 -I -c 'import json, sys; print(json.dumps({"properties": {sys.argv[1]: "changed by the smoke test"}}))' "$field")"

  code="$(req GET "$items?limit=1" -b "$jar")"
  fid="$(json 'd["items"][0]["id"]' || true)"
  etag="$(json 'd["items"][0]["etag"]' || true)"
  before="$(json 'd["items"][0]["properties"][a[0]]' "$field" || true)"
  code="$(req PATCH "$items/$fid" "${send[@]}" -H "If-Match: \"$etag\"" -d "$change")"
  if [[ "$code" == 409 && "$(json 'd["error"]' || true)" == not_editable ]]; then
    ok "table edits: refused while the table is locked"
  else
    fail "table edits: a locked table ($(why "$code"))"
  fi

  code="$(req GET "$app/api/layers/$layer/editing" -b "$jar")"
  fingerprint="$(json 'd["editing"]["fingerprint"]' || true)"
  code="$(req PUT "$app/api/layers/$layer/editing" "${send[@]}" -d "{\"unlocked\":true,\"fingerprint\":\"$fingerprint\"}")"
  if [[ "$code" == 200 ]]; then
    ok "table edits: unlocked by the admin"
  else
    fail "table edits: unlock ($(why "$code"))"
    return
  fi

  code="$(req PATCH "$items/$fid" "${send[@]}" -H "If-Match: \"$etag\"" -d "$change")"
  if [[ "$code" == 200 && "$(json 'd["item"]["properties"][a[0]] == "changed by the smoke test"' "$field" || true)" == true ]]; then
    ok "table edits: a value changed"
  else
    fail "table edits: PATCH ($(why "$code"))"
  fi
  code="$(req POST "$items" "${send[@]}" -d '{"properties":{},"geometry":null}')"
  if [[ "$code" == 409 && "$(json 'd["error"]' || true)" == change_only ]]; then
    ok "table edits: adding a feature is refused"
  else
    fail "table edits: POST ($(why "$code"))"
  fi

  code="$(req GET "$app/api/layers/$layer/edits?limit=1" -b "$jar")"
  edit="$(json 'd["edits"][0]["id"]' || true)"
  code="$(req GET "$app/api/layers/$layer/edits/$edit/restore" -b "$jar")"
  etag="$(json 'd["etag"]' || true)"
  code="$(req POST "$app/api/layers/$layer/edits/$edit/restore" "${send[@]}" -H "If-Match: \"$etag\"" -d '{}')"
  [[ "$code" == 200 ]] || fail "table edits: POST restore ($(why "$code"))"
  code="$(req GET "$items/$fid" -b "$jar")"
  if [[ "$code" == 200 && "$(json 'str(d["item"]["properties"][a[0]]) == a[1]' "$field" "$before" || true)" == true ]]; then
    ok "table edits: restored"
  else
    fail "table edits: the restored value ($(why "$code"))"
  fi

  code="$(req PUT "$app/api/layers/$layer/editing" "${send[@]}" -d '{"unlocked":false}')"
  if [[ "$code" == 200 ]]; then
    ok "table edits: locked again"
  else
    fail "table edits: lock ($(why "$code"))"
  fi
}

# --- 4 and 5. A layer from SMOKE_TABLE, end to end ------------------------------------
if [[ -z "$smoke_table" ]]; then
  info "layer: SMOKE_TABLE not set, layer and tile checks skipped"
elif [[ "$signed_in" != true ]]; then
  fail "layer: skipped, not signed in"
else
  schema_name="${smoke_table%%.*}"
  table_name="${smoke_table#*.}"

  code="$(req GET "$app/api/sources/postgis" -b "$jar")"
  listed="$(json "any(t['schema'] == a[0] and t['table'] == a[1] for t in d['tables'])" "$schema_name" "$table_name" || true)"
  if [[ "$code" == 200 && "$listed" == true ]]; then
    ok "layer: /api/sources/postgis lists $smoke_table"
  else
    fail "layer: /api/sources/postgis does not list $smoke_table (HTTP $code)"
  fi

  register="$(python3 -I -c 'import json, sys; print(json.dumps({"schema": sys.argv[1], "table": sys.argv[2]}))' \
    "$schema_name" "$table_name")"
  code="$(req POST "$app/api/layers" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d "$register")"
  if [[ "$code" == 201 ]]; then
    layer_id="$(json 'd["layer"]["id"]' || true)"
    slug="$(json 'd["layer"]["slug"]' || true)"
  fi
  if [[ "$code" == 201 && -n "$layer_id" && -n "$slug" ]]; then
    ok "layer: registered $smoke_table as '$slug' (201)"
  else
    fail "layer: register $smoke_table ($(why "$code"))"
    slug=""
  fi

  if [[ -n "$slug" ]]; then
    code="$(req PATCH "$app/api/layers/$layer_id" -b "$jar" -H "Origin: $app" \
      -H 'Content-Type: application/json' -d '{"visibility":"public"}')"
    visibility="$(json 'd["layer"]["visibility"]' || true)"
    if [[ "$code" == 200 && "$visibility" == public ]]; then
      ok "layer: made public"
    else
      fail "layer: make public ($(why "$code"))"
    fi

    # Refresh reads the table's columns again (D-132): nothing changed, so none added or gone.
    code="$(req POST "$app/api/layers/$layer_id/refresh" -b "$jar" -H "Origin: $app" \
      -H 'Content-Type: application/json' -d '{}')"
    refreshed="$(json 'd["columns"]["added"] == [] and d["columns"]["removed"] == []' || true)"
    if [[ "$code" == 200 && "$refreshed" == true ]]; then
      ok "layer: refresh reads the columns again"
    else
      fail "layer: refresh ($(why "$code"), columns=$(json 'd.get("columns")' || echo '?'))"
    fi

    # The catalog cache follows NOTIFY, so this is near instant; allow a few seconds.
    collection="$app/ogc/collections/$slug"
    for _ in $(seq 1 10); do
      code="$(req GET "$collection" -H 'Accept: application/json')"
      [[ "$code" == 200 ]] && break
      sleep 1
    done
    if [[ "$code" == 200 ]]; then
      ok "layer: anonymous GET /ogc/collections/$slug 200"
    else
      fail "layer: anonymous GET /ogc/collections/$slug ($(why "$code"))"
    fi

    code="$(req GET "$collection/tiles/WebMercatorQuad?f=tilejson")"
    tiles_ok="$(json "d['tiles'][0].startswith(a[0])" "$collection/tiles/" || true)"
    if [[ "$code" == 200 && "$tiles_ok" == true ]]; then
      ok "layer: TileJSON 200, tiles template on $app"
    else
      fail "layer: TileJSON (HTTP $code, template=$(json "d['tiles'][0]" || echo '?'))"
    fi

    tile="$collection/tiles/WebMercatorQuad/0/0/0"
    code="$(req GET "$tile")"
    ctype="$(header content-type)"
    etag="$(header etag)"
    size="$(wc -c <"$body" | tr -d ' ')"
    if [[ "$code" == 200 && "$ctype" == application/vnd.mapbox-vector-tile* && "$size" -gt 0 ]]; then
      ok "tile: z0 200 $ctype, $size bytes"
    else
      fail "tile: z0 (HTTP $code, ${ctype:-no content type}, $size bytes)"
    fi
    info "tile: Cache-Control: $(header cache-control); Content-Encoding: $(header content-encoding)"
    if [[ -n "$etag" ]]; then
      ok "tile: ETag present"
      code="$(req GET "$tile" -H "If-None-Match: $etag")"
      if [[ "$code" == 304 ]]; then
        ok "tile: revalidation with If-None-Match is 304 through the proxy"
      else
        fail "tile: revalidation answered HTTP $code, expected 304"
      fi
    else
      fail "tile: no ETag"
    fi

    # What browsers do: ask for a compressed response, then revalidate with the ETag
    # that came with it. Caddy's encode handler may rewrite the ETag.
    code="$(req GET "$tile" --compressed)"
    ctype="$(header content-type)"
    etag_c="$(header etag)"
    info "tile (compressed): HTTP $code, Content-Encoding: $(header content-encoding), ETag $([[ "$etag_c" == "$etag" ]] && echo unchanged || echo "changed to $etag_c")"
    if [[ "$code" == 200 && "$ctype" == application/vnd.mapbox-vector-tile* && -s "$body" ]]; then
      ok "tile (compressed): 200 $ctype, decodes to a non-empty body"
    else
      fail "tile (compressed): HTTP $code, ${ctype:-no content type}"
    fi
    if [[ -n "$etag_c" ]]; then
      code="$(req GET "$tile" --compressed -H "If-None-Match: $etag_c")"
      if [[ "$code" == 304 ]]; then
        ok "tile (compressed): revalidation is 304"
      else
        fail "tile (compressed): revalidation answered HTTP $code, expected 304 (does the proxy rewrite the ETag?)"
      fi
    else
      fail "tile (compressed): no ETag"
    fi

    code="$(req GET "$app/pub/layers/$slug/style.json?basemap=none")"
    has_source="$(json "'karta:' + a[0] in d['sources'] and d['version'] == 8" "$slug" || true)"
    if [[ "$code" == 200 && "$has_source" == true ]]; then
      ok "style: /pub/layers/$slug/style.json has source karta:$slug"
    else
      fail "style: /pub/layers/$slug/style.json ($(why "$code"))"
    fi

    if [[ -n "$smoke_table_field" ]]; then
      table_edit_check "$layer_id" "$smoke_table_field"
    else
      info "table edits: SMOKE_TABLE_FIELD not set, skipped"
    fi

    code="$(req DELETE "$app/api/layers/$layer_id" -b "$jar" -H "Origin: $app")"
    if [[ "$code" == 200 ]]; then
      layer_deleted=true
      ok "layer: deleted again"
    else
      fail "layer: delete ($(why "$code"))"
    fi
  fi
fi

# --- 6. Storage through Caddy ------------------------------------------------------
# Caddy passes on only the bucket (D-221): RustFS's health check, its admin interface
# and its internal calls answer nothing here. A provider's S3 (R2, D-154) has none of
# them and refuses these paths its own way.
for path in /health /rustfs/admin/v3/info /rustfs/rpc/ /; do
  code="$(req GET "$storage$path")"
  s3_code="$(grep -oE '<Code>[^<]*</Code>' "$body" | head -n 1 | sed -E 's#</?Code>##g' || true)"
  if [[ "$storage" == https://s3.*.amazonaws.com ]]; then
    info "storage: $storage$path is AWS's own ($code), nothing of ours to check"
  elif [[ "$code" == 404 && -z "$s3_code" ]]; then
    ok "storage: nothing at $storage$path (404)"
  elif [[ "$code" =~ ^4 && -n "$s3_code" && "$(req GET "$storage/health")" != 200 ]]; then
    ok "storage: $storage$path is refused by the provider ($code $s3_code)"
  else
    fail "storage: $storage$path answers $code: the proxy must pass on only the bucket"
  fi
done

# An anonymous bucket listing must be refused by the store itself (S3 XML error), which
# shows the storage hostname reaches it, not the app, and the bucket is private.
# RustFS says 403 AccessDenied; R2 refuses any unsigned request, 400 InvalidArgument.
code="$(req GET "$storage/$bucket/")"
ctype="$(header content-type)"
s3_code="$(grep -oE '<Code>[^<]*</Code>' "$body" | head -n 1 | sed -E 's#</?Code>##g' || true)"
if [[ ("$code" == 403 && "$s3_code" == AccessDenied) || ("$code" == 400 && "$s3_code" == InvalidArgument) ]]; then
  ok "storage: anonymous listing of bucket '$bucket' is $code $s3_code (S3 XML)"
else
  fail "storage: anonymous listing of bucket '$bucket' (HTTP $code, ${ctype:-no content type}, S3 code ${s3_code:-none})"
fi

# --- 7. Upload a file, end to end (M2) -----------------------------------------------
# wait_job ID: polls /api/jobs/ID until it is succeeded or failed (or the timeout);
# prints the final status. The last response body stays in $body.
wait_job() {
  local id="$1" started=$SECONDS status=""
  while ((SECONDS - started < job_timeout)); do
    if [[ "$(req GET "$app/api/jobs/$id" -b "$jar")" == 200 ]]; then
      status="$(json 'd["job"]["status"]' || true)"
      [[ "$status" == succeeded || "$status" == failed || "$status" == cancelled ]] && break
    fi
    sleep 2
  done
  echo "${status:-unknown}"
}

# upload_check MODE: single or multipart.
upload_check() {
  local mode="$1" file="$tmp/smoke-upload.geojson" name size code method upload_id job_id
  name="smoke_${mode}_$(date +%s).geojson"
  # Generated points around Jakarta; the multipart file is padded past 64 MiB.
  python3 -I - "$file" "$mode" <<'PY'
import json, sys
path, mode = sys.argv[1], sys.argv[2]
count = 200 if mode == "single" else 70_000
pad = "" if mode == "single" else "x" * 1000
with open(path, "w", encoding="utf-8") as f:
    f.write('{"type":"FeatureCollection","features":[')
    for i in range(count):
        if i:
            f.write(",")
        lon, lat = 106.7 + (i % 100) * 0.002, -6.3 + (i // 100 % 100) * 0.002
        f.write(json.dumps({"type": "Feature", "properties": {"n": i, "pad": pad},
                            "geometry": {"type": "Point", "coordinates": [lon, lat]}}))
    f.write("]}")
PY
  size="$(wc -c <"$file" | tr -d ' ')"

  code="$(req POST "$app/api/uploads" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"filename\":\"$name\",\"size\":$size,\"contentType\":\"application/geo+json\"}")"
  method="$(json 'd["method"]' || true)"
  upload_id="$(json 'd["upload"]["id"]' || true)"
  if [[ "$code" != 201 || -z "$upload_id" ]]; then
    fail "upload ($mode): POST /api/uploads ($(why "$code"))"
    return
  fi
  if [[ "$method" != "$mode" ]]; then
    fail "upload ($mode): server chose $method for $size bytes"
    return
  fi
  ok "upload ($mode): POST /api/uploads 201 ($size bytes, $method)"

  local complete='{}'
  if [[ "$method" == single ]]; then
    local url
    url="$(json 'd["url"]')"
    code="$(req PUT "$url" -H 'Content-Type: application/geo+json' --data-binary @"$file" --max-time 120)"
    if [[ "$code" == 200 ]]; then
      ok "upload ($mode): PUT to the pre-signed URL on $(python3 -I -c 'import sys,urllib.parse;print(urllib.parse.urlsplit(sys.argv[1]).netloc)' "$url") 200"
    else
      fail "upload ($mode): PUT to storage ($(why "$code"))"
      return
    fi
  else
    local part_size part_count numbers parts_json n etag
    part_size="$(json 'd["partSize"]')"
    part_count="$(json 'd["partCount"]')"
    numbers="$(python3 -I -c 'import sys; print(",".join(str(i) for i in range(1, int(sys.argv[1]) + 1)))' "$part_count")"
    code="$(req POST "$app/api/uploads/$upload_id/parts" -b "$jar" -H "Origin: $app" \
      -H 'Content-Type: application/json' -d "{\"partNumbers\":[$numbers]}")"
    if [[ "$code" != 200 ]]; then
      fail "upload ($mode): part URLs ($(why "$code"))"
      return
    fi
    cp "$body" "$tmp/parts.json"
    split -b "$part_size" -a 3 "$file" "$tmp/part."
    parts_json=""
    n=0
    for part in "$tmp"/part.*; do
      n=$((n + 1))
      local url
      url="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["parts"][int(sys.argv[2]) - 1]["url"])' "$tmp/parts.json" "$n")"
      code="$(req PUT "$url" --data-binary @"$part" --max-time 120)"
      etag="$(header etag)"
      if [[ "$code" != 200 || -z "$etag" ]]; then
        fail "upload ($mode): part $n of $part_count (HTTP $code, ETag ${etag:-missing})"
        rm -f "$tmp"/part.*
        return
      fi
      etag="${etag//\"/}"
      parts_json+="${parts_json:+,}{\"partNumber\":$n,\"etag\":\"$etag\"}"
    done
    rm -f "$tmp"/part.*
    ok "upload ($mode): $n parts of $part_size bytes PUT to storage, ETags read"
    complete="{\"parts\":[$parts_json]}"
  fi

  code="$(req POST "$app/api/uploads/$upload_id/complete" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d "$complete")"
  job_id="$(json 'd["job"]["id"]' || true)"
  if [[ "$code" == 200 && -n "$job_id" ]]; then
    ok "upload ($mode): completed, ingest job queued"
  else
    fail "upload ($mode): complete ($(why "$code"))"
    return
  fi

  local status layer slug token
  status="$(wait_job "$job_id")"
  layer="$(json 'd["job"]["layerIds"][0]' || true)"
  if [[ "$status" == succeeded && -n "$layer" ]]; then
    upload_layers+=("$layer")
    ok "ingest ($mode): job succeeded"
  else
    fail "ingest ($mode): job $status ($(json 'd["job"]["error"]' || echo 'no error'))"
    return
  fi

  code="$(req GET "$app/api/layers/$layer" -b "$jar")"
  slug="$(json 'd["layer"]["slug"]' || true)"
  if [[ "$code" == 200 && "$(json 'd["layer"]["sourceType"] == "upload" and d["layer"]["visibility"] == "private" and d["layer"]["mode"] == "live"' || true)" == true ]]; then
    ok "ingest ($mode): layer $slug is a private live upload layer"
  else
    fail "ingest ($mode): layer ($(why "$code"))"
  fi

  code="$(req GET "$app/ogc/collections/$slug/tiles/WebMercatorQuad/0/0/0")"
  if [[ "$code" == 401 || "$code" == 404 ]]; then
    ok "tile ($mode): anonymous z0 tile of the private layer refused ($code)"
  else
    fail "tile ($mode): anonymous z0 tile answered HTTP $code"
  fi
  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  : >"$body"
  code="$(req GET "$app/ogc/collections/$slug/tiles/WebMercatorQuad/0/0/0" -H "Authorization: Bearer $token")"
  unset token
  local tsize
  tsize="$(wc -c <"$body" | tr -d ' ')"
  if [[ "$code" == 200 && "$(header content-type)" == application/vnd.mapbox-vector-tile* && "$tsize" -gt 0 ]]; then
    ok "tile ($mode): z0 tile with a tile token, $tsize bytes"
  else
    fail "tile ($mode): z0 tile with a tile token (HTTP $code, $tsize bytes)"
  fi

  [[ "$mode" == single && "$smoke_assets" == true ]] && style_check "$layer" "$slug"
  [[ "$mode" == single && "$smoke_maps" == true ]] && map_check "$layer" "$slug"
  [[ "$mode" == single && "$smoke_features" == true ]] && features_check "$layer" "$slug"
  [[ "$mode" == single && "$smoke_exports" == true ]] && export_check "$layer" "$slug"
  [[ "$mode" == single && "$smoke_roles" == true ]] && roles_check "$layer" "$slug"
  [[ "$mode" == single && "$smoke_edits" == true ]] && edit_check "$layer" "$slug"
  [[ "$mode" == single && "$smoke_cache" == true ]] && cache_check "$layer" "$slug"
  [[ "$mode" == single && "$smoke_publish" == true ]] && publish_check "$layer" "$slug"
  [[ "$mode" == single && "$smoke_replace" == true ]] && replace_check "$layer" "$slug"

  # After a replace (M16) the layer's data, and its drop job, belong to the newer upload.
  local first_upload="$upload_id"
  code="$(req GET "$app/api/layers/$layer" -b "$jar")"
  upload_id="$(json 'd["layer"]["uploadId"] or a[0]' "$upload_id" || echo "$upload_id")"
  # Without its file: the upload's page is where the job that drops the table is found.
  code="$(req DELETE "$app/api/layers/$layer" -b "$jar" -H "Origin: $app")"
  if [[ "$code" != 200 ]]; then
    fail "delete ($mode): layer ($(why "$code"))"
    return
  fi
  upload_layers=("${upload_layers[@]/$layer/}")
  local drop_job=""
  code="$(req GET "$app/api/uploads/$upload_id" -b "$jar")"
  drop_job="$(json 'next(j["id"] for j in d["jobs"] if j["type"] == "drop_uploaded_table")' || true)"
  if [[ -n "$drop_job" && "$(wait_job "$drop_job")" == succeeded ]]; then
    ok "delete ($mode): layer deleted and its table dropped by the worker"
  else
    fail "delete ($mode): drop_uploaded_table job ${drop_job:-missing} did not succeed"
  fi
  # Its files go too (D-258): the present one, and the one a replace left behind.
  code="$(req DELETE "$app/api/uploads/$upload_id" -b "$jar" -H "Origin: $app")"
  if [[ "$code" == 204 && "$first_upload" != "$upload_id" ]]; then
    code="$(req DELETE "$app/api/uploads/$first_upload" -b "$jar" -H "Origin: $app")"
  fi
  if [[ "$code" == 204 ]]; then
    ok "delete ($mode): the uploaded file was deleted"
  else
    fail "delete ($mode): the uploaded file ($(why "$code"))"
  fi
}

# --- Feature editing (M20) ---------------------------------------------------------------
# edit_check LAYER_ID SLUG: the uploaded layer's feature n = 5 gets n = 5005 and back,
# through the item API's write routes, as the admin.
edit_check() {
  local layer="$1" slug="$2" code token fid etag old_etag revision tile_before tile_after new_fid new_etag
  local items="$app/api/layers/$layer/items"
  local z0="$app/ogc/collections/$slug/tiles/WebMercatorQuad/0/0/0"

  code="$(req GET "$app/api/layers/$layer" -b "$jar")"
  if [[ "$code" == 200 && "$(json 'd["layer"].get("canEdit") is True and d["layer"].get("editBlock") is None' || true)" == true ]]; then
    ok "edits: the upload layer is editable by the admin"
  else
    fail "edits: canEdit/editBlock ($(why "$code"))"
    return
  fi
  revision="$(json 'd["layer"]["revision"]')"

  code="$(req GET "$items?eq.n=5&limit=1" -b "$jar")"
  fid="$(json 'd["items"][0]["id"]' || true)"
  etag="$(json 'd["items"][0]["etag"]' || true)"
  if [[ "$code" != 200 || -z "$fid" || -z "$etag" ]]; then
    fail "edits: the feature n = 5 and its etag ($(why "$code"))"
    return
  fi
  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  code="$(req GET "$z0" -H "Authorization: Bearer $token")"
  tile_before="$(header etag)"

  code="$(req PATCH "$items/$fid" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -H "If-Match: \"$etag\"" -d '{"properties":{"n":5005}}')"
  if [[ "$code" == 200 && "$(json 'd["item"]["properties"]["n"] == 5005 and d["revision"] > int(a[0])' "$revision" || true)" == true ]]; then
    ok "edits: attribute changed, the revision bumped"
  else
    fail "edits: PATCH the attribute ($(why "$code"))"
    unset token
    return
  fi
  old_etag="$etag"
  etag="$(json 'd["item"]["etag"]')"

  code="$(req PATCH "$items/$fid" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -H "If-Match: \"$old_etag\"" -d '{"properties":{"n":6}}')"
  if [[ "$code" == 412 && "$(json 'd["error"] == "edit_conflict" and d["current"]["properties"]["n"] == 5005' || true)" == true ]]; then
    ok "edits: a stale etag is refused (412) with the current feature"
  else
    fail "edits: stale etag ($(why "$code"))"
  fi

  code="$(req GET "$app/ogc/collections/$slug/items/$fid" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json 'd["properties"]["n"] == 5005' || true)" == true ]]; then
    ok "edits: OGC API Features serves the new value"
  else
    fail "edits: feature after the edit ($(why "$code"))"
  fi
  code="$(req GET "$z0" -H "Authorization: Bearer $token")"
  tile_after="$(header etag)"
  if [[ "$code" == 200 && -n "$tile_before" && "$tile_after" != "$tile_before" ]]; then
    ok "edits: the z0 tile changed (ETag $tile_before -> $tile_after)"
  else
    fail "edits: the z0 tile after the edit (HTTP $code, ETag ${tile_before:-none} -> ${tile_after:-none})"
  fi
  unset token

  code="$(req POST "$items" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d '{"properties":{"n":9999},"geometry":{"type":"LineString","coordinates":[[106.7,-6.3],[106.8,-6.2]]}}')"
  if [[ "$code" == 400 && "$(json 'd["error"]' || true)" == invalid_geometry ]]; then
    ok "edits: a line in a point layer is refused (invalid_geometry)"
  else
    fail "edits: wrong geometry type ($(why "$code"))"
  fi

  code="$(req POST "$items" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d '{"properties":{"n":9999},"geometry":{"type":"Point","coordinates":[106.75,-6.25]}}')"
  new_fid="$(json 'd["item"]["id"]' || true)"
  new_etag="$(json 'd["item"]["etag"]' || true)"
  if [[ "$code" == 201 && -n "$new_fid" && "$(json 'd["item"]["geometry"]["type"] == "Point"' || true)" == true ]]; then
    ok "edits: a new point added (id $new_fid)"
    code="$(req DELETE "$items/$new_fid" -b "$jar" -H "Origin: $app" -H "If-Match: \"$new_etag\"")"
    if [[ "$code" == 200 ]]; then
      ok "edits: the new point deleted"
    else
      fail "edits: DELETE the new point ($(why "$code"))"
    fi
  else
    fail "edits: POST a point ($(why "$code"))"
  fi

  code="$(req PATCH "$items/$fid" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -H "If-Match: $etag" -d '{"properties":{"n":5}}')"
  if [[ "$code" == 200 ]]; then
    ok "edits: the attribute put back"
  else
    fail "edits: put the attribute back ($(why "$code"))"
  fi

  code="$(req GET "$app/api/layers/$layer/edits?limit=10" -b "$jar")"
  if [[ "$code" == 200 && "$(json '[e["action"] for e in d["edits"][:4]] == ["update", "delete", "insert", "update"] and d["edits"][0]["user"] is not None' || true)" == true ]]; then
    ok "edits: the edit history lists the four edits, newest first"
  else
    fail "edits: edit history ($(why "$code"))"
  fi
}

# --- Replace a layer's data (M16) ------------------------------------------------------
# put_upload FILE NAME COMPLETE_JSON [TYPE [JAR TEAM_ID]]: one single-PUT upload (content
# type TYPE, GeoJSON by default), completed with COMPLETE_JSON, by the user of the cookie
# file JAR into the team (D-169; the admin and no team by default);
# prints the job id, or nothing (the reason on stderr).
put_upload() {
  local file="$1" name="$2" complete="$3" type="${4:-application/geo+json}" size code upload_id url
  local by="${5:-$jar}" into=""
  [[ -n "${6:-}" ]] && into=",\"teamId\":\"$6\""
  size="$(wc -c <"$file" | tr -d ' ')"
  code="$(req POST "$app/api/uploads" -b "$by" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"filename\":\"$name\",\"size\":$size,\"contentType\":\"$type\"$into}")"
  upload_id="$(json 'd["upload"]["id"]' || true)"
  url="$(json 'd["url"]' || true)"
  if [[ "$code" != 201 || -z "$url" ]]; then
    echo "POST /api/uploads: $(why "$code")" >&2
    return 0
  fi
  code="$(req PUT "$url" -H "Content-Type: $type" --data-binary @"$file" --max-time 120)"
  if [[ "$code" != 200 ]]; then
    echo "PUT to storage: HTTP $code" >&2
    return 0
  fi
  code="$(req POST "$app/api/uploads/$upload_id/complete" -b "$by" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d "$complete")"
  if [[ "$code" != 200 ]]; then
    echo "complete: $(why "$code")" >&2
    return 0
  fi
  json 'd["job"]["id"]' || true
}

# replace_check LAYER_ID SLUG: re-ingest of a published upload layer (D-116 to D-118).
replace_check() {
  local layer="$1" slug="$2" code build job status rebuild new_build token file="$tmp/smoke-replace.geojson"
  build="$(publish_build "$layer")"
  if [[ -z "$build" ]]; then
    fail "replace: publishing the layer first ($(json 'd["job"]["error"] if "job" in d else d' || echo 'no job'))"
    return
  fi
  python3 -I - "$file" Point <<'PY'
import json, sys
path, kind = sys.argv[1], sys.argv[2]
features = []
for i in range(250):
    lon, lat = 106.7 + (i % 50) * 0.003, -6.3 + (i // 50) * 0.003
    coords = [lon, lat] if kind == "Point" else [[lon, lat], [lon + 0.001, lat + 0.001]]
    features.append({"type": "Feature", "properties": {"n": i, "pad": "", "extra": f"v{i}"},
                     "geometry": {"type": kind, "coordinates": coords}})
with open(path, "w", encoding="utf-8") as f:
    json.dump({"type": "FeatureCollection", "features": features}, f)
PY
  job="$(put_upload "$file" "smoke_replace_$(date +%s).geojson" "{\"replaceLayerId\":\"$layer\"}")"
  if [[ -z "$job" ]]; then
    fail "replace: upload and complete with replaceLayerId"
    return
  fi
  status="$(wait_job "$job")"
  if [[ "$status" == succeeded && "$(json '"extra" in d["job"]["result"]["columns_added"] and d["job"]["result"]["features_after"] == 250 and d["job"]["layerIds"] == a[:1]' "$layer" || true)" == true ]]; then
    ok "replace: re-ingest succeeded, column extra added, 250 features"
  else
    fail "replace: re-ingest job $status ($(json 'd["job"]["error"] or d["job"]["result"]' || echo 'no job'))"
    return
  fi
  rebuild="$(json 'd["job"]["result"]["rebuild_job_id"] or ""' || true)"
  if [[ -n "$rebuild" && "$(wait_job "$rebuild")" == succeeded ]]; then
    new_build="$(json 'd["job"]["result"]["build_id"]' || true)"
    ok "replace: the published layer was rebuilt automatically"
  else
    fail "replace: rebuild job ${rebuild:-missing} did not succeed"
    return
  fi
  code="$(req GET "$app/api/layers/$layer" -b "$jar")"
  if [[ "$(json '(d["layer"]["mode"], d["layer"]["currentBuildId"]) == ("published", a[0]) and a[0] != a[1] and any(c["name"] == "extra" for c in d["layer"]["attributes"])' "$new_build" "$build" || true)" == true ]]; then
    ok "replace: the layer points at the new build and lists the new column"
  else
    fail "replace: layer after the rebuild (HTTP $code)"
  fi
  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  code="$(req GET "$app/ogc/collections/$slug/tiles/WebMercatorQuad/0/0/0" -H "Authorization: Bearer $token")"
  unset token
  if [[ "$code" == 200 && "$(header x-karta-build)" == "$new_build" ]]; then
    ok "replace: tiles come from the new build"
  else
    fail "replace: tile (HTTP $code, X-Karta-Build $(header x-karta-build))"
  fi
  code="$(req GET "$app/api/layers/$layer/files" -b "$jar")"
  if [[ "$code" == 200 && "$(json '[(f["action"], f["current"]) for f in d["files"]][:2] == [("replace", True), ("load", False)]' || true)" == true ]]; then
    ok "replace: the file history lists the replace (current) and the first load"
  else
    fail "replace: GET /api/layers/$layer/files ($(why "$code"))"
  fi

  python3 -I - "$file" LineString <<'PY'
import json, sys
path, kind = sys.argv[1], sys.argv[2]
features = [{"type": "Feature", "properties": {"n": i},
             "geometry": {"type": kind, "coordinates": [[106.7, -6.3 + i * 0.01], [106.8, -6.3 + i * 0.01]]}}
            for i in range(5)]
with open(path, "w", encoding="utf-8") as f:
    json.dump({"type": "FeatureCollection", "features": features}, f)
PY
  job="$(put_upload "$file" "smoke_replace_lines_$(date +%s).geojson" "{\"replaceLayerId\":\"$layer\"}")"
  status="$([[ -n "$job" ]] && wait_job "$job" || echo none)"
  if [[ "$status" == failed && "$(json '"geometries" in (d["job"]["error"] or "")' || true)" == true ]]; then
    ok "replace: a file with line geometries is refused for a point layer"
  else
    fail "replace: line file for a point layer ended $status"
  fi
  code="$(req GET "$app/api/layers/$layer" -b "$jar")"
  if [[ "$(json 'd["layer"]["currentBuildId"] == a[0] and d["layer"]["geometryType"].lower().endswith("point")' "$new_build" || true)" == true ]]; then
    ok "replace: the refused replace left the layer untouched"
  else
    fail "replace: layer after the refused replace (HTTP $code)"
  fi
}

# --- Email (M18) -------------------------------------------------------------------------
# mail_link DIR TO KIND: waits up to 15 s for a message to TO in the stub's DIR and prints
# its first /invite/ or /reset-password/ link (KIND invite or reset-password), or nothing.
mail_link() {
  python3 -I - "$1" "$2" "$3" <<'PY'
import email, email.policy, glob, os, re, sys, time
directory, to, kind = sys.argv[1], sys.argv[2].lower(), sys.argv[3]
deadline = time.time() + 15
while time.time() < deadline:
    for path in sorted(glob.glob(os.path.join(directory, "*.eml")), key=os.path.getmtime, reverse=True):
        with open(path, "rb") as f:
            first = f.readline().decode().lower()
            if to not in first:
                continue
            message = email.message_from_binary_file(f, policy=email.policy.default)
        part = message.get_body(preferencelist=("plain",))
        found = re.search(r"https?://\S+/" + kind + r"/[A-Za-z0-9_-]+", part.get_content() if part else "")
        if found:
            print(found.group(0))
            sys.exit(0)
    time.sleep(0.5)
PY
}

# email_check: with email on, creating a user emails the invite link (the stub SMTP server
# receives it, and it is the same link the admin got); the emailed link sets a password;
# forgot password answers the same for a known and an unknown address and emails a reset
# link to the known one only (D-120).
email_check() {
  local here dir code user address link token password body_known body_unknown count
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  dir="$tmp/mail"
  mkdir -p "$dir"
  python3 -I "$here/smoke/smtp-stub.py" "${SMOKE_SMTP_BIND:-127.0.0.1}" "$SMOKE_SMTP_PORT" "$dir" &
  smtp_pid=$!
  disown "$smtp_pid" 2>/dev/null || true
  sleep 1

  address="smoke-mail-$(python3 -I -c 'import secrets; print(secrets.token_hex(3))')@example.test"
  code="$(req POST "$app/api/users" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"name\":\"Smoke Mail\",\"email\":\"$address\",\"role\":\"viewer\"}")"
  user="$(json 'd["user"]["id"]' || true)"
  mail_user_id="$user"
  if [[ "$code" == 201 && "$(json 'd["delivery"] == {"status": "sent", "to": a[0]}' "$address" || true)" == true ]]; then
    ok "email: creating a user reports the invite as sent"
  else
    fail "email: create a user (HTTP $code, delivery $(json 'd.get("delivery")' || echo '?'))"
    return
  fi
  local given
  given="$(json 'd["link"]["url"]' || true)"
  : >"$body"
  link="$(mail_link "$dir" "$address" invite)"
  if [[ -n "$link" && "$link" == "$given" ]]; then
    ok "email: the invite email arrived with the same link the admin got (link not shown)"
  else
    fail "email: no invite email with the admin's link reached the stub"
    return
  fi
  unset given
  token="${link##*/}"
  password="$(python3 -I -c 'import secrets; print(secrets.token_urlsafe(18))')"
  code="$(req POST "$app/api/invitations/$token" -H "Origin: $app" -H 'Content-Type: application/json' \
    --data-binary @- <<<"{\"password\":\"$password\"}")"
  unset password token link
  if [[ "$code" == 204 ]]; then
    ok "email: the emailed invite link set the password"
  else
    fail "email: set the password from the emailed link ($(why "$code"))"
  fi

  code="$(req POST "$app/api/password-resets" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$address\"}")"
  body_known="$code $(cat "$body")"
  link="$(mail_link "$dir" "$address" reset-password)"
  count="$(ls "$dir"/*.eml 2>/dev/null | wc -l | tr -d ' ')"
  code="$(req POST "$app/api/password-resets" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d '{"email":"nobody-smoke@example.test"}')"
  body_unknown="$code $(cat "$body")"
  if [[ "$body_known" == 202* && "$body_known" == "$body_unknown" ]]; then
    ok "email: forgot password answers the same for a known and an unknown address"
  else
    fail "email: forgot password answers differ ($body_known / $body_unknown)"
  fi
  if [[ -n "$link" ]]; then
    token="${link##*/}"
    code="$(req GET "$app/api/invitations/$token")"
    unset token link
    if [[ "$code" == 200 && "$(json 'd["kind"] == "reset"' || true)" == true ]]; then
      ok "email: forgot password emailed a working reset link"
    else
      fail "email: the emailed reset link ($(why "$code"))"
    fi
  else
    fail "email: no reset email reached the stub"
  fi
  sleep 3
  if [[ "$(ls "$dir"/*.eml 2>/dev/null | wc -l | tr -d ' ')" == "$count" ]]; then
    ok "email: nothing was sent for the unknown address"
  else
    fail "email: a message was sent for the unknown address"
  fi

  code="$(req DELETE "$app/api/users/$user" -b "$jar" -H "Origin: $app")"
  [[ "$code" == 200 ]] && mail_user_id="" || fail "email: delete the smoke user ($(why "$code"))"
  kill "$smtp_pid" 2>/dev/null || true
  smtp_pid=""
  ok "email: smoke user and stub removed"
}

# --- Viewer search (M22c) ---------------------------------------------------------------
# search_check LAYER_ID: the CSV layer's name ("Point 0" to "Point 299") made searchable,
# then found through a private map by an admin's token and refused to an anonymous
# caller (D-134); place search answers as configured (D-135).
search_check() {
  local layer="$1" code map_id map_slug token tries
  code="$(req PATCH "$app/api/layers/$layer" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"searchAttributes":["count"]}')"
  if [[ "$code" == 400 && "$(json 'd["error"]' || true)" == invalid_search_attributes ]]; then
    ok "search: a number attribute cannot be searchable (400)"
  else
    fail "search: searchAttributes [count] answered $(why "$code"), expected 400"
  fi
  code="$(req PATCH "$app/api/layers/$layer" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"searchAttributes":["name"]}')"
  [[ "$code" == 200 ]] || fail "search: make name searchable ($(why "$code"))"
  code="$(req POST "$app/api/maps" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"title\":\"Smoke search $(date +%s)\",\"layerIds\":[\"$layer\"]}")"
  map_id="$(json 'd["map"]["id"]' || true)"
  map_slug="$(json 'd["map"]["slug"]' || true)"
  code="$(req GET "$app/pub/maps/$map_slug/search?q=point%2012")"
  if [[ "$code" == 404 ]]; then
    ok "search: a private map's search is refused without a credential (404)"
  else
    fail "search: anonymous search of a private map answered HTTP $code"
  fi
  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  # The catalog follows NOTIFY: near instant, allow a few seconds.
  for tries in 1 2 3 4 5 6 7 8 9 10; do
    code="$(req GET "$app/pub/maps/$map_slug/search?q=POINT%2012" -H "Authorization: Bearer $token")"
    [[ "$code" == 200 && "$(json 'len(d["results"]) > 0' || true)" == true ]] && break
    sleep 1
  done
  if [[ "$code" == 200 && "$(json 'len(d["results"]) == 5 and all(r["attribute"] == "name" and r["value"].startswith("Point 12") and r["bbox"] for r in d["results"])' || true)" == true ]]; then
    ok "search: the map's search finds 5 features by name, ignoring case"
  else
    fail "search: admin search (HTTP $code, $(json '[(r["attribute"], r["value"]) for r in d.get("results", [])]' || echo 'not JSON'))"
  fi
  code="$(req GET "$app/pub/maps/$map_slug/style.json" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json 'd["metadata"]["karta:search"]["features"] and d["metadata"]["karta:layers"][0]["searchable"]' || true)" == true ]]; then
    ok "search: the map style tells the viewer its layer is searchable"
  else
    fail "search: style metadata (HTTP $code, $(json 'd.get("metadata", {}).get("karta:search")' || echo 'not JSON'))"
  fi
  unset token
  code="$(req GET "$app/pub/geocode?q=jakarta")"
  if [[ "$code" == 404 && "$(json 'd["error"]' || true)" == geocoder_off ]]; then
    ok "search: place search is off without KARTA_GEOCODER_URL (404 geocoder_off)"
  elif [[ "$code" == 200 && "$(json 'isinstance(d["places"], list)' || true)" == true ]]; then
    ok "search: place search answers through the configured geocoder"
  else
    fail "search: /pub/geocode answered $(why "$code")"
  fi
  code="$(req DELETE "$app/api/maps/$map_id" -b "$jar" -H "Origin: $app")"
  [[ "$code" == 204 ]] || fail "search: delete the smoke map ($(why "$code"))"
}

# --- CSV and KML uploads (M17) ----------------------------------------------------------
# formats_check: a CSV with lat/lon becomes a point layer that serves tiles, its rows
# without coordinates skipped and counted; projected coordinates under the default WGS84
# are refused, and load after a retry with their system (D-281); a KML with two folders
# becomes two layers (D-119).
formats_check() {
  local file="$tmp/smoke-points.csv" kml="$tmp/smoke-trip.kml" code job status layer chosen slug token ids id
  python3 -I - "$file" <<'PY'
import sys
rows = ["name,Latitude,Longitude,count"]
rows += [f"Point {i},{-6.3 + (i // 20) * 0.004:.4f},{106.7 + (i % 20) * 0.004:.4f},{i}" for i in range(300)]
rows += ["No place 1,,,1", "No place 2,,,2"]
with open(sys.argv[1], "w", encoding="utf-8") as f:
    f.write("\n".join(rows) + "\n")
PY
  job="$(put_upload "$file" "smoke_points_$(date +%s).csv" '{}' text/csv)"
  status="$([[ -n "$job" ]] && wait_job "$job" || echo none)"
  layer="$(json 'd["job"]["layerIds"][0]' 2>/dev/null || true)"
  [[ -n "$layer" ]] && upload_layers+=("$layer")
  if [[ "$status" == succeeded && "$(json 'd["job"]["result"].get("skipped_features") == 2' || true)" == true ]]; then
    ok "formats: a CSV with lat/lon became a layer, 2 rows without coordinates skipped"
  else
    fail "formats: CSV upload ended $status ($(json 'd["job"]["error"] or d["job"]["result"]' || echo 'no job'))"
    return
  fi
  code="$(req GET "$app/api/layers/$layer" -b "$jar")"
  slug="$(json 'd["layer"]["slug"]' || true)"
  if [[ "$(json 'd["layer"]["geometryType"].lower().endswith("point") and [c["name"] for c in d["layer"]["attributes"] if c["name"] != "karta_fid"] == ["name", "count"]' || true)" == true ]]; then
    ok "formats: the CSV layer has points and keeps name and count, not the coordinates"
  else
    fail "formats: CSV layer (HTTP $code, $(json '(d["layer"]["geometryType"], [c["name"] for c in d["layer"]["attributes"]])' || echo '?'))"
  fi
  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  code="$(req GET "$app/ogc/collections/$slug/tiles/WebMercatorQuad/0/0/0" -H "Authorization: Bearer $token")"
  unset token
  if [[ "$code" == 200 ]]; then
    ok "formats: the CSV layer serves tiles"
  else
    fail "formats: CSV layer tile (HTTP $code)"
  fi
  search_check "$layer"

  printf 'name,x,y\nA,11887000,-692000\nB,11888000,-693000\n' >"$file"
  job="$(put_upload "$file" "smoke_projected_$(date +%s).csv" '{}' text/csv)"
  status="$([[ -n "$job" ]] && wait_job "$job" || echo none)"
  chosen=""
  if [[ "$status" == failed && "$(json '(d["job"]["result"] or {}).get("problem") == "coordinate_system"' || true)" == true ]]; then
    ok "formats: projected coordinates without a chosen coordinate system are refused"
    code="$(req POST "$app/api/jobs/$job/retry" -b "$jar" -H "Origin: $app" \
      -H 'Content-Type: application/json' -d '{"sourceSrid":3857}')"
    status="$([[ "$code" == 200 ]] && wait_job "$job" || echo "HTTP $code")"
    chosen="$(json 'd["job"]["layerIds"][0]' 2>/dev/null || true)"
    [[ -n "$chosen" ]] && upload_layers+=("$chosen")
    req GET "$app/api/layers/$chosen" -b "$jar" >/dev/null
    if [[ "$status" == succeeded && "$(json '(lambda e: 106 < e[0] < 107 and -7 < e[1] < -6)(d["layer"]["extent"])' || true)" == true ]]; then
      ok "formats: the same file loads once its coordinate system is chosen, in the right place"
    else
      fail "formats: projected CSV with a chosen coordinate system ended $status"
    fi
  else
    fail "formats: projected CSV ended $status"
    chosen="$(json 'd["job"]["layerIds"][0]' 2>/dev/null || true)"
    [[ -n "$chosen" ]] && upload_layers+=("$chosen")
  fi

  cat >"$kml" <<'KML'
<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Smoke trip</name>
<Folder><name>Stops</name>
<Placemark><name>A</name><description>first</description><Point><coordinates>106.80,-6.20,0</coordinates></Point></Placemark>
<Placemark><name>B</name><Point><coordinates>106.90,-6.30,0</coordinates></Point></Placemark>
</Folder>
<Folder><name>Route</name>
<Placemark><name>R</name><LineString><coordinates>106.80,-6.20 106.90,-6.30</coordinates></LineString></Placemark>
</Folder>
</Document></kml>
KML
  job="$(put_upload "$kml" "smoke_trip_$(date +%s).kml" '{}' application/vnd.google-earth.kml+xml)"
  status="$([[ -n "$job" ]] && wait_job "$job" || echo none)"
  ids="$(json '" ".join(d["job"]["layerIds"])' 2>/dev/null || true)"
  for id in $ids; do upload_layers+=("$id"); done
  if [[ "$status" == succeeded && "$(json 'len(d["job"]["layerIds"]) == 2' || true)" == true ]]; then
    ok "formats: a KML with two folders became two layers"
  else
    fail "formats: KML upload ended $status ($(json 'd["job"]["error"] or d["job"]["result"]' || echo 'no job'))"
  fi

  for id in $layer $chosen $ids; do
    code="$(delete_layer "$id")"
    if [[ "$code" == 200 ]]; then
      upload_layers=("${upload_layers[@]/$id/}")
    else
      fail "formats: deleting layer $id ($(why "$code"))"
      return
    fi
  done
  ok "formats: CSV and KML smoke-test layers deleted"
}

# --- Raster layers (M12) ----------------------------------------------------------------
# raster_upload FILE KIND: uploads a raster (single PUT), completes it (KIND "raster" or
# "" for none) and waits for its job; prints the new layer's id, or nothing.
raster_upload() {
  local file="$1" kind="$2" name size code upload_id url job_id status
  name="smoke_raster_$(python3 -I -c 'import secrets; print(secrets.token_hex(3))')_$(basename "$file")"
  size="$(wc -c <"$file" | tr -d ' ')"
  code="$(req POST "$app/api/uploads" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"filename\":\"$name\",\"size\":$size,\"contentType\":\"application/octet-stream\"}")"
  upload_id="$(json 'd["upload"]["id"]' || true)"
  url="$(json 'd["url"]' || true)"
  if [[ "$code" != 201 || -z "$url" ]]; then
    echo "upload: $(why "$code")" >&2
    return
  fi
  code="$(req PUT "$url" -H 'Content-Type: application/octet-stream' --data-binary @"$file" --max-time 120)"
  [[ "$code" == 200 ]] || { echo "PUT: $(why "$code")" >&2; return; }
  local complete='{}'
  [[ -n "$kind" ]] && complete="{\"kind\":\"$kind\"}"
  code="$(req POST "$app/api/uploads/$upload_id/complete" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d "$complete")"
  job_id="$(json 'd["job"]["id"]' || true)"
  if [[ "$code" != 200 || "$(json 'd["job"]["type"]' || true)" != raster_build ]]; then
    echo "complete: $(why "$code")" >&2
    return
  fi
  status="$(wait_job "$job_id")"
  if [[ "$status" != succeeded ]]; then
    echo "job $status: $(json 'd["job"]["error"]' || true)" >&2
    return
  fi
  json 'd["job"]["layerIds"][0]' || true
}

# tile_at Z: the x and y of the tile holding the rasters' centre (106.75, -6.25).
tile_at() {
  python3 -I -c 'import math,sys
z=int(sys.argv[1]); lon,lat=106.75,-6.25; n=2**z
x=int((lon+180)/360*n); y=int((1-math.asinh(math.tan(math.radians(lat)))/math.pi)/2*n)
print(x, y)' "$1"
}

raster_check() {
  local dir="$tmp/rasters" code token rgb elevation landcover slug z x y before after
  python3 -I "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/smoke/make-rasters.py" "$dir"
  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"

  # Imagery: RGB GeoTIFF.
  rgb="$(raster_upload "$dir/rgb.tif" "")"
  if [[ -z "$rgb" ]]; then
    fail "rasters: RGB GeoTIFF upload and processing"
  else
    raster_layers+=("$rgb")
    code="$(req GET "$app/api/layers/$rgb" -b "$jar")"
    slug="$(json 'd["layer"]["slug"]' || true)"
    z="$(json 'd["layer"]["maxZoom"]' || true)"
    if [[ "$code" == 200 && "$(json 'd["layer"]["kind"] == "raster" and d["layer"]["mode"] == "published" and d["layer"]["raster"]["settings"]["kind"] == "imagery"' || true)" == true ]]; then
      ok "rasters: RGB GeoTIFF processed into a published imagery layer (max zoom $z)"
    else
      fail "rasters: RGB layer JSON ($(why "$code"))"
    fi
    read -r x y <<<"$(tile_at "${z:-0}")"
    code="$(req GET "$app/ogc/collections/$slug/map/tiles/WebMercatorQuad/$z/$y/$x" -H "Authorization: Bearer $token")"
    if [[ "$code" == 200 && "$(header content-type)" == image/webp* && "$(head -c 4 "$body")" == RIFF ]]; then
      ok "rasters: an imagery tile is WebP on the /ogc map tiles address"
    else
      fail "rasters: imagery tile $z/$y/$x ($(why "$code"))"
    fi
    code="$(req GET "$app/ogc/collections/$slug/map/tiles/WebMercatorQuad/$z/$y/$x")"
    [[ "$code" == 404 ]] && ok "rasters: anonymous tile of the private raster refused (404)" \
      || fail "rasters: anonymous imagery tile answered HTTP $code"
    code="$(req GET "$app/ogc/collections" -H "Authorization: Bearer $token")"
    if [[ "$code" == 200 && "$(json 'any(c["id"] == a[0] and any("/map/tiles" in l["href"] for l in c["links"]) for c in d["collections"])' "$slug" || true)" == true ]]; then
      ok "rasters: /ogc/collections lists the imagery layer with a map tileset"
    else
      fail "rasters: imagery collection ($(why "$code"))"
    fi
    code="$(req GET "$app/api/layers/$rgb/cog/download" -b "$jar")"
    local location
    location="$(header location)"
    if [[ "$code" == 302 && -n "$location" ]]; then
      code="$(curl -sS -o "$tmp/cog-head" -w '%{http_code}' -H 'Range: bytes=0-4095' --max-time 30 "$location" 2>/dev/null || echo 000)"
      if [[ ("$code" == 206 || "$code" == 200) && "$(head -c 2 "$tmp/cog-head")" == II ]] && grep -aq "LAYOUT=IFDS_BEFORE_DATA" "$tmp/cog-head"; then
        ok "rasters: the COG downloads through a signed URL and is a Cloud-Optimized GeoTIFF"
      else
        fail "rasters: COG range read HTTP $code"
      fi
    else
      fail "rasters: COG download ($(why "$code"))"
    fi
    code="$(req POST "$app/api/layers/$rgb/exports" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{"format":"gpkg"}')"
    [[ "$code" == 409 && "$(json 'd["error"]' || true)" == use_cog_download ]] \
      && ok "rasters: a vector export of a raster is refused, pointing at the COG" \
      || fail "rasters: export of a raster answered HTTP $code"
  fi

  # Imagery from a palette.
  landcover="$(raster_upload "$dir/landcover.tif" "")"
  if [[ -n "$landcover" ]]; then
    raster_layers+=("$landcover")
    code="$(req GET "$app/api/layers/$landcover" -b "$jar")"
    if [[ "$(json 'd["layer"]["raster"]["settings"]["kind"] == "imagery" and d["layer"]["raster"]["inspection"]["bands"][0]["hasColorTable"]' || true)" == true ]]; then
      ok "rasters: a paletted GeoTIFF becomes imagery with its colours"
    else
      fail "rasters: palette layer JSON ($(why "$code"))"
    fi
  else
    fail "rasters: paletted GeoTIFF upload and processing"
  fi

  # Data: an elevation grid in a zip.
  elevation="$(raster_upload "$dir/elevation.zip" raster)"
  if [[ -z "$elevation" ]]; then
    fail "rasters: zipped ASCII grid upload and processing"
  else
    raster_layers+=("$elevation")
    code="$(req GET "$app/api/layers/$elevation" -b "$jar")"
    slug="$(json 'd["layer"]["slug"]' || true)"
    z="$(json 'd["layer"]["maxZoom"]' || true)"
    before="$(json 'd["layer"]["currentBuildId"]' || true)"
    if [[ "$(json 'd["layer"]["raster"]["settings"]["kind"] == "data" and d["layer"]["build"]["encoding"]["offset"] < 1000 and abs(d["layer"]["build"]["encoding"]["offset"] + d["layer"]["build"]["encoding"]["scale"] * (2**24 - 1) - 2000) < 0.01' || true)" == true ]]; then
      ok "rasters: the grid is a data raster, encoded from just below 1000 (nodata) up to 2000"
    else
      fail "rasters: data layer JSON ($(head -c 300 "$body"))"
    fi
    read -r x y <<<"$(tile_at "${z:-0}")"
    code="$(req GET "$app/pub/layers/$slug/tiles/$z/$x/$y" -H "Authorization: Bearer $token")"
    if [[ "$code" == 200 && "$(header content-type)" == image/* ]]; then
      ok "rasters: a data tile is served on /pub ($(header content-type))"
    else
      fail "rasters: data tile $z/$x/$y ($(why "$code"))"
    fi
    code="$(req GET "$app/pub/layers/$slug/style.json" -H "Authorization: Bearer $token")"
    if [[ "$code" == 200 && "$(json 'any(s["type"] == "raster-dem" and s.get("encoding") == "custom" for s in d["sources"].values()) and any(l["type"] == "color-relief" for l in d["layers"])' || true)" == true ]]; then
      ok "rasters: the style has a custom raster-dem source and a colour-relief layer"
    else
      fail "rasters: data style ($(why "$code"))"
    fi
    code="$(req GET "$app/ogc/collections" -H "Authorization: Bearer $token")"
    [[ "$code" == 200 && "$(json 'a[0] not in [c["id"] for c in d["collections"]]' "$slug" || true)" == true ]] \
      && ok "rasters: the data raster is not an OGC collection" \
      || fail "rasters: /ogc/collections lists the data raster"
    code="$(req POST "$app/api/layers/$elevation/reprocess" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
      -d '{"settings":{"kind":"data","elevation":false}}')"
    local job_id status
    job_id="$(json 'd["job"]["id"]' || true)"
    status="$(wait_job "${job_id:-none}")"
    code="$(req GET "$app/api/layers/$elevation" -b "$jar")"
    after="$(json 'd["layer"]["currentBuildId"]' || true)"
    if [[ "$status" == succeeded && -n "$after" && "$after" != "$before" && "$(json 'd["layer"]["raster"]["settings"]["elevation"] is False' || true)" == true ]]; then
      ok "rasters: reprocess made a new build and swapped it in"
    else
      fail "rasters: reprocess (job $status, build $before -> $after)"
    fi
  fi

  for id in "${raster_layers[@]+"${raster_layers[@]}"}"; do
    code="$(delete_layer "$id")"
    [[ "$code" == 200 ]] || fail "rasters: delete layer $id ($(why "$code"))"
  done
  raster_layers=()
  ok "rasters: smoke-test raster layers deleted"
}

# --- Remote layers and the proxy (M10) --------------------------------------------------
# remote_create JSON: creates a remote layer; prints its id and slug, or nothing.
remote_create() {
  local code
  code="$(req POST "$app/api/layers/remote" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    --data-binary @- <<<"$1")"
  if [[ "$code" == 201 ]]; then
    json 'd["layer"]["id"] + " " + d["layer"]["slug"]' || true
  else
    echo "HTTP $code $(json 'd.get("error", "")' || true)" >&2
  fi
}

remote_check() {
  local here port_file port stub code id slug token secret url leaked
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  port_file="$tmp/stub-port"
  secret="$(python3 -I -c 'import secrets; print(secrets.token_urlsafe(24))')"
  SMOKE_STUB_SECRET="$secret" python3 -I "$here/smoke/remote-stub.py" "${SMOKE_REMOTE_BIND:-127.0.0.1}" "$port_file" &
  stub_pid=$!
  disown "$stub_pid" 2>/dev/null || true  # stopped by PID, without a job notice
  for _ in $(seq 1 50); do [[ -s "$port_file" ]] && break; sleep 0.1; done
  port="$(cat "$port_file" 2>/dev/null || true)"
  if [[ -z "$port" ]]; then
    fail "remote: the stub tile server did not start"
    return
  fi
  stub="http://$SMOKE_REMOTE_HOST:$port"
  local suffix
  suffix="$(python3 -I -c 'import secrets; print(secrets.token_hex(3))')"

  # Unproxied: the style points straight at the remote server.
  read -r id slug <<<"$(remote_create "{\"title\":\"Smoke remote open $suffix\",\"protocol\":\"xyz\",\"url\":\"$stub/open/{z}/{x}/{y}.png\",\"options\":{},\"proxy\":false,\"headerRules\":[],\"queryRules\":[]}")"
  if [[ -n "$id" ]]; then
    remote_layers+=("$id")
    ok "remote: unproxied raster XYZ layer created"
  else
    fail "remote: create an unproxied layer"
  fi
  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  : >"$body"
  if [[ -n "$id" ]]; then
    code="$(req GET "$app/pub/layers/$slug/style.json" -H "Authorization: Bearer $token")"
    if [[ "$code" == 200 && "$(json 'any(s.get("type") == "raster" and any(t.startswith(a[0] + "/open/") for t in s.get("tiles", [])) for s in d["sources"].values())' "$stub" || true)" == true ]]; then
      ok "remote: the unproxied layer's style reads the remote server directly"
    else
      fail "remote: unproxied style ($(why "$code"))"
    fi
    code="$(req GET "$app/ogc/collections" -H "Authorization: Bearer $token")"
    if [[ "$code" == 200 && "$(json 'a[0] not in [c["id"] for c in d["collections"]]' "$slug" || true)" == true ]]; then
      ok "remote: remote layers are not OGC collections"
    else
      fail "remote: /ogc/collections lists the remote layer ($(why "$code"))"
    fi
    code="$(req GET "$app/pub/layers/$slug/tiles/0/0/0" -H "Authorization: Bearer $token")"
    if [[ "$code" == 404 ]]; then
      ok "remote: an unproxied layer has no proxy route (404)"
    else
      fail "remote: proxy route of an unproxied layer answered HTTP $code"
    fi
  fi

  # Proxied, with the secret in a header and a query parameter.
  read -r id slug <<<"$(SMOKE_STUB_SECRET="$secret" remote_create "$(SMOKE_STUB_SECRET="$secret" python3 -I - "$suffix" "$stub" <<'PY'
import json, os, sys
print(json.dumps({
    "title": f"Smoke remote proxied {sys.argv[1]}", "protocol": "xyz",
    "url": f"{sys.argv[2]}/secret/{{z}}/{{x}}/{{y}}.png", "options": {}, "proxy": True,
    "headerRules": [{"name": "X-Smoke-Key", "value": "{secret}"}],
    "queryRules": [{"name": "k", "value": "{secret}"}],
    "secret": os.environ["SMOKE_STUB_SECRET"],
}))
PY
)")"
  if [[ -n "$id" ]]; then
    remote_layers+=("$id")
    ok "remote: proxied layer with a secret created (its probe passed through the stub)"
    code="$(req GET "$app/pub/layers/$slug/tiles/0/0/0")"
    if [[ "$code" == 404 ]]; then
      ok "remote: anonymous proxied tile of the private layer refused (404)"
    else
      fail "remote: anonymous proxied tile answered HTTP $code"
    fi
    code="$(req GET "$app/pub/layers/$slug/tiles/0/0/0?evilparam=1" -H "Authorization: Bearer $token")"
    if [[ "$code" == 200 && "$(header content-type)" == image/png* ]]; then
      ok "remote: a proxied tile arrives, so the stub saw the secret header and query"
    else
      fail "remote: proxied tile ($(why "$code"))"
    fi
    code="$(req GET "$app/pub/layers/$slug/tiles/0/0/0/evilpath" -H "Authorization: Bearer $token")"
    # The stub runs here: read its log on loopback, whatever name kartaCMS uses.
    code="$(req GET "http://127.0.0.1:$port/log")"
    if [[ "$code" == 200 ]] && ! grep -q evil "$body"; then
      ok "remote: no client path or query reached the stub"
    else
      fail "remote: the stub saw a client-supplied path or query"
    fi
    leaked=false
    for url in "$app/api/layers/$id" "$app/api/layers" "$app/pub/layers/$slug/style.json"; do
      code="$(req GET "$url" -b "$jar" -H "Authorization: Bearer $token")"
      grep -qF "$secret" "$body" && leaked=true
      grep -qF "$secret" "$hdrs" && leaked=true
    done
    if [[ "$leaked" == false && "$(req GET "$app/api/layers/$id" -b "$jar")" == 200 && "$(json 'd["layer"]["remote"]["hasSecret"]' || true)" == true ]]; then
      ok "remote: the secret is set but appears in no API response or style"
    else
      fail "remote: the secret leaked, or hasSecret is not true"
    fi
  else
    fail "remote: create a proxied layer (is KARTA_SECRETS_KEY set and the host allowed?)"
  fi
  unset secret

  # A private address that is not on the operator's list is refused.
  code="$(req POST "$app/api/layers/remote" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"title\":\"Smoke remote private $suffix\",\"protocol\":\"xyz\",\"url\":\"http://10.255.255.1/{z}/{x}/{y}.png\",\"options\":{},\"proxy\":true,\"headerRules\":[],\"queryRules\":[]}")"
  if [[ "$code" == 400 && "$(json 'd["error"]' || true)" == probe_failed ]]; then
    ok "remote: a proxied layer on a private address is refused"
  else
    fail "remote: private address answered HTTP $code"
    id="$(json 'd["layer"]["id"]' || true)"
    [[ -n "$id" ]] && remote_layers+=("$id")
  fi
  unset token

  for id in "${remote_layers[@]+"${remote_layers[@]}"}"; do
    [[ -n "$id" ]] || continue
    code="$(req DELETE "$app/api/layers/$id" -b "$jar" -H "Origin: $app")"
    [[ "$code" == 200 ]] || fail "remote: delete layer $id ($(why "$code"))"
  done
  remote_layers=()
  kill "$stub_pid" 2>/dev/null || true
  stub_pid=""
  ok "remote: smoke-test remote layers deleted, stub stopped"
}

# --- 8. Glyphs and sprites (M3) ---------------------------------------------------------
assets_check() {
  local code size name set_json job_id status url
  # A bundled glyph range: public, from the image (D-064, D-065). The first font
  # of the stack that does not exist gives way to the next.
  code="$(req GET "$app/pub/fonts/No%20Such%20Font,Noto%20Sans%20Regular/0-255.pbf")"
  size="$(wc -c <"$body" | tr -d ' ')"
  if [[ "$code" == 200 && "$(header content-type)" == application/x-protobuf* && "$size" -gt 0 ]]; then
    ok "glyphs: bundled Noto Sans Regular 0-255 through a font stack, $size bytes"
  else
    fail "glyphs: /pub/fonts/.../0-255.pbf (HTTP $code, $size bytes)"
  fi

  name="smoke-$(date +%s)"
  code="$(req POST "$app/api/sprite-sets" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d "{\"name\":\"$name\"}")"
  sprite_set_id="$(json 'd["spriteSet"]["id"]' || true)"
  sprite_set_slug="$(json 'd["spriteSet"]["slug"]' || true)"
  if [[ "$code" == 201 && -n "$sprite_set_id" ]]; then
    ok "sprites: sprite set $sprite_set_slug created"
  else
    fail "sprites: POST /api/sprite-sets ($(why "$code"))"
    return
  fi

  printf '%s' '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><title>pin</title><circle cx="8" cy="8" r="6" fill="#c33"/></svg>' >"$tmp/pin.svg"
  printf '%s' '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><script>alert(1)</script></svg>' >"$tmp/bad.svg"
  code="$(req POST "$app/api/sprite-sets/$sprite_set_id/icons" -b "$jar" -H "Origin: $app" \
    -F "file=@$tmp/bad.svg;type=image/svg+xml")"
  if [[ "$code" == 422 ]]; then
    ok "sprites: an SVG with a script is refused (422)"
  else
    fail "sprites: an SVG with a script answered HTTP $code"
  fi
  code="$(req POST "$app/api/sprite-sets/$sprite_set_id/icons" -b "$jar" -H "Origin: $app" \
    -F "file=@$tmp/pin.svg;type=image/svg+xml")"
  job_id="$(json 'd["job"]["id"]' || true)"
  if [[ "$code" == 201 && -n "$job_id" ]]; then
    ok "sprites: icon uploaded, build job queued"
  else
    fail "sprites: icon upload ($(why "$code"))"
    return
  fi
  status="$(wait_job "$job_id")"
  if [[ "$status" == succeeded ]]; then
    ok "sprites: sprite_build job succeeded"
  else
    fail "sprites: sprite_build job $status ($(json 'd["job"]["error"]' || echo 'no error'))"
    return
  fi

  req GET "$app/api/sprite-sets" -b "$jar" >/dev/null
  url="$(json 'next(s["spriteUrl"] for s in d["spriteSets"] if s["id"] == a[0])' "$sprite_set_id" || true)"
  if [[ -z "$url" || "$url" == None ]]; then
    fail "sprites: the set has no spriteUrl after its build"
    return
  fi
  # A new set is recolourable by default (D-149): its icons are signed distance
  # fields, with a margin around each, so the 1x width is not the SVG's 16.
  local width1x
  code="$(req GET "$url.json")"
  if [[ "$code" == 200 && "$(json '"pin" in d and d["pin"]["pixelRatio"] == 1 and d["pin"].get("sdf") is True' || true)" == true \
    && "$(header cache-control)" == *immutable* ]]; then
    ok "sprites: sprite.json lists the icon as recolourable, cached as immutable"
    width1x="$(json 'd["pin"]["width"]' || true)"
  else
    fail "sprites: sprite.json (HTTP $code, Cache-Control $(header cache-control))"
  fi
  code="$(req GET "$url@2x.json")"
  if [[ "$code" == 200 && -n "${width1x:-}" \
    && "$(json 'd["pin"]["pixelRatio"] == 2 and d["pin"].get("sdf") is True and d["pin"]["width"] == 2 * int(a[0])' "$width1x" || true)" == true ]]; then
    ok "sprites: sprite@2x.json has the icon at twice the size"
  else
    fail "sprites: sprite@2x.json (HTTP $code, $(json 'd.get("pin")' || echo 'no pin'), 1x width ${width1x:-unknown})"
  fi
  code="$(req GET "$url@2x.png")"
  if [[ "$code" == 200 && "$(header content-type)" == image/png* ]]; then
    ok "sprites: sprite@2x.png"
  else
    fail "sprites: sprite@2x.png (HTTP $code, $(header content-type))"
  fi
}

# style_check LAYER_ID SLUG: a style that uses the smoke icon and a bundled font,
# then the assembled and OGC styles, then the style is deleted again.
style_check() {
  local layer="$1" slug="$2" code style_id token spec
  if [[ -z "$sprite_set_slug" ]]; then
    fail "style: no sprite set from the asset checks"
    return
  fi
  code="$(req POST "$app/api/layers/$layer/styles" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' \
    -d '{"name":"smoke","spec":{"layers":[{"id":"x","type":"circle","paint":{"circle-color":42}}]}}')"
  if [[ "$code" == 422 && "$(json 'd["error"]' || true)" == invalid_style ]]; then
    ok "style: an invalid style is refused (422 invalid_style)"
  else
    fail "style: an invalid style answered ($(why "$code"))"
  fi
  spec="{\"name\":\"smoke\",\"spec\":{\"layers\":[{\"id\":\"pins\",\"type\":\"symbol\",\"layout\":{\"icon-image\":\"karta-$sprite_set_slug:pin\",\"text-field\":[\"to-string\",[\"get\",\"n\"]],\"text-font\":[\"Noto Sans Regular\"],\"text-offset\":[0,1.2]}}]}}"
  code="$(req POST "$app/api/layers/$layer/styles" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d "$spec")"
  style_id="$(json 'd["style"]["id"]' || true)"
  if [[ "$code" == 201 && -n "$style_id" ]]; then
    ok "style: a style with an icon and a label created"
  else
    fail "style: POST /api/layers/$layer/styles ($(why "$code"))"
    return
  fi

  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  code="$(req GET "$app/pub/layers/$slug/style.json?style=$style_id&basemap=none" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json '(
  any(s["id"] == "karta-" + a[0] for s in d["sprite"])
  and d["glyphs"].endswith("/pub/fonts/{fontstack}/{range}.pbf")
  and any(l["id"] == "karta:" + a[1] + ":pins" for l in d["layers"])
  and "Noto Sans Regular" in d["metadata"]["karta:fonts"])' "$sprite_set_slug" "$slug" || true)" == true ]]; then
    ok "style: the assembled style has the sprite set, kartaCMS glyphs and the style's layer"
  else
    fail "style: /pub/layers/$slug/style.json?style= (HTTP $code; $(json '
"sprite=%s glyphs=%s layers=%s fonts=%s" % (
  [s.get("id") for s in d.get("sprite", [])] if isinstance(d.get("sprite"), list) else d.get("sprite"),
  d.get("glyphs"), [l["id"] for l in d.get("layers", [])][-3:], d.get("metadata", {}).get("karta:fonts"))' || echo 'not JSON'))"
  fi
  code="$(req GET "$app/ogc/collections/$slug/styles" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json 'any(s["id"] == a[0] for s in d["styles"])' "$style_id" || true)" == true ]]; then
    ok "style: listed by OGC API Styles"
  else
    fail "style: /ogc/collections/$slug/styles (HTTP $code)"
  fi
  code="$(req GET "$app/ogc/collections/$slug/styles/$style_id?f=mapbox" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json 'd["version"] == 8' || true)" == true ]]; then
    ok "style: fetched as a MapLibre style through /ogc"
  else
    fail "style: /ogc/collections/$slug/styles/{id}?f=mapbox (HTTP $code)"
  fi
  unset token

  code="$(req DELETE "$app/api/layers/$layer/styles/$style_id" -b "$jar" -H "Origin: $app")"
  if [[ "$code" == 204 ]]; then
    ok "style: deleted"
  else
    fail "style: delete ($(why "$code"))"
  fi
}

# --- 10. Sharing (M5) ------------------------------------------------------------------
# --- Public catalogue (M19) ----------------------------------------------------------------
# catalogue_check MAP_ID MAP_SLUG LAYER_SLUG: with the map public and the layer private, turn
# the catalogue on, find the map (and not the layer) in /pub/catalogue, check the viewer
# page's tags, robots.txt and sitemap.xml, then put the setting back (D-122 to D-124).
catalogue_check() {
  local map="$1" mslug="$2" lslug="$3" code title
  code="$(req GET "$app/api/settings/catalogue" -b "$jar")"
  if [[ "$code" != 200 ]]; then
    fail "catalogue: GET /api/settings/catalogue ($(why "$code"))"
    return
  fi
  catalogue_before="$(python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); print(json.dumps({k: d["catalogue"][k] for k in ("enabled", "title", "intro")}))' "$body" || true)"
  code="$(req PATCH "$app/api/settings/catalogue" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d '{"enabled":true}')"
  if [[ "$code" == 200 && "$(json 'd["catalogue"]["enabled"] and d["publicCounts"]["maps"] >= 1' || true)" == true ]]; then
    ok "catalogue: turned on; it counts the public map"
  else
    fail "catalogue: PATCH /api/settings/catalogue ($(why "$code"))"
    return
  fi
  code="$(req GET "$app/api/maps/$map" -b "$jar")"
  title="$(json 'd["map"]["title"]' || true)"
  code="$(req GET "$app/pub/catalogue?type=map&q=$(python3 -I -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1]))' "$title")")"
  if [[ "$code" == 200 && "$(json 'any(i["slug"] == a[0] and i["url"] == "/m/" + a[0] for i in d["items"])' "$mslug" || true)" == true ]]; then
    ok "catalogue: the public map is found by its title"
  else
    fail "catalogue: /pub/catalogue?type=map&q=… ($(why "$code"))"
  fi
  code="$(req GET "$app/pub/catalogue?type=layer&limit=48")"
  if [[ "$code" == 200 && "$(json 'all(i["slug"] != a[0] for i in d["items"])' "$lslug" || true)" == true ]]; then
    ok "catalogue: the private layer is not listed"
  else
    fail "catalogue: the private layer appears in /pub/catalogue (HTTP $code)"
  fi
  code="$(req GET "$app/pub/catalogue/layers/$lslug")"
  [[ "$code" == 404 ]] && ok "catalogue: the private layer's catalogue page is refused (404)" \
    || fail "catalogue: /pub/catalogue/layers/$lslug answered HTTP $code"
  code="$(req GET "$app/explore")"
  if [[ "$code" == 200 && "$(header content-type)" == text/html* ]] && grep -q 'og:title' "$body"; then
    ok "catalogue: /explore is served with its preview tags"
  else
    fail "catalogue: /explore (HTTP $code, tags $(grep -c 'og:title' "$body" 2>/dev/null || true))"
  fi
  code="$(req GET "$app/m/$mslug")"
  if [[ "$code" == 200 ]] && grep -q 'og:title' "$body" && ! grep -q 'noindex' "$body"; then
    ok "catalogue: the viewer page has the map's preview tags and may be indexed"
  else
    fail "catalogue: tags on /m/$mslug (HTTP $code)"
  fi
  code="$(req GET "$app/sitemap.xml")"
  if [[ "$code" == 200 ]] && grep -q "/m/$mslug<" "$body" && ! grep -q "/explore/layers/$lslug<" "$body"; then
    ok "catalogue: sitemap.xml lists the public map and not the private layer"
  else
    fail "catalogue: sitemap.xml (HTTP $code)"
  fi
  code="$(req GET "$app/robots.txt")"
  if [[ "$code" == 200 ]] && grep -q '^Sitemap: ' "$body" && grep -q '^Allow: /explore' "$body"; then
    ok "catalogue: robots.txt allows /explore and names the sitemap"
  else
    fail "catalogue: robots.txt (HTTP $code)"
  fi
  catalogue_restore
  if [[ "$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1])["enabled"])' "$catalogue_saved")" == False ]]; then
    code="$(req GET "$app/pub/catalogue")"
    [[ "$code" == 404 ]] && ok "catalogue: off again, /pub/catalogue answers 404" \
      || fail "catalogue: off again, /pub/catalogue answered HTTP $code"
  else
    ok "catalogue: setting put back as it was (on)"
  fi
}

# Puts the catalogue setting back as it was before catalogue_check.
catalogue_restore() {
  [[ -n "$catalogue_before" ]] || return 0
  catalogue_saved="$catalogue_before"
  code="$(req PATCH "$app/api/settings/catalogue" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    --data-binary @- <<<"$catalogue_before")"
  [[ "$code" == 200 ]] || fail "catalogue: putting the setting back ($(why "$code"))"
  catalogue_before=""
}

# share_check MAP_ID MAP_SLUG LAYER_SLUG: public map, map key, revocation.
share_check() {
  local map="$1" mslug="$2" lslug="$3" code tile key key_id token
  # The layer's own z0 tile, without and with the map it is read through (D-071).
  local direct="$app/ogc/collections/$lslug/tiles/WebMercatorQuad/0/0/0"

  code="$(req POST "$app/api/maps/$map/visibility" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"visibility":"public"}')"
  if [[ "$code" == 200 && "$(json 'd["map"]["visibility"]' || true)" == public ]]; then
    ok "share: map made public"
  else
    fail "share: POST /api/maps/$map/visibility ($(why "$code"))"
    return
  fi
  code="$(req GET "$app/pub/maps/$mslug/style.json")"
  tile="$(json 'next(s["tiles"][0] for k, s in d["sources"].items() if k == "karta:" + a[0])' "$lslug" || true)"
  if [[ "$code" == 200 && "$tile" == *"map=$mslug"* ]]; then
    ok "share: anonymous map style of the public map, tile URLs carry ?map="
  else
    fail "share: anonymous /pub/maps/$mslug/style.json (HTTP $code, tile URL ${tile:-missing})"
    tile=""
  fi
  if [[ -n "$tile" ]]; then
    tile="${tile//\{z\}/0}"; tile="${tile//\{x\}/0}"; tile="${tile//\{y\}/0}"
    code="$(req GET "$tile")"
    if [[ "$code" == 200 && "$(header cache-control)" == public* ]]; then
      ok "share: anonymous tile of the private layer through the public map ($(header cache-control))"
    else
      fail "share: anonymous tile through the public map (HTTP $code, Cache-Control $(header cache-control))"
    fi
  fi
  code="$(req GET "$direct")"
  if [[ "$code" == 401 || "$code" == 404 ]]; then
    ok "share: the same tile without ?map= is still refused ($code)"
  else
    fail "share: the private layer's tile without ?map= answered HTTP $code"
  fi
  code="$(req GET "$app/m/$mslug")"
  if [[ "$code" == 200 && "$(header content-type)" == text/html* ]]; then
    ok "share: viewer page /m/$mslug"
    [[ -n "$(header content-security-policy)" ]] && info "share: viewer CSP: $(header content-security-policy)"
  else
    fail "share: viewer page /m/$mslug (HTTP $code)"
  fi
  if [[ "$smoke_catalogue" == true ]]; then
    catalogue_check "$map" "$mslug" "$lslug"
  else
    info "catalogue: SMOKE_CATALOGUE=false, catalogue checks skipped"
  fi
  code="$(req POST "$app/api/maps/$map/visibility" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"visibility":"private"}')"
  code="$(req GET "$app/pub/maps/$mslug/style.json")"
  if [[ "$code" == 401 || "$code" == 404 ]]; then
    ok "share: private again, anonymous map style refused ($code)"
  else
    fail "share: map style after making it private answered HTTP $code"
  fi

  code="$(req POST "$app/api/maps/$map/keys" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"name":"smoke"}')"
  key="$(json 'd["secret"]' || true)"
  key_id="$(json 'd["key"]["id"]' || true)"
  if [[ "$code" == 201 && "$key" == karta_* ]]; then
    ok "share: map key issued"
  else
    fail "share: POST /api/maps/$map/keys ($(why "$code"))"
    return
  fi
  # The exchange takes the key alone: no session cookie.
  code="$(req POST "$app/api/tile-tokens" -H "Authorization: Bearer $key" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  if [[ "$code" == 200 && -n "$token" ]]; then
    code="$(req GET "$app/pub/maps/$mslug/style.json" -H "Authorization: Bearer $token")"
    if [[ "$code" == 200 ]]; then
      ok "share: the key exchanged for a map token without a session; the map style reads with it"
    else
      fail "share: map style with the map token (HTTP $code)"
    fi
  else
    fail "share: exchange with the map key (HTTP $code)"
  fi
  unset token
  code="$(req GET "$direct" -H "Authorization: Bearer $key")"
  if [[ "$code" == 200 && "$(header cache-control)" == private* ]]; then
    ok "share: the map key reads its layer's tile directly on /ogc (private cache)"
  else
    fail "share: tile with the map key (HTTP $code, Cache-Control $(header cache-control))"
  fi

  code="$(req POST "$app/api/api-keys/$key_id/revoke" -b "$jar" -H "Origin: $app")"
  if [[ "$code" == 200 && "$(json 'd["key"]["status"]' || true)" == revoked ]]; then
    ok "share: key revoked"
  else
    fail "share: revoke ($(why "$code"))"
  fi
  code="$(req POST "$app/api/tile-tokens" -H "Authorization: Bearer $key" -H 'Content-Type: application/json' -d '{}')"
  local code2
  code2="$(req GET "$direct" -H "Authorization: Bearer $key")"
  unset key
  if [[ "$code" == 401 && "$code2" == 401 ]]; then
    ok "share: the revoked key is refused by the exchange and on /ogc (401)"
  else
    fail "share: revoked key answered exchange $code, tile $code2"
  fi
}

# --- 9. Maps (M4) ---------------------------------------------------------------------
# tile_size TOKEN URL: the status and byte size of a tile read with TOKEN, as "code size".
tile_size() {
  local code
  code="$(req GET "$2" -H "Authorization: Bearer $1")"
  echo "$code $(wc -c <"$body" | tr -d ' ')"
}

# features_check LAYER_ID SLUG: OGC API Features and the item API (M9). The uploaded
# layer has 200 points on a 100 x 2 grid from 106.7 E, -6.3 N, 0.002 degrees apart,
# with n = 0..199 (columns i % 100, rows i // 100).
features_check() {
  local layer="$1" slug="$2" code token url pages total ids id
  local items="$app/ogc/collections/$slug/items"

  code="$(req GET "$items")"
  if [[ "$code" == 404 ]]; then
    ok "features: anonymous items of the private layer refused (404)"
  else
    fail "features: anonymous items answered HTTP $code, expected 404"
  fi

  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  : >"$body"

  code="$(req GET "$app/ogc/collections/$slug" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json 'd["itemType"] == "feature" and "http://www.opengis.net/def/crs/EPSG/0/3857" in d["crs"] and any(l["rel"] == "items" for l in d["links"])' || true)" == true ]]; then
    ok "features: the collection is a feature collection with items and CRS list"
  else
    fail "features: collection document ($(why "$code"))"
  fi

  url="$items?limit=50"
  pages=0
  total=0
  ids=""
  while [[ -n "$url" && "$pages" -lt 10 ]]; do
    code="$(req GET "$url" -H "Authorization: Bearer $token")"
    [[ "$code" == 200 ]] || break
    pages=$((pages + 1))
    total=$((total + $(json 'd["numberReturned"]' || echo 0)))
    ids+="$(json '",".join(str(f.get("id")) for f in d["features"])' || true),"
    url="$(json 'next((l["href"] for l in d["links"] if l["rel"] == "next"), "")' || true)"
  done
  if [[ "$code" == 200 && "$(header content-type)" == application/geo+json* && "$pages" == 4 && "$total" == 200 \
    && "$(python3 -I -c 'import sys; v=[x for x in sys.argv[1].split(",") if x]; print(len(v) == len(set(v)) == 200)' "$ids")" == True ]]; then
    ok "features: 200 features in 4 pages of 50 by next links, no repeats"
  else
    fail "features: paging (HTTP $code, $pages pages, $total features)"
  fi
  if [[ "$ids" == *Bearer* || "$ids" == *token=* ]]; then
    fail "features: a credential leaked into the features"
  fi

  code="$(req GET "$items?limit=1000&bbox=106.699,-6.301,106.7195,-6.297" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json 'd["numberReturned"]' || true)" == 20 ]]; then
    ok "features: a bbox around the first 10 columns holds 20 features"
  else
    fail "features: bbox ($(why "$code"), numberReturned $(json 'd["numberReturned"]' || echo '?'))"
  fi
  code="$(req GET "$items?n=5" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json '[f["properties"]["n"] for f in d["features"]] == [5]' || true)" == true ]]; then
    ok "features: the attribute filter n=5 returns one feature"
  else
    fail "features: attribute filter ($(why "$code"))"
  fi
  code="$(req GET "$items?limit=1&crs=http://www.opengis.net/def/crs/EPSG/0/3857" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(header content-crs)" == *EPSG/0/3857* && "$(json 'abs(d["features"][0]["geometry"]["coordinates"][0]) > 1e6' || true)" == true ]]; then
    ok "features: crs=EPSG:3857 gives metres and a Content-Crs header"
  else
    fail "features: crs EPSG:3857 ($(why "$code"), Content-Crs $(header content-crs))"
  fi
  id="$(json 'd["features"][0]["id"]' || true)"
  code="$(req GET "$items/$id" -H "Authorization: Bearer $token")"
  if [[ -n "$id" && "$code" == 200 && "$(json 'd["type"] == "Feature" and str(d["id"]) == a[0]' "$id" || true)" == true ]]; then
    ok "features: one feature by id"
  else
    fail "features: feature $id ($(why "$code"))"
  fi
  code="$(req GET "$app/ogc/collections/$slug/queryables" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json '"n" in d["properties"]' || true)" == true ]]; then
    ok "features: queryables list the attribute n"
  else
    fail "features: queryables ($(why "$code"))"
  fi
  code="$(req GET "$items?colour=red" -H "Authorization: Bearer $token")"
  if [[ "$code" == 400 ]]; then
    ok "features: an unknown parameter is refused (400)"
  else
    fail "features: an unknown parameter answered HTTP $code, expected 400"
  fi
  unset token

  code="$(req GET "$app/api/layers/$layer/items?limit=20&eq.n=7" -b "$jar")"
  if [[ "$code" == 200 && "$(json '[r["properties"]["n"] for r in d["items"]] == [7] and len(d["items"][0]["bbox"]) == 4' || true)" == true ]]; then
    ok "items: the item API filters rows and gives each a bounding box"
  else
    fail "items: item API ($(why "$code"))"
  fi
  code="$(req GET "$app/api/layers/$layer/items/count" -b "$jar")"
  if [[ "$code" == 200 && "$(json 'd["count"]' || true)" == 200 ]]; then
    ok "items: the exact count is 200"
  else
    fail "items: count ($(why "$code"))"
  fi
}

# publisher_check JAR USER_ID TEAM_ID OTHER_LAYER SUFFIX: the user becomes a publisher
# (M28b): they upload into their team, manage and publish what comes of it (D-169, D-170),
# and are refused on OTHER_LAYER, which the team only reads.
publisher_check() {
  local pjar="$1" user="$2" team="$3" other="$4" suffix="$5"
  local code team_code file="$tmp/smoke-publisher.geojson" job status own slug pmap r
  code="$(req PATCH "$app/api/users/$user" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"role":"publisher"}')"
  team_code="$(req PATCH "$app/api/teams/$team" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"canMakePublic":true}')"
  if [[ "$code" == 200 && "$team_code" == 200 ]]; then
    ok "publishers: the user is a publisher, in a team that may make things public"
  else
    fail "publishers: set up (role HTTP $code, team HTTP $team_code)"
    return
  fi

  code="$(req POST "$app/api/uploads" -b "$pjar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d '{"filename":"smoke.geojson","size":10,"contentType":"application/geo+json"}')"
  if [[ "$code" == 422 && "$(json 'd["error"]' || true)" == team_required ]]; then
    ok "publishers: an upload without a team is refused (422)"
  else
    fail "publishers: an upload without a team ($(why "$code"), expected 422 team_required)"
  fi

  printf '%s' '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"n":1},"geometry":{"type":"Point","coordinates":[106.8,-6.2]}}]}' >"$file"
  job="$(put_upload "$file" "smoke_publisher_$suffix.geojson" '{}' application/geo+json "$pjar" "$team")"
  status="$(wait_job "${job:-none}")"
  own="$(json 'd["job"]["layerIds"][0]' || true)"
  if [[ "$status" != succeeded || -z "$own" ]]; then
    fail "publishers: upload into the team (job ${job:-missing} $status)"
    return
  fi
  upload_layers+=("$own")
  code="$(req GET "$app/api/layers/$own" -b "$pjar")"
  slug="$(json 'd["layer"]["slug"]' || true)"
  if [[ "$code" == 200 && "$(json 'd["layer"]["canManage"] is True and d["layer"]["canMakePublic"] is True and [t["id"] for t in d["layer"]["managedBy"]] == [a[0]]' "$team" || true)" == true ]]; then
    ok "publishers: their upload made a layer that their team manages"
  else
    fail "publishers: the uploaded layer ($(why "$code"))"
  fi

  code="$(req PATCH "$app/api/layers/$own" -b "$pjar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d "{\"title\":\"Smoke publisher $suffix\",\"visibility\":\"public\"}")"
  # The catalog follows NOTIFY: near instant, allow a few seconds.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    r="$(req GET "$app/ogc/collections/$slug/tiles/WebMercatorQuad/0/0/0")"
    [[ "$r" == 200 ]] && break
    sleep 1
  done
  if [[ "$code" == 200 && "$r" == 200 ]]; then
    ok "publishers: they rename the layer and make it public (anonymous tile 200)"
  else
    fail "publishers: change the layer (HTTP $code), anonymous tile HTTP $r"
  fi

  code="$(req POST "$app/api/maps" -b "$pjar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"title\":\"Smoke publisher map $suffix\",\"layerIds\":[\"$own\"]}")"
  pmap="$(json 'd["map"]["id"]' || true)"
  code="$(req POST "$app/api/maps/${pmap:-none}/visibility" -b "$pjar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"visibility":"public"}')"
  if [[ "$code" == 200 && "$(json 'd["map"]["visibility"] == "public" and d["map"]["canEdit"] is True' || true)" == true ]]; then
    ok "publishers: they make their own map public, and still edit it"
  else
    fail "publishers: make the map public ($(why "$code"))"
  fi
  if [[ -n "$pmap" ]]; then
    code="$(req DELETE "$app/api/maps/$pmap" -b "$pjar" -H "Origin: $app")"
    [[ "$code" == 204 ]] || fail "publishers: delete the map ($(why "$code"))"
  fi

  code="$(req PATCH "$app/api/layers/$other" -b "$pjar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"title":"Not theirs"}')"
  if [[ "$code" == 403 && "$(json 'd["error"]' || true)" == manage_required ]]; then
    ok "publishers: a layer their team only reads can't be changed (403)"
  else
    fail "publishers: change a layer the team only reads ($(why "$code"), expected 403 manage_required)"
  fi
  code="$(req PUT "$app/api/layers/$own/permissions/$team" -b "$pjar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"rowFilter":null}')"
  r="$(req GET "$app/api/users" -b "$pjar")"
  if [[ "$code" == 403 && "$r" == 403 ]]; then
    ok "publishers: permissions and people stay with admins (403)"
  else
    fail "publishers: permissions HTTP $code, people HTTP $r, expected 403 and 403"
  fi

  code="$(delete_layer "$own" "$pjar")"
  if [[ "$code" == 200 ]]; then
    upload_layers=("${upload_layers[@]/$own/}")
    ok "publishers: they delete the layer they uploaded"
  else
    fail "publishers: delete the layer ($(why "$code"))"
  fi
}

# automation_check TEAM_NAME SUFFIX: the commands of docs/automation.md, as they are on
# the page (M29): the user of KARTA_EMAIL and KARTA_PASSWORD, a publisher in the team,
# makes a write key, uploads a file with it and replaces the layer's data. Then what
# the key can't do, the audit log, and that a revoked key is refused.
automation_check() {
  local team="$1" suffix="$2" code own key_id refused
  local script="$tmp/automation.sh" key_file="$tmp/automation-key"
  if ! command -v jq >/dev/null; then
    fail "automation: jq is needed to run the commands of docs/automation.md"
    return
  fi
  if ! python3 -I "$(dirname "${BASH_SOURCE[0]}")/smoke/automation-example.py" >"$script"; then
    fail "automation: no commands in docs/automation.md"
    return
  fi
  # For the checks below; the key is never printed.
  : >"$key_file"
  chmod 600 "$key_file"
  # shellcheck disable=SC2016 # expanded by the script
  printf '%s\n' 'printf "header = \"Authorization: Bearer %s\"\n" "$KARTA_KEY" >"$KEY_FILE"' \
    'printf "%s" "$layer" >"$LAYER_FILE"' >>"$script"
  python3 -I - "$tmp/smoke_automation_1.geojson" "$tmp/smoke_automation_2.geojson" <<'PY'
import json, sys
for path, count, extra in ((sys.argv[1], 2, {}), (sys.argv[2], 3, {"checked": "yes"})):
    features = [{"type": "Feature", "properties": {"n": i, **extra},
                 "geometry": {"type": "Point", "coordinates": [106.8 + i * 0.01, -6.2]}}
                for i in range(count)]
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"type": "FeatureCollection", "features": features}, f)
PY
  : >"$tmp/automation-layer"
  code=0
  # With a time limit, since the page's wait has none, and in a process group of
  # their own, so that nothing they started outlives it.
  KARTA_URL="$app" KARTA_TEAM="$team" KEY_FILE="$key_file" LAYER_FILE="$tmp/automation-layer" \
    KARTA_FILE="$tmp/smoke_automation_1.geojson" KARTA_NEW_FILE="$tmp/smoke_automation_2.geojson" \
    python3 -I -c 'import os, signal, subprocess, sys
run = subprocess.Popen(["bash", sys.argv[1]], start_new_session=True)
try:
    code = run.wait(int(sys.argv[2]))
except subprocess.TimeoutExpired:
    code = "timed out"
finally:
    try:
        os.killpg(run.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass  # all of them have ended
sys.exit(code)' "$script" "$((job_timeout * 2))" \
    >"$tmp/automation-out" 2>"$tmp/automation-err" || code=$?
  own="$(cat "$tmp/automation-layer")"
  [[ -n "$own" ]] || own="$(sed -n 's/^layer: //p' "$tmp/automation-out")"
  [[ -n "$own" ]] && upload_layers+=("$own")
  if [[ "$code" == 0 && -n "$own" ]]; then
    ok "automation: the commands of docs/automation.md ran: key, upload, job, replace"
  else
    fail "automation: the commands of docs/automation.md (exit $code, $(head -c 300 "$tmp/automation-err" | tr '\n' ' '))"
    return
  fi

  code="$(req GET "$app/api/layers/$own/items/count" -K "$key_file")"
  if [[ "$code" == 200 && "$(json 'd["count"]' || true)" == 3 ]]; then
    ok "automation: the layer has the new file's 3 features, read with the key"
  else
    fail "automation: the replaced layer ($(why "$code"))"
  fi
  code="$(req PATCH "$app/api/layers/$own" -K "$key_file" -H 'Content-Type: application/json' \
    -d '{"title":"Smoke key","visibility":"public"}')"
  refused="$(json 'd["error"]' || true)"
  if [[ "$code" == 403 && "$refused" == key_not_allowed ]]; then
    ok "automation: the key can't make the layer public (403)"
  else
    fail "automation: make the layer public with the key ($(why "$code"), expected 403 key_not_allowed)"
  fi
  code="$(req GET "$app/api/audit?entityType=upload&limit=50" -b "$jar")"
  if [[ "$code" == 200 && "$(json 'any((e["key"] or {}).get("name") == "Nightly load" for e in d["events"])' || true)" == true ]]; then
    ok "automation: the audit log names the key"
  else
    fail "automation: the audit log (HTTP $code) has no entry made with the key"
  fi

  code="$(req GET "$app/api/api-keys?kind=personal&status=active" -b "$jar")"
  key_id="$(json 'next(k["id"] for k in d["keys"] if k["user"] and k["user"]["name"] == "Smoke User" and k["name"] == "Nightly load")' || true)"
  code="$(req POST "$app/api/api-keys/${key_id:-none}/revoke" -b "$jar" -H "Origin: $app")"
  refused="$(req GET "$app/api/me" -K "$key_file")"
  if [[ "$code" == 200 && "$refused" == 401 ]]; then
    ok "automation: the revoked key is refused at once (401)"
  else
    fail "automation: revoke the key (HTTP $code), /api/me with it afterwards HTTP $refused"
  fi
  rm -f "$key_file"

  code="$(delete_layer "$own")"
  if [[ "$code" == 200 ]]; then
    upload_layers=("${upload_layers[@]/$own/}")
  else
    fail "automation: delete the layer ($(why "$code"))"
  fi
}

# roles_check LAYER_ID SLUG: users, teams, permissions and row rules (M8, M28a). The
# uploaded features carry n = 0..199; the row rule n < 10 keeps 10 of them.
# --- Exports (M11) ----------------------------------------------------------------------
# export_create JAR LAYER JSON: requests an export; prints its id, or nothing.
export_create() {
  local code
  code="$(req POST "$app/api/layers/$2/exports" -b "$1" -H "Origin: $app" -H 'Content-Type: application/json' -d "$3")"
  if [[ "$code" == 202 ]]; then
    json 'd["export"]["id"]' || true
  else
    echo "HTTP $code $(json 'd.get("error", "")' || true)" >&2
  fi
}

# export_wait JAR ID: waits up to 3 minutes; prints "<status> <featureCount>".
export_wait() {
  local code status=""
  for _ in $(seq 1 90); do
    code="$(req GET "$app/api/exports/$2" -b "$1")"
    status="$(json 'd["export"]["status"]' || true)"
    if [[ "$code" == 200 && "$status" != queued && "$status" != running ]]; then
      echo "$status $(json 'd["export"]["featureCount"]' || true)"
      return
    fi
    sleep 2
  done
  echo "timeout -"
}

# export_fetch JAR ID: follows the download redirect into $tmp/export-file; prints
# "<api status> <storage status> <content-disposition>".
export_fetch() {
  local code location storage
  code="$(req GET "$app/api/exports/$2/download" -b "$1")"
  location="$(header location)"
  if [[ "$code" != 302 || -z "$location" ]]; then
    echo "$code - -"
    return
  fi
  storage="$(curl -sS -o "$tmp/export-file" -D "$hdrs" -w '%{http_code}' --max-time 60 "$location" 2>/dev/null || echo 000)"
  echo "$code $storage $(header content-disposition | tr -d ' ' | cut -c1-80)"
}

export_check() {
  local layer="$1" code id result status count fetched magic
  code="$(req POST "$app/api/layers/$layer/exports/estimate" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  if [[ "$code" == 200 && "$(json 'd["limit"] > 0' || true)" == true ]]; then
    ok "exports: estimate answers ($(json 'd["estimated"]' || true) features, limit $(json 'd["limit"]' || true))"
  else
    fail "exports: estimate ($(why "$code"))"
  fi
  code="$(req POST "$app/api/layers/$layer/exports" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{"format":"zip"}')"
  if [[ "$code" == 400 ]]; then
    ok "exports: an unknown format is refused (400)"
  else
    fail "exports: unknown format answered HTTP $code"
  fi

  # format, request, expected count, magic bytes (python repr of the file's start)
  local cases=(
    'gpkg|{"format":"gpkg"}|200|SQLite format 3'
    'geojson|{"format":"geojson","filter":{"attr":"n","op":"eq","value":5}}|1|{'
    'csv|{"format":"csv","crs":"EPSG:3857","area":{"bbox":[106.699,-6.301,106.7051,-6.2]}}|6|X,Y'
    'shapefile|{"format":"shapefile"}|200|PK'
    'flatgeobuf|{"format":"flatgeobuf"}|200|fgb'
    'kml|{"format":"kml","attributes":["n"]}|200|<?xml'
  )
  # One at a time: a user may have at most 3 unfinished exports (D-100).
  # Not "body": that names the response file every req writes.
  local entry name request expected csv_id=""
  for entry in "${cases[@]}"; do
    IFS='|' read -r name request expected magic <<<"$entry"
    id="$(export_create "$jar" "$layer" "$request")"
    if [[ -z "$id" ]]; then
      fail "exports: request a $name export"
      continue
    fi
    export_ids+=("$id")
    [[ "$name" == csv ]] && csv_id="$id"
    read -r status count <<<"$(export_wait "$jar" "$id")"
    if [[ "$status" != succeeded || "$count" != "$expected" ]]; then
      fail "exports: $name finished $status with $count features, expected $expected ($(json 'd["export"].get("error")' || true))"
      continue
    fi
    read -r code status fetched <<<"$(export_fetch "$jar" "$id")"
    if [[ "$code" == 302 && "$status" == 200 && "$fetched" == *attachment* ]] \
      && [[ "$(head -c "${#magic}" "$tmp/export-file")" == "$magic" ]]; then
      ok "exports: $name with $count features, downloaded through a signed URL as an attachment"
    else
      fail "exports: $name download (API $code, storage $status, '$fetched', starts '$(head -c 12 "$tmp/export-file" | tr -cd '[:print:]')')"
    fi
  done
  # The CSV in Web Mercator: x is in metres, not degrees.
  if [[ -n "$csv_id" ]]; then
    export_fetch "$jar" "$csv_id" >/dev/null
    if [[ "$(python3 -I -c 'import csv,sys; r=list(csv.DictReader(open(sys.argv[1]))); print(len(r) == 6 and all(float(x["X"]) > 1e7 for x in r))' "$tmp/export-file" 2>/dev/null)" == True ]]; then
      ok "exports: the CSV is in Web Mercator metres, 6 rows inside the box"
    else
      fail "exports: CSV coordinates or rows ($(head -c 120 "$tmp/export-file" | tr '\n' ' '))"
    fi
  fi
  code="$(req GET "$app/api/exports" -b "$jar")"
  if [[ "$code" == 200 && "$(json 'all(i in [e["id"] for e in d["exports"]] for i in a)' "${export_ids[@]}" || true)" == true ]]; then
    ok "exports: My exports lists them"
  else
    fail "exports: list ($(why "$code"))"
  fi
}

roles_check() {
  local layer="$1" slug="$2" code suffix link invite admin_token user_token
  local full narrowed whole r
  local tile="$app/ogc/collections/$slug/tiles/WebMercatorQuad/0/0/0"
  local ujar="$tmp/user-cookies"
  suffix="$(python3 -I -c 'import secrets; print(secrets.token_hex(4))')"

  code="$(req POST "$app/api/teams" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"name\":\"smoke-team-$suffix\"}")"
  team_id="$(json 'd["team"]["id"]' || true)"
  if [[ "$code" == 201 && -n "$team_id" ]]; then
    ok "teams: team created"
  else
    fail "teams: create a team ($(why "$code"))"
    team_id=""
    return
  fi

  code="$(req POST "$app/api/users" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"name\":\"Smoke User\",\"email\":\"smoke-$suffix@example.test\",\"role\":\"viewer\",\"teamIds\":[\"$team_id\"]}")"
  user_id="$(json 'd["user"]["id"]' || true)"
  link="$(json 'd["link"]["url"]' || true)"
  : >"$body"
  if [[ "$code" == 201 && -n "$user_id" && "$link" == "$app/invite/"* ]]; then
    ok "users: user created with an invite link (link not shown)"
  else
    fail "users: create a user (HTTP $code)"
    user_id=""
    return
  fi
  invite="${link##*/}"
  unset link

  code="$(req GET "$app/api/invitations/$invite")"
  if [[ "$code" == 200 && "$(json 'd["kind"] == "invite" and d["email"] == a[0]' "smoke-$suffix@example.test" || true)" == true ]]; then
    ok "users: the invite link names the user"
  else
    fail "users: GET the invite link ($(why "$code"))"
  fi
  # The password is made here and never printed; it reaches curl through stdin.
  local password
  password="$(python3 -I -c 'import secrets; print(secrets.token_urlsafe(18))')"
  code="$(req POST "$app/api/invitations/$invite" -H "Origin: $app" -H 'Content-Type: application/json' \
    --data-binary @- <<<"{\"password\":\"$password\"}")"
  if [[ "$code" == 204 ]]; then
    ok "users: password set through the invite link"
  else
    fail "users: set the password ($(why "$code"))"
  fi
  code="$(req POST "$app/api/invitations/$invite" -H "Origin: $app" -H 'Content-Type: application/json' \
    --data-binary @- <<<"{\"password\":\"$password\"}")"
  if [[ "$code" == 404 ]]; then
    ok "users: the invite link works only once"
  else
    fail "users: a used invite link answered HTTP $code, expected 404"
  fi
  unset invite

  code="$(req POST "$app/api/auth/sign-in/email" -c "$ujar" -b "$ujar" -H "Origin: $app" \
    -H 'Content-Type: application/json' --data-binary @- \
    <<<"{\"email\":\"smoke-$suffix@example.test\",\"password\":\"$password\"}")"
  if [[ "$code" == 200 ]]; then
    ok "users: the invited user signs in"
  else
    fail "users: sign in as the invited user (HTTP $code)"
    return
  fi
  code="$(req GET "$app/api/me" -b "$ujar")"
  if [[ "$code" == 200 && "$(json 'd["user"]["role"] == "viewer" and d["user"]["abilities"] == [] and [t["id"] for t in d["user"]["teams"]] == [a[0]]' "$team_id" || true)" == true ]]; then
    ok "users: /api/me says the user is a viewer in their team"
  else
    fail "users: /api/me as the user ($(why "$code"))"
  fi
  code="$(req POST "$app/api/layers/$layer/refresh" -b "$ujar" -H "Origin: $app")"
  if [[ "$code" == 404 ]]; then
    ok "users: a viewer cannot refresh a layer, nor learn that it exists (404)"
  else
    fail "users: a viewer's refresh answered HTTP $code, expected 404"
  fi

  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  admin_token="$(json 'd["token"]' || true)"
  code="$(req POST "$app/api/tile-tokens" -b "$ujar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  user_token="$(json 'd["token"]' || true)"
  : >"$body"
  read -r code full <<<"$(tile_size "$admin_token" "$tile")"
  r="$(tile_size "$user_token" "$tile")"
  if [[ "$code" == 200 && "${r%% *}" == 404 ]]; then
    ok "permissions: without a permission the user gets 404 for the private layer"
  else
    fail "permissions: admin tile HTTP $code, user tile HTTP ${r%% *} (expected 200 and 404)"
  fi

  # A map shared with the team (D-133): an admin's share lets the team read the
  # private layer through the map (?map=), and only through it.
  local shared_id="" shared_slug="" listed tries
  code="$(req POST "$app/api/maps" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"title\":\"Smoke shared map $suffix\",\"layerIds\":[\"$layer\"]}")"
  if [[ "$code" == 201 ]]; then
    shared_id="$(json 'd["map"]["id"]' || true)"
    shared_slug="$(json 'd["map"]["slug"]' || true)"
  fi
  code="$(req PUT "$app/api/maps/$shared_id/teams/$team_id" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{}')"
  if [[ "$code" == 409 && "$(json 'd["error"]' || true)" == share_grants_layers ]]; then
    ok "map teams: sharing a map whose layer the team can't read asks first (409)"
  else
    fail "map teams: share without grantLayers ($(why "$code"), expected 409 share_grants_layers)"
  fi
  code="$(req PUT "$app/api/maps/$shared_id/teams/$team_id" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"grantLayers":true}')"
  [[ "$code" == 200 ]] || fail "map teams: share with grantLayers ($(why "$code"))"
  code="$(req GET "$app/api/maps" -b "$ujar")"
  listed="$(json "any(m['id'] == a[0] for m in d['maps'])" "$shared_id" || true)"
  if [[ "$code" == 200 && "$listed" == true ]]; then
    ok "map teams: the user sees the map shared with their team"
  else
    fail "map teams: the user's map list (HTTP $code, listed=$listed)"
  fi
  # The catalog follows NOTIFY: near instant, allow a few seconds.
  for tries in 1 2 3 4 5 6 7 8 9 10; do
    r="$(tile_size "$user_token" "$tile?map=$shared_slug")"
    [[ "${r%% *}" == 200 ]] && break
    sleep 1
  done
  whole="$(tile_size "$user_token" "$tile")"
  if [[ "${r%% *}" == 200 && "${r#* }" == "$full" && "${whole%% *}" == 404 ]]; then
    ok "map teams: through the shared map the user reads the layer whole, and not without ?map= (404)"
  else
    fail "map teams: user tile through the map HTTP ${r%% *} (${r#* } of $full bytes), without it HTTP ${whole%% *}"
  fi
  code="$(req PATCH "$app/api/maps/$shared_id" -b "$ujar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"title":"Not mine"}')"
  if [[ "$code" == 403 ]]; then
    ok "map teams: the user opens the shared map read-only (403 on a change)"
  else
    fail "map teams: a member's change answered HTTP $code, expected 403"
  fi
  code="$(req DELETE "$app/api/maps/$shared_id/teams/$team_id" -b "$jar" -H "Origin: $app")"
  for tries in 1 2 3 4 5 6 7 8 9 10; do
    r="$(tile_size "$user_token" "$tile?map=$shared_slug")"
    [[ "${r%% *}" == 404 ]] && break
    sleep 1
  done
  if [[ "$code" == 200 && "${r%% *}" == 404 ]]; then
    ok "map teams: after unsharing, the map no longer reads the layer for the user"
  else
    fail "map teams: unshare (HTTP $code), user tile through the map HTTP ${r%% *}"
  fi
  code="$(req DELETE "$app/api/maps/$shared_id" -b "$jar" -H "Origin: $app")"
  [[ "$code" == 204 ]] || fail "map teams: delete the shared map ($(why "$code"))"

  code="$(req PUT "$app/api/layers/$layer/permissions/$team_id" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"rowFilter":null}')"
  read -r r whole <<<"$(tile_size "$user_token" "$tile")"
  if [[ "$code" == 200 && "$r" == 200 && "$whole" == "$full" ]]; then
    ok "permissions: with whole-layer read the user's tile matches the admin's ($full bytes)"
  else
    fail "permissions: whole-layer read (PUT HTTP $code, tile HTTP $r, $whole vs $full bytes)"
  fi

  code="$(req PUT "$app/api/layers/$layer/permissions/$team_id" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"rowFilter":{"attr":"n","op":"lt","value":10}}')"
  local words
  words="$(json 'd["permission"]["rowFilterText"]' || true)"
  read -r r narrowed <<<"$(tile_size "$user_token" "$tile")"
  if [[ "$code" == 200 && "$r" == 200 && "$narrowed" -gt 0 && "$narrowed" -lt "$full" ]]; then
    ok "row rules: \"$words\" narrows the user's tile ($narrowed of $full bytes)"
  else
    fail "row rules: PUT HTTP $code, tile HTTP $r, $narrowed vs $full bytes"
  fi
  if [[ "$smoke_features" == true ]]; then
    code="$(req GET "$app/ogc/collections/$slug/items?limit=1000" -H "Authorization: Bearer $user_token")"
    if [[ "$code" == 200 && "$(json 'd["numberReturned"] == 10 and all(f["properties"]["n"] < 10 for f in d["features"])' || true)" == true ]]; then
      ok "row rules: OGC API Features returns only the 10 rows the rule allows"
    else
      fail "row rules: items as the user ($(why "$code"))"
    fi
  fi
  if [[ "$smoke_exports" == true ]]; then
    local uexport
    code="$(req PUT "$app/api/layers/$layer/permissions/$team_id" -b "$jar" -H "Origin: $app" \
      -H 'Content-Type: application/json' -d '{"rowFilter":{"attr":"n","op":"lt","value":10},"export":true}')"
    uexport="$(export_create "$ujar" "$layer" '{"format":"geojson"}')"
    [[ -n "$uexport" ]] && export_ids+=("$uexport")
    read -r r narrowed <<<"$(export_wait "$ujar" "${uexport:-none}")"
    if [[ "$code" == 200 && "$r" == succeeded && "$narrowed" == 10 ]]; then
      ok "exports: the user's export holds only the 10 rows their row rule allows"
    else
      fail "exports: user export under a row rule (PUT HTTP $code, $r with $narrowed features)"
    fi
    read -r code r _ <<<"$(export_fetch "$ujar" "${uexport:-none}")"
    local other
    other="$(req GET "$app/api/exports/${export_ids[0]:-none}/download" -b "$ujar")"
    if [[ "$code" == 302 && "$r" == 200 && "$other" == 404 ]]; then
      ok "exports: the user downloads their own export but not the admin's (404)"
    else
      fail "exports: user downloads (own API $code storage $r, admin's HTTP $other)"
    fi
    for id in "${export_ids[@]+"${export_ids[@]}"}"; do
      code="$(req DELETE "$app/api/exports/$id" -b "$jar" -H "Origin: $app")"
      [[ "$code" == 204 ]] || fail "exports: delete $id (HTTP $code)"
    done
    code="$(req GET "$app/api/exports/${export_ids[0]:-none}/download" -b "$jar")"
    if [[ "$code" == 410 || "$code" == 404 ]]; then
      ok "exports: deleted exports can no longer be downloaded (HTTP $code); cleanup removes the files"
    else
      fail "exports: download after delete answered HTTP $code"
    fi
    export_ids=()
  fi
  # A second team with a rule of its own (D-166): the user reads what either allows.
  local rows union_token="" joined=""
  code="$(req POST "$app/api/teams" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"name\":\"smoke-team-two-$suffix\"}")"
  team2_id="$(json 'd["team"]["id"]' || true)"
  if [[ "$code" == 201 && -n "$team2_id" ]]; then
    code="$(req PUT "$app/api/layers/$layer/permissions/$team2_id" -b "$jar" -H "Origin: $app" \
      -H 'Content-Type: application/json' -d '{"rowFilter":{"attr":"n","op":"ge","value":195}}')"
    joined="$(req PUT "$app/api/teams/$team2_id/members/$user_id" -b "$jar" -H "Origin: $app")"
    # On /api the change applies at once; a tile token keeps its teams, so take a new one.
    rows="$(req GET "$app/api/layers/$layer/items/count" -b "$ujar")"
    rows="$rows $(json 'd["count"]' || true)"
    if [[ "$code" == 200 && "$joined" == 2* && "$rows" == "200 15" ]]; then
      ok "teams: in two teams the user reads the union of their row rules (10 + 5 rows)"
    else
      fail "teams: the union (rule HTTP $code, member HTTP $joined, count '$rows', expected '200 15')"
    fi
    code="$(req POST "$app/api/tile-tokens" -b "$ujar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
    union_token="$(json 'd["token"]' || true)"
    : >"$body"
    # The first team's rule alone, for the size to compare with.
    read -r r narrowed <<<"$(tile_size "$user_token" "$tile")"
    read -r code whole <<<"$(tile_size "$union_token" "$tile")"
    if [[ "$r" == 200 && "$code" == 200 && "$whole" -gt "$narrowed" && "$whole" -lt "$full" ]]; then
      ok "teams: a new tile token reads both teams' rows ($whole bytes, one team $narrowed, all $full)"
    else
      fail "teams: the union's tile HTTP $code with $whole bytes, one team's HTTP $r with $narrowed, all $full"
    fi
    unset union_token
    code="$(req DELETE "$app/api/teams/$team2_id" -b "$jar" -H "Origin: $app")"
    rows="$(req GET "$app/api/layers/$layer/items/count" -b "$ujar")"
    rows="$rows $(json 'd["count"]' || true)"
    if [[ "$code" == 204 && "$rows" == "200 10" ]]; then
      team2_id=""
      ok "teams: deleting the second team takes its rows away again"
    else
      fail "teams: delete the second team (HTTP $code), count '$rows', expected '200 10'"
    fi
  else
    fail "teams: create a second team ($(why "$code"))"
  fi

  read -r r whole <<<"$(tile_size "$admin_token" "$tile")"
  if [[ "$r" == 200 && "$whole" == "$full" ]]; then
    ok "row rules: the admin still reads the whole layer"
  else
    fail "row rules: admin tile HTTP $r, $whole vs $full bytes"
  fi
  code="$(req PUT "$app/api/layers/$layer/permissions/$team_id" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"rowFilter":{"attr":"missing","op":"eq","value":1}}')"
  if [[ "$code" == 400 && "$(json 'd["error"]' || true)" == invalid_row_rule ]]; then
    ok "row rules: a rule on an unknown attribute is refused"
  else
    fail "row rules: an unknown attribute answered HTTP $code"
  fi

  code="$(req PATCH "$app/api/layers/$layer" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"mode":"cached","cacheMaxAgeSeconds":3600}')"
  if [[ "$code" == 409 && "$(json 'd["error"] == "row_rules_present" and a[0] in [r["id"] for r in d["teams"]]' "$team_id" || true)" == true ]]; then
    ok "fail closed: switching to cached is refused while the layer has row rules"
  else
    fail "fail closed: switch to cached with rules ($(why "$code"))"
  fi
  code="$(req PATCH "$app/api/layers/$layer" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"mode\":\"cached\",\"cacheMaxAgeSeconds\":3600,\"dropRowRules\":true,\"wholeLayerRead\":[\"$team_id\"]}")"
  local switched=$code
  code="$(req GET "$app/api/layers/$layer/permissions" -b "$jar")"
  if [[ "$switched" == 200 && "$(json '[p["rowFilter"] for p in d["permissions"] if p["teamId"] == a[0]] == [None] and d["rowRules"]["allowed"] is False' "$team_id" || true)" == true ]]; then
    ok "fail closed: with dropRowRules the rule became whole-layer read, and rules are now refused"
  else
    fail "fail closed: switch with dropRowRules (HTTP $switched, permissions HTTP $code)"
  fi
  code="$(req PATCH "$app/api/layers/$layer" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"mode":"live"}')"
  [[ "$code" == 200 ]] || fail "fail closed: switch back to live ($(why "$code"))"

  # The team reads the whole layer now, and doesn't manage it.
  publisher_check "$ujar" "$user_id" "$team_id" "$layer" "$suffix"
  KARTA_EMAIL="smoke-$suffix@example.test" KARTA_PASSWORD="$password" automation_check \
    "smoke-team-$suffix" "$suffix"
  unset password

  code="$(req PATCH "$app/api/users/$user_id" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"status":"disabled"}')"
  local me
  me="$(req GET "$app/api/me" -b "$ujar")"
  if [[ "$code" == 200 && "$me" == 401 ]]; then
    ok "users: disabling the user ends their session"
  else
    fail "users: disable (HTTP $code, /api/me afterwards HTTP $me)"
  fi
  unset admin_token user_token

  code="$(req DELETE "$app/api/users/$user_id" -b "$jar" -H "Origin: $app")"
  if [[ "$code" == 200 ]]; then
    user_id=""
    ok "users: smoke-test user deleted"
  else
    fail "users: delete ($(why "$code"))"
  fi
  code="$(req DELETE "$app/api/teams/$team_id" -b "$jar" -H "Origin: $app")"
  if [[ "$code" == 204 ]]; then
    team_id=""
    ok "teams: smoke-test team deleted, with its permissions"
  else
    fail "teams: delete ($(why "$code"))"
  fi
}

# cache_check LAYER_ID SLUG: cached mode, the tile cache and its purge (M6).
cache_check() {
  local layer="$1" slug="$2" code token etag status job
  local tile="$app/ogc/collections/$slug/tiles/WebMercatorQuad/0/0/0"

  code="$(req PATCH "$app/api/layers/$layer" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"mode":"cached","cacheMaxAgeSeconds":3600}')"
  if [[ "$code" == 200 && "$(json '(d["layer"]["mode"], d["layer"]["cacheMaxAgeSeconds"]) == ("cached", 3600)' || true)" == true ]]; then
    ok "cache: layer switched to cached with a maximum age of 1 hour"
  else
    fail "cache: PATCH mode cached ($(why "$code"))"
    return
  fi
  code="$(req PATCH "$app/api/layers/$layer" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"cacheMaxAgeSeconds":30}')"
  if [[ "$code" == 400 && "$(json 'd["error"]' || true)" == invalid_cache_max_age ]]; then
    ok "cache: a maximum age under 1 minute is refused"
  else
    fail "cache: maximum age of 30 s answered HTTP $code"
  fi

  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  code="$(req GET "$tile" -H "Authorization: Bearer $token")"
  etag="$(header etag)"
  if [[ "$code" == 200 && "$(header x-karta-cache)" == miss && -n "$etag" ]]; then
    ok "cache: first request is a miss"
  else
    fail "cache: first request (HTTP $code, X-Karta-Cache $(header x-karta-cache))"
  fi
  code="$(req GET "$tile" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(header x-karta-cache)" == hit && "$(header etag)" == "$etag" ]]; then
    ok "cache: second request is a hit with the same ETag"
  else
    fail "cache: second request (HTTP $code, X-Karta-Cache $(header x-karta-cache))"
  fi
  code="$(req GET "$tile" -H "Authorization: Bearer $token" -H "If-None-Match: $etag")"
  if [[ "$code" == 304 && "$(header x-karta-cache)" == hit ]]; then
    ok "cache: If-None-Match answers 304 from the cache"
  else
    fail "cache: conditional request (HTTP $code, X-Karta-Cache $(header x-karta-cache))"
  fi
  code="$(req POST "$app/api/layers/$layer/refresh" -b "$jar" -H "Origin: $app")"
  code="$(req GET "$tile" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(header x-karta-cache)" == miss ]]; then
    ok "cache: after refresh the tile is a miss at the new revision"
  else
    fail "cache: after refresh (HTTP $code, X-Karta-Cache $(header x-karta-cache))"
  fi

  code="$(req GET "$app/api/layers/$layer/cache" -b "$jar")"
  if [[ "$code" == 200 && "$(json 'd["cache"]["tiles"] >= 1 and d["cache"]["currentTiles"] == 1' || true)" == true ]]; then
    ok "cache: statistics show $(json 'd["cache"]["tiles"]') tiles, 1 current"
  else
    fail "cache: GET /api/layers/$layer/cache ($(why "$code"))"
  fi
  code="$(req DELETE "$app/api/layers/$layer/cache" -b "$jar" -H "Origin: $app")"
  job="$(json 'd["job"]["id"]' || true)"
  if [[ "$code" == 202 && -n "$job" ]]; then
    status="$(wait_job "$job")"
    if [[ "$status" == succeeded ]]; then
      ok "cache: emptied by purge job (deleted $(json 'd["job"]["result"]["deleted"]' || echo '?'))"
    else
      fail "cache: purge job $status ($(json 'd["job"]["error"]' || echo 'no error'))"
    fi
  else
    fail "cache: DELETE /api/layers/$layer/cache ($(why "$code"))"
  fi
  code="$(req GET "$app/api/layers/$layer/cache" -b "$jar")"
  if [[ "$code" == 200 && "$(json 'd["cache"]["tiles"]' || true)" == 0 ]]; then
    ok "cache: no tiles left"
  else
    fail "cache: tiles left after emptying (HTTP $code, $(json 'd["cache"]["tiles"]' || echo '?'))"
  fi
  if [[ -n "$job" ]]; then
    code="$(req GET "$app/api/jobs" -b "$jar")"
    if [[ "$code" == 200 && "$(json 'any(j["id"] == a[0] for j in d["jobs"])' "$job" || true)" == false ]]; then
      code="$(req GET "$app/api/jobs?maintenance=true" -b "$jar")"
      if [[ "$(json 'any(j["id"] == a[0] for j in d["jobs"])' "$job" || true)" == true ]]; then
        ok "cache: purge jobs are hidden from the jobs list unless maintenance=true"
      else
        fail "cache: purge job missing from ?maintenance=true"
      fi
    else
      fail "cache: purge job listed by default (HTTP $code)"
    fi
  fi

  code="$(req PATCH "$app/api/layers/$layer" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"mode":"live"}')"
  if [[ "$code" == 200 && "$(json 'd["layer"]["mode"]' || true)" == live ]]; then
    code="$(req GET "$tile" -H "Authorization: Bearer $token")"
    if [[ "$code" == 200 && -z "$(header x-karta-cache)" ]]; then
      ok "cache: back to live, tiles are drawn without the cache"
    else
      fail "cache: live tile after switching back (HTTP $code, X-Karta-Cache $(header x-karta-cache))"
    fi
  else
    fail "cache: PATCH mode live ($(why "$code"))"
  fi
  unset token
}

# publish_build LAYER_ID: starts a build and waits; prints the new build id, or nothing.
publish_build() {
  local layer="$1" code job status
  code="$(req POST "$app/api/layers/$layer/publish" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{}')"
  job="$(json 'd["job"]["id"]' || true)"
  [[ "$code" == 202 && -n "$job" ]] || return 0
  status="$(wait_job "$job")"
  [[ "$status" == succeeded ]] && json 'd["job"]["result"]["build_id"]' || true
}

# publish_check LAYER_ID SLUG: published mode, PMTiles tiles and the redirect (M7).
publish_check() {
  local layer="$1" slug="$2" code token build build2 etag location
  local tile="$app/ogc/collections/$slug/tiles/WebMercatorQuad/0/0/0"

  build="$(publish_build "$layer")"
  if [[ -n "$build" ]]; then
    ok "publish: build job succeeded"
  else
    fail "publish: build ($(json 'd["job"]["error"] if "job" in d else d' || echo 'no job'))"
    return
  fi
  code="$(req GET "$app/api/layers/$layer" -b "$jar")"
  if [[ "$(json '(d["layer"]["mode"], d["layer"]["currentBuildId"]) == ("published", a[0])' "$build" || true)" == true ]]; then
    ok "publish: layer is published and points at the new build"
  else
    fail "publish: layer after the build (HTTP $code)"
  fi

  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  code="$(req GET "$tile" -H "Authorization: Bearer $token" -H 'Accept-Encoding: gzip')"
  etag="$(header etag)"
  if [[ "$code" == 200 && "$(header x-karta-build)" == "$build" && "$(header content-encoding)" == gzip && -n "$etag" ]]; then
    ok "publish: z0 tile from the build, gzip as stored"
  else
    fail "publish: tile (HTTP $code, X-Karta-Build $(header x-karta-build), Content-Encoding $(header content-encoding))"
  fi
  code="$(req GET "$tile" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && -z "$(header content-encoding)" && "$(wc -c <"$body" | tr -d ' ')" -gt 0 ]]; then
    ok "publish: the same tile unzipped for a client without gzip"
  else
    fail "publish: tile without gzip (HTTP $code, Content-Encoding $(header content-encoding))"
  fi
  code="$(req GET "$tile" -H "Authorization: Bearer $token" -H "If-None-Match: $etag")"
  if [[ "$code" == 304 ]]; then
    ok "publish: If-None-Match answers 304"
  else
    fail "publish: conditional request answered HTTP $code"
  fi
  code="$(req GET "$app/ogc/collections/$slug/tiles/WebMercatorQuad?f=tilejson" -H "Authorization: Bearer $token")"
  if [[ "$code" == 200 && "$(json 'd["maxzoom"] <= 14' || true)" == true ]]; then
    ok "publish: TileJSON gives the build's maxzoom ($(json 'd["maxzoom"]'))"
  else
    fail "publish: TileJSON (HTTP $code, maxzoom $(json 'd.get("maxzoom")' || echo '?'))"
  fi

  code="$(req GET "$app/pub/layers/$slug/build.pmtiles")"
  if [[ "$code" == 401 || "$code" == 404 ]]; then
    ok "publish: anonymous file redirect of the private layer refused ($code)"
  else
    fail "publish: anonymous file redirect answered HTTP $code"
  fi
  code="$(req GET "$app/pub/layers/$slug/build.pmtiles" -H "Authorization: Bearer $token")"
  location="$(header location)"
  if [[ "$code" == 302 && "$location" == "$storage"* ]]; then
    ok "publish: file redirect to a signed URL on the public storage host"
    code="$(req GET "$location" -H 'Range: bytes=0-126')"
    if [[ "$code" == 206 && "$(head -c 7 "$body")" == PMTiles ]]; then
      ok "publish: range read of the PMTiles header through the signed URL"
    else
      fail "publish: range read on the signed URL (HTTP $code)"
    fi
  else
    fail "publish: file redirect (HTTP $code, Location ${location%%\?*})"
  fi

  build2="$(publish_build "$layer")"
  code="$(req GET "$tile" -H "Authorization: Bearer $token")"
  if [[ -n "$build2" && "$build2" != "$build" && "$(header x-karta-build)" == "$build2" ]]; then
    ok "publish: rebuild swapped the layer to a new build"
  else
    fail "publish: rebuild (new build ${build2:-none}, served $(header x-karta-build))"
  fi
  code="$(req GET "$app/api/layers/$layer/builds" -b "$jar")"
  if [[ "$code" == 200 && "$(json '[b["id"] for b in d["builds"]][:2] == [a[0], a[1]] and d["builds"][1]["supersededAt"] is not None' "$build2" "$build" || true)" == true ]]; then
    ok "publish: build history lists both, the first superseded"
  else
    fail "publish: GET /api/layers/$layer/builds ($(why "$code"))"
  fi

  code="$(req PATCH "$app/api/layers/$layer" -b "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{"mode":"live"}')"
  if [[ "$code" == 200 && "$(json '(d["layer"]["mode"], d["layer"]["currentBuildId"]) == ("live", None)' || true)" == true ]]; then
    ok "publish: back to live, the build pointer cleared"
  else
    fail "publish: PATCH mode live ($(why "$code"))"
  fi
  unset token
}

# map_check LAYER_ID SLUG: a map of the layer, saved, assembled and deleted.
map_check() {
  local layer="$1" slug="$2" code map_slug revision token body_put
  code="$(req POST "$app/api/basemaps" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d '{"name":"smoke-bad","type":"raster_tiles","url":"https://tiles.invalid/tile.png"}')"
  if [[ "$code" == 400 || "$code" == 422 ]]; then
    ok "maps: a raster basemap URL without {z}/{x}/{y} is refused ($code)"
  else
    fail "maps: a raster basemap URL without placeholders answered ($(why "$code"))"
    [[ "$code" == 201 ]] && req DELETE "$app/api/basemaps/$(json 'd["basemap"]["id"]')" -b "$jar" -H "Origin: $app" >/dev/null
  fi

  code="$(req POST "$app/api/maps" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' \
    -d "{\"title\":\"Smoke map $(date +%s)\",\"layerIds\":[\"$layer\"]}")"
  map_id="$(json 'd["map"]["id"]' || true)"
  map_slug="$(json 'd["map"]["slug"]' || true)"
  revision="$(json 'd["map"]["revision"]' || true)"
  if [[ "$code" == 201 && -n "$map_id" && "$(json 'len(d["map"]["layers"]) == 1' || true)" == true ]]; then
    ok "maps: map $map_slug created with the layer"
  else
    fail "maps: POST /api/maps ($(why "$code"))"
    return
  fi

  body_put="{\"revision\":$revision,\"slug\":\"$map_slug\",\"title\":\"Smoke map\",\"description\":null,\"basemapId\":null,\"noBasemap\":true,\"view\":{\"center\":[106.8,-6.2],\"zoom\":9,\"bearing\":0,\"pitch\":0},\"layers\":[{\"layerId\":\"$layer\",\"styleId\":null,\"visible\":true,\"opacity\":0.5}]}"
  code="$(req PUT "$app/api/maps/$map_id" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d "$body_put")"
  if [[ "$code" == 200 && "$(json 'd["map"]["revision"] > int(a[0])' "$revision" || true)" == true ]]; then
    ok "maps: saved with an opacity and a view, revision bumped"
  else
    fail "maps: PUT /api/maps/$map_id ($(why "$code"))"
  fi
  code="$(req PUT "$app/api/maps/$map_id" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d "$body_put")"
  if [[ "$code" == 409 && "$(json 'd["error"]' || true)" == map_changed ]]; then
    ok "maps: a save from a stale revision is refused (409 map_changed)"
  else
    fail "maps: a stale save answered ($(why "$code"))"
  fi

  code="$(req GET "$app/pub/maps/$map_slug/style.json")"
  if [[ "$code" == 401 || "$code" == 404 ]]; then
    ok "maps: anonymous map style of the private map refused ($code)"
  else
    fail "maps: anonymous map style answered HTTP $code"
  fi
  code="$(req POST "$app/api/tile-tokens" -b "$jar" -H "Origin: $app" -H 'Content-Type: application/json' -d '{}')"
  token="$(json 'd["token"]' || true)"
  code="$(req GET "$app/pub/maps/$map_slug/style.json" -H "Authorization: Bearer $token")"
  unset token
  if [[ "$code" == 200 && "$(json '(
  d["name"] == "Smoke map"
  and d["zoom"] == 9 and d["center"] == [106.8, -6.2]
  and d["metadata"]["karta:basemapStatus"] == "none"
  and [l["slug"] for l in d["metadata"]["karta:layers"]] == [a[0]]
  and all(0 < l["paint"].get(l["type"] + "-opacity", 1) <= 0.5 for l in d["layers"]
          if l["id"].startswith("karta:") and l["type"] in ("circle", "fill", "line")))' "$slug" || true)" == true ]]; then
    ok "maps: the assembled map style has the layer at the map opacity, the view and no basemap"
  else
    fail "maps: /pub/maps/$map_slug/style.json (HTTP $code; $(json '[(l["id"], l.get("paint")) for l in d.get("layers", [])][:3]' || echo 'not JSON'))"
  fi

  [[ "$smoke_share" == true ]] && share_check "$map_id" "$map_slug" "$slug"

  code="$(req DELETE "$app/api/maps/$map_id" -b "$jar" -H "Origin: $app")"
  if [[ "$code" == 204 ]]; then
    map_id=""
    ok "maps: deleted"
  else
    fail "maps: delete ($(why "$code"))"
  fi
}

if [[ "$smoke_assets" != true ]]; then
  info "assets: SMOKE_ASSETS=false, glyph, sprite and style checks skipped"
elif [[ "$signed_in" != true ]]; then
  fail "assets: not signed in, glyph, sprite and style checks skipped"
else
  assets_check
fi

if [[ "$smoke_rasters" != true ]]; then
  info "rasters: SMOKE_RASTERS=false, raster checks skipped"
elif [[ "$signed_in" != true ]]; then
  fail "rasters: not signed in, raster checks skipped"
else
  raster_check
fi

if [[ -z "${SMOKE_REMOTE_HOST:-}" ]]; then
  info "remote: SMOKE_REMOTE_HOST not set, remote layer checks skipped"
elif [[ "$signed_in" != true ]]; then
  fail "remote: not signed in, remote layer checks skipped"
else
  remote_check
fi

code="$(req GET "$app/api/health")"
email_on="$(json 'd.get("email") is True' || echo false)"
if [[ -z "${SMOKE_SMTP_PORT:-}" ]]; then
  info "email: SMOKE_SMTP_PORT not set, email checks skipped (email on: $email_on)"
elif [[ "$email_on" != true ]]; then
  fail "email: SMOKE_SMTP_PORT is set but /api/health says email is off"
elif [[ "$signed_in" != true ]]; then
  fail "email: not signed in, email checks skipped"
else
  email_check
fi

if [[ "$smoke_upload" == none ]]; then
  info "upload: SMOKE_UPLOAD=none, upload checks skipped"
elif [[ "$signed_in" != true ]]; then
  fail "upload: not signed in, upload checks skipped"
else
  [[ "$smoke_upload" == single || "$smoke_upload" == both ]] && upload_check single
  [[ "$smoke_upload" == multipart || "$smoke_upload" == both ]] && upload_check multipart
  if [[ "$smoke_formats" == true ]]; then
    formats_check
  else
    info "formats: SMOKE_FORMATS=false, CSV and KML checks skipped"
  fi
fi

# --- Done ---------------------------------------------------------------------------
if [[ -n "$sprite_set_id" ]]; then
  code="$(req DELETE "$app/api/sprite-sets/$sprite_set_id" -b "$jar" -H "Origin: $app")"
  if [[ "$code" == 204 ]]; then
    sprite_set_id=""
    ok "sprites: smoke-test sprite set deleted"
  else
    fail "sprites: delete the sprite set ($(why "$code"))"
  fi
fi
if [[ "$signed_in" == true ]]; then
  # The files this run uploaded (D-258). Its layers are deleted by now, most with their
  # file; what is left is swept: earlier files of replaced data and files that failed.
  left="$(sweep_uploads)"
  uploads_swept=true
  if [[ -z "$run_started" ]]; then
    info "uploads: the server's time at sign-in is unknown, so this run's files were not looked for"
  elif [[ "$left" == 0 ]]; then
    ok "uploads: none of this run's files ($upload_prefix*) is left"
  else
    fail "uploads: files of this run are left: $left"
  fi
  code="$(req POST "$app/api/auth/sign-out" -b "$jar" -c "$jar" -H "Origin: $app" \
    -H 'Content-Type: application/json' -d '{}')"
  if [[ "$code" == 200 ]]; then
    signed_in=false
    ok "auth: signed out"
  else
    fail "auth: sign-out (HTTP $code)"
  fi
fi

if ((failures > 0)); then
  echo "prod-smoke: $failures check(s) FAILED"
  exit 1
fi
echo "prod-smoke: all checks passed"
