---
title: The public catalogue
description: "Turn on a page where visitors can search your public maps and layers, and give it your own look."
---

Give visitors a page where they can find your public maps and layers, at `/explore`. It is off until an admin turns it on.

## Turn it on

1. Go to **Settings**, then **Catalogue**. It shows how many public maps and layers would be listed.
2. Turn on **List public maps and layers at /explore**. This works at once, without saving.

The catalogue lists **public** items only, also for people who are signed in. A private map or layer never shows.

What an admin makes public is listed at once. What a publisher makes public opens by its link only, until an admin ticks **List it in the public catalogue**: for a map under **Share**, for a layer under **Visibility**. To find such maps, choose **Public, not listed** in the list of maps.

If you trust everyone who can publish, turn on **Also list what publishers make public**. Everything public is then listed.

![A public catalogue with its own name and title, a search field, and three featured items.](../../../../assets/screens/screen-catalogue.webp)

## Give it your own look

The form on the same page has a preview beside it, for desktop or phone, light or dark. Visitors see nothing of it until you save.

- **Name and logo:** they replace Karta's logo at the top. You can add a second logo for the dark theme.
- **Heading:** a title and a short introduction. Behind them is Karta's painting, your own picture or a plain colour. Karta darkens a picture, so that the title can be read. Links to the catalogue show your picture too.
- **Colour:** one colour for buttons and links. Where it would be hard to see, Karta makes it darker or lighter.
- **Featured:** up to four maps or layers above the list. Only public ones show.
- **About:** a longer text under the list, in Markdown, for example who you are.
- **Links:** up to three at the top and eight at the bottom, for example to your website or legal notice.

You can also hide **Sign in** at the top. People can still sign in at `/login`, so this protects nothing.

This changes the catalogue only, not the map viewer, the sign-in page or the admin panel. "Published with kartaCMS" stays at the bottom, and you cannot add your own HTML or CSS.

![The catalogue settings, with the form on the left and a preview of the public page on the right.](../../../../assets/screens/screen-catalogue-settings.webp)

## Make items easy to find

- **Title and description** say what it is. Visitors search in them.
- **Keywords**, up to 20 for each item, become filters. Set them where you set the title.
- **Contact** on a layer says who to ask.
- **Pictures** of maps are made when you save the map. For a layer, use its preview as the picture.

## Descriptions

Descriptions of maps and layers can use Markdown: bold, lists, links and tables. Switch between **Write** and **Preview** while you type. HTML is shown as text, and pictures become links.

Cards and lists show the first line only, so begin with what matters most.

## What a layer's page offers

Each public layer has a page with a preview, its description, and **Use this layer**: links to copy, steps for QGIS, and code for a web page.

A map opens in the normal map viewer.

## Search engines

When the catalogue is on, Karta tells search engines about it, with a `sitemap.xml` and a `robots.txt`. When it is off, they are asked to stay away.

## Limits

- The catalogue offers no downloads. Signed-in users can [export](/docs/guides/export-data/) public layers.
- It has no machine-readable form such as DCAT or CSW.
