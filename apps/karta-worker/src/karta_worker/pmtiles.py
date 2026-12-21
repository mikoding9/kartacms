"""The PMTiles v3 header: the first 127 bytes of every archive.

Only what the worker records about a build is read: the zoom range, the bounds
and the tile compression. Layout (all integers little-endian), from the
PMTiles v3 specification:

=======  ====  ======================================================
offset   size  field
=======  ====  ======================================================
0        7     magic ``PMTiles``
7        1     version (3)
8        88    eleven uint64: root directory offset and length, metadata
               offset and length, leaf directories offset and length,
               tile data offset and length, addressed tiles, tile
               entries, tile contents
96       1     clustered
97       1     internal compression
98       1     tile compression
99       1     tile type
100      1     min zoom
101      1     max zoom
102      16    min lon, min lat, max lon, max lat (int32, degrees * 1e7)
118      1     center zoom
119      8     center lon, center lat (int32, degrees * 1e7)
=======  ====  ======================================================
"""

from __future__ import annotations

import os
import struct
from dataclasses import dataclass

__all__ = ["COMPRESSION", "HEADER_SIZE", "TILE_TYPES", "PMTilesError", "PMTilesHeader", "read"]

HEADER_SIZE = 127
MAGIC = b"PMTiles"

COMPRESSION = {0: "unknown", 1: "none", 2: "gzip", 3: "brotli", 4: "zstd"}
TILE_TYPES = {0: "unknown", 1: "mvt", 2: "png", 3: "jpeg", 4: "webp", 5: "avif"}

_LAYOUT = struct.Struct("<7sB11QBBBBBB4iB2i")
if _LAYOUT.size != HEADER_SIZE:  # pragma: no cover
    raise RuntimeError("PMTiles header layout")


class PMTilesError(ValueError):
    """The bytes are not a PMTiles v3 header."""


@dataclass(frozen=True, slots=True)
class PMTilesHeader:
    min_zoom: int
    max_zoom: int
    bounds: tuple[float, float, float, float]
    """West, south, east, north in degrees."""
    tile_compression: str
    tile_type: str
    addressed_tiles: int
    tile_contents: int

    @classmethod
    def parse(cls, data: bytes) -> PMTilesHeader:
        if len(data) < HEADER_SIZE:
            raise PMTilesError("The file is shorter than a PMTiles header.")
        fields = _LAYOUT.unpack(data[:HEADER_SIZE])
        magic, version = fields[0], fields[1]
        if magic != MAGIC:
            raise PMTilesError("The file is not a PMTiles archive.")
        if version != 3:
            raise PMTilesError(f"PMTiles version {version} is not supported (only 3).")
        counts = fields[2:13]
        _clustered, _internal, tile_compression, tile_type, min_zoom, max_zoom = fields[13:19]
        west, south, east, north = (v / 1e7 for v in fields[19:23])
        if min_zoom > max_zoom:
            raise PMTilesError("The PMTiles header has a minimum zoom above its maximum zoom.")
        return cls(
            min_zoom=min_zoom,
            max_zoom=max_zoom,
            bounds=(west, south, east, north),
            tile_compression=COMPRESSION.get(tile_compression, "unknown"),
            tile_type=TILE_TYPES.get(tile_type, "unknown"),
            addressed_tiles=counts[8],
            tile_contents=counts[10],
        )


def read(path: str | os.PathLike[str]) -> PMTilesHeader:
    """The header of the archive at ``path``."""
    with open(path, "rb") as f:
        return PMTilesHeader.parse(f.read(HEADER_SIZE))
