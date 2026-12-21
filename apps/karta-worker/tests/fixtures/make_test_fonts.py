"""Write the tiny TrueType fonts the glyph tests use (stdlib only).

    python3 -I apps/karta-worker/tests/fixtures/make_test_fonts.py

- ``karta-test.ttf``: family "Karta Test", style "Regular", glyphs for "A" and "B".
- ``noto-clash.ttf``: the same outlines named "Noto Sans" / "Regular", so its
  font-stack name clashes with a bundled font.
- ``corrupt.ttf``: a TrueType header followed by garbage.

The outlines are plain rectangles: enough for FreeType to render, a few hundred
bytes per file, and no third-party font data in the repository.
"""

from __future__ import annotations

import struct
from pathlib import Path

HERE = Path(__file__).parent
UNITS = 1000


def _checksum(data: bytes) -> int:
    data += b"\0" * (-len(data) % 4)
    return sum(struct.unpack(f">{len(data) // 4}I", data)) & 0xFFFFFFFF


def _rect_glyph(x0: int, y0: int, x1: int, y1: int) -> bytes:
    # One contour, four on-curve points, absolute coordinates as 16-bit deltas.
    points = [(x0, y0), (x0, y1), (x1, y1), (x1, y0)]
    header = struct.pack(">hhhhh", 1, x0, y0, x1, y1)
    body = struct.pack(">H", 3) + struct.pack(">H", 0)  # endPts, no instructions
    body += bytes([0x01] * 4)  # on-curve, 16-bit x and y deltas
    xs, ys, px, py = b"", b"", 0, 0
    for x, y in points:
        xs += struct.pack(">h", x - px)
        ys += struct.pack(">h", y - py)
        px, py = x, y
    glyph = header + body + xs + ys
    return glyph + b"\0" * (-len(glyph) % 4)


def _name_table(family: str, style: str) -> bytes:
    full = f"{family} {style}"
    ps = full.replace(" ", "")
    names = [(1, family), (2, style), (4, full), (6, ps)]
    records, strings = b"", b""
    for name_id, text in names:
        raw = text.encode("utf-16-be")
        # Windows, Unicode BMP, en-US.
        records += struct.pack(">HHHHHH", 3, 1, 0x409, name_id, len(raw), len(strings))
        strings += raw
    offset = 6 + 12 * len(names)
    return struct.pack(">HHH", 0, len(names), offset) + records + strings


def _cmap(mapping: dict[int, int]) -> bytes:
    # Format 4, one segment per code point, plus the final 0xFFFF segment.
    codes = sorted(mapping)
    ends = [*codes, 0xFFFF]
    starts = [*codes, 0xFFFF]
    deltas = [(mapping[c] - c) & 0xFFFF for c in codes] + [1]
    seg = len(ends)
    search = 2 ** (seg.bit_length() - 1) * 2
    sub = struct.pack(
        ">HHHHHHH",
        4,
        0,  # length, patched below
        0,
        seg * 2,
        search,
        (search // 2).bit_length() - 1,
        seg * 2 - search,
    )
    sub += struct.pack(f">{seg}H", *ends) + b"\0\0"
    sub += struct.pack(f">{seg}H", *starts)
    sub += struct.pack(f">{seg}H", *deltas)
    sub += struct.pack(f">{seg}H", *([0] * seg))
    sub = sub[:2] + struct.pack(">H", len(sub)) + sub[4:]
    return struct.pack(">HHHHI", 0, 1, 3, 1, 12) + sub


def make_font(family: str, style: str) -> bytes:
    glyphs = [b"", _rect_glyph(50, 0, 550, 700), _rect_glyph(80, 0, 520, 650)]  # .notdef, A, B
    advance = 600
    loca, offset = [], 0
    for g in glyphs:
        loca.append(offset)
        offset += len(g)
    loca.append(offset)
    tables = {
        "cmap": _cmap({ord("A"): 1, ord("B"): 2}),
        "glyf": b"".join(glyphs),
        "head": struct.pack(
            ">IIIIHHqqhhhhHHhhh",
            0x00010000,
            0x00010000,
            0,  # checksum adjustment, patched below
            0x5F0F3CF5,
            0,
            UNITS,
            0,
            0,
            0,
            0,
            600,
            700,
            0,
            8,
            2,
            1,  # long loca offsets
            0,
        ),
        "hhea": struct.pack(
            ">IhhhHhhhhhhhhhhhH",
            0x00010000,
            800,
            -200,
            0,
            advance,
            0,
            0,
            550,
            1,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            len(glyphs),
        ),
        "hmtx": b"".join(struct.pack(">Hh", advance, 0) for _ in glyphs),
        "loca": struct.pack(f">{len(loca)}I", *loca),
        "maxp": struct.pack(
            ">IHHHHHHHHHHHHHH", 0x00010000, len(glyphs), 4, 1, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0
        ),
        "name": _name_table(family, style),
        "post": struct.pack(">IIhhIIIII", 0x00030000, 0, -100, 50, 0, 0, 0, 0, 0),
    }
    tags = sorted(tables)
    count = len(tags)
    search = 2 ** (count.bit_length() - 1) * 16
    out = struct.pack(
        ">IHHHH", 0x00010000, count, search, (search // 16).bit_length() - 1, count * 16 - search
    )
    offset = 12 + 16 * count
    directory, body = b"", b""
    for tag in tags:
        data = tables[tag]
        directory += struct.pack(">4sIII", tag.encode(), _checksum(data), offset, len(data))
        padded = data + b"\0" * (-len(data) % 4)
        body += padded
        offset += len(padded)
    font = bytearray(out + directory + body)
    head_offset = struct.unpack(">I", directory[16 * tags.index("head") + 8 :][:4])[0]
    adjustment = (0xB1B0AFBA - _checksum(bytes(font))) & 0xFFFFFFFF
    font[head_offset + 8 : head_offset + 12] = struct.pack(">I", adjustment)
    return bytes(font)


def main() -> None:
    (HERE / "karta-test.ttf").write_bytes(make_font("Karta Test", "Regular"))
    (HERE / "noto-clash.ttf").write_bytes(make_font("Noto Sans", "Regular"))
    (HERE / "corrupt.ttf").write_bytes(b"\x00\x01\x00\x00" + b"not really a font " * 8)


if __name__ == "__main__":
    main()
