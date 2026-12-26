"""Which encoding a text file has, and a copy of it as UTF-8 (CSV uploads).

GDAL's CSV driver takes the bytes as they are, and PostgreSQL takes only UTF-8. A CSV
that Excel saved on Windows is often Windows-1252, or UTF-16 with a byte order mark.

- A byte order mark decides: UTF-8, UTF-16 or UTF-32.
- Without one, bytes that are valid UTF-8 are UTF-8.
- Anything else is read as Windows-1252, as browsers do: a guess, since every sequence
  of bytes is valid in it. The person is told (``FALLBACK_NOTE`` in the panel).

Both functions take the file as chunks of any size and keep only one in memory.
"""

from __future__ import annotations

import codecs
from collections.abc import Callable, Iterable, Iterator
from typing import BinaryIO

__all__ = ["FALLBACK", "UTF8", "convert", "detect", "read_chunks"]

UTF8 = "utf-8"
FALLBACK = "windows-1252"
CHUNK_BYTES = 8 * 1024**2

# The longer marks first: UTF-32's little-endian one starts with UTF-16's.
_MARKS: tuple[tuple[bytes, str], ...] = (
    (codecs.BOM_UTF8, UTF8),
    (codecs.BOM_UTF32_LE, "utf-32"),
    (codecs.BOM_UTF32_BE, "utf-32"),
    (codecs.BOM_UTF16_LE, "utf-16"),
    (codecs.BOM_UTF16_BE, "utf-16"),
)

# Windows-1252 as browsers read it (the WHATWG Encoding Standard): the five bytes that
# Python's cp1252 refuses (81, 8D, 8F, 90, 9D) are the control characters of Latin-1.
_C1 = {
    0x80 + i: ord(bytes([0x80 + i]).decode("cp1252", errors="ignore") or chr(0x80 + i))
    for i in range(32)
}


def _by_mark(head: bytes) -> str | None:
    for mark, encoding in _MARKS:
        if head.startswith(mark):
            return encoding
    return None


def _first_whole(chunks: Iterable[bytes]) -> Iterator[bytes]:
    """The same bytes, with a first chunk long enough to hold a byte order mark."""
    head = b""
    rest = iter(chunks)
    for chunk in rest:
        head += chunk
        if len(head) >= 4:
            break
    if head:
        yield head
    yield from rest


def detect(chunks: Iterable[bytes]) -> str:
    """``utf-8``, ``utf-16``, ``utf-32`` or ``windows-1252``.

    Stops reading at the first byte that is not UTF-8, or after the first chunk when a
    byte order mark says UTF-16 or UTF-32.
    """
    decoder = codecs.getincrementaldecoder(UTF8)()
    for index, chunk in enumerate(_first_whole(chunks)):
        if index == 0:
            by_mark = _by_mark(chunk)
            if by_mark is not None and by_mark != UTF8:
                return by_mark
        try:
            decoder.decode(chunk)
        except UnicodeDecodeError:
            return FALLBACK
    try:
        decoder.decode(b"", final=True)
    except UnicodeDecodeError:
        return FALLBACK
    return UTF8


def _decoded(chunks: Iterable[bytes], encoding: str) -> Iterator[str]:
    if encoding == FALLBACK:
        for chunk in chunks:
            yield chunk.decode("latin-1").translate(_C1)
        return
    # The codec reads the byte order mark and leaves it out; half a pair becomes U+FFFD.
    decoder = codecs.getincrementaldecoder(encoding)(errors="replace")
    for chunk in chunks:
        yield decoder.decode(chunk)
    yield decoder.decode(b"", final=True)


def convert(chunks: Iterable[bytes], encoding: str, out: BinaryIO) -> int:
    """Write the file as UTF-8, without a byte order mark. Returns the bytes written."""
    written = 0
    for text in _decoded(chunks, encoding):
        written += out.write(text.encode(UTF8))
    return written


def read_chunks(
    read: Callable[[int, int], bytes], size: int, chunk_bytes: int = CHUNK_BYTES
) -> Iterator[bytes]:
    """The ``size`` bytes behind ``read(start, end)``, a chunk at a time."""
    for start in range(0, size, chunk_bytes):
        yield read(start, min(start + chunk_bytes, size))
