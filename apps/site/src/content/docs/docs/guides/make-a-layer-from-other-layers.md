---
title: Make a layer from other layers
description: "Filter, cut or join the layers you have into a new one, such as the schools near a flood zone or the land that isn't too steep, and let it follow their changes."
---

Some questions need two layers. Which schools are near a flood zone? How many trees does each park have? Karta can work out the answer and keep it as a new layer.

You write down the steps once. This is a **recipe**, as in a kitchen: what to start with, and what to do with it, in order. Karta follows it, and does so again when one of the layers changes. The layers you start from stay as they are.

## Before you start

- You are a **Publisher** or an **Admin**.
- You can see and export the **whole** of each layer you use. If a team sees only some rows of a layer, nobody can use that layer in a recipe, an admin neither. [Why](#who-can-see-it).
- The layers are points, lines or areas, from a file or a registered table. A [raster](/docs/guides/upload-a-raster/) with one number in each cell, such as heights, works too: see [land that isn't too steep](#a-second-example-land-that-isnt-too-steep). Pictures and remote layers don't work here.

## An example: schools within 2 km of a flood zone

Say you have two layers. **Schools** has a point for each school. **Flood zones** has the areas that a river can flood. You want the schools that need a plan.

Think of a paper map: you would draw a line around each flood zone, 2 km out, and circle every school inside it. The recipe does the same.

### 1. Start with the schools

Go to **Layers**, choose **Add layer**, then **From other layers**. Under **Start with**, choose **Schools**.

Start with the layer whose features you want to have at the end. You want a list of schools, so you start with schools, not with flood zones.

### 2. Keep the ones that are near

Under **Steps**, choose **Select by place**. It picks features by where they are, as you would pick the cafés close to your hotel. Fill it in:

- **Keep the features that are:** near, within a distance
- **Compared with:** Flood zones
- **Distance:** 2 km

The distance is measured in a straight line over the ground, from the school to the nearest edge of a flood zone. It is not the way by road. A school inside a flood zone counts as well.

To keep only the serious zones, tick **Use only some features of Flood zones** and add a condition, such as `risk is high`.

### 3. Look at what you get

**What you get** says in a sentence what the recipe does, which shapes come out, and which fields they have. Here the schools keep all their fields. If something doesn't fit, the step says what.

![The recipe: start with Schools, then Select by place, near, within 2 km, compared with Flood zones. Beside it, What you get says: Schools within 2 km of Flood zones, points with 3 fields.](../../../../assets/screens/screen-recipe-editor.webp)

There is no picture of the result yet. You see it when the layer is made.

### 4. Name it and make it

Under **The new layer**:

- **Title:** Karta suggests one. Change it if you like.
- **Team:** the people who can see and export the layer. The team's publishers can also manage it.
- **Make it again when a source changes:** leave it ticked, and the layer stays current.

Choose **Create layer**. Karta works on it in the background.

### Check it

Open the new layer. **Made from** says **Up to date** and how many schools were found. Look at a few on the map, and at one you know. Then [style it](/docs/guides/style-a-layer/) and [put it on a map](/docs/guides/build-a-map/), as any other layer.

![Made from, on the layer's page: Schools within 2 km of Flood zones. Up to date, 103 features. The source layers are Schools and Flood zones. It is made again when a source changes.](../../../../assets/screens/screen-made-from.webp)

## A second example: land that isn't too steep

Where could you build, or plant? Often the first question is how steep the ground is. For this you need a raster of heights, also called an elevation model: a grid in which each cell holds the height of the ground. [Upload it](/docs/guides/upload-a-raster/) as a layer first. Here it is called **Heights**, and you want the land that is less steep than 10 degrees.

1. Go to **Layers**, choose **Add layer**, then **From other layers**. Under **Start with**, choose **Heights**.
2. Choose **Steepness**. Leave **Measured in** at **Degrees**. Level ground is 0 degrees, a wall is 90.
3. Add the step **Areas or lines by value**. For **Make**, choose **Areas between values**. For **Which values**, choose **The ones I enter**, and enter `10`.
4. Add a **Filter** with the condition `level_max is 10`.
5. Give the layer a title and a team, and choose **Create layer**.

![The recipe before the filter: start with Heights, then Steepness in degrees, then Areas or lines by value with the value 10. What you get lists the new fields level_min and level_max.](../../../../assets/screens/screen-recipe-steep.webp)

Step 3 cuts the land in two kinds of areas: below 10 degrees, and from 10 degrees up. Each area says between which values it lies, in two new fields. `level_min` is the lowest value it can have, and `level_max` is the value that it stays below. The gentle land has nothing in `level_min` and 10 in `level_max`, so the filter keeps it.

From here on it is a layer of areas like any other. You can go on with **Erase**, to take the nature reserves out, or with **Clip**, to keep only your town.

**What to expect:**

- **The edges look like steps.** They follow the cells of the raster. The finer the raster, the smaller the steps.
- **There can be many small areas.** Each piece of land that hangs together is a feature of its own. **Dissolve**, with no field chosen, merges them into one.
- **A thin edge is missing.** Karta needs the heights on all sides of a cell to know how steep it is, so the outermost cells get no value.
- **Karta takes heights for metres** when the file doesn't name their unit. If yours are in feet and the file doesn't say so, the result is wrong.

## The steps

A recipe can have up to 10 steps. Each one works on what the step before it left.

| Step | What it does | For example |
|---|---|---|
| **Filter** | Keeps the features whose values match | Only the primary schools |
| **Select by place** | Keeps whole features by where they are | The shops within 500 m of a station |
| **Join** | Adds values or counts from another layer | The number of trees in each park, or the district of each school |
| **Buffer** | Draws the area around each feature | 50 m on both sides of a stream |
| **Clip** | Keeps the parts inside the areas of another layer, as a cookie cutter does | The roads inside the town, cut off at its border |
| **Erase** | Cuts away the parts inside | Farmland without the nature reserves |
| **Dissolve** | Merges features that have the same value | Districts merged into provinces, with the people added up |
| **Numbers from a raster** | Adds the average, lowest, highest or sum of a raster's cells to each area | The average height of each district, or how steep each field is |

Two more steps work on a raster that you start with. They come before all others:

| Step | What it does | For example |
|---|---|---|
| **Steepness** | Works out how steep the ground is, from heights | Slopes in degrees or percent |
| **Areas or lines by value** | Draws the areas between certain values, or the lines at them | Land above 500 m, or a height line every 50 m |

A recipe always ends in points, lines or areas. So after a raster you need **Areas or lines by value**, before you can filter or cut.

If whoever runs your Karta installed [custom tools](/docs/operate/custom-tools/), they stand at the end of the list, marked **Experimental**.

**Select or clip?** Select keeps a road whole when it touches the town. Clip cuts it at the border.

**A join keeps each feature once.** A park with 40 trees stays one park, with the number 40. When you take a value, such as a name, and several features match, the nearest one gives it. Between two layers of areas it is the one that overlaps most.

**Numbers from a raster count whole cells.** A cell belongs to an area when its centre is inside. An area too small to hold a centre gets no number. That is not the same as 0.

After a cut, a number such as `area` or `population` is still that of the whole feature. Karta doesn't work it out again.

## Keep it current

With **Make it again when a source changes**, Karta makes the layer again after its layers change: at most once every 10 minutes, so that a day of edits doesn't keep the server busy. Its styles, maps and permissions stay. Until the new data is ready, everyone sees the old data.

On the layer's page, under **Made from**:

- **Run now** makes it again at once. After three times in 10 minutes you have to wait some minutes.
- **Edit recipe** changes the steps. The kind of shape must stay the same: a layer of points can't become one of areas.
- **Set times…** makes it again every hour, day or week.
- **Pause** stops this for a while.
- **Save as a file…** keeps the recipe [to use again](#use-a-recipe-again).
- **Keep as it is…** takes the recipe off for good. The layer becomes an ordinary one, and stays as it is now.

While the layer has a recipe, you can't edit its features or fields, or replace its data. The next run would overwrite that. Change the layers it is made from instead.

:::note
Karta doesn't see it when another program changes a registered table. [Refresh that layer](/docs/guides/keep-a-layer-up-to-date/#a-registered-table), by hand or on a schedule. The layers made from it follow.
:::

## Use a recipe again

A recipe that works for one town works for the next. Save it as a file, and open it with other layers, in the same Karta or in another one.

**Save it:** on the layer's page, under **Made from**, open the menu and choose **Save as a file…**. You need to manage the layer, and to be allowed to export every layer it is made from.

**Open it:** go to **Layers**, **Add layer**, **From other layers**, and choose **Open a file**. Karta asks for a layer in place of each one that the recipe used, and says which fields it needs. Then you see the steps and can change them before you choose **Create layer**.

The file holds no data. But it does hold the titles of the layers, the names of the fields it uses, and the values in its conditions and settings. **Look at them before you give the file to someone else.** It is plain text that you can open in any editor.

When a field has another name in your layer, Karta says which one is missing. It doesn't guess. If the recipe needs a custom tool that isn't there, Karta says that too. A file never installs a tool.

## Who can see it

The new layer is private at first, and only the team you chose can open it. From then on it has **permissions of its own**. Think of a photocopy: whoever has the copy can read it, whatever happens to the original.

- **Making a source private doesn't hide the new layer.** Change the new layer too.
- **A layer with a row rule can't be used.** A [row rule](/docs/guides/people-teams-and-permissions/#show-a-team-only-some-rows) shows a team only some rows. The copy would hold all of them.
- **A row rule that is added later stops the recipe.** The new layer keeps every row it has. Karta names the layers made from it before an admin saves the rule. If the rows must be hidden there too, delete those layers or change who can see them.
- The recipe works with the rights of the person who last saved or ran it. When they lose access to a layer, it stops.

## What can go wrong

If a run fails, the layer keeps the data it had. The reason is under **Made from**.

| What you see | What to do |
|---|---|
| A step no longer fits its layers | A field was renamed or removed. Choose **Edit recipe** and pick the field again. After ten failures in a row, Karta stops trying |
| It is no longer made again by itself | A layer was deleted, got a row rule, or is closed to the person whose rights the recipe uses. The note says which, and what to do |
| Too many features, too large, or it takes too long | Put a **Filter** or **Select by place** first, so that the later steps have less to do |
| The shapes are too complex | Use fewer or simpler ones. A filter before the step helps |
| No features at all | Check the distance and its unit. Then check on a map that the two layers lie in the same place |
| A raster can't be used | It must be of the kind **Data**, and not hold class codes such as land cover: their numbers are names, not measurements. If yours are measurements, choose **Reprocess** on the raster's page and untick **Categories**. The file you uploaded must still be there |
| The raster is too wide for its steepness | It may reach over 20 degrees at most. Use a part of it |
| Too many levels | Choose a larger distance between the values. There can be 200 |
| The tool doesn't answer, or failed | The message has the tool's own reason, if it gave one. Ask whoever runs your Karta to look at **Integrations › Tools** |
| Fewer features than you expect | Features without a shape are left out |

Unless the operator changed it, a recipe can read layers of up to a million features each and a raster of up to 250 million cells, and a run may take 15 minutes. The [settings](/docs/operate/settings/#uploads-and-files) have all limits. Where people have a storage limit, the new layer counts for the person whose recipe it is.

## With a script or an agent

The API can do this too, under **Recipes** in the [reference](/docs/reference/admin-api/#the-full-reference). That part is **experimental**: it may change in any version. An [AI agent](/docs/guides/connect-an-agent/) can write a recipe for you, with the same rights as you.
