---
title: Add a remote layer
description: "Use map tiles from another server, directly or through Karta's proxy."
---

Show tiles from another server on your maps. The data stays there. Only admins can add remote layers.

## What Karta can read

| Source | What you enter |
|---|---|
| Raster tiles (XYZ or TMS) | An address with `{z}`, `{x}` and `{y}`, or `{-y}` |
| WMS 1.1.1 and 1.3.0 | The address of the service. Karta lists its layers for you to choose |
| Vector tiles | An address with `{z}`, `{x}` and `{y}`, or a TileJSON address |
| PMTiles | The address of the file |

WMTS is not supported.

## Add it

1. Go to **Layers**, choose **Add layer**, then **Remote source**.
2. Choose the kind and enter the address.
3. Test the connection. Karta fills in what it finds, such as the zoom levels and the attribution.
4. Give it a title and add it.

Check that the owner of the server allows this use, and keep their attribution.

## With or without the proxy

**Without the proxy**, each visitor's browser loads the tiles from the other server. Karta decides who sees the layer in Karta, but anyone who knows the address can still read that server.

**With the proxy**, Karta fetches each tile and passes it on. Use it when:

- the server needs a key that visitors must not see;
- the server is on your own network;
- Karta's permissions must really protect the layer.

For a key, enter it as the layer's secret, and add a header or a query rule that uses `{secret}`. Karta stores the secret encrypted and never shows it again. The server needs `KARTA_SECRETS_KEY` for this.

The secret goes to the server of the layer's address. Some services keep their tiles on another server; Karta then asks before it sends the secret there. If you change the address to another server, enter the secret again.

:::caution
Never put a key in the address of a layer without the proxy. The address reaches every visitor's browser.
:::

## Servers on your own network

The proxy refuses private and internal addresses. The operator can allow a server by name with `KARTA_PROXY_ALLOW_PRIVATE`. See [Settings](/docs/operate/settings/#outbound-requests).

## Limits

- A remote layer has no data table, no export, no row rules and no modes.
- It is not part of the OGC API.
- Karta keeps no copy of the tiles. When the other server is down, the layer is empty.
