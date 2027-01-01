# Automation with an API key

A script works with kartaCMS through the same API as the admin panel, `/api`. It signs its requests with an API key instead of a session. This page uploads a file into a team, waits for the layer, and then replaces the layer's data, as a nightly job would. The full reference is at `/docs/api` on your server; each operation there says which key it takes. What this page uses is part of the [API promise](api-stability.md): from version 1.0.0 on, it doesn't change under your script.

You need `curl` and `jq`. The commands are for bash and run as they stand, in one script or one after the other.

## What a key can do

- A key acts as the person who made it, with their role and teams as they are at each request.
- A **read** key reads what they can read. A **write** key also changes it: layers, features, styles, maps, uploads and exports. It must expire within a year.
- A write key can set a map's thumbnail, the picture in the catalogue and in link previews, and send pictures for a map's page.
- A write key can make a layer's photos and PDFs private, but not open them to others: it turns them on only where they are private.
- No key manages people, teams, permissions, keys or settings, makes anything public or private, or shares a map. Those need a person who is signed in.
- Send it as `Authorization: Bearer karta_…`. In an address (`?api_key=`), `/api` refuses it.
- A revoked key stops at once. Tile tokens (minutes) and signed file addresses (up to an hour) it was already given work until they expire.
- A new password, changed or set through a reset link, also revokes the person's write keys. Someone removed only at your identity provider keeps theirs: disable them in Karta too.
- The audit log says which key made each change.

Give a script its own user, a publisher in the one team it works for. Then a leaked key reaches only what that team does.

## Settings

Set these first, with your own values:

```sh
export KARTA_URL=https://maps.example.org
export KARTA_EMAIL=robot@example.org
export KARTA_PASSWORD='…'
export KARTA_TEAM='Field team'
export KARTA_FILE=parks.geojson
export KARTA_NEW_FILE=parks-today.geojson
```

## 1. Make a write key

The easy way is the panel: **API keys**, then a new key with write access. With curl, sign in once and make it:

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

The key is shown this once. Keep it where your script reads its secrets.

## 2. Upload a file into a team

From here on the key is enough. `api` sends a request with it, and keeps it out of the list of running processes:

```bash
api() {
  curl -sS --fail-with-body -H 'Content-Type: application/json' \
    -K <(printf 'header = "Authorization: Bearer %s"\n' "$KARTA_KEY") "$@"
}

team=$(api "$KARTA_URL/api/me" | jq -r '.user.teams[] | select(.name == env.KARTA_TEAM) | .id')
```

An upload has three steps: say what is coming, send the file to the address in the answer, and say that it is there. The last answer names the job that loads it:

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

A file over 64 MB is sent in parts instead: `method` in the first answer is then `multipart`, and the reference describes `POST /api/uploads/{id}/parts`.

## 3. Watch the job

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

The layer is private, and the team manages it.

## 4. Replace its data

The same upload, with the layer it is for. The layer keeps its id, styles, permissions and maps, and serves the old data until the new is loaded:

```bash
job=$(upload "$KARTA_NEW_FILE" "$(jq -n --arg id "$layer" '{replaceLayerId: $id}')")
wait_for "$job" >/dev/null
echo "replaced: $layer"
```

If the new file lacks a column that a team's row rule uses, the job fails and the layer keeps its data: a key never removes a row rule.

If features of the layer have photos or PDFs, the new data would remove them all: the answer is `409 attachments_lost`, with their `count`. Add `dropAttachments: true` beside `replaceLayerId` to go ahead. While photos from a zip are being added to the layer, it is `409 import_active`: try again when that is over.

A large file needn't be sent to learn this. Give `replaceLayerId`, and `dropAttachments` with it, in the first request too (`POST /api/uploads`): it is then refused for the same reasons before you send the file. It is only a check, so send them at `/complete` as well.

## Add many photos from a zip

A key that may change things, of someone who manages the layer, can send a zip of photos and PDFs (D-190). The files find their features by name: `A-12.jpg`, `A-12_1.jpg` or `A-12/any.jpg` go to the feature whose field says `A-12`. When the name and the folder belong to different features, the file goes to neither: for photos numbered in a folder for each feature, such as `A-12/1.jpg`, use the way `folder_has_value`.

1. `GET /api/layers/{id}/items?limit=1` tells the `data` the features are of. Send it with the zip's name and size to `POST /api/layers/{id}/attachment-imports`.
2. Send the zip as the answer says, as in step 2 of [an upload](#2-upload-a-file-into-a-team), then `POST …/{importId}/complete`.
3. Ask `GET …/{importId}` until its `status` is `preview`.
4. `GET …/{importId}/preview?field=code` says how many files match, and `…/files` which don't and why. Look at the counts before going on, and at `numbered`: when it isn't null, names such as `101/1.jpg` were matched by the 1 alone, perhaps to the wrong features.
5. `POST …/{importId}/start` with `field`, `way` and `fingerprint` from the preview. `409 preview_changed` means that the layer changed since: ask for the preview again.

`GET …/{importId}` tells how many of `toAdd` were `added`. The same zip can be sent again: what is there already is skipped. `POST …/{importId}/undo` takes the import back for 30 days.

## Save a style or a map

- **Look at `warnings`** in the answer to `POST` and `PATCH` of a style and to `PUT /api/maps/{id}`: a sentence for each layer that lacks a field which the style, chart, number or filter reads. It is saved all the same, but draws or counts nothing by that field. An empty list means that all is well.
- **A public map** can be saved only by someone who could make it public (D-170). When a person makes the script's map public, its next save is refused with `403 make_public_required`, until an admin ticks **Can make public** for the team of the script's user. Replacing the data of its layers goes on as before.

## Let an AI agent do it

An agent that speaks the Model Context Protocol (MCP) can use the same key at `$KARTA_URL/api/mcp`. Its tools go through the operations on this page, with the same rights and errors, and leave out deleting, sharing and changing what is public. A key makes at most 60 changes a minute there. It can also make a layer from other layers, by operations that are still experimental. The address isn't part of the API promise yet. How to connect: [Connect an AI agent](https://kartacms.com/docs/guides/connect-an-agent/).

## When something is refused

Answers are JSON with a stable `error` code.

| Status | `error` | Meaning |
| --- | --- | --- |
| 401 | `invalid_api_key` | The key is unknown, revoked or expired, or its user is disabled. |
| 403 | `key_read_only` | A read key was used to change something. |
| 403 | `key_not_allowed` | No key may do this: sign in. |
| 403 | `make_public_required` | The map is public, and the key's user could not make it so. See [above](#save-a-style-or-a-map). |
| 400 | `api_key_in_url` | The key was in the address. |
| 409 | `storage_limit`, `installation_storage_limit` | The file does not fit in the storage of the key's user, or of the whole installation. The body has `limit` and `used`. `GET /api/me/storage` says what is left before you send. |
| 413 | `body_too_large` | The body is over the limit: 4 MB, or 64 MB for a feature. |
| 429 | `rate_limited` | Too many bad keys from this address. Wait for `Retry-After`. |
| 500 | `internal_error` | Something went wrong on the server. Its log has the error. |
