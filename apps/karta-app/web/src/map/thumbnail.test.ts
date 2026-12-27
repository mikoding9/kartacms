import { afterEach, describe, expect, it, vi } from "vitest";
import { stubFetch } from "../test/utils.tsx";
import {
  type CapturableMap,
  captureErrorMessage,
  captureMap,
  coverCrop,
  drawThumbnail,
  encodeThumbnail,
  MAX_THUMBNAIL_BYTES,
  thumbnailFromFile,
  uploadMapThumbnail,
  uploadThumbnail,
} from "./thumbnail.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A canvas whose toBlob answers what `encoders` says per type (a browser without WebP answers PNG). */
function fakeCanvas(
  width: number,
  height: number,
  encoders: Record<string, number | "png" | "throw"> = { "image/webp": 1000 },
) {
  const drawImage = vi.fn();
  const canvas = {
    width,
    height,
    getContext: vi.fn(() => ({ drawImage, imageSmoothingEnabled: false })),
    toBlob: vi.fn((callback: BlobCallback, type: string) => {
      const encoder = encoders[type] ?? "png";
      if (encoder === "throw") throw new DOMException("Tainted", "SecurityError");
      const blobType = encoder === "png" ? "image/png" : type;
      const size =
        encoder === "png" ? ((encoders["image/png"] as number | undefined) ?? 2000) : encoder;
      callback(new Blob([new Uint8Array(size)], { type: blobType }));
    }),
  };
  return { canvas: canvas as unknown as HTMLCanvasElement, drawImage, toBlob: canvas.toBlob };
}

describe("coverCrop", () => {
  it("crops a wide picture to 16:10 around the centre and scales it down", () => {
    expect(coverCrop(2000, 1000)).toEqual({
      sx: 200,
      sy: 0,
      sw: 1600,
      sh: 1000,
      width: 640,
      height: 400,
    });
  });

  it("crops a tall picture top and bottom", () => {
    expect(coverCrop(800, 1000)).toEqual({
      sx: 0,
      sy: 250,
      sw: 800,
      sh: 500,
      width: 640,
      height: 400,
    });
  });

  it("never scales up a small picture", () => {
    expect(coverCrop(320, 200)).toEqual({
      sx: 0,
      sy: 0,
      sw: 320,
      sh: 200,
      width: 320,
      height: 200,
    });
  });

  it("refuses an empty picture", () => {
    expect(coverCrop(0, 400)).toBeNull();
  });
});

describe("drawThumbnail", () => {
  it("draws the cropped source onto a canvas of the thumbnail's size", () => {
    const source = fakeCanvas(1920, 1080);
    const target = fakeCanvas(0, 0);
    const create = vi.fn(() => target.canvas);
    expect(drawThumbnail(source.canvas, create)).toBe(target.canvas);
    expect(create).toHaveBeenCalledWith(640, 400);
    expect(target.drawImage).toHaveBeenCalledWith(source.canvas, 96, 0, 1728, 1080, 0, 0, 640, 400);
  });
});

describe("drawThumbnail with a colour behind the map (D-230)", () => {
  it("paints the colour before the map, which is see-through where it draws nothing", () => {
    const order: string[] = [];
    const context = {
      fillStyle: "",
      fillRect: vi.fn(() => order.push(`fill ${context.fillStyle}`)),
      drawImage: vi.fn(() => order.push("draw")),
    };
    const target = { width: 0, height: 0, getContext: () => context };
    const source = fakeCanvas(640, 400);
    drawThumbnail(source.canvas, () => target as unknown as HTMLCanvasElement, "#000000");
    expect(order).toEqual(["fill #000000", "draw"]);
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 640, 400);
  });
});

describe("encodeThumbnail", () => {
  it("uses WebP where the browser encodes it", async () => {
    const { canvas } = fakeCanvas(640, 400, { "image/webp": 1000 });
    expect((await encodeThumbnail(canvas)).type).toBe("image/webp");
  });

  it("falls back to PNG when the browser answers PNG for WebP", async () => {
    const { canvas, toBlob } = fakeCanvas(640, 400, { "image/webp": "png", "image/png": 3000 });
    const blob = await encodeThumbnail(canvas);
    expect(blob.type).toBe("image/png");
    expect(toBlob.mock.calls.map((call) => call[1])).toEqual(["image/webp", "image/png"]);
  });

  it("falls back to JPEG when PNG is too large", async () => {
    const { canvas } = fakeCanvas(640, 400, {
      "image/webp": "png",
      "image/png": MAX_THUMBNAIL_BYTES + 1,
      "image/jpeg": 5000,
    });
    expect((await encodeThumbnail(canvas)).type).toBe("image/jpeg");
  });

  it("rejects a tainted canvas", async () => {
    const { canvas } = fakeCanvas(640, 400, { "image/webp": "throw" });
    const error = await encodeThumbnail(canvas).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DOMException);
    expect(captureErrorMessage(error)).toMatch(/basemap does not allow/);
  });
});

/** A map that draws a frame (fires `render`) when asked to repaint, unless `draws` is false. */
function fakeMap(source: HTMLCanvasElement, draws = true) {
  let listener: (() => void) | null = null;
  const map: CapturableMap & { triggerRepaint: ReturnType<typeof vi.fn> } = {
    getCanvas: () => source,
    once: (_type, callback) => {
      listener = callback;
    },
    triggerRepaint: vi.fn(() => {
      if (draws) queueMicrotask(() => listener?.());
    }),
  };
  return map;
}

describe("captureMap", () => {
  it("copies the canvas inside the next render and encodes it", async () => {
    const source = fakeCanvas(1280, 800);
    const target = fakeCanvas(0, 0);
    const map = fakeMap(source.canvas);
    const blob = await captureMap(map, { create: () => target.canvas });
    expect(map.triggerRepaint).toHaveBeenCalledTimes(1);
    expect(target.drawImage).toHaveBeenCalledWith(source.canvas, 0, 0, 1280, 800, 0, 0, 640, 400);
    expect(blob.type).toBe("image/webp");
  });

  it("gives up when the map draws no frame", async () => {
    vi.useFakeTimers();
    const map = fakeMap(fakeCanvas(640, 400).canvas, false);
    const result = captureMap(map, { timeoutMs: 500 });
    vi.advanceTimersByTime(500);
    await expect(result).rejects.toThrow("The map did not draw in time.");
  });
});

describe("uploadThumbnail", () => {
  it("PUTs the image bytes with their type and answers the URL", async () => {
    const { fetchMock } = stubFetch({
      "PUT /api/maps/m1/thumbnail": { body: { thumbnailUrl: "/pub/thumbnails/abc" } },
    });
    const image = new Blob(["x"], { type: "image/webp" });
    expect(await uploadThumbnail({ kind: "map", id: "m1" }, image)).toBe("/pub/thumbnails/abc");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("PUT");
    expect(init.body).toBe(image);
    expect((init.headers as Record<string, string>)["content-type"]).toBe("image/webp");
  });
});

describe("a map's picture, chosen or the editor's own (D-230)", () => {
  it("says which it sends, and what the server made of it", async () => {
    const { calls } = stubFetch({
      "PUT /api/maps/m1/thumbnail": (request) => ({
        body: request.url.endsWith("automatic=true")
          ? { thumbnailUrl: "/pub/thumbnails/theirs", chosen: true }
          : request.url.includes("replace=true")
            ? { thumbnailUrl: "/pub/thumbnails/taken", chosen: false }
            : { thumbnailUrl: "/pub/thumbnails/mine", chosen: true },
      }),
    });
    const image = new Blob(["x"], { type: "image/png" });
    expect(await uploadMapThumbnail("m1", image, "chosen")).toEqual({
      thumbnailUrl: "/pub/thumbnails/mine",
      chosen: true,
    });
    // The editor's own was not stored: someone chose one.
    expect(await uploadMapThumbnail("m1", image, "automatic")).toEqual({
      thumbnailUrl: "/pub/thumbnails/theirs",
      chosen: true,
    });
    // In place of the chosen one, for "Back to the automatic picture".
    expect(await uploadMapThumbnail("m1", image, "replace")).toEqual({
      thumbnailUrl: "/pub/thumbnails/taken",
      chosen: false,
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "PUT /api/maps/m1/thumbnail",
      "PUT /api/maps/m1/thumbnail?automatic=true",
      "PUT /api/maps/m1/thumbnail?automatic=true&replace=true",
    ]);
  });

  it("refuses a file the server would not take, and a picture too small to show well", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const size = { width: 120, height: 60 };
    vi.stubGlobal(
      "Image",
      class {
        src = "";
        naturalWidth = size.width;
        naturalHeight = size.height;
        decode = async () => {};
      },
    );
    const svg = new Blob(["<svg/>"], { type: "image/svg+xml" });
    await expect(thumbnailFromFile(svg)).rejects.toThrow("Use PNG, JPEG or WebP.");
    const small = new Blob(["x"], { type: "image/png" });
    await expect(thumbnailFromFile(small)).rejects.toThrow(
      "This picture is too small. Use one of at least 320 by 200 pixels.",
    );
    // Wide enough, and not high enough.
    Object.assign(size, { width: 1000, height: 199 });
    await expect(thumbnailFromFile(small)).rejects.toThrow("too small");
    vi.restoreAllMocks();
  });
});
