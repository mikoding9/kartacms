/**
 * Prepares what a test is not about, through the API. What a test is about, it does
 * in the browser.
 */

import type { APIRequestContext } from "@playwright/test";
import { APP_URL } from "./stack.ts";

export interface Named {
  id: string;
  slug: string;
  title: string;
}

let count = 0;
/** A name no other test uses, in this run or an earlier one on the same stack. */
export const unique = (what: string): string =>
  `${what} ${Date.now().toString(36)}${process.pid.toString(36)}${(count++).toString(36)}`;

export class Api {
  constructor(readonly request: APIRequestContext) {}

  // biome-ignore lint/suspicious/noExplicitAny: the tests read only a few fields of each answer
  async call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await this.request.fetch(path, {
      method,
      headers: { Origin: APP_URL },
      ...(body === undefined ? {} : { data: body }),
    });
    const text = await res.text();
    if (!res.ok()) throw new Error(`${method} ${path}: ${res.status()} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  /** Waits until a job has succeeded, and gives it. */
  async job(id: string): Promise<{ layerIds: string[] }> {
    const end = Date.now() + 60_000;
    while (Date.now() < end) {
      const { job } = await this.call("GET", `/api/jobs/${id}`);
      if (job.status === "succeeded") return job;
      if (job.status === "failed" || job.status === "cancelled")
        throw new Error(`Job ${job.type} ${job.status}: ${JSON.stringify(job.error)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`Job ${id} did not end within a minute`);
  }

  /** Uploads a GeoJSON file, as the panel does, and gives the layer made from it. */
  layer(data: object, title = unique("Layer")): Promise<Named> {
    return this.upload(Buffer.from(JSON.stringify(data)), "geojson", "application/geo+json", title);
  }

  /** The same with a GeoTIFF. */
  raster(tiff: Buffer, title = unique("Raster")): Promise<Named> {
    return this.upload(tiff, "tif", "image/tiff", title);
  }

  private async upload(
    body: Buffer,
    ending: string,
    contentType: string,
    title: string,
  ): Promise<Named> {
    const sent = await this.call("POST", "/api/uploads", {
      filename: `${title.toLowerCase().replaceAll(" ", "_")}.${ending}`,
      size: body.length,
      contentType,
    });
    const put = await this.request.put(sent.url, { data: body, headers: sent.headers });
    if (!put.ok()) throw new Error(`PUT to storage: ${put.status()}`);
    const { job } = await this.call("POST", `/api/uploads/${sent.upload.id}/complete`, {});
    const id = (await this.job(job.id)).layerIds[0];
    if (!id) throw new Error("The upload made no layer");
    return (await this.call("PATCH", `/api/layers/${id}`, { title })).layer;
  }

  /** Gives the layer one solid colour, which `expectColour` can find on a map. */
  async paint(layer: Named, colour: string): Promise<void> {
    const { styles } = await this.call("GET", `/api/layers/${layer.id}/styles`);
    await this.call("PATCH", `/api/layers/${layer.id}/styles/${styles[0].id}`, {
      spec: {
        layers: [
          { id: "fill", type: "fill", paint: { "fill-color": colour, "fill-antialias": false } },
        ],
      },
    });
  }

  async map(layers: Named[], title = unique("Map")): Promise<Named> {
    const layerIds = layers.map((layer) => layer.id);
    return (await this.call("POST", "/api/maps", { title, layerIds })).map;
  }

  async makePublic(map: Named): Promise<void> {
    await this.call("POST", `/api/maps/${map.id}/visibility`, { visibility: "public" });
  }
}
