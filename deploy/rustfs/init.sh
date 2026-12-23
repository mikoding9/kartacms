#!/bin/sh
# One-shot, run with the AWS CLI image by the rustfs-init service, and by
# scripts/storage-setup.sh against any S3 endpoint.
# Creates the bucket if it is missing and sets its CORS rules. This is
# deployment-side setup: kartaCMS itself never manages bucket settings (rule 5).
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
