---
title: Fields and rules
description: "Add, rename and remove the fields of an uploaded layer, and say which values each one takes."
---

Give fields readable names, choose what popups show, and set rules for the values people enter. You find it on the layer's **Fields** tab. Admins can change it, and publishers whose team manages the layer.

## Names and popups

These settings work on every vector layer from a table or a file. They change how a field is shown, never the data:

- **Label and description:** "Year built" is easier to read than `yr_blt`.
- **Order:** the most useful fields first.
- **Format:** for example decimals for numbers.
- **Popup:** which fields it shows, and which one is its title. The preview shows a real feature.

:::note
A field you hide from popups is still in the tiles, the API and exports. To keep data from people, use [permissions](/docs/guides/people-teams-and-permissions/).
:::

![The Fields tab. Each field has a label and an "In popup" box, and a preview shows the popup of one city.](../../../../assets/screens/screen-fields.webp)

## Show as a link, an image or Markdown

**Show as** changes how a value appears in popups:

| Show as | Works for | What people see |
|---|---|---|
| Link | Text and whole numbers | A link to open |
| Image | Text and whole numbers | A picture |
| Markdown | Text | Headings, lists, tables and links |

If the field holds only part of an address, give the rest under **Address**, with `{value}` in it:

```text
https://photos.example.com/{value}.jpg
```

An asset number such as `1042` then shows `https://photos.example.com/1042.jpg`. A number always needs such an address.

## Add, rename and remove fields

On an uploaded layer you can change the fields themselves, without a new file:

- **Add field** makes an empty column.
- **Rename field** also changes the name in styles, map filters, row rules and the history. If you only want better words, change the label.
- **Remove field** first lists what uses the field. A field that a row rule or a map filter uses cannot be removed.

Each change is a job, one at a time. A field of a published layer cannot be renamed: make the layer live or cached first. A layer that reloads from an address keeps the fields of its file.

Karta never changes the columns of a registered table.

## Rules

Fields of an uploaded layer can have **Rules**, which the feature form and the API follow:

- **Required:** the field cannot be empty.
- **Choices:** a list to pick from, each with a label. The data keeps the value, and people see the label.
- **Limits:** a lowest and highest number, or a longest text.
- **Default:** filled in for a new feature.

Rules apply when someone adds or changes a feature. They do not check a file that you load. On the **Data** tab, **Breaks a rule** shows the rows that do not follow them.

## Other settings of a layer

Under **Features** on the same tab you can also choose:

- **The feature id:** the column that identifies each feature.
- **The time attribute:** the date that the OGC API filters on.
- **Searchable in the map viewer:** up to 10 text fields that visitors can search.
