---
title: Changelog
description: What each release of Karta added, in short, with links to the full notes.
---

What each release added, newest first. The [full changelog](https://github.com/mikoding9/kartacms/blob/release/CHANGELOG.md) has every change, the API changes, and what to do before you upgrade. **Read its upgrade notes and make a backup before each upgrade.**

## 0.5.0

24 December 2026. Data that stays fresh and is easier to correct.

- A layer can reload from a web address every hour, day or week.
- Webhooks tell other systems when a layer or map changes.
- Maps have layer groups, and can show only some rows of a layer.
- The fields of an uploaded layer can be added, renamed and removed, and can have rules such as "required" or a list of choices.
- A layer can start empty, for you to draw in.
- An edit to a feature can be undone from its history.
- A Content Security Policy, and metrics for Prometheus.

After upgrading, rebuild published point layers. Before this release they lost points when zoomed out.

## 0.4.0

24 December 2026. Maps that are easier to read, and real teams.

- Popups with readable field names, and a legend for each layer.
- Four fixed roles, and teams that say who works with which layers. The roles of 0.3.0 become teams.
- Publishers load and publish their team's data without an admin.
- API keys that can change data, for scripts.
- Better filters and sorting on the Data tab, and filters in OGC API – Features.

## 0.3.0

23 December 2026. The admin panel, and running Karta.

- A new look, with a dark theme.
- A dashboard, a command palette, an audit log and live job updates.
- Compose files for one machine or several, and a download with each release that runs Karta without the source code.

A 0.2.0 database cannot be opened by the included PostgreSQL of this release. The full changelog says what you can do.

## 0.2.0

22 December 2026. What people missed after the first release.

- Replace a layer's data and keep its styles, permissions and addresses.
- CSV, KML and KMZ uploads.
- Feature editing, a public catalogue, and maps shared with groups of people.
- Search, measuring and picture downloads in the map viewer.
- Email, single sign-on, and backup and restore.

A 0.1.0 database cannot be upgraded. Start with a new one.

## 0.1.0

22 December 2026. The first release: layers from PostGIS and from files, three ways to serve them, styles, maps, sharing, permissions, exports, and the OGC APIs.
