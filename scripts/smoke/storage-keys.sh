#!/usr/bin/env bash
# The limited storage keys of karta-app, karta-worker and the backup (D-221), against a
# throwaway RustFS of the version in deploy/compose/compose.storage.yaml: each key does its own
# work, and everything else is refused. Two instances share one bucket under two prefixes,
# and neither reaches the other. Then Caddy's storage site in front of it: the bucket, and
# nothing else of RustFS. Needs docker only, and never reads this checkout's .env.
#
#   scripts/smoke/storage-keys.sh
#
# Prints one `ok`/`FAIL` line per check and exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")/../.."

name="karta-keys-$$"
trap 'docker rm -f -v "$name-caddy" "$name" >/dev/null 2>&1 || true' EXIT
image_of() { sed -n "s#^    image: \($1:.*\)\$#\1#p" "deploy/compose/compose.$2.yaml"; }
aws_image="$(image_of amazon/aws-cli storage)"

secret() { openssl rand -hex 16; }
export ROOT_SECRET ONE_SECRET TWO_SECRET BOTH_SECRET BARE_SECRET
ROOT_SECRET="$(secret)" ONE_SECRET="$(secret)" TWO_SECRET="$(secret)" BOTH_SECRET="$(secret)" BARE_SECRET="$(secret)"
RUSTFS_SECRET_KEY="$ROOT_SECRET" docker run -d --name "$name" -e RUSTFS_ACCESS_KEY=root-key -e RUSTFS_SECRET_KEY \
  -e RUSTFS_VOLUMES=/data -e RUSTFS_ADDRESS=:9000 "$(image_of rustfs/rustfs storage)" >/dev/null
for _ in $(seq 1 60); do docker exec "$name" curl -fs http://localhost:9000/health >/dev/null 2>&1 && break; sleep 1; done
docker run -d --name "$name-caddy" --network "container:$name" -v "$PWD/deploy/caddy:/etc/caddy:ro" \
  -e KARTA_PUBLIC_APP_URL=http://app.localhost -e KARTA_PUBLIC_STORAGE_URL=http://storage.localhost \
  -e KARTA_CADDY_STORAGE=on -e KARTA_CADDY_STORAGE_UPSTREAM=127.0.0.1:9000 -e KARTA_STORAGE_BUCKET=karta \
  "$(image_of caddy caddy)" >/dev/null

# setup APP_KEY WORKER_KEY BACKUP_KEY SECRET BUCKET PREFIX: what rustfs-init does.
setup() {
  AWS_SECRET_ACCESS_KEY="$ROOT_SECRET" KARTA_STORAGE_SECRET_KEY="$4" \
    KARTA_WORKER_STORAGE_SECRET_KEY="${2:+$4}" KARTA_BACKUP_STORAGE_SECRET_KEY="${3:+$4}" \
    docker run --rm --network "container:$name" -e S3_ENDPOINT=http://127.0.0.1:9000 \
    -e AWS_ACCESS_KEY_ID=root-key -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION=us-east-1 \
    -e KARTA_STORAGE_BUCKET="$5" -e KARTA_STORAGE_PREFIX="$6" -e KARTA_STORAGE_CORS_ORIGINS=http://app.localhost \
    -e RUSTFS_KEYS=true -e KARTA_STORAGE_ACCESS_KEY="$1" -e KARTA_STORAGE_SECRET_KEY \
    -e KARTA_WORKER_STORAGE_ACCESS_KEY="$2" -e KARTA_WORKER_STORAGE_SECRET_KEY \
    -e KARTA_BACKUP_STORAGE_ACCESS_KEY="$3" -e KARTA_BACKUP_STORAGE_SECRET_KEY \
    -v "$PWD/deploy/rustfs/init.sh:/init.sh:ro" -v "$PWD/deploy/storage:/policies:ro" \
    --entrypoint /bin/sh "$aws_image" /init.sh >/dev/null
}
setup one-app one-worker one-backup "$ONE_SECRET" karta one/
setup one-app one-worker one-backup "$ONE_SECRET" karta one/ # again: it changes nothing
setup two-app two-worker "" "$TWO_SECRET" karta two/
setup both-app "" "" "$BOTH_SECRET" karta both/
setup bare-app bare-worker bare-backup "$BARE_SECRET" bare ""

docker run --rm -i --network "container:$name" -e ROOT_SECRET -e ONE_SECRET -e TWO_SECRET -e BOTH_SECRET -e BARE_SECRET \
  --entrypoint /bin/bash "$aws_image" -s <<'CHECKS'
failures=0
ok() { echo "ok    $*"; }
fail() {
  echo "FAIL  $*"
  failures=$((failures + 1))
}
# s3 KEY METHOD PATH [curl args]: prints the status.
s3() {
  local key="$1" method="$2" path="$3" secret
  shift 3
  secret="${key%-*}_SECRET"
  secret="${secret^^}"
  if [[ "$method" == HEAD ]]; then set -- -I "$@"; else set -- -X "$method" "$@"; fi
  curl -s -o /tmp/answer -w '%{http_code}' -K <(printf 'user = "%s:%s"' "$key" "${!secret}") \
    --aws-sigv4 aws:amz:us-east-1:s3 "$@" "http://127.0.0.1:9000/$path"
}
# expect WANTED WHAT KEY METHOD PATH [curl args]
expect() {
  local wanted="$1" what="$2" got
  shift 2
  got="$(s3 "$@")"
  if [[ "$got" =~ ^($wanted)$ ]]; then ok "$1: $what ($got)"; else fail "$1: $what: $got, expected $wanted"; fi
}
may() { expect "200|204" "may $1" "${@:2}"; }
no() { expect 403 "can't $1" "${@:2}"; }

areas=(uploads/a/f builds/a/b.pmtiles exports/a/f attachments/a/b/original attachments/a/b/large-x.webp
  sprites/a/icons/b.svg sprites/a/builds/b/sprite.png fonts/a/source.ttf fonts/a/builds/b/0-255.pbf
  thumbnails/a catalogue/a.png map-images/a.png elsewhere/f)
seed() {
  local area to
  for area in "${areas[@]}"; do
    for to in karta/one karta/two karta/both bare; do s3 root-key PUT "$to/$area" -d x >/dev/null; done
  done
}
seed

# rights KEY WHERE VERB PATTERN: an area is allowed when it matches PATTERN, else refused.
rights() {
  local key="$1" where="$2" verb="$3" pattern="$4" area args
  for area in "${areas[@]}"; do
    args=("$key" "$verb" "$where/$area")
    [[ "$verb" == PUT ]] && args+=(-d y)
    if [[ "$area" =~ ^($pattern)$ ]]; then may "$verb $area" "${args[@]}"; else no "$verb $area" "${args[@]}"; fi
  done
  seed
}
app_writes='uploads/.*|attachments/.*/original|sprites/a/icons/.*|fonts/a/source.*|thumbnails/.*|map-images/.*'
app_reads='uploads/.*|builds/.*|exports/.*|attachments/.*|sprites/.*|fonts/.*|thumbnails/.*|catalogue/.*|map-images/.*'
worker_reads='uploads/.*|builds/.*|exports/.*|attachments/.*|sprites/a/icons/.*|fonts/a/source.*'
worker_writes='builds/.*|exports/.*|attachments/.*|sprites/a/builds/.*|fonts/a/builds/.*'
worker_deletes='uploads/.*|builds/.*|exports/.*|attachments/.*|sprites/.*|fonts/.*|thumbnails/.*|catalogue/.*'
for at in "one karta/one" "bare bare"; do
  read -r who where <<<"$at"
  rights "$who-app" "$where" GET "$app_reads"
  rights "$who-app" "$where" PUT "$app_writes|catalogue/.*"
  rights "$who-app" "$where" DELETE "$app_writes"
  rights "$who-worker" "$where" GET "$worker_reads"
  rights "$who-worker" "$where" PUT "$worker_writes"
  rights "$who-worker" "$where" DELETE "$worker_deletes"
  rights "$who-backup" "$where" GET '.*'
  rights "$who-backup" "$where" PUT '.*'
  rights "$who-backup" "$where" DELETE none
done
# One key for both sides has the rights of both.
rights both-app karta/both PUT "$app_writes|catalogue/.*|$worker_writes"
rights both-app karta/both DELETE "$app_writes|$worker_deletes"

# Listing.
list() { echo "karta?list-type=2&prefix=$1"; }
for area in builds exports thumbnails catalogue sprites fonts attachments uploads; do
  may "list $area/" one-worker GET "$(list "one/$area/")"
done
no "list map-images/" one-worker GET "$(list one/map-images/)"
no "list its whole prefix" one-worker GET "$(list one/)"
may "list its whole prefix" one-app GET "$(list one/)"
may "list its whole prefix" one-backup GET "$(list one/)"
may "list the bucket, where there is no prefix" bare-backup GET "bare?list-type=2"
for key in one-app one-worker one-backup; do
  no "list without a prefix" "$key" GET "karta?list-type=2"
  no "list with an empty prefix" "$key" GET "$(list "")"
  no "list the old way, without a prefix" "$key" GET "karta"
  no "list a part of its prefix" "$key" GET "$(list on)"
  no "list the other instance" "$key" GET "$(list two/builds/)"
  no "list the uploads in parts" "$key" GET "karta?uploads="
  no "list versions" "$key" GET "karta?versions="
  # As on AWS, a missing file looks refused to a key that may list only a prefix; the
  # list then tells which it is, and both storage modules ask it.
  expect 403 "gets no 404 for a missing file" "$key" HEAD karta/one/uploads/none
  expect 200 "finds out from the list" "$key" GET "$(list one/uploads/none)"
  if grep -q '<KeyCount>0</KeyCount>' /tmp/answer; then ok "$key: that it is missing"; else fail "$key: the list of a missing file: $(head -c 300 /tmp/answer)"; fi

  # The other instance, the bucket, and RustFS itself.
  no "read the other instance" "$key" GET karta/two/uploads/a/f
  no "write a build of the other instance" "$key" PUT karta/two/builds/a/b.pmtiles -d y
  no "write an upload of the other instance" "$key" PUT karta/two/uploads/a/f -d y
  no "delete from the other instance" "$key" DELETE karta/two/uploads/a/f
  no "copy a file out of the other instance" "$key" PUT karta/one/attachments/z/original \
    -H "x-amz-copy-source: /karta/two/uploads/a/f"
  no "read another bucket" "$key" GET bare/uploads/a/f
  no "make a bucket" "$key" PUT karta-other
  no "delete the bucket" "$key" DELETE karta
  no "read the bucket's CORS rules" "$key" GET "karta?cors="
  no "write a bucket policy" "$key" PUT "karta?policy=" -d '{"Version":"2012-10-17","Statement":[]}'
  no "tag a file" "$key" PUT "karta/one/uploads/a/f?tagging=" -d '<Tagging><TagSet/></Tagging>'
  for path in info list-users list-canned-policies export-iam; do
    no "ask the admin interface for $path" "$key" GET "rustfs/admin/v3/$path"
  done
  # RustFS answers this one to every key, even against a policy that denies it.
  may "ask for accountinfo" "$key" GET rustfs/admin/v3/accountinfo
  if grep -qE 'two/|two-|root-key|bare' /tmp/answer; then fail "$key: accountinfo tells of others"; else ok "$key: accountinfo tells only of its own rights"; fi
  no "make a key under its own" "$key" PUT rustfs/admin/v3/add-service-account \
    -d '{"accessKey":"sneaky-child","secretKey":"sneaky-secret"}'
  no "make a user" "$key" PUT "rustfs/admin/v3/add-user?accessKey=sneaky-key" \
    -d '{"secretKey":"sneaky-secret","status":"enabled"}'
  no "give itself rights" "$key" PUT \
    "rustfs/admin/v3/set-user-or-group-policy?policyName=readwrite&userOrGroup=$key&isGroup=false"

  # Several files in one request: it answers 200 with an error for each file.
  body='<Delete><Object><Key>two/uploads/a/f</Key></Object></Delete>'
  s3 "$key" POST "karta?delete=" -H "Content-Type: application/xml" \
    -H "Content-MD5: $(printf '%s' "$body" | md5sum | cut -c1-32 | sed 's/../\\x&/g' | xargs -0 printf '%b' | base64)" \
    -d "$body" >/dev/null
  expect 200 "file of the other instance, after deleting several at once as $key" root-key HEAD karta/two/uploads/a/f
done
may "ask the admin interface, as root" root-key GET rustfs/admin/v3/list-users

# Uploads in parts.
upload_id() { sed -n 's/.*<UploadId>\(.*\)<\/UploadId>.*/\1/p' /tmp/answer; }
may "start an upload in parts" one-app POST "karta/one/uploads/m?uploads="
id="$(upload_id)"
no "send a part of karta-app's upload" one-worker PUT "karta/one/uploads/m?partNumber=1&uploadId=$id" -d y
no "end karta-app's upload" one-worker DELETE "karta/one/uploads/m?uploadId=$id"
may "send a part" one-app PUT "karta/one/uploads/m?partNumber=1&uploadId=$id" -d y
may "end the upload" one-app DELETE "karta/one/uploads/m?uploadId=$id"
no "start one among the builds" one-app POST "karta/one/builds/m?uploads="
no "start one among the uploads" one-worker POST "karta/one/uploads/m?uploads="
may "start one among the builds" one-worker POST "karta/one/builds/m?uploads="
may "end it" one-worker DELETE "karta/one/builds/m?uploadId=$(upload_id)"

# A signed address has the rights of its key, and goes through Caddy.
export AWS_DEFAULT_REGION=us-east-1
signed() { AWS_ACCESS_KEY_ID="$1" AWS_SECRET_ACCESS_KEY="$ONE_SECRET" aws --endpoint-url http://storage.localhost s3 presign "s3://karta/$2"; }
# through WANTED WHAT [curl args]: a request to the public storage site.
through() {
  local wanted="$1" what="$2" got
  shift 2
  got="$(curl -s -o /tmp/answer -D /tmp/headers -w '%{http_code}' --path-as-is --resolve storage.localhost:80:127.0.0.1 "$@")"
  if [[ "$got" == "$wanted" ]]; then ok "Caddy: $what ($got)"; else fail "Caddy: $what: $got, expected $wanted"; fi
}
site=http://storage.localhost
through 200 "a signed address of a build" "$(signed one-app one/builds/a/b.pmtiles)"
through 206 "a part of it" -r 0-0 "$(signed one-app one/builds/a/b.pmtiles)"
through 403 "one signed by a key without the right" "$(signed one-worker one/map-images/a.png)"
through 403 "one of the other instance" "$(signed one-app two/builds/a/b.pmtiles)"
through 200 "the question of a browser before it sends a file" -X OPTIONS "$site/karta/one/uploads/a/f" \
  -H 'Origin: http://app.localhost' -H 'Access-Control-Request-Method: PUT' -H 'Access-Control-Request-Headers: content-type'
if grep -qi '^access-control-allow-origin: http://app.localhost' /tmp/headers; then ok "Caddy: with its answer"; else fail "Caddy: no CORS headers"; fi
through 403 "the bucket without a key" "$site/karta/"
got="$(curl -s -o /dev/null -w '%{http_code}' -K <(printf 'user = "root-key:%s"' "$ROOT_SECRET") \
  --aws-sigv4 aws:amz:us-east-1:s3 --resolve storage.localhost:80:127.0.0.1 "$site/rustfs/admin/v3/list-users")"
if [[ "$got" == 404 ]]; then ok "Caddy: no admin interface, also for the root key"; else fail "Caddy: the admin interface answers the root key $got"; fi
for path in / /health /health/ready /rustfs/admin/v3/info /rustfs/rpc/read_file /rustfs/console/ /minio/admin/v3/info /bare/uploads/a/f \
  /kartaother/f //rustfs/admin/v3/info /karta/../rustfs/admin/v3/info /karta/%2e%2e/rustfs/admin/v3/info \
  /karta/..%2frustfs/admin/v3/info /karta%2f..%2frustfs/admin/v3/info '/karta/./../health' '/karta\..\health'; do
  through 404 "nothing at $path" "$site$path"
done

[[ $failures == 0 ]] || { echo "storage-keys: $failures check(s) FAILED"; exit 1; }
echo "storage-keys: all checks passed"
CHECKS
