---
title: Keep a layer up to date
description: "Reload a layer from a web address, or refresh a PostGIS table, every hour, day or week."
---

Let a layer reload by itself every hour, day or week. You set it on the layer's overview, under **Keep up to date**. Admins can, and publishers whose team manages the layer.

## An uploaded layer

Give the web address of a file. Karta downloads it on the schedule and replaces the layer's data.

1. Open **Keep up to date** on the layer.
2. Enter the address. If the server asks for a token, add it as a header. Karta stores it encrypted and never shows it again.
3. Choose every hour, day or week, or only when someone asks. Times are in UTC, with your own time beside them.
4. Save, then choose **Reload now** to try it.

The layer keeps its styles, permissions and maps. When the file has not changed, nothing happens.

:::caution
The new file replaces everything. Edits made in Karta are lost when the file at the address changes.
:::

## A registered table

There is no address to give. Karta reads the table's columns again on the schedule, and builds the file again if the layer is published. This is how a published layer follows changes that other programs make.

## A layer made from other layers

It [follows its sources](/docs/guides/make-a-layer-from-other-layers/#keep-it-current) by itself. You can set times too, under **Made from**.

## When it fails

- The layer keeps its data. The reason shows on the layer and in the bell of the people who manage it.
- A download that breaks off is tried again up to three times before it counts as a failure.
- After ten failures in a row the schedule stops, and says so.

## Limits

- A layer has either a schedule that loads a file, or photos and PDFs on its features. Loading a file would remove them.
- A file with several tables must be replaced by hand once, to choose the table.
- A download may take at most 30 minutes, unless the operator changed it.
- The address must be public. Only an admin can use an address on a private network, after the operator has allowed it.
- A header needs `KARTA_SECRETS_KEY` on the server.
