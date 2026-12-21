"""Small rasters for the smoke test's raster checks (M12), with the standard library only.

Usage: python3 -I make-rasters.py <output dir>

Writes, all over a 0.1-degree square near the smoke test's vector data
(EPSG:4326, longitude 106.70..106.80, latitude -6.30..-6.20):

- rgb.tif        64 x 64 RGB Byte GeoTIFF (imagery): a colour gradient.
- landcover.tif  64 x 64 paletted Byte GeoTIFF (imagery, palette expanded):
                 classes 1 (red), 2 (green) and 3 (blue) in vertical thirds.
- elevation.zip  elevation.asc (ASCII Grid, 40 x 40, Float) with elevation.prj:
                 1000 in the west half, 2000 in the east half, and a 10 x 10
                 nodata (-9999) block in the north-west corner.
"""

import os
import struct
import sys
import zipfile

WEST, SOUTH, EAST, NORTH = 106.70, -6.30, 106.80, -6.20
WGS84_WKT = (
    'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],'
    'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]'
)

# TIFF field types
SHORT, LONG, DOUBLE = 3, 4, 12
TYPE_SIZE = {SHORT: 2, LONG: 4, DOUBLE: 8}
TYPE_CHAR = {SHORT: "H", LONG: "I", DOUBLE: "d"}


def geotiff(path: str, width: int, height: int, samples: int, pixels: bytes, colormap=None) -> None:
    """A baseline little-endian GeoTIFF, one uncompressed strip, georeferenced in EPSG:4326."""
    tags: list[tuple[int, int, list]] = [
        (256, LONG, [width]),
        (257, LONG, [height]),
        (258, SHORT, [8] * samples),
        (259, SHORT, [1]),  # no compression
        (262, SHORT, [3 if colormap else 2 if samples == 3 else 1]),
        (273, LONG, [0]),  # strip offset, set below
        (277, SHORT, [samples]),
        (278, LONG, [height]),
        (279, LONG, [len(pixels)]),
        (284, SHORT, [1]),
    ]
    if colormap:
        tags.append((320, SHORT, colormap))
    tags += [
        (33550, DOUBLE, [(EAST - WEST) / width, (NORTH - SOUTH) / height, 0.0]),
        (33922, DOUBLE, [0.0, 0.0, 0.0, WEST, NORTH, 0.0]),
        # GeoKeyDirectory: version 1.1.0, 3 keys: geographic model, pixel is
        # area, EPSG:4326.
        (34735, SHORT, [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326]),
    ]
    tags.sort()

    header = 8
    ifd_size = 2 + 12 * len(tags) + 4
    extra_at = header + ifd_size
    extra = b""
    entries = []
    for tag, kind, values in tags:
        raw = struct.pack("<" + TYPE_CHAR[kind] * len(values), *values)
        entries.append([tag, kind, values, raw])
        if len(raw) > 4:
            extra += raw + (b"\0" if len(raw) % 2 else b"")
    pixels_at = extra_at + len(extra)

    out = bytearray(b"II" + struct.pack("<HI", 42, header))
    out += struct.pack("<H", len(tags))
    offset = extra_at
    for tag, kind, values, raw in entries:
        if tag == 273:
            raw = struct.pack("<I", pixels_at)
        if len(raw) > 4:
            out += struct.pack("<HHII", tag, kind, len(values), offset)
            offset += len(raw) + (len(raw) % 2)
        else:
            out += struct.pack("<HHI", tag, kind, len(values)) + raw.ljust(4, b"\0")
    out += struct.pack("<I", 0)
    out += extra + pixels
    with open(path, "wb") as f:
        f.write(out)


def main() -> None:
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)

    size = 64
    rgb = bytearray()
    for row in range(size):
        for col in range(size):
            rgb += bytes((col * 4, row * 4, 128))
    geotiff(os.path.join(out, "rgb.tif"), size, size, 3, bytes(rgb))

    classes = bytes(1 + min(col * 3 // size, 2) for _ in range(size) for col in range(size))
    red, green, blue = [0] * 256, [0] * 256, [0] * 256
    for index, (r, g, b) in {1: (220, 40, 40), 2: (40, 160, 60), 3: (40, 80, 220)}.items():
        red[index], green[index], blue[index] = r * 257, g * 257, b * 257
    geotiff(os.path.join(out, "landcover.tif"), size, size, 1, classes, red + green + blue)

    cells = 40
    lines = [
        f"ncols {cells}",
        f"nrows {cells}",
        f"xllcorner {WEST}",
        f"yllcorner {SOUTH}",
        f"cellsize {(EAST - WEST) / cells}",
        "NODATA_value -9999",
    ]
    for row in range(cells):
        values = []
        for col in range(cells):
            if row < 10 and col < 10:
                values.append("-9999")
            else:
                values.append("1000" if col < cells // 2 else "2000")
        lines.append(" ".join(values))
    with zipfile.ZipFile(os.path.join(out, "elevation.zip"), "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("elevation.asc", "\n".join(lines) + "\n")
        z.writestr("elevation.prj", WGS84_WKT)


if __name__ == "__main__":
    main()
