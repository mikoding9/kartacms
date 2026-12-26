# Speed: goals and measurements before 1.0

The goals were written down first (M46), then measured, then the small things fixed. [Benchmarks](benchmarks.md) says how much memory kartaCMS needs; this page says how fast it is.

## Goals

Each goal is what a visitor or an admin feels. Where a number comes from is beside it.

| Case | Goal | Where the number comes from |
|---|---|---|
| **First map on a slow phone.** A visitor opens a public map for the first time: a mid-range phone (processor slowed 4 times), slow 4G, nothing cached. | Something to see within **1.8 s**; the map's data drawn within **4 s** for a map with one vector layer and within **6 s** for the sample data map; at most **600 KB** transferred before the data shows. | Core Web Vitals: first contentful paint is good up to 1.8 s, largest contentful paint needs improvement from 2.5 s and is poor from 4 s. A map cannot draw before its script, style and first tile have come one after the other, so its data gets the 4 s. The sample map has two layers, a page and charts. |
| **Tiles under load.** Visitors read tiles of one layer of 200,704 polygons at the same moment. One visitor's map asks for 6 to 12 tiles at once, so 50 requests at once are 5 to 10 people who move the map in the same second. | With **50 at once**: 95% of live tiles within **500 ms**, of cached and published tiles within **100 ms**, none failed. With **200 at once**: nothing fails except with an orderly 503, and 95% within **2 s**. | M44 measured 95% of live tiles within 48 to 63 ms on 2 rented cores with one visitor after another, and the memory test 0.26 s with 8 visitors. Half a second is where waiting for a tile begins to be felt. |
| **The panel with 500 layers and 200 maps.** | The layers page, the maps page and the dashboard are ready within **1 s** on a desktop, the search palette answers within **300 ms**, each API call behind them within **200 ms**, and none sends more as the installation grows, except by page. | One second keeps the feeling of moving through a program without waiting (the RAIL model); 200 ms is what Core Web Vitals call a good answer to an action. |
| **An upload of 1 GB.** | The file uploads and becomes a layer; the worker stays under **1.5 GB**, half its limit of 3 GB; the load takes at most **10 minutes** after the upload; the layer's first tiles come within **2 s**. | M44: 87 MB of GeoJSON loaded in 28 s on 2 rented cores, which makes about 6 minutes for 1 GB. Half the limit leaves room for a second job beside it. |
| **A map with 100 layers.** | The style comes within **200 ms**; the viewer shows the data and the editor is open within **3 s** on a desktop; no request is made once per layer, except for tiles. | 3 s is where people begin to leave a page (the same studies that Core Web Vitals rest on). A hundred layers is far more than a readable map has, so this is the edge, not the usual case. |
