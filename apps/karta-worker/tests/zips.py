"""Zips for the tests, honest and hostile, written byte by byte."""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass
from typing import Any

STORED, DEFLATED = 0, 8


@dataclass
class Member:
    name: bytes | str
    data: bytes = b""
    packing: int = STORED
    flags: int = 0
    extra: bytes = b""
    # What the directory says; None is the truth.
    size: int | None = None
    packed: int | None = None
    crc: int | None = None
    offset: int | None = None
    # The bytes in the zip; None is `data`, packed.
    raw: bytes | None = None


def deflate(data: bytes) -> bytes:
    packer = zlib.compressobj(9, zlib.DEFLATED, -zlib.MAX_WBITS)
    return packer.compress(data) + packer.flush()


def make_zip(
    *members: Member,
    count: int | None = None,
    comment: bytes = b"",
    before: bytes = b"",
    zip64: bool = False,
    end: dict[str, int] | None = None,
) -> bytes:
    """A zip of these members; ``end`` replaces what its last record says."""
    out = bytearray()
    directory = bytearray()
    for m in members:
        name = m.name.encode() if isinstance(m.name, str) else m.name
        packed = deflate(m.data) if m.packing == DEFLATED else m.data
        raw = packed if m.raw is None else m.raw
        crc = zlib.crc32(m.data) if m.crc is None else m.crc
        size = len(m.data) if m.size is None else m.size
        packed_size = len(raw) if m.packed is None else m.packed
        offset = len(out) if m.offset is None else m.offset
        extra = m.extra
        said = [size, packed_size, offset]
        if zip64:
            extra += struct.pack("<2H3Q", 1, 24, *said)
            said = [0xFFFFFFFF] * 3
        if m.offset is None:
            out += struct.pack(
                "<4s5H3L2H",
                *(b"PK\x03\x04", 20, m.flags, m.packing, 0, 0),
                *(crc, min(packed_size, 0xFFFFFFFF), min(size, 0xFFFFFFFF), len(name), 0),
            )
            out += name + raw
        directory += struct.pack(
            "<4s6H3L5H2L",
            *(b"PK\x01\x02", 20, 20, m.flags, m.packing, 0, 0),
            *(crc, said[1], said[0], len(name), len(extra), 0, 0, 0, 0, said[2]),
        )
        directory += name + extra
    start = len(out)
    n = len(members) if count is None else count
    values: dict[str, Any] = {"disk": 0, "length": len(directory), "offset": start, **(end or {})}
    out += directory
    if zip64:
        at = len(out)
        out += struct.pack(
            "<4sQ2H2L4Q",
            *(b"PK\x06\x06", 44, 45, 45, 0, 0, n, n, values["length"], values["offset"]),
        )
        out += struct.pack("<4sLQL", b"PK\x06\x07", 0, at, 1)
        values, n = {"disk": 0, "length": 0xFFFFFFFF, "offset": 0xFFFFFFFF}, 0xFFFF
    out += struct.pack(
        "<4s4H2LH",
        *(b"PK\x05\x06", values["disk"], values["disk"], n & 0xFFFF, n & 0xFFFF),
        *(values["length"], values["offset"], len(comment)),
    )
    return before + bytes(out) + comment


def backwards(data: bytes) -> bytes:
    """The same zip, its directory from the last entry to the first."""
    length, start = struct.unpack("<2L", data[-10:-2])
    entries = data[start : start + length].split(b"PK\x01\x02")[1:]
    return data[:start] + b"".join(b"PK\x01\x02" + e for e in reversed(entries)) + data[-22:]


def file_zip(files: dict[str, bytes], packing: int = STORED) -> bytes:
    return make_zip(*(Member(name, data, packing) for name, data in files.items()))
