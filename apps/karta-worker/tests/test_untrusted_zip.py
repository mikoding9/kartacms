"""Zips made to do harm, and odd ones that people do have (karta_worker/untrusted_zip.py, D-190)."""

from __future__ import annotations

import io
import os
import random
import struct
import tracemalloc
import zipfile
import zlib
from typing import Any

import pytest
from zips import DEFLATED, STORED, Member, backwards, deflate, file_zip, make_zip

from karta_worker import untrusted_zip as uz

MB = 1024**2


class FakeStorage:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.tag = "1"
        self.read_bytes = 0
        self.gets = 0

    def head(self, _key: str) -> dict[str, Any]:
        return {"size": len(self.data), "e_tag": self.tag}

    def get_range(self, _key: str, start: int, end: int) -> bytes:
        self.gets += 1
        self.read_bytes += end - start
        if start >= len(self.data):
            raise OSError("416")
        return self.data[start:end]


def opened(data: bytes, ahead: int = MB) -> uz.UntrustedZip:
    return uz.UntrustedZip(FakeStorage(data), "k", ahead=ahead)  # type: ignore[arg-type]


def content(z: uz.UntrustedZip, entry: uz.Entry, limit: int = 20 * MB) -> bytes:
    return b"".join(z.read(entry, limit))


def outcomes(data: bytes, limit: int = 20 * MB) -> dict[str, bytes | str]:
    """Each file's bytes, or why it can't be read."""
    z = opened(data)
    out: dict[str, bytes | str] = {}
    for entry in z.entries:
        try:
            out[entry.path] = content(z, entry, limit)
        except uz.EntryRefused as e:
            out[entry.path] = str(e)
    return out


# --- Zips that are fine ------------------------------------------------------------------


@pytest.mark.parametrize("packing", [STORED, DEFLATED])
@pytest.mark.parametrize("zip64", [False, True])
@pytest.mark.parametrize("before", [b"", b"#!/bin/sh\n" * 7])
@pytest.mark.parametrize("comment", [b"", b"PK\x05\x06 is in the comment", b"c" * 65535])
def test_reads(packing: int, zip64: bool, before: bytes, comment: bytes) -> None:
    files = {"a.jpg": b"", "b/c.jpg": os.urandom(3 * MB + 7), "d.jpg": b"x" * (2 * MB)}
    members = [Member(name, data, packing) for name, data in files.items()]
    data = make_zip(*members, zip64=zip64, before=before, comment=comment)
    assert outcomes(data) == files


@pytest.mark.parametrize("packing", [zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED])
def test_reads_what_python_writes(packing: int) -> None:
    class Unseekable(io.RawIOBase):  # so sizes come after the data, as from a pipe
        def __init__(self) -> None:
            self.out = bytearray()

        def writable(self) -> bool:
            return True

        def write(self, data: Any) -> int:
            self.out += data
            return len(data)

    raw = Unseekable()
    files = {"Straße/ä.jpg": os.urandom(100_000), "b.jpg": b"y" * 5_000_000}
    with zipfile.ZipFile(raw, "w", packing) as z:  # type: ignore[call-overload]
        z.mkdir("Straße")
        for name, data in files.items():
            z.writestr(name, data)
    assert outcomes(bytes(raw.out)) == files


@pytest.mark.parametrize("size", [MB - 1, MB, MB + 1, 2 * MB, 3 * MB])
def test_pieces_end_where_they_should(size: int) -> None:
    assert outcomes(file_zip({"a": b"z" * size}, DEFLATED)) == {"a": b"z" * size}


def test_reads_little_and_in_few_requests() -> None:
    storage = FakeStorage(file_zip({f"{i}.jpg": os.urandom(1000) for i in range(500)}))
    z = uz.UntrustedZip(storage, "k", ahead=MB)  # type: ignore[arg-type]
    for entry in z.entries:
        content(z, entry)
    assert storage.gets < 6
    assert storage.read_bytes < 4 * len(storage.data)


def test_a_directory_that_runs_backwards() -> None:
    files = {f"{i}.jpg": os.urandom(100_000) for i in range(100)}
    storage = FakeStorage(backwards(file_zip(files)))
    z = uz.UntrustedZip(storage, "k", ahead=MB)  # type: ignore[arg-type]
    assert [e.path for e in z.entries] == list(files)[::-1]
    assert [e.n for e in z.entries] == list(range(100))
    assert {e.path: content(z, e) for e in z.by_place()} == files
    assert storage.read_bytes < 2 * len(storage.data)


# --- Over 4 GB, as the Mac's Finder writes it ----------------------------------------------

GB = 1024**3


class Sparse(FakeStorage):
    """An object of many GB, of which only some places hold anything."""

    def __init__(self, parts: dict[int, bytes]) -> None:
        super().__init__(b"")
        self.parts = parts
        self.size = max(at + len(data) for at, data in parts.items())

    def head(self, _key: str) -> dict[str, Any]:
        return {"size": self.size, "e_tag": self.tag}

    def get_range(self, _key: str, start: int, end: int) -> bytes:
        end = min(end, self.size)
        self.read_bytes += end - start
        out = bytearray(end - start)
        for at, data in self.parts.items():
            low, high = max(at, start), min(at + len(data), end)
            if low < high:
                out[low - start : high - start] = data[low - at : high - at]
        return bytes(out)


def finder_zip(places: list[int], start: int) -> tuple[Sparse, dict[str, bytes]]:
    """A zip with a file at each of the places, and only the low 32 bits of them written."""
    parts, files, directory = {}, {}, b""
    for i, at in enumerate(places):
        name, data = f"{i}.jpg", f"photo {i}".encode()
        one = file_zip({name: data})
        length, directory_at = struct.unpack("<2L", one[-10:-2])
        parts[at] = one[:directory_at]
        entry = one[directory_at : directory_at + length]
        directory += entry[:42] + struct.pack("<L", at % 2**32) + entry[46:]
        files[name] = data
    end = struct.pack("<4s4H2LH", b"PK\x05\x06", 0, 0, 0, 0, len(directory), start % 2**32, 0)
    parts[start] = directory + end
    return Sparse(parts), files


@pytest.mark.parametrize(
    ("places", "start"),
    [
        ([0, GB, 3 * GB], 4 * GB + 5),  # only the directory lies behind
        ([0, 3 * GB, 5 * GB, 6 * GB, 9 * GB, 12 * GB], 13 * GB),
        ([0, GB, 5 * GB, 9 * GB], 10 * GB),  # the same number three times
        ([0, 4 * GB - 10, 4 * GB + 90], 5 * GB),
        ([0, 4 * GB], 8 * GB - 1),
    ],
)
def test_places_modulo_4_gb(places: list[int], start: int) -> None:
    storage, files = finder_zip(places, start)
    z = uz.UntrustedZip(storage, "k", ahead=MB)  # type: ignore[arg-type]
    assert [e._offset for e in z.entries] == places
    assert {e.path: content(z, e) for e in z.entries} == files


@pytest.mark.parametrize(
    ("places", "start"),
    [
        ([0, 9 * GB], 10 * GB),  # a file of more than 4 GB: what comes after is misplaced
        ([0, 9 * GB, 10 * GB], 11 * GB),
        ([0, GB], 6 * GB),  # the last one is that large
        ([5 * GB, 0], 6 * GB),  # not in order
        ([70, GB], 5 * GB + 70),  # fine, but see below: something else is at the start
    ],
)
def test_places_that_cant_be_known(places: list[int], start: int) -> None:
    storage, _ = finder_zip(places, start)
    if places[0] == 70:  # put in front of the zip, whose numbers don't count it
        at = max(storage.parts)
        storage.parts[at] = storage.parts[at][:-6] + struct.pack("<LH", 5 * GB % 2**32, 0)
    with pytest.raises(uz.ZipRefused, match="Split it"):
        uz.UntrustedZip(storage, "k", ahead=MB)  # type: ignore[arg-type]


# --- Names -------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("name", "path"),
    [
        (b"a/b.jpg", "a/b.jpg"),
        ("Straße.jpg".encode(), "Straße.jpg"),  # without the flag that says so
        ("Straße.jpg".encode("cp437"), "Straße.jpg"),
        (b"a\\b.jpg", "a/b.jpg"),
        (b"/etc/passwd.jpg", "etc/passwd.jpg"),
        (b"../../x.jpg", "x.jpg"),
        (b"./a/./x.jpg", "a/x.jpg"),
        (b"C:\\x.jpg", "C:/x.jpg"),
        (b"a\0b\x01\n\x7f.jpg", "ab.jpg"),
        ("a\u0085\u009fb.jpg".encode(), "ab.jpg"),
        (b"\xed\xa0\x80.jpg", "φáÇ.jpg"),  # half a surrogate pair is no UTF-8
    ],
)
def test_names(name: bytes, path: str) -> None:
    (entry,) = opened(make_zip(Member(name, b"x"))).entries
    assert entry.path == path
    entry.path.encode()  # PostgreSQL can store it
    assert not any(ord(c) < 32 for c in entry.path)


def test_the_name_beside_the_name() -> None:
    def extra(crc: int, text: bytes) -> bytes:
        return struct.pack("<2HBL", 0x7075, 5 + len(text), 1, crc) + text

    raw = b"Stra\xdfe.jpg"
    good = Member(raw, b"x", extra=extra(zlib.crc32(raw), "Straße.jpg".encode()))
    stale = Member(b"b.jpg", b"x", extra=extra(1, b"other.jpg"))
    broken = Member(b"c.jpg", b"x", extra=extra(zlib.crc32(b"c.jpg"), b"\xff"))
    cut = Member(b"d.jpg", b"x", extra=b"\x75\x70\xff\xff")
    names = [e.path for e in opened(make_zip(good, stale, broken, cut)).entries]
    assert names == ["Straße.jpg", "b.jpg", "c.jpg", "d.jpg"]


def test_what_is_ignored() -> None:
    left_out = [
        *("a/", "a\\", "__MACOSX/._a.jpg", "a/__MACOSX/b.jpg", ".DS_Store", "a/.hidden.jpg"),
        *(".jpg", ".thumbnails/a.jpg", "a/Thumbs.db", "THUMBS.DB", "desktop.ini", "", " ", ".."),
        "\x01",
    ]
    members = [Member(name, b"x") for name in left_out]
    z = opened(make_zip(*members, Member("Thumbs.db.jpg", b"x")))
    assert [(e.n, e.path) for e in z.entries] == [(len(left_out), "Thumbs.db.jpg")]


def test_long_paths() -> None:
    fits, longer = "a/" * 498 + "b.jpg", "a/" * 499 + "b.jpg"
    assert len(fits) == 1001 and len(fits[1:]) == 1000
    z = opened(make_zip(Member(fits[2:], b"x"), Member(longer, b"x"), Member("é" * 30_000, b"x")))
    assert [e.problem for e in z.entries] == [None, uz.LONG_PATH, uz.LONG_PATH]
    assert all(len(e.path) <= 1000 for e in z.entries)


# --- One entry that can't be used ----------------------------------------------------------


@pytest.mark.parametrize("packing", [STORED, DEFLATED])
@pytest.mark.parametrize(
    "lie",
    [
        {"size": 99},
        {"size": 101},
        {"size": 0},
        {"size": 2**32 - 1},
        {"packed": 5},
        {"packed": 10**6},
        {"packed": 2**32 - 1},
        {"crc": 1},
        {"offset": 2**32 - 1},
        {"raw": b""},
        {"raw": b"\xff" * 100},
    ],
)
def test_lies_about_one_file(packing: int, lie: dict[str, Any]) -> None:
    """It is damaged, and the ones beside it are read."""
    data = make_zip(
        Member("a", b"before", packing),
        Member("b", bytes(range(100)), packing, **lie),
        Member("c", b"after", packing),
    )
    found = outcomes(data)
    assert found.pop("b") == uz.DAMAGED
    assert found == {"a": b"before", "c": b"after"}


def test_cut_in_the_middle() -> None:
    whole = deflate(os.urandom(3 * MB))
    data = make_zip(Member("a", b"", DEFLATED, raw=whole[: 2 * MB], size=3 * MB))
    assert outcomes(data) == {"a": uz.DAMAGED}


@pytest.mark.parametrize("packing", [1, 9, 12, 14, 93, 95, 99, 65535])
def test_other_packings(packing: int) -> None:
    data = make_zip(Member("a", b"x" * 100, packing), Member("b", b"y"))
    assert outcomes(data) == {"a": uz.UNKNOWN_PACKING, "b": b"y"}


@pytest.mark.parametrize("flag", [0x1, 0x41, 0x2000])
def test_encrypted(flag: int) -> None:
    z = opened(make_zip(Member("a", b"x", flags=flag), Member("b", b"y")))
    assert [e.encrypted for e in z.entries] == [True, False]
    with pytest.raises(uz.EntryRefused, match="password"):
        content(z, z.entries[0])


def test_never_more_than_the_limit() -> None:
    """A thousandfold bomb, whatever it says of itself: read up to the limit, and no further."""
    bomb = deflate(b"\0" * (200 * MB))
    for size in (5, 200 * MB):
        z = opened(make_zip(Member("a", b"", DEFLATED, raw=bomb, size=size)))
        got = 0
        tracemalloc.start()
        with pytest.raises(uz.TooLarge):
            for piece in z.read(z.entries[0], 5 * MB):
                got += len(piece)
                assert len(piece) <= MB
        peak = tracemalloc.get_traced_memory()[1]
        tracemalloc.stop()
        assert got == 5 * MB
        assert peak < 8 * MB
    exact = opened(make_zip(Member("a", b"x" * (5 * MB), DEFLATED)))
    assert len(content(exact, exact.entries[0], 5 * MB)) == 5 * MB


def test_entries_that_share_their_data() -> None:
    """Small zips become terabytes this way: only one entry gets each stretch."""
    big = b"x" * 1000
    data = make_zip(
        Member("a", big, DEFLATED),
        *(Member(f"copy{i}", big, DEFLATED, offset=0, raw=deflate(big)) for i in range(50)),
        Member("z", b"last"),
    )
    found = outcomes(data)
    assert found.pop("z") == b"last"
    assert sorted(map(str, found.values()), key=len)[:50] == [uz.DAMAGED] * 50


def test_one_inside_another() -> None:
    """The quoted kind: a stored entry whose data are the next entries, headers and all."""
    inner = make_zip(Member("b", b"y" * 500), Member("c", b"z" * 500))
    outer = make_zip(Member("a", inner))
    at = outer.index(b"PK\x03\x04", 4)
    second = outer.index(b"PK\x03\x04", at + 4)
    data = make_zip(
        Member("a", inner),
        Member("b", b"y" * 500, offset=at),
        Member("c", b"z" * 500, offset=second),
    )
    assert outcomes(data) == {"a": uz.DAMAGED, "b": b"y" * 500, "c": b"z" * 500}


def test_shared_with_one_that_is_ignored() -> None:
    data = make_zip(Member(".hidden", b"x" * 100), Member("a", b"x" * 100, offset=0))
    assert outcomes(data) == {"a": uz.DAMAGED}
    data = make_zip(Member("a", b"x" * 100), Member(".hidden", b"x" * 100, offset=0))
    assert outcomes(data) == {"a": b"x" * 100}


def test_data_may_not_reach_into_the_directory() -> None:
    assert outcomes(make_zip(Member("a", b"x" * 10, size=60, packed=60))) == {"a": uz.DAMAGED}


# --- Zips refused as a whole -----------------------------------------------------------------


@pytest.mark.parametrize(
    "data",
    [
        b"",
        b"PK\x05\x06",
        b"not a zip at all" * 10_000,
        file_zip({"a": b"x"})[:-1],
        file_zip({"a": b"x"})[:-23],
        make_zip(Member("a", b"x"), end={"length": 10}),
        make_zip(Member("a", b"x"), end={"length": 10**6}),
        make_zip(Member("a", b"x"), end={"length": 2**32 - 1}),
        make_zip(Member("a", b"x"), end={"offset": 10**6}),
        make_zip(Member("a", b"x"), zip64=True, end={"length": 2**63, "offset": 2**64 - 1}),
    ],
)
def test_not_a_zip(data: bytes) -> None:
    with pytest.raises(uz.ZipRefused, match="not a zip"):
        opened(data)


def test_a_locator_that_leads_nowhere() -> None:
    data = bytearray(make_zip(Member("a", b"x"), zip64=True))
    at = data.index(b"PK\x06\x06")
    data[at : at + 4] = b"XXXX"
    with pytest.raises(uz.ZipRefused, match="not a zip"):
        opened(bytes(data))


def test_a_name_longer_than_the_directory() -> None:
    data = bytearray(file_zip({"a": b"x"}))
    at = data.index(b"PK\x01\x02")
    data[at + 28 : at + 30] = b"\xff\xff"
    with pytest.raises(uz.ZipRefused, match="not a zip"):
        opened(bytes(data))


def test_one_part_of_several() -> None:
    with pytest.raises(uz.ZipRefused, match="one part"):
        opened(make_zip(Member("a", b"x"), end={"disk": 2}))


def test_nothing_but_marks() -> None:
    with pytest.raises(uz.ZipRefused):
        opened(b"PK\x05\x06" * 20_000)


@pytest.mark.parametrize("count", [0, 1, 65535])
def test_the_count_is_not_believed(count: int) -> None:
    data = make_zip(*(Member(str(i), b"x") for i in range(5)), count=count)
    assert len(opened(data).entries) == 5


def test_too_many(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(uz, "MAX_FILES", 10)
    monkeypatch.setattr(uz, "MAX_ENTRIES", 20)
    files = [Member(str(i), b"x") for i in range(10)]
    folders = [Member(f"{i}/") for i in range(10)]
    assert len(opened(make_zip(*files, *folders)).entries) == 10
    with pytest.raises(uz.ZipRefused, match="10,000 files"):
        opened(make_zip(*files, Member("one more", b"x"), count=1))
    with pytest.raises(uz.ZipRefused, match="20,000"):
        opened(make_zip(*files, *folders, Member(".more")))


def test_a_huge_directory_is_left_early() -> None:
    """Python's zipfile would read all of it, and make an object of each entry."""
    data = make_zip(*(Member("x" * 40 + f"{i}.jpg", offset=0) for i in range(200_000)))
    storage = FakeStorage(data)
    tracemalloc.start()
    with pytest.raises(uz.ZipRefused, match="10,000"):
        uz.UntrustedZip(storage, "k", ahead=64 * 1024)  # type: ignore[arg-type]
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert storage.read_bytes < len(data) / 10
    assert peak < 10 * MB


def test_it_can_be_stopped_while_the_directory_is_read() -> None:
    def beat() -> None:
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        uz.UntrustedZip(FakeStorage(file_zip({"a": b""})), "k", ahead=1, beat=beat)  # type: ignore[arg-type]


# --- The object changes ------------------------------------------------------------------------


def test_replaced_while_it_is_read() -> None:
    storage = FakeStorage(file_zip({"a": os.urandom(3 * MB)}))
    z = uz.UntrustedZip(storage, "k", ahead=1)  # type: ignore[arg-type]
    storage.data, storage.tag = b"short", "2"
    with pytest.raises(uz.ZipRefused, match="changed"):
        content(z, z.entries[0])


def test_a_fault_of_the_storage_is_not_the_zips(monkeypatch: pytest.MonkeyPatch) -> None:
    storage = FakeStorage(file_zip({"a": os.urandom(3 * MB)}))
    z = uz.UntrustedZip(storage, "k", ahead=1)  # type: ignore[arg-type]

    def fails(*_: Any) -> bytes:
        raise TimeoutError

    monkeypatch.setattr(storage, "get_range", fails)
    with pytest.raises(TimeoutError):
        content(z, z.entries[0])


def test_gone() -> None:
    class Empty(FakeStorage):
        def head(self, _key: str) -> dict[str, Any]:
            raise FileNotFoundError

    with pytest.raises(uz.ZipRefused, match="no longer there"):
        uz.UntrustedZip(Empty(b""), "k", ahead=1)  # type: ignore[arg-type]


def test_random_damage_is_always_an_answer() -> None:
    """Whatever the bytes, only the two refusals come out, and never a wrong file."""
    files = {f"{i}/{i}.jpg": os.urandom(50) * 20 for i in range(6)}
    rng = random.Random(190)  # noqa: S311
    for round_ in range(3000):
        packing = STORED if round_ % 2 else DEFLATED
        data = bytearray(
            make_zip(*(Member(n, d, packing) for n, d in files.items()), zip64=round_ % 3 == 0)
        )
        # Mostly in the directory, where the structure is.
        low = data.index(b"PK\x01\x02") if round_ % 5 else 0
        for _ in range(rng.randint(1, 4)):
            data[rng.randrange(low, len(data))] = rng.randrange(256)
        try:
            found = outcomes(bytes(data))
        except uz.ZipRefused, uz.TooLarge:
            continue
        good = set(files.values())
        assert all(isinstance(v, str) or v in good or v == b"" for v in found.values())
