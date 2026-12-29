---
title: Admin API
description: "The HTTP API under /api, which the admin panel uses."
---

The API behind the admin panel, at `/api`. Everything the panel does goes through it, so a script can do it too.

## The full reference

Each Karta has its own, for its own version:

- `https://<your Karta>/docs/api` is a page to read and try. It needs no account.
- `https://<your Karta>/api/openapi.json` is the same as an OpenAPI document, for tools that make clients.

Operations marked **Stable** are part of the [API promise](/docs/reference/api-stability/). Those marked **Experimental** are for you to try, and may still change. Those marked **Internal** serve the panel and can change without notice.

:::caution
The promise holds from version 1.0.0 on. Until then, a new version can still break a script. The changelog lists each change.
:::

## Sign in

Scripts send a [personal API key](/docs/guides/api-keys-and-tile-tokens/):

```sh
curl -H "Authorization: Bearer karta_…" https://maps.example.org/api/layers
```

A key acts as its owner. A key that only reads cannot change anything, and some things need a person who is signed in: people, teams, permissions, keys, settings, and making things public. The reference says for each route which key it takes.

## What is there

| Part | Examples |
|---|---|
| **Layers** | List, change, refresh, publish, and their styles, fields and schedules |
| **Features** | Read, add, change, delete and restore rows of a layer |
| **Photos and PDFs** | On features, one by one or from a zip |
| **Uploads and jobs** | Send files, follow the work, and download the files again |
| **Maps** | Make, save, duplicate and delete |
| **Exports** | Make and download files |
| **Assets** | Basemaps, icons and fonts |
| **People** | Users, teams, permissions and the audit log. Signed-in admins only |

[Load data from a script](/docs/guides/load-data-from-a-script/) is a complete example.

## Change a feature safely

Each feature comes with an `ETag`. Send it back as `If-Match` when you change the feature. If someone changed it meanwhile, you get `412`, and nothing is overwritten.

## Errors

Every error is JSON with two fields:

```json
{ "error": "key_read_only", "message": "…" }
```

Use `error` in your code: it is a fixed word. `message` is for people, and can change.

## Follow changes

Rather than asking again and again, let Karta tell you with a [webhook](/docs/guides/webhooks/).
