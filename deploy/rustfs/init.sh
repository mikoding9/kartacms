#!/bin/sh
# One-shot, run with the AWS CLI image by the rustfs-init service, and by
# scripts/storage-setup.sh against any S3 endpoint.
# Creates the bucket if it is missing and sets its CORS rules. This is
# deployment-side setup: kartaCMS itself never manages bucket settings (rule 5).
# With RUSTFS_KEYS=true it also makes the keys of karta-app, karta-worker and the
# backup in RustFS, with the rights in deploy/storage (D-221). It can run again at any time:
# it then sets the same keys, secrets and rights.
set -eu

: "${KARTA_STORAGE_BUCKET:?}" "${KARTA_STORAGE_CORS_ORIGINS:?}"
s3() { aws --endpoint-url "$S3_ENDPOINT" s3api "$@"; }

if s3 head-bucket --bucket "$KARTA_STORAGE_BUCKET" 2>/dev/null; then
  echo "Bucket $KARTA_STORAGE_BUCKET exists."
else
  # scripts/storage-setup.sh names the region for AWS outside us-east-1.
  s3 create-bucket --bucket "$KARTA_STORAGE_BUCKET" \
    ${S3_LOCATION_CONSTRAINT:+--create-bucket-configuration "LocationConstraint=$S3_LOCATION_CONSTRAINT"}
  echo "Created bucket $KARTA_STORAGE_BUCKET."
fi

# Comma-separated origins -> JSON array.
origins="\"$(printf '%s' "$KARTA_STORAGE_CORS_ORIGINS" | sed 's/ *, */","/g')\""
cat > /tmp/cors.json <<JSON
{
  "CORSRules": [
    {
      "AllowedOrigins": [$origins],
      "AllowedMethods": ["GET", "HEAD", "PUT"],
      "AllowedHeaders": ["*"],
      "ExposeHeaders": ["Content-Range", "Content-Length", "Accept-Ranges", "ETag"],
      "MaxAgeSeconds": 3600
    }
  ]
}
JSON
s3 put-bucket-cors --bucket "$KARTA_STORAGE_BUCKET" --cors-configuration file:///tmp/cors.json
echo "CORS rules on $KARTA_STORAGE_BUCKET:"
s3 get-bucket-cors --bucket "$KARTA_STORAGE_BUCKET"

[ "${RUSTFS_KEYS:-}" = true ] || exit 0

die() { echo "error: $*" >&2; exit 1; }
umask 077
app_key="${KARTA_STORAGE_ACCESS_KEY:?}"
app_secret="${KARTA_STORAGE_SECRET_KEY:?}"
worker_key="${KARTA_WORKER_STORAGE_ACCESS_KEY:-}"
worker_secret="${KARTA_WORKER_STORAGE_SECRET_KEY:-}"
backup_key="${KARTA_BACKUP_STORAGE_ACCESS_KEY:-}"
backup_secret="${KARTA_BACKUP_STORAGE_SECRET_KEY:-}"
prefix="${KARTA_STORAGE_PREFIX:-}"
prefix="${prefix%/}${prefix:+/}"

if [ "$app_key" = "$AWS_ACCESS_KEY_ID" ] && [ -z "$worker_key$backup_key" ]; then
  echo "karta-app and karta-worker use the storage's root key. To limit them: docs/operations.md, Storage keys."
  exit 0
fi

# These go into JSON and addresses as they are.
for value in "$app_key" "$worker_key" "$backup_key" "$KARTA_STORAGE_BUCKET"; do
  case "$value" in *[!A-Za-z0-9._-]*) die "the bucket and the access keys may hold only letters, digits, '.', '_' and '-'" ;; esac
done
case "$prefix" in *[!A-Za-z0-9._/-]*) die "KARTA_STORAGE_PREFIX may hold only letters, digits, '.', '_', '-' and '/'" ;; esac
case "$app_secret$worker_secret$backup_secret" in *[\"\\[:cntrl:]]*) die "a storage secret may not hold quotes, backslashes or control characters" ;; esac
[ "${worker_key:+set}" = "${worker_secret:+set}" ] ||
  die "set both KARTA_WORKER_STORAGE_ACCESS_KEY and KARTA_WORKER_STORAGE_SECRET_KEY, or neither"
[ "${backup_key:+set}" = "${backup_secret:+set}" ] ||
  die "set both KARTA_BACKUP_STORAGE_ACCESS_KEY and KARTA_BACKUP_STORAGE_SECRET_KEY, or neither"
for value in "$worker_key" "$backup_key"; do
  [ "$value" != "$AWS_ACCESS_KEY_ID" ] || die "the worker's or the backup's key is the storage's root key"
done
if [ -n "$backup_key" ] && { [ "$backup_key" = "$app_key" ] || [ "$backup_key" = "$worker_key" ]; }; then
  die "KARTA_BACKUP_STORAGE_ACCESS_KEY must be a key of its own"
fi

# admin METHOD PATH [BODY_FILE]: one request to RustFS's admin API. The key goes through
# stdin and the body through a file, so neither is on a command line.
admin() {
  code="$(printf 'user = "%s:%s"\n' "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" |
    curl -sS -K - --max-time 30 --aws-sigv4 "aws:amz:$AWS_DEFAULT_REGION:s3" -o /tmp/answer -w '%{http_code}' \
      -X "$1" ${3:+-H "Content-Type: application/json" --data-binary "@$3"} "$S3_ENDPOINT/rustfs/admin/v3/$2")"
  [ "$code" = 200 ] || die "RustFS answered $code to $1 ${2%%\?*}: $(head -c 300 /tmp/answer)"
}

# policy SIDE: deploy/storage/SIDE.json for this bucket and prefix, under the name
# "<app key>-SIDE", so that several instances on one RustFS keep apart.
policy() {
  # Without a prefix, the backup lists the whole bucket and names none.
  like=StringLike
  if [ "$1" = karta-backup ] && [ -z "$prefix" ]; then like=StringLikeIfExists; fi
  sed -e "s|BUCKET|$KARTA_STORAGE_BUCKET|g" -e "s|PREFIX|$prefix|g" -e "s|\"StringLike\"|\"$like\"|" \
    "/policies/$1.json" > /tmp/policy.json
  admin PUT "add-canned-policy?name=$app_key-$1" /tmp/policy.json
}

# user KEY SECRET SIDE...: the key, with the rights of these sides and no others.
user() {
  key="$1"
  printf '{"secretKey":"%s","status":"enabled"}' "$2" > /tmp/user.json
  shift 2
  names=""
  for side in "$@"; do
    policy "$side"
    names="$names${names:+,}$app_key-$side"
  done
  admin PUT "add-user?accessKey=$key" /tmp/user.json
  rm /tmp/user.json
  admin PUT "set-user-or-group-policy?policyName=$names&userOrGroup=$key&isGroup=false"
  echo "Limited key made or updated for: $*"
}

if [ "$app_key" = "$AWS_ACCESS_KEY_ID" ]; then
  echo "karta-app still uses the storage's root key (docs/operations.md, Storage keys)."
elif [ -z "$worker_key" ] || [ "$worker_key" = "$app_key" ]; then
  user "$app_key" "$app_secret" karta-app karta-worker
else
  user "$app_key" "$app_secret" karta-app
fi
if [ -n "$worker_key" ] && [ "$worker_key" != "$app_key" ]; then
  user "$worker_key" "$worker_secret" karta-worker
fi
if [ -n "$backup_key" ]; then user "$backup_key" "$backup_secret" karta-backup; fi
