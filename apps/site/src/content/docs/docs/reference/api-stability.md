---
title: The API promise
description: "What stays the same in Karta's API between versions, what can be added, and what is not promised."
---

What stays the same when you write a script or an app against Karta, and what doesn't.

The promise holds from version 1.0.0 on. Until then, a new version can still break a script. The [changelog](/docs/project/changelog/) says how each time.

## What is promised

- **`/api`:** every operation marked **Stable** in the [full reference](/docs/reference/admin-api/#the-full-reference), which is at `/docs/api` on your own Karta.
- **`/pub`:** every operation in its reference.
- **`/ogc`:** the [OGC API](/docs/reference/ogc-api/), as its reference describes it.
- **Webhooks:** the [messages and their signature](/docs/guides/webhooks/).
- **Maps:** the JSON of a map's design, as the API gives and takes it.

These keep working until the next major version, such as 2.0.0:

- An operation, a parameter and a field of an answer stay, with their name and type.
- A value that an answer can have today, such as a job's status `succeeded`, keeps its name.
- An error keeps its `error` code and its status.
- What you may send today is accepted tomorrow. No parameter or field becomes required.
- What you leave out keeps its default, where the reference names one.

## What can be added

A minor version, such as 1.1.0, can add:

- operations;
- optional parameters, and optional fields in what you send;
- fields in an answer;
- values, such as a new type of job;
- error codes, for new cases;
- webhook events.

So write your script to **ignore what it doesn't know**: a field it hasn't seen, an event it doesn't use. When it meets an unknown value or error code, let it stop with a clear message, or go by the status.

A field can also be **left out where a setting is off**, and the reference says so for each. Read a missing one as the reference says. One such field today: `installation` in `GET /api/me/storage` is there only where the installation has a storage limit (`KARTA_STORAGE_MAX_BYTES`), so a missing `installation` means that the installation has no limit. A personal API key may read this operation (D-264).

## What is not promised

- Operations marked **Internal**. They serve the admin panel and can change in any version.
- Operations marked **Experimental**, for now: see below.
- The text of `message` in an error. It is for people: use `error`.
- The order of fields in JSON.
- What is in a job's `result`.
- The names of the metrics.
- The tables of Karta's own database. Use the API.

## Experimental operations

Some new operations are marked **Experimental** in the reference. They work, and you are welcome to try them and tell us what you think. But they can still change or go in any version, also a small one, and nothing warns a script of it but the changelog.

Once we are sure of them, they become **Stable**, and the promise holds for them too. A guide that uses one says that it is experimental.

## When something has to go

It is marked **deprecated** in the reference first, and in the changelog. It goes on working until the next major version.

There is one exception. If something is a security hole, we may close it at once, also when that breaks a script. The changelog then says so.

## How we keep it

Each change to Karta's `/api` and `/pub` is checked against the last release. A change that would break a script fails the check, unless it was decided on and written down.

Webhooks and `/ogc` are promised just the same. Tests hold them in place: one for the exact body of each message, and the official OGC test suites.
