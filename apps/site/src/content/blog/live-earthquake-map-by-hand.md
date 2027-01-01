---
title: Make a live earthquake map by hand
description: "From a public file to a shared globe that updates itself every hour. All in the browser, without a line of code."
label: By hand
date: 2026-12-30
version: 0.13.0
cover: ../../assets/blog/earth-by-hand-page.webp
coverAlt: "The finished map: a dark globe turned to the Pacific, with earthquakes as circles. Beside it, the number in view, a line of earthquakes per day and a filter for the magnitude."
map: https://demo.kartacms.com/m/the-earth-this-month
other: live-earthquake-map-with-the-api
---

The U.S. Geological Survey (USGS) publishes a list of the earthquakes of the last 30 days, and keeps it up to date. In this post you turn that list into a map with a number, a chart and a filter. Then Karta fetches the list again every hour, and you never have to touch it.

You need a running Karta and an account that is a **Publisher** or an **Admin**. The [quick start](/docs/quick-start/) sets one up on your computer. The [demo](https://demo.kartacms.com/login) works too: you sign in with GitHub, and it deletes your account and what you made after about 3 days.

## 1. Bring in the file

1. Download [2.5_month.csv](https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_month.csv). It has the earthquakes of about magnitude 2.5 and more, and it is in the public domain.
2. In Karta, go to **Layers**, choose **Add layer**, then **Upload a file**. Choose the file, then **Upload**. Karta finds the latitude and the longitude by itself.
3. When the job is done, open the layer from its result. The earthquakes are on a map already.
4. Under **Details**, change the title to "Earthquakes, last 30 days". Write "U.S. Geological Survey" as the attribution and "Public domain" as the licence. Save.

## 2. Let it reload itself

On the same page, under **Keep up to date**, choose **Set up…**.

1. Paste the address of the file:

   ```text
   https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_month.csv
   ```

2. For **How often**, choose **Every hour**. Set the minute to 7, or to any other: on the full hour, everybody asks.
3. Save, then choose **Reload now** to try it.

![Keep up to date, on the layer's page: the address of the file, every hour at 7 minutes past, the next run and the last one.](../../assets/blog/earth-by-hand-schedule.webp)

## 3. Give the fields good names

The file has more than 20 fields, and visitors need four.

1. Open **Fields** and choose **Hide all**.
2. Tick **In popup** for `time`, `depth` and `mag`, and label them Time, Depth and Magnitude.
3. Open the settings of Depth. Set the decimals to 0, and the text after to " km", with a space in front.
4. Set the decimals of Magnitude to 1, and the date format of Time to medium.
5. For **Popup title**, choose `place`. The preview shows how a popup looks now. Save.
6. Further down, under **Searchable in the map viewer**, tick `place`, and save that too. Now visitors can search for a country or a town.

## 4. Colour for depth, size for strength

Open **Styles**. To see the colours as on the finished map, choose **OpenFreeMap Dark** above the preview.

1. Under **Colour by**, choose **Classes** and the field Depth. For **Method**, choose **Own (type the edges)**, and for **Classes** 3.
2. Set the second edge to 300, then the first to 70. With these depths, in km, the USGS [tells shallow, intermediate and deep earthquakes apart](https://www.usgs.gov/programs/earthquake-hazards/determining-depth-earthquake).
3. Give the three classes their colours: `#ffd25a` for shallow, `#f2703f` for the middle, `#9d8cff` for deep.
4. Under **Size**, turn on **Size from a field** and choose Magnitude. Set the smallest radius to 2 and the largest to 18.
5. Set **Value drawn smallest** to 4.5 and **Value drawn largest** to 7.5. Everything below 4.5 is now a small dot, and the strong ones stand out.
6. Under **Appearance**, set the opacity to 0.7 and the width of the circle outline to 0.5. Choose **Save style**.

![The Styles tab: classes over the field Depth with edges typed by hand, and beside it the earthquakes on a dark map.](../../assets/blog/earth-by-hand-style.webp)

You don't have to make a legend. Karta writes it from the style.

## 5. Make the map

1. Choose **New map with this layer**.
2. Open **Basemap**. Pick **OpenFreeMap Dark**, tick **Globe**, and set the colour behind the map to `#05080f`, almost black.
3. Open **Layers** and the layer in it. The button beside **Filter** says **All rows**. Choose it, then **Add filter** and `type`. Set it to **is**, type `earthquake`, and apply. The list has a few explosions too, and now they are gone.
4. Turn the globe to the Pacific and zoom in until it fills the screen. Open **View** and choose **Use current view**.

## 6. Add the number, the chart and the filter

Open **Layout** and choose the ready-made page **Dashboard**. It starts with one of each, and you change what they show:

1. **The number.** Click it on the page. Change its text to `{value} earthquakes in view`.
2. **The chart.** Click it. Choose **Line over time**, change the heading to "Earthquakes per day", and give the line the colour `#ffd25a`.
3. **The filter.** Click it, and choose the field Magnitude.

![The Layout drawer with the settings of the chart, and the page beside it.](../../assets/blog/earth-by-hand-layout.webp)

## 7. Share it

1. Open **About**. Change the title to "The Earth, this month" and the slug, which is the end of the address, to `the-earth-this-month`. If another map has that address, choose your own. Save.
2. Choose **Share**, then **Public**. Karta says what becomes readable, and asks once more.
3. Open the map's link, and type 6 as the lowest magnitude. The number, the chart and the globe follow.

![The same map with the filter on: four earthquakes of magnitude 6 and more are in view.](../../assets/blog/earth-by-hand-filtered.webp)

Now copy the address from the browser. It keeps the filter, so whoever opens it sees the strong earthquakes first.

## Any file with a fixed address

Nothing here is special to earthquakes. A city's open data, an export from your sensors or a sheet published as CSV work the same way, as long as the address stays and the columns keep their names. The style, the map and the page stay as they are. Only the rows change.

## Good to know

- An open page doesn't fetch new earthquakes by itself. Reload it.
- Outside the USA, the list can miss earthquakes below about magnitude 4.5. To compare parts of the world, type 4.5 as the lowest magnitude.
- This map is not for warnings or safety decisions.

[The version on our demo](https://demo.kartacms.com/m/the-earth-this-month) uses the same file, and adds the edges of the tectonic plates, saved views and more text. AI agents built that one with a script. You can write such a script yourself: see [the same map with the API](/blog/live-earthquake-map-with-the-api/).

*Data: U.S. Geological Survey, public domain. Basemap: OpenFreeMap © OpenMapTiles, data from OpenStreetMap.*
