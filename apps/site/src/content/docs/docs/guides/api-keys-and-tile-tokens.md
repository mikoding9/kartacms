---
title: API keys and tile tokens
description: "Give scripts and websites access to maps and tiles."
---

Let a script, QGIS or a web page use Karta without a person signing in.

## Two kinds of key

| | Personal key | Map key |
|---|---|---|
| **Acts as** | You, with your role and teams | A visitor of one map |
| **Can** | Read, or read and write | Read that map and its layers |
| **Made in** | **API keys** | **Share**, in the map editor |
| **Made by** | Everyone, for themselves | Admins |

## Make a personal key

1. Go to **API keys** and make a new key.
2. Choose **Read**, or **Read and write**.
3. Choose when it ends. Karta suggests 90 days. A key that writes must end within a year.
4. Copy it now. Karta shows it only once.

Give each script its own key, so that you can revoke one without stopping the others. For regular jobs, give the script a user of its own, in the one team it works for.

## Use it

Send the key in a header:

```sh
curl -H "Authorization: Bearer karta_…" https://maps.example.org/ogc/collections
```

If a program cannot send headers, add `?api_key=karta_…` to an address under `/ogc` or `/pub`. The admin API, `/api`, refuses keys in the address, because addresses end up in logs.

## What no key can do

No key manages people, teams, permissions, keys or settings, and none makes something public or shares a map. Those need someone who is signed in. This is true for an admin's key too.

## Stop a key

The list shows when each key was last used, up to 10 minutes behind. So you can see which ones nobody needs. For a key from before 0.6.0, "Never" only means not since the upgrade.

Choose **Revoke**. The admin API refuses the key at once, and maps follow usually within seconds and at most within about 5 minutes. Disabling a person stops their keys too.

## Tile tokens

A map loads hundreds of tiles. Instead of sending the key each time, a program can exchange it for a **tile token**: a pass that works for about 5 minutes.

```sh
curl -X POST -H "Authorization: Bearer karta_…" https://maps.example.org/api/tile-tokens
```

Send the token as `Authorization: Bearer`, or as `?token=` where headers are not possible. Ask for a new one before `expiresAt`. A change to someone's rights reaches a token only when it ends.

Karta's own pages do this by themselves. You need it only when you build your own map page. For public layers and maps you need no key and no token.
