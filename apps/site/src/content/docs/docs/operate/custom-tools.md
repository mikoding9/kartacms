---
title: Add a custom tool
description: "Run a calculation of your own beside Karta, and use it as a step when you make a layer from other layers. Experimental."
---

A **custom tool** is a calculation that Karta doesn't have. It becomes one more step when people [make a layer from other layers](/docs/guides/make-a-layer-from-other-layers/). Karta sends it layers and settings, and it gives back a new layer.

:::caution[Experimental]
How tools work can change in any version, also a small one. The changelog says how. Try them, but don't build on them something that must not stop.
:::

This page is for whoever runs the server. Only you can install a tool: nobody can do it in the panel, an admin neither. After that, everyone who may make layers can use it.

Tools are made and released apart from Karta. The first is **Available land for wind or solar**, from [karta-energy](https://github.com/mikoding9/karta-energy), and this page installs it as the example. To make one of your own, see [Write a custom tool](/docs/guides/write-a-custom-tool/).

## Before you start

- Karta [runs with Docker Compose](/docs/operate/docker-compose/), with its worker on this machine. The setup for developing Karta (`compose.dev.yaml`) doesn't work with tools.
- **Docker 28 or newer.** Older versions can't close the tool's network as tightly. This prints your version:

  ```sh
  docker version --format '{{.Server.Version}}'
  ```

- 1 GB of memory more. That is the most the tool may use, unless you change it.

## 1. Get its Compose file

Choose the newest version on the [releases page](https://github.com/mikoding9/karta-energy/releases). Then, in Karta's folder, with that version in place of `X.Y.Z`:

```sh
curl -fL -o deploy/compose.karta-energy.yaml \
  https://raw.githubusercontent.com/mikoding9/karta-energy/vX.Y.Z/deploy/compose.karta-energy.yaml
```

The image has a digest, a fingerprint that belongs to exactly this image. The releases page names it, and this asks for it:

```sh
docker buildx imagetools inspect ghcr.io/mikoding9/karta-energy:X.Y.Z
```

## 2. Add it to `.env`

Add the tool's file to `COMPOSE_FILE`, with a colon before it, and name the image. Put the digest from step 1 at its end:

```ini
COMPOSE_FILE=deploy/compose.yaml:deploy/compose.karta-energy.yaml
KARTA_ENERGY_IMAGE=ghcr.io/mikoding9/karta-energy:X.Y.Z@sha256:…
```

If your `COMPOSE_FILE` has other files, keep them, and add the new one at the end.

## 3. Start it

```sh
docker compose up -d
```

This starts the tool, and starts the worker again so that it knows of it.

## Check it

As an admin, open **Integrations**, then **Tools**. The tool is there and says **Ready**. If it says **No answer**, wait five minutes, since the worker asks again that often. Then look at the logs:

```sh
docker compose ps
docker compose logs karta-energy karta-worker
```

**Can't be used** means that the tool answers, but Karta can't work with it. Its name in `KARTA_TOOLS` may differ from the one that it gives itself, or it doesn't fit this version of Karta. The worker's log says what is wrong.

## Use it

Say you have a layer of areas called **Regions**, and a land cover map as a raster.

1. Go to **Layers**, **Add layer**, **From other layers**. Start with **Regions**.
2. Under **Steps**, choose **Available land for wind or solar**. It is marked **Experimental**.
3. For **Land cover**, choose the raster. Add **Excluded areas**, such as nature reserves, if you have them. **Without them, the result is too high.**
4. Choose the technology, and the field that names a region. The other settings are under **More settings**.
5. Give the layer a title and a team, and choose **Create layer**.

![The tool as a step of a recipe, marked Experimental: the land cover, flood zones as the excluded areas, solar as the technology, and the field name. What you get lists the new fields.](../../../../assets/screens/screen-recipe-tool.webp)

The new layer has your regions with more fields, such as the land that is left in km² and the megawatts that fit on it.

Three things to know about this tool:

- **The result is an upper limit, not a forecast.** Wind speed, sun, slope, the power grid, roads, owners, noise rules and what people there want are not in it.
- **Never add the results for wind and solar.** Both can count the same land.
- **The settings are made for one land cover map and for Europe.** The class numbers are those of the Copernicus Global Land Cover map. For another map, fill in the allowed classes and the settlement classes. Outside Europe, write `auto` as the coordinate system.

The raster must be of the kind **Data**. If Karta took it for a picture, choose **Reprocess** on its page, and then **Data**. The [tool's own page](https://github.com/mikoding9/karta-energy/blob/main/available-land/README.md) says how it counts, and where its numbers come from.

On the new layer's page, **Made from** has a line for the tool. Open it to see its version, what it was given, and what it reported.

## What a tool can reach

| It gets | It doesn't get |
|---|---|
| The layers that a recipe gives it, as files, for the time of one run | Your database, the storage or the job queue |
| The settings that someone filled in | Passwords and keys of Karta |
| Space for files, until the run ends | The internet, or other ports of your machine |

The tool fetches the files from the worker, at a port that is open for that one run. Karta and the tool speak a published standard with each other, [OGC API - Processes](https://ogcapi.ogc.org/processes/).

The Compose file sees to this. The tool is alone with Karta's worker in a closed network. Its container can't change its own files, and has a limit on memory.

**Karta doesn't watch what a tool does inside.** So before you install one from somebody else, ask:

- **Who made it, and can you read its code?** A tool sees the whole of each layer that people give it.
- **Are its numbers right?** Karta checks that the result is a proper layer with the fields the tool promised. It can't know whether the calculation is right. That is why **Made from** says "Reported by the tool".
- **Is the image the one you looked at?** Name it by its digest. A tag, such as `latest`, can become another image without a word.
- **Is there enough disk space?** Docker sets no limit on what a tool writes while it works. A tool with a mistake can fill the disk of the machine.

Each tool has a network of its own with the worker, so tools can't reach each other.

## Several tools, or several workers

**Several tools:** each has its own Compose file and its own network. Two tools in one network could reach each other. For a tool that comes without a Compose file, [make one from Karta's template](/docs/guides/write-a-custom-tool/#5-install-it). Then name all tools in `.env`, because each file knows only its own:

```ini
KARTA_TOOLS=available-land=http://karta-energy:8080,measure-area=http://tool-measure-area:8080
```

Before the equals sign stands the name that the tool gives itself, and after it the address of its container.

**Several workers:** give each of them the same `KARTA_TOOLS`. A worker without it empties the list of tools, and recipes that need one stop. If a worker runs on another machine, start the tool there too.

By default a tool works on one run at a time. Another run waits two minutes for its turn, then it fails and says that the tool is busy. The tool's Compose file has a setting for more, and one for its memory: here `KARTA_ENERGY_RUNS` and `KARTA_ENERGY_MEMORY`.

## Upgrade or remove it

**Upgrade:** `KARTA_VERSION` doesn't choose the tool's image. When you upgrade Karta, put the new image and its digest in `.env` too. An old tool may not understand the new version. It then says **Can't be used**, and recipes with it fail until you update it. Layers that were made with the old version stay as they are until they are made again. If the new version needs other settings, their recipes stop, and **Made from** says what to do.

**From Karta 0.15 or older:** the tool came with Karta then, as `deploy/compose.tool-available-land.yaml`. Take that file out of `COMPOSE_FILE`, and the line `KARTA_TOOL_AVAILABLE_LAND_IMAGE` out of `.env`. Then follow the steps above. The tool keeps its name and its settings, so the recipes with it go on working.

**Remove:** take the tool's file out of `COMPOSE_FILE` and its lines out of `.env`. Then:

```sh
docker compose up -d --remove-orphans
```

Layers made with the tool keep their data. The next time one of them would be made again, its recipe stops and says that the tool is gone.
