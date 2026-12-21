"""Encode a data raster's band as 24-bit RGB (contract, D-103), block by block.

Run by ``raster_build`` as a separate process under the image's own Python,
which has the GDAL bindings and numpy (the worker's virtual environment has
neither): ``/usr/bin/python3 -I dem_encode.py <cog> <out.tif>``. It imports
nothing from kartaCMS.

Two passes over band 1 of the COG, never the whole raster in memory:

1. the exact minimum and maximum of the valid pixels (the mask band is 0 for
   nodata, alpha 0 and padding; NaN and infinities are nodata too);
2. ``code = round((value - offset) / scale)``, clamped to 1..2^24 - 1, code 0
   for nodata, written as three Byte bands.

GDAL-style progress (``0...10...``) goes to stdout, and last a JSON line with
``min``, ``max``, ``scale`` and ``offset``. Errors go to stderr, exit code 2
for "no values".
"""

import json
import sys

import numpy as np
from osgeo import gdal

MAX_CODE = 2**24 - 1
WINDOW = 2048


def windows(xsize: int, ysize: int):
    for y in range(0, ysize, WINDOW):
        for x in range(0, xsize, WINDOW):
            yield x, y, min(WINDOW, xsize - x), min(WINDOW, ysize - y)


class Progress:
    def __init__(self, total: int) -> None:
        self.total, self.done, self.tick = max(total, 1), 0, -1

    def step(self) -> None:
        self.done += 1
        tick = self.done * 10 // self.total
        while self.tick < tick:
            self.tick += 1
            print(f"{self.tick * 10}...", end="", flush=True)


def read(band, mask, x: int, y: int, w: int, h: int):
    values = band.ReadAsArray(x, y, w, h).astype(np.float64)
    valid = mask.ReadAsArray(x, y, w, h) > 0
    valid &= np.isfinite(values)
    return values, valid


def main(source: str, out: str) -> int:
    gdal.UseExceptions()
    src = gdal.Open(source)
    band = src.GetRasterBand(1)
    mask = band.GetMaskBand()
    xsize, ysize = src.RasterXSize, src.RasterYSize
    blocks = list(windows(xsize, ysize))
    progress = Progress(2 * len(blocks))

    lo, hi = np.inf, -np.inf
    for win in blocks:
        values, valid = read(band, mask, *win)
        if valid.any():
            v = values[valid]
            lo, hi = min(lo, float(v.min())), max(hi, float(v.max()))
        progress.step()
    if not np.isfinite(lo):
        print("The raster has no values: every pixel is nodata.", file=sys.stderr)
        return 2
    # A gap between nodata (code 0) and the minimum, so float32 colour relief
    # on the GPU tells them apart (contract; raster.dem_encoding is the same).
    gap = max((hi - lo if hi > lo else 1.0) * 1e-3, abs(lo) * 1e-5, 1e-6)
    offset = lo - gap
    scale = (hi - offset) / MAX_CODE

    dst = gdal.GetDriverByName("GTiff").Create(
        out,
        xsize,
        ysize,
        3,
        gdal.GDT_Byte,
        ["TILED=YES", "BLOCKXSIZE=256", "BLOCKYSIZE=256", "COMPRESS=DEFLATE", "BIGTIFF=IF_SAFER"],
    )
    dst.SetGeoTransform(src.GetGeoTransform())
    dst.SetProjection(src.GetProjection())
    for x, y, w, h in blocks:
        values, valid = read(band, mask, x, y, w, h)
        code = np.zeros(values.shape, dtype=np.uint32)
        scaled = np.rint((values[valid] - offset) / scale)
        code[valid] = np.clip(scaled, 1, MAX_CODE).astype(np.uint32)
        for i, shift in enumerate((16, 8, 0), start=1):
            dst.GetRasterBand(i).WriteArray(((code >> shift) & 255).astype(np.uint8), x, y)
        progress.step()
    dst.FlushCache()
    dst = None
    print("\n" + json.dumps({"min": lo, "max": hi, "scale": scale, "offset": offset}), flush=True)
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print("usage: dem_encode.py <source> <out.tif>", file=sys.stderr)
        sys.exit(64)
    sys.exit(main(sys.argv[1], sys.argv[2]))
