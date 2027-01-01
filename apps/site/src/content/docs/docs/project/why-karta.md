---
title: Why I built Karta
description: Miko on why Karta exists, what it refuses to compromise on, and why it is not written in Rust.
---

I come from a place where efficiency is valued. There, a server is not a small line in a budget, and people learn to ask what they can do without.

Karta is a content management system for maps that starts from that question.

## What came before

I am grateful for GeoServer and GeoNode. They have helped me many times, I have learned from them, and they still have a place in my heart. Much of what we expect from open-source mapping today, we expect because of the people who built them.

In some cases they did not suit me. I needed something small, quick to develop with, and easy to run on a modest server. There, they were more than I could carry.

I also tried to build on Directus. It is a good general system, and for my case that was the difficulty. It can become anything, so everything about maps was still mine to build.

## Why not contribute to them instead?

It is a fair question. I wanted to go in a different direction, and a different direction is hard to offer as a contribution.

GeoServer speaks many standards and reads many kinds of data. GeoNode builds a complete data portal around it. People depend on that breadth. Karta does less on purpose: one database, web maps drawn in the browser, and a few modern standards. To get there inside those projects, I would have had to ask them to give up things their users need.

So Karta is not a replacement, and it can stand beside them. GeoServer can read the same PostGIS database, and Karta can show a WMS layer from GeoServer. [Which one fits you?](/docs/project/which-one-fits-you/) compares them.

## What I refuse to compromise on

**Karta must not waste resources.** I want it to run on the smallest server that can do the work. That matters most where servers are expensive, but it is good everywhere. A smaller server costs less and uses less energy, and I love this planet.

In our test, all of Karta ran in the memory of a 2 GB server with swap turned on: the app, the worker, the database, the storage and the job queue. On a rented server of that size, with the files on S3, every job finished too. If you already have a database and storage, Karta's own two containers passed in 1 GB with swap. For daily work we recommend [a little more](/docs/operate/requirements/#memory).

This shaped the design:

- **Finished tiles are kept.** Karta can draw a tile from your table each time, keep it for the next visitor, or build the whole layer into one file ahead of time. [You choose for each layer](/docs/guides/choose-how-a-layer-is-served/).
- **Maps are drawn in the visitor's browser.** The server never has to draw a map image.
- **Heavy work waits its turn.** Uploads and builds run in a separate worker, so they do not hold up your visitors' requests.
- **Files stay in object storage,** which is made for large files.

## What makes it different

Many tools can put a map on a web page. This is what I wanted to find in one place:

- **It works with the database you already have.** Register a PostGIS table and it becomes a layer. Karta never changes the structure of your table, and you need not copy your data into a new system.
- **One person can go from a table to a shared map.** Styling, the map, the page around it, and who may see it are all done in the browser, without writing a website.
- **The rules reach the data.** In a live layer, you can let a team see [only some rows](/docs/guides/people-teams-and-permissions/#show-a-team-only-some-rows). The database applies that rule before the data leaves the server. A layer on a public map is shown whole.
- **You can leave.** Your tables stay in PostGIS, layers can be exported to common formats, and other software reads them through open standards. A tool should keep you because it is useful.

## Why not Rust

A compiled language would be faster. If you only need tiles, and need them as fast as possible, a server such as Martin, written in Rust, is a very good choice.

I chose TypeScript and Python because software has to be looked after for years. Many people know these languages. Their libraries are mature, and Python has long been at home in mapping. New features take less time, and a team can find someone to maintain them. They are also what I know best, and I would rather do this well than do it in a language I am still learning.

Karta does not try to be the fastest. It tries to be fast enough on a small server, and easy to keep running.

## How I built it

I have worked as a spatial software engineer for 8 years, and Karta has been in my mind for the last 3. By the time I wrote the first line, I knew what it should do, and what it should leave out.

Coding agents helped me a lot, and that is why it came together so quickly. The design and the decisions are mine, and so is the responsibility when something breaks. The reasons are [written down](https://github.com/mikoding9/kartacms/blob/release/docs/decisions/decision-log.md), so you can check them, and disagree.

## Who it is for

Anyone who likes maps. But I think most of the people who do serious work with them, in government and in companies: people who have data that others need, and no team to build a platform for it.

## Where it stands

Karta is open source, and it is not at version 1 yet. If you need to serve WMS or WMTS, use GeoServer: Karta does not offer them. The [known limitations](/docs/operate/known-limitations/) are written down.

If this is the tool you were looking for as well, [try it](/docs/quick-start/), and tell me what is missing.

Miko (@mikoding)
