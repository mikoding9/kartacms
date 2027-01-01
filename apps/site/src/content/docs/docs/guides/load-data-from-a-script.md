---
title: Load data from a script
description: "Upload a file and replace a layer's data with an API key, for example every night."
---

Upload a file, wait for the layer, and replace its data later, for example every night. The commands need `bash`, `curl` and `jq`, and run as they stand, one after the other.

If your file is at a web address, Karta can also [fetch it by itself](/docs/guides/keep-a-layer-up-to-date/).

## Before you start

Make a user for the script: a **Publisher** in the one team it works for. If its key leaks, the key reaches only what that team does. Then set your own values:

```sh
export KARTA_URL=https://maps.example.org
export KARTA_EMAIL=robot@example.org
export KARTA_PASSWORD='…'
export KARTA_TEAM='Field team'
export KARTA_FILE=parks.geojson
export KARTA_NEW_FILE=parks-today.geojson
```

## 1. Make a key that can write

The easy way is the panel: sign in as that user, go to **API keys**, and make a key with **Read and write**. Put it in `KARTA_KEY`:

```sh
export KARTA_KEY='karta_…'
```

Or make it with a script, which signs in once:

```bash
set -euo pipefail
cookies=$(mktemp)

jq -n '{email: env.KARTA_EMAIL, password: env.KARTA_PASSWORD}' |
  curl -sS --fail-with-body -o /dev/null -c "$cookies" \
    -H "Origin: $KARTA_URL" -H 'Content-Type: application/json' -d @- \
    "$KARTA_URL/api/auth/sign-in/email"

KARTA_KEY=$(
  jq -n '{name: "Nightly load", access: "write", expiresAt: (now + 90 * 86400 | floor | todate)}' |
    curl -sS --fail-with-body -b "$cookies" \
      -H "Origin: $KARTA_URL" -H 'Content-Type: application/json' -d @- \
      "$KARTA_URL/api/api-keys" | jq -r .secret
)
rm "$cookies"
```

Keep the key where your script reads its secrets. It is shown once, and ends within a year.

## 2. Upload a file

First a small helper that sends a request with the key, and finds the team:

```bash
api() {
  curl -sS --fail-with-body -H 'Content-Type: application/json' \
    -K <(printf 'header = "Authorization: Bearer %s"\n' "$KARTA_KEY") "$@"
}

team=$(api "$KARTA_URL/api/me" | jq -r '.user.teams[] | select(.name == env.KARTA_TEAM) | .id')
```

An upload has three steps: say what is coming, send the file, and say that it is there. The last answer names the job that loads it:

```bash
# upload FILE OPTIONS: prints the id of the job.
upload() {
  local answer id
  answer=$(jq -n --arg name "$(basename "$1")" --argjson size "$(($(wc -c <"$1")))" --arg team "$team" \
    '{filename: $name, size: $size, contentType: "application/geo+json", teamId: $team}' |
    api -d @- "$KARTA_URL/api/uploads") || { echo "upload refused: $answer" >&2; return 1; }
  id=$(jq -r .upload.id <<<"$answer")
  curl -sS --fail-with-body -o /dev/null -T "$1" -H 'Content-Type: application/geo+json' \
    "$(jq -r .url <<<"$answer")" || return 1
  answer=$(api -d "$2" "$KARTA_URL/api/uploads/$id/complete") ||
    { echo "upload refused: $answer" >&2; return 1; }
  jq -r .job.id <<<"$answer"
}

job=$(upload "$KARTA_FILE" '{}')
```

A file over 64 MB is sent in parts. `method` in the first answer is then `multipart`, and the API reference describes how.

## 3. Wait for the layer

```bash
# wait_for JOB: waits until it ends, and prints it.
wait_for() {
  local answer status
  while true; do
    answer=$(api "$KARTA_URL/api/jobs/$1") || { echo "can't read job $1: $answer" >&2; return 1; }
    status=$(jq -r .job.status <<<"$answer") || return 1
    case $status in
      succeeded) echo "$answer"; return ;;
      failed | cancelled) jq -r '.job.error // .job.status' <<<"$answer" >&2; return 1 ;;
      queued | running) sleep 2 ;;
      *) echo "can't read job $1: $answer" >&2; return 1 ;;
    esac
  done
}

layer=$(wait_for "$job" | jq -r '.job.layerIds[0]')
echo "layer: $layer"
```

The new layer is private, and the team manages it.

## 4. Replace the data

The same upload, with the layer it is for. The layer keeps its styles, permissions and maps, and shows the old data until the new data is ready:

```bash
job=$(upload "$KARTA_NEW_FILE" "$(jq -n --arg id "$layer" '{replaceLayerId: $id}')")
wait_for "$job" >/dev/null
echo "replaced: $layer"
```

Run steps 2 to 4 on a schedule with cron or your own tool. Keep the layer's id, and leave out the first upload.

## If the script also saves a map

A map that is public can only be changed by someone who could make it public. If your script saves a map with its key, and someone then makes the map public, the next save is refused with `make_public_required`. An admin can allow it: open the team of the script's user and tick **Can make public**. Replacing a layer's data is not affected.

When you save a style or a map, look at `warnings` in the answer. It names fields that the layer doesn't have, for example after a spelling mistake. The style or map is saved all the same, but draws or counts nothing by them.

## When something is refused

Answers are JSON with a fixed `error` code:

| Status | `error` | What it means |
|---|---|---|
| 401 | `invalid_api_key` | The key is unknown, revoked or too old, or its user is disabled |
| 403 | `key_read_only` | The key can only read |
| 403 | `key_not_allowed` | No key may do this. Someone must sign in |
| 403 | `make_public_required` | The map is public, and the key's user may not make maps public. See above |
| 400 | `api_key_in_url` | Send the key in the header, not in the address |
| 409 | `storage_limit`, `installation_storage_limit` | The file does not fit in the storage of the key's user, or of the whole installation. `GET /api/me/storage` says what is left before you send |
| 409 | `attachments_lost` | The layer has photos or PDFs that the new data would remove. Add `dropAttachments: true` to go ahead |
| 429 | `rate_limited` | Too many wrong keys. Wait as long as `Retry-After` says |

If the new file lacks a column that a row rule uses, the job fails and the layer keeps its data.

The [admin API](/docs/reference/admin-api/) can do much more, such as changing single features. The page [Automation](https://github.com/mikoding9/kartacms/blob/release/docs/automation.md) in the product repository goes further.
