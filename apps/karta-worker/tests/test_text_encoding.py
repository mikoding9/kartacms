"""A CSV's encoding is found and the file rewritten as UTF-8, a chunk at a time."""

from __future__ import annotations

import io
from collections.abc import Iterator

import pytest

from karta_worker import text_encoding as te

TEXT = "name,lat,lon\nCafé “Zoë” 5 €,-6.13,106.81\nŽižkov,50.08,14.45\n"


def pieces(data: bytes, size: int) -> Iterator[bytes]:
    return (data[i : i + size] for i in range(0, len(data), size))


def as_utf8(data: bytes, encoding: str, size: int = 5) -> str:
    out = io.BytesIO()
    written = te.convert(pieces(data, size), encoding, out)
    assert written == len(out.getvalue())
    return out.getvalue().decode("utf-8")


@pytest.mark.parametrize("size", [1, 2, 3, 7, 1000])
@pytest.mark.parametrize(
    ("data", "encoding"),
    [
        (b"", "utf-8"),
        (b"name,lat,lon\nMonas,-6.17,106.82\n", "utf-8"),
        (TEXT.encode("utf-8"), "utf-8"),
        (TEXT.encode("utf-8-sig"), "utf-8"),
        ("日本語,𝄞\n".encode(), "utf-8"),
        (TEXT.encode("cp1252"), "windows-1252"),
        ("a,b\nCafé".encode("latin-1"), "windows-1252"),
        (TEXT.encode("utf-8")[:-1] + b"\xc5", "windows-1252"),  # ends inside a character
        (TEXT.encode("utf-16"), "utf-16"),
        ("\ufeff".encode("utf-16-le") + TEXT.encode("utf-16-le"), "utf-16"),
        ("\ufeff".encode("utf-16-be") + TEXT.encode("utf-16-be"), "utf-16"),
        (TEXT.encode("utf-32"), "utf-32"),
        ("\ufeff".encode("utf-32-be") + TEXT.encode("utf-32-be"), "utf-32"),
    ],
)
def test_the_encoding_is_found_whatever_the_chunks(data: bytes, encoding: str, size: int) -> None:
    assert te.detect(pieces(data, size)) == encoding


@pytest.mark.parametrize("size", [1, 2, 3, 7, 1000])
def test_the_copy_is_the_same_text_in_utf8(size: int) -> None:
    assert as_utf8(TEXT.encode("cp1252"), "windows-1252", size) == TEXT
    assert as_utf8(TEXT.encode("utf-16"), "utf-16", size) == TEXT
    be = "\ufeff".encode("utf-16-be") + TEXT.encode("utf-16-be")
    assert as_utf8(be, "utf-16", size) == TEXT
    assert as_utf8(TEXT.encode("utf-32"), "utf-32", size) == TEXT
    # Outside the first plane: a pair of units that a chunk may split.
    assert as_utf8("a𝄞b".encode("utf-16"), "utf-16", size) == "a𝄞b"


def test_every_byte_is_a_character_in_windows_1252() -> None:
    data = bytes(range(256))
    text = as_utf8(data, "windows-1252", 16)
    assert len(text) == 256
    for byte, char in zip(data, text, strict=True):
        try:
            assert char == bytes([byte]).decode("cp1252")
        except UnicodeDecodeError:  # the five that Windows leaves empty, as browsers read them
            assert byte in {0x81, 0x8D, 0x8F, 0x90, 0x9D} and ord(char) == byte


def test_detection_stops_at_the_first_byte_that_is_not_utf8() -> None:
    read: list[int] = []

    def chunks() -> Iterator[bytes]:
        for i, chunk in enumerate([b"name,lat\n", b"Caf\xe9,1\n", b"more\n", b"more\n"]):
            read.append(i)
            yield chunk

    assert te.detect(chunks()) == "windows-1252"
    assert read == [0, 1]


def test_a_byte_order_mark_needs_only_the_first_chunk() -> None:
    read: list[int] = []

    def chunks() -> Iterator[bytes]:
        for i, chunk in enumerate(pieces(TEXT.encode("utf-16"), 8)):
            read.append(i)
            yield chunk

    assert te.detect(chunks()) == "utf-16"
    assert read == [0]
    assert te.detect(pieces(b"\xff\xfe", 1)) == "utf-16"  # nothing but the mark


def test_half_a_pair_does_not_stop_the_copy() -> None:
    data = "\ufeffab".encode("utf-16-le") + b"\x00\xd8" + "c".encode("utf-16-le") + b"\x41"
    text = as_utf8(data, "utf-16", 3)
    assert text.startswith("ab") and "\ufffd" in text


def test_read_chunks_asks_for_ranges_and_never_past_the_end() -> None:
    data = bytes(range(10))
    asked: list[tuple[int, int]] = []

    def read(start: int, end: int) -> bytes:
        asked.append((start, end))
        return data[start:end]

    assert b"".join(te.read_chunks(read, len(data), 4)) == data
    assert asked == [(0, 4), (4, 8), (8, 10)]
    assert list(te.read_chunks(read, 0, 4)) == []
