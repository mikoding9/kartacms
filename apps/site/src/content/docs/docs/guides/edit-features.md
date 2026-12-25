---
title: Edit features
description: "Change, draw and delete the features of an uploaded layer, and restore an earlier version."
---

Correct a value, move a point or draw a new shape in the browser. You do it on the layer's **Data** tab, where the rows and the map stand side by side.

## Who can edit

You need the role Editor, Publisher or Admin. An Editor or Publisher must also be in a team that **can edit** the layer. If the team sees only some rows, you can edit only those.

When a row cannot be edited, its panel says why.

## Change a feature

1. Open the layer's **Data** tab.
2. Click a row, or a feature on the map.
3. Choose **Edit**, the pencil. Change the values in the form, or the shape on the map.
4. Save.

The feature and its form are under the rows and the map.

While you draw, **Undo** and **Redo** step back and forward. Ctrl+Z and Shift+Ctrl+Z do the same, or ⌘ on a Mac.

If someone else changed the feature meanwhile, Karta does not overwrite their work. It tells you, and you can load their version.

![The Data tab while a city is being edited: the rows, the map with drawing tools, and the form under them.](../../../../assets/screens/screen-edit-feature.webp)

## Add and delete

Choose **Add feature**, draw it, fill in the form and save. A layer of points takes points only, and so on. **Delete** is in the form of each feature.

To begin without a file, choose **Add layer**, then **Start empty**. You choose points, lines or areas, and the fields.

## Find rows

- Add filters such as "kind is cafe". Rows can match all of them, or any.
- Click a column's name to sort by it.
- **Only rows in the map view** follows the map.
- **Export these rows** makes a file of what you filtered.

## Undo a saved edit

Each feature has a **History** in its panel, and those who manage the layer find an **Edit history** at the bottom of the **Data** tab. **Restore** puts a feature back to how it was before an edit, also when it was deleted. Karta says first which later edits go with it.

The history is kept for 365 days, unless the operator changed it. Edits from before a [replaced file](/docs/guides/replace-a-layers-data/) cannot be restored.

## Photos and PDFs

A feature of an uploaded layer can carry photos and PDFs. Whoever manages the layer turns this on, under **Photos and files** at the bottom of the **Data** tab. Then anyone who can edit a feature can add files, with captions.

- Files are JPEG, PNG, WebP or PDF, at most 20 MB each and 20 for each feature, unless the operator changed it. Save iPhone photos in the HEIC format as JPEG first.
- Visitors see versions of the photo that Karta made, without the place and time stored in the photo. Only people who can edit the feature can download the original.
- A PDF is passed on as it is, with its author and title.
- Everyone who can see the feature sees its photos. To show them only to signed-in people who can read the layer, choose to keep them private.
- A deleted file can be restored for 30 days.

**Many at once.** Choose **Add many photos…** and send a zip. Karta matches the files to features by name: `A-12.jpg`, `A-12_1.jpg` and `A-12/any.jpg` go to the feature whose field says `A-12`. You see which file goes where before anything is added, and you can undo the import for 30 days.

:::caution
Replacing the layer's file removes all its photos and PDFs. Karta asks first.
:::

## Registered tables

Tables you [registered](/docs/guides/register-a-postgis-table/) are locked. People can correct existing rows after two steps:

1. **The owner of the table** gives Karta the right to change it, for the whole table or for some columns:

   ```sql
   GRANT UPDATE ON myschema.mytable TO karta_app;
   -- or only these columns:
   GRANT UPDATE (name, status) ON myschema.mytable TO karta_app;
   ```

2. **An admin** goes to **Editing** at the bottom of the layer's **Data** tab and chooses **Allow changes…**. Karta shows which fields can change, which teams can edit straight away, and the table's triggers.

Good to know:

- Features can be changed, not added or deleted.
- Views, foreign tables and tables with row-level security cannot be edited.
- Karta keeps copies of the old and new values in its history.
- Your database sees every change as made by `karta_app`. Karta's history says who it was.
- A restore does not undo what a trigger did in other tables.

## How soon it shows

On a live layer, at once. A cached layer draws its tiles again. A published layer is built again after each edit, so for a large layer that people edit often, live or cached fits better.
