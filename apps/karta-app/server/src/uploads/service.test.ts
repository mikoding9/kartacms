import { describe, expect, it } from "vitest";
import { ApiError } from "../errors.js";
import {
  cleanFilename,
  extensionOf,
  MULTIPART_THRESHOLD,
  PART_SIZE,
  partSizeFor,
  planUpload,
  RASTER_EXTENSIONS,
  UPLOAD_EXTENSIONS,
  type UploadSettings,
  uploadKind,
  VECTOR_EXTENSIONS,
} from "./service.js";

const MiB = 1024 * 1024;
const settings: UploadSettings = {
  maxBytes: 2 * 1024 * MiB,
  multipartThreshold: MULTIPART_THRESHOLD,
  partSize: PART_SIZE,
  extensions: [...UPLOAD_EXTENSIONS],
  vectorExtensions: [...VECTOR_EXTENSIONS],
  rasterExtensions: [...RASTER_EXTENSIONS],
};

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (e) {
    if (e instanceof ApiError) return `${e.status} ${e.code}`;
    throw e;
  }
  return undefined;
}

describe("cleanFilename", () => {
  it("keeps safe names as they are", () => {
    expect(cleanFilename("rivers.gpkg")).toBe("rivers.gpkg");
    expect(cleanFilename("Roads_2024-v2.geojson")).toBe("Roads_2024-v2.geojson");
  });

  it("collapses runs of other characters to one underscore", () => {
    expect(cleanFilename("my  rivers (final)!.gpkg")).toBe("my_rivers_final_.gpkg");
    expect(cleanFilename("a/b\\c.zip")).toBe("c.zip");
    expect(cleanFilename("Jalan Raya — Bandung.fgb")).toBe("Jalan_Raya_Bandung.fgb");
  });

  it("drops accents and never starts with a dot", () => {
    expect(cleanFilename("Café Zürich.json")).toBe("Cafe_Zurich.json");
    expect(cleanFilename("...hidden.gpkg")).toBe("hidden.gpkg");
    expect(cleanFilename(".gpkg")).toBe("upload.gpkg");
    expect(cleanFilename("../../etc/passwd.zip")).toBe("passwd.zip");
    expect(cleanFilename("..")).toBe("upload");
  });

  it("is at most 100 characters and keeps the extension", () => {
    const name = cleanFilename(`${"x".repeat(300)}.geojson`);
    expect(name).toHaveLength(100);
    expect(name.endsWith(".geojson")).toBe(true);
  });

  it("only ever yields one safe path segment", () => {
    for (const raw of ["a b", "ü", "/", "\u0000.zip", "名前.gpkg", "a..b.zip", "-.zip"]) {
      const name = cleanFilename(raw);
      expect(name).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/);
    }
  });
});

describe("extensionOf", () => {
  it("is the lower-case extension with its dot", () => {
    expect(extensionOf("A.GPKG")).toBe(".gpkg");
    expect(extensionOf("a.tar.zip")).toBe(".zip");
    expect(extensionOf("noext")).toBe("");
  });
});

describe("uploadKind (D-106)", () => {
  it("is raster by extension, and for a zip only when asked", () => {
    for (const name of ["a.tif", "b.TIFF", "c.jp2", "d.img", "e.asc"]) {
      expect(uploadKind(name)).toBe("raster");
      expect(uploadKind(name, "raster")).toBe("raster");
    }
    expect(uploadKind("f.zip")).toBe("vector");
    expect(uploadKind("f.zip", "vector")).toBe("vector");
    expect(uploadKind("f.zip", "raster")).toBe("raster");
    expect(uploadKind("g.gpkg")).toBe("vector");
    for (const name of ["p.csv", "p.kml", "p.kmz"]) expect(uploadKind(name)).toBe("vector");
  });

  it("refuses a kind that does not fit the file", () => {
    expect(codeOf(() => uploadKind("a.tif", "vector"))).toBe("400 invalid_kind");
    expect(codeOf(() => uploadKind("g.gpkg", "raster"))).toBe("400 invalid_kind");
    expect(codeOf(() => uploadKind("p.csv", "raster"))).toBe("400 invalid_kind");
  });

  it("accepts raster files for upload", () => {
    const plan = planUpload({ filename: "dem.tif", size: 10, contentType: "image/tiff" }, settings);
    expect(plan.storageName).toBe("dem.tif");
    expect(settings.extensions).toEqual([...VECTOR_EXTENSIONS, ...RASTER_EXTENSIONS]);
  });
});

describe("planUpload (D-060)", () => {
  it("says how large a file is and may be, and what to do", () => {
    const refused = (filename: string, size: number) => {
      try {
        planUpload({ filename, size, contentType: "" }, { ...settings, maxBytes: 2048 * MiB });
      } catch (e) {
        return (e as Error).message;
      }
      return undefined;
    };
    expect(refused("a.geojson", 2458 * MiB)).toBe(
      "A file can be at most 2 GB, and this one is 2.4 GB. Split it, or save it as GeoPackage, which is often smaller.",
    );
    expect(refused("a.tif", 2048 * MiB + 1)).toBe(
      "A file can be at most 2 GB, and this one is a little more. Split it into smaller files.",
    );
  });

  it("signs one PUT up to 64 MiB, and multipart above", () => {
    const small = planUpload({ filename: "a.gpkg", size: 64 * MiB, contentType: "" }, settings);
    expect(small).toMatchObject({ method: "single", contentType: "application/octet-stream" });
    const big = planUpload(
      { filename: "a.gpkg", size: 64 * MiB + 1, contentType: "application/geopackage+sqlite3" },
      settings,
    );
    expect(big).toMatchObject({
      method: "multipart",
      partSize: 16 * MiB,
      partCount: 5,
      contentType: "application/geopackage+sqlite3",
    });
  });

  it("refuses empty, too large and unsupported files", () => {
    expect(
      codeOf(() => planUpload({ filename: "a.gpkg", size: 0, contentType: "" }, settings)),
    ).toBe("400 empty_file");
    expect(
      codeOf(() =>
        planUpload({ filename: "a.gpkg", size: settings.maxBytes + 1, contentType: "" }, settings),
      ),
    ).toBe("413 file_too_large");
    expect(
      codeOf(() =>
        planUpload({ filename: "a.gpkg", size: settings.maxBytes, contentType: "" }, settings),
      ),
    ).toBeUndefined();
    for (const filename of ["a.xlsx", "a.vrt", "gpkg", "a.shp", "a.kml.txt"]) {
      expect(codeOf(() => planUpload({ filename, size: 10, contentType: "" }, settings))).toBe(
        "415 unsupported_format",
      );
    }
    for (const filename of [
      "a.GPKG",
      "a.geojson",
      "a.json",
      "a.fgb",
      "a.zip",
      "a.csv",
      "a.KML",
      "a.kmz",
    ]) {
      expect(
        codeOf(() => planUpload({ filename, size: 10, contentType: "" }, settings)),
      ).toBeUndefined();
    }
  });

  it("grows the part size so a file never needs more than 10,000 parts", () => {
    expect(partSizeFor(2 * 1024 * MiB, PART_SIZE)).toBe(PART_SIZE);
    const huge = 500 * 1024 * MiB;
    const size = partSizeFor(huge, PART_SIZE);
    expect(Math.ceil(huge / size)).toBeLessThanOrEqual(10_000);
    expect(size % MiB).toBe(0);
  });
});
