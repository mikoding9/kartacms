---
title: Share a map
description: "Make a map public, share it with a team or by key, and embed it in a web page."
---

Give people a link to a map, share it with your team, or put it in a web page. Choose **Share** in the map editor.

## Choose who sees it

| Way | Who can open it | Who can set it |
|---|---|---|
| **Team** | The members, with their own accounts | The map's owner, and admins |
| **Public** | Anyone with the link | Admins, and publishers whose team "can make public" |
| **Key** | Anyone with the key link | Admins |

The address is the same in all cases: `/m/` and the map's slug, for example `https://maps.example.org/m/city-trees`.

## What a share opens

A map can hold layers that people may not read otherwise. Sharing opens them **through this map only**, for their whole area and every zoom level. Karta lists those layers and asks an admin to confirm.

People who are not admins can share only what the other side may already read.

## Share with a team

Tick the team. Its members then find the map in their own list, read only. Row rules of the team still count on the shared map.

## Make it public

Making a map public removes nothing and adds no copy: visitors read the current map. Make it private again at any time.

A map that a publisher makes public opens for anyone with the link. It is not in the [public catalogue](/docs/guides/public-catalogue/) or in search engines until an admin ticks **List it in the public catalogue**. What an admin makes public is listed at once.

When an admin makes somebody else's public map private, only an admin can make it public again.

## Share with a key

A key suits a partner without an account, or a page on another site.

1. Under **Keys for this map**, choose **New key**. Give it a name and an end date.
2. Copy the key link now. Karta shows the key only once.
3. **Revoke** a key when it is no longer needed. It then stops working, usually within seconds and at most within about 5 minutes.

Anyone who has the link has the access. Treat it like a password.

## Put it in a web page

Copy the code under **Embed** into your page. It looks like this:

```html
<iframe
  src="https://maps.example.org/m/city-trees?embed=1"
  title="City trees"
  width="100%"
  height="500"
  style="border: 0"
></iframe>
```

For a private map, make a key first. The code then has the key in it, so visitors of your page can read it.

## What visitors can do

- Switch layers and groups on and off, and read the legend. On a phone the panel starts folded, so that the map shows first.
- Click a feature to see its values, and its photos.
- Search features, if someone made fields [searchable](/docs/guides/fields-and-rules/#other-settings-of-a-layer). Search for places too, if the operator set up a geocoder.
- Measure distances and areas.
- Save the view as a PNG picture, with the title and the attribution.
