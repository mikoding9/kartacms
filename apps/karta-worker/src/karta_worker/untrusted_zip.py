"""Reads a zip that nobody vouches for, in place, from the storage (D-190).

Python's ``zipfile`` reads the whole directory into memory, as large as the file says it
is, and makes an object of every entry before anyone can count them. A zip of the size that
may be uploaded can fill the memory with that alone. So the directory is read here, entry
by entry, and refused as soon as it holds too many.

What a zip says of itself is never trusted:

- The number of entries is counted; the directory's own count is not even read.
- An entry's bytes are counted while they are unpacked, and it is damaged unless their
  number and checksum are what the directory says.
- An entry's data must lie between its header and the next entry's. One stretch of data
  that many entries share is how a small zip unpacks to terabytes.
- Only the two kinds of packing that photos come in are read: none, and deflate. Others
  need memory of the zip's choosing.
- The Mac's Finder writes zips over 4 GB without the fields for large numbers, so all
  places in it are only known modulo 4 GB. They are found from the order of the entries,
  and checked: see :meth:`UntrustedZip._unwrapped`.
- A name is text for people, without control characters. It is never used as a path.

:class:`ZipRefused` says that the whole zip can't be used, :class:`EntryRefused` that one
entry can't. Storage's own errors pass through.
"""

from __future__ import annotations

import struct
import zlib
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any

from karta_worker.storage import Storage

MAX_ENTRIES = 20_000
MAX_FILES = 10_000
MAX_PATH = 1000
# For list_members, which keeps little of each: data may come with many small files.
MAX_MEMBERS = 100_000
MAX_DIRECTORY = 32 * 1024**2

NOT_A_ZIP = "The file is not a zip, or it is damaged. Make it again and upload that."
SPLIT_ZIP = "The zip is one part of several. Make a single zip and upload that."
CHANGED_ZIP = "The zip changed while it was read. Upload it again."
GONE_ZIP = "The zip is no longer there. Upload it again."
WRAPPED_ZIP = (
    "The zip is larger than 4 GB and written in a way Karta can't read. "
    "Split it into smaller zips and upload those."
)
TOO_MANY = f"The zip holds more than {MAX_FILES:,} files. Split it and upload the parts."
TOO_MANY_ENTRIES = (
    f"The zip holds more than {MAX_ENTRIES:,} files and folders. Split it and upload the parts."
)
TOO_MANY_MEMBERS = (
    f"The zip holds more than {MAX_MEMBERS:,} files and folders. Split it and upload the parts."
)
LARGE_DIRECTORY = (
    "The list of files in the zip is too large. Zip fewer files, with shorter names, and "
    "upload that."
)

DAMAGED = "The file is damaged in the zip."
ENCRYPTED = "The file is protected with a password."
UNKNOWN_PACKING = "The file is packed in a way Karta can't read. Make the zip again."
LONG_PATH = f"The file's name and folders are longer than {MAX_PATH:,} characters."

_END = struct.Struct("<4s4H2LH")
_END_MARK = b"PK\x05\x06"
_LOCATOR = struct.Struct("<4sLQL")
_LOCATOR_MARK = b"PK\x06\x07"
_END64 = struct.Struct("<4sQ2H2L4Q")
_END64_MARK = b"PK\x06\x06"
_ENTRY = struct.Struct("<4s6H3L5H2L")
_ENTRY_MARK = b"PK\x01\x02"
_LOCAL = struct.Struct("<4s5H3L2H")
_LOCAL_MARK = b"PK\x03\x04"
_MAX_COMMENT = 0xFFFF
_FULL_16, _FULL_32 = 0xFFFF, 0xFFFFFFFF
_WRAP = 2**32
_STORED, _DEFLATED = 0, 8
# Encrypted; encrypted strongly; the directory's own values are masked.
_ENCRYPTED_FLAGS = 0x1 | 0x40 | 0x2000
_UTF8_FLAG = 0x800

_CHUNK = 1024**2
_CONTROL = {c: None for c in (*range(0x20), *range(0x7F, 0xA0))}


class ZipRefused(Exception):
    """The zip can't be used; the message is for people."""


class EntryRefused(Exception):
    """One entry can't be used; the message is for people."""


class TooLarge(Exception):
    """An entry has more bytes than were allowed."""


class ObjectReader:
    """Reads one storage object at any place, a stretch ahead at a time."""

    def __init__(self, storage: Storage, key: str, ahead: int) -> None:
        self._storage, self._key, self._ahead = storage, key, ahead
        meta = self._head()
        self.size = int(meta["size"])
        self._etag = meta.get("e_tag")
        self._start, self._data = 0, b""

    def _head(self) -> Any:
        try:
            return self._storage.head(self._key)
        except FileNotFoundError as e:
            raise ZipRefused(GONE_ZIP) from e

    def _changed(self) -> bool:
        meta = self._head()
        return int(meta["size"]) != self.size or meta.get("e_tag") != self._etag

    def read(self, pos: int, n: int) -> bytes:
        """``n`` bytes from ``pos``; fewer only at the end of the object."""
        n = min(n, self.size - pos)
        if pos < 0 or n <= 0:
            return b""
        if pos < self._start or pos + n > self._start + len(self._data):
            end = min(self.size, pos + max(n, self._ahead))
            self._start, self._data = pos, b""  # the old stretch goes before the new one comes
            try:
                self._data = self._storage.get_range(self._key, pos, end)
            except Exception as e:
                # An address the zip was uploaded to may still work: another one lies there now.
                if self._changed():
                    raise ZipRefused(CHANGED_ZIP) from e
                raise
            if len(self._data) != end - pos:
                raise ZipRefused(CHANGED_ZIP)
        at = pos - self._start
        return self._data[at : at + n]


@dataclass(slots=True)
class Entry:
    n: int
    """Its place in the directory."""
    path: str
    """For people: see :func:`_path`. At most ``MAX_PATH`` characters."""
    size: int
    """As the directory says; :meth:`UntrustedZip.read` holds it to that."""
    problem: str | None
    """Why it can't be read, as far as the directory tells."""
    _packing: int
    _packed: int
    _crc: int
    _offset: int
    _end: int = 0
    """Where the next entry begins: its data ends before that."""

    @property
    def encrypted(self) -> bool:
        return self.problem == ENCRYPTED


class UntrustedZip:
    """A zip in the storage. ``entries`` are its files, without those nobody asked for."""

    def __init__(
        self,
        storage: Storage,
        key: str,
        *,
        ahead: int,
        beat: Callable[[], None] = lambda: None,
    ) -> None:
        """Reads the directory; ``beat`` is called now and then, and may raise."""
        self._file = ObjectReader(storage, key, ahead)
        self.entries: list[Entry] = []
        start, end, self._shift, wrapped = _directory(self._file)
        before = -1  # where the entry before lies, in a wrapped zip
        offsets: list[tuple[int, Entry | None]] = []
        at, n = start, 0
        while at < end:
            if n % 200 == 0:
                beat()
            if n >= MAX_ENTRIES:
                raise ZipRefused(TOO_MANY_ENTRIES)
            entry, kept, at, raw_name = self._entry(n, at, end)
            if wrapped:
                before = entry._offset = self._unwrapped(entry._offset, before, start, raw_name)
            if kept:
                if len(self.entries) >= MAX_FILES:
                    raise ZipRefused(TOO_MANY)
                self.entries.append(entry)
            # The others count here too: their data can be shared as well.
            offsets.append((entry._offset, entry if kept else None))
            n += 1
        # The last one's data end where the directory starts: no 4 GB may be left over.
        if wrapped and start - before >= _WRAP:
            raise ZipRefused(WRAPPED_ZIP)
        offsets.sort(key=lambda o: o[0], reverse=True)
        limit = start
        for offset, sharing in offsets:
            if sharing is not None:
                sharing._end = limit
            limit = min(limit, offset)

    def by_place(self) -> list[Entry]:
        """The entries as their data lie in the zip, so that reading goes forward only."""
        return sorted(self.entries, key=lambda entry: entry._offset)

    def _unwrapped(self, offset: int, before: int, start: int, name: bytes) -> int:
        """Where an entry really lies, when the zip gives its place modulo 4 GB.

        Such a zip was written front to back, so each entry comes after the one before it,
        and a smaller number means that 4 GB more have passed. The entry's own header must be
        there then. That is looked at once every 4 GB, so it costs next to nothing. An entry
        that is misplaced all the same can't be taken for another: its checksum differs.
        """
        found = offset
        if before >= 0:
            found += before // _WRAP * _WRAP
            if found <= before:
                found += _WRAP
        if found >= start:
            raise ZipRefused(WRAPPED_ZIP)
        if before < 0 or found // _WRAP != before // _WRAP:
            raw = self._file.read(found, _LOCAL.size + len(name))
            if not raw.startswith(_LOCAL_MARK) or raw[_LOCAL.size :] != name:
                raise ZipRefused(WRAPPED_ZIP)
        return found

    def _entry(self, n: int, at: int, end: int) -> tuple[Entry, bool, int, bytes]:
        """The entry at ``at``, whether it is a file to look at, where the next one is, and
        the name as it is written."""
        head = _header(self._file, at, end)
        flags, packing, crc = head.flags, head.packing, head.crc
        size, packed, offset, name = head.size, head.packed, head.offset, head.name
        problem = None
        path = _path(_name(name, head.unicode_path))
        kept = bool(name) and not name.endswith((b"/", b"\\")) and not ignored(path)
        if len(path) > MAX_PATH:
            path, problem = path[:MAX_PATH], LONG_PATH
        elif flags & _ENCRYPTED_FLAGS:
            problem = ENCRYPTED
        elif packing not in (_STORED, _DEFLATED):
            problem = UNKNOWN_PACKING
        elif packing == _STORED and packed != size:
            problem = DAMAGED
        entry = Entry(n, path, size, problem, packing, packed, crc, offset + self._shift)
        return entry, kept, head.next_at, name

    def read(self, entry: Entry, limit: int) -> Iterator[bytes]:
        """The entry's bytes in pieces of at most 1 MB, never more than ``limit`` in all.

        Raises :class:`TooLarge` at the first piece over the limit, and :class:`EntryRefused`
        when it can't be read. **What came is only good once the iterator has ended**: the
        size and the checksum are compared then.
        """
        if entry.problem is not None:
            raise EntryRefused(entry.problem)
        raw = self._file.read(entry._offset, _LOCAL.size)
        if len(raw) != _LOCAL.size or not raw.startswith(_LOCAL_MARK):
            raise EntryRefused(DAMAGED)
        name_length, extra_length = _LOCAL.unpack(raw)[9:11]
        at = entry._offset + _LOCAL.size + name_length + extra_length
        end = at + entry._packed
        if end > entry._end:
            raise EntryRefused(DAMAGED)
        count, crc = 0, 0
        for piece in self._unpack(entry._packing, at, end):
            count += len(piece)
            if count > limit:
                raise TooLarge
            crc = zlib.crc32(piece, crc)
            yield piece
        if count != entry.size or crc != entry._crc:
            raise EntryRefused(DAMAGED)

    def _unpack(self, packing: int, at: int, end: int) -> Iterator[bytes]:
        unpacker = zlib.decompressobj(-zlib.MAX_WBITS) if packing == _DEFLATED else None
        while at < end:
            data = self._file.read(at, min(_CHUNK, end - at))
            if not data:
                raise EntryRefused(DAMAGED)
            at += len(data)
            if unpacker is None:
                yield data
                continue
            # Given as much as it may put out, it keeps the rest of the input for later. An
            # empty piece is passed on: whoever reads can stop between two of them.
            while data and not unpacker.eof:
                try:
                    yield unpacker.decompress(data, _CHUNK)
                except zlib.error as e:
                    raise EntryRefused(DAMAGED) from e
                data = unpacker.unconsumed_tail
            if unpacker.eof:
                return
        if unpacker is not None:
            # All input is in, and a full last piece may have kept something back.
            while not unpacker.eof:
                try:
                    piece = unpacker.decompress(b"", _CHUNK)
                except zlib.error as e:
                    raise EntryRefused(DAMAGED) from e
                if not piece and not unpacker.eof:
                    raise EntryRefused(DAMAGED)  # it stops in the middle
                yield piece


@dataclass(slots=True)
class _Header:
    """One entry of the directory, as it is written."""

    flags: int
    packing: int
    crc: int
    size: int
    packed: int
    offset: int
    name: bytes
    unicode_path: bytes
    next_at: int


def _header(file: ObjectReader, at: int, end: int) -> _Header:
    raw = file.read(at, _ENTRY.size)
    if len(raw) != _ENTRY.size or not raw.startswith(_ENTRY_MARK):
        raise ZipRefused(NOT_A_ZIP)
    fields = _ENTRY.unpack(raw)
    flags, packing = fields[3], fields[4]
    crc, packed, size, name_length, extra_length, comment_length = fields[7:13]
    offset = fields[16]
    name_at = at + _ENTRY.size
    next_at = name_at + name_length + extra_length + comment_length
    if next_at > end:
        raise ZipRefused(NOT_A_ZIP)
    both = file.read(name_at, name_length + extra_length)
    name, extra = both[:name_length], _extra(both[name_length:])
    # Large values are in the extra field, in this order, and only those that didn't fit.
    large, used = extra.get(0x0001, b""), 0
    values = []
    for value in (size, packed, offset):
        if value == _FULL_32 and used + 8 <= len(large):
            value = int.from_bytes(large[used : used + 8], "little")
            used += 8
        values.append(value)
    size, packed, offset = values
    unicode_path = extra.get(0x7075, b"")
    return _Header(flags, packing, crc, size, packed, offset, name, unicode_path, next_at)


@dataclass(frozen=True, slots=True)
class Member:
    filename: str
    """The name as GDAL reads it, untouched: **check it before it becomes part of a path.**"""
    file_size: int
    """Unpacked, as the zip says."""


def list_members(storage: Storage, key: str) -> list[Member]:
    """Everything in a zip that GDAL is going to read: only names and sizes are looked at."""
    file = ObjectReader(storage, key, 1024**2)
    at, end, _, _ = _directory(file)
    if end - at > MAX_DIRECTORY:
        raise ZipRefused(LARGE_DIRECTORY)
    members: list[Member] = []
    while at < end:
        if len(members) >= MAX_MEMBERS:
            raise ZipRefused(TOO_MANY_MEMBERS)
        head = _header(file, at, end)
        name = _unicode_name(head.name, head.unicode_path)
        if name is None:
            name = head.name.decode("utf-8" if head.flags & _UTF8_FLAG else "cp437", "replace")
        members.append(Member(name, head.size))
        at = head.next_at
    return members


def _directory(file: ObjectReader) -> tuple[int, int, int, bool]:
    """The directory's start and end, by how much all offsets are off, and whether they
    are only known modulo 4 GB."""
    size = file.size
    tail_at = max(0, size - _END.size - _MAX_COMMENT)
    tail = file.read(tail_at, size - tail_at)
    found = len(tail)
    while True:
        found = tail.rfind(_END_MARK, 0, found)
        if found < 0:
            raise ZipRefused(NOT_A_ZIP)
        if found + _END.size <= len(tail):
            end = _END.unpack_from(tail, found)
            if found + _END.size + end[7] <= len(tail):
                break
        found += len(_END_MARK) - 1  # look before this one
    at = tail_at + found
    _, disk, first_disk, _, _, length, offset, _ = end
    large = _end64(file, at)
    if large is not None:
        at, disk, first_disk, length, offset = large
    if disk not in (0, _FULL_16) or first_disk not in (0, _FULL_16):
        raise ZipRefused(SPLIT_ZIP)
    start = at - length
    shift = start - offset  # what was put in front of the zip, usually nothing
    if start < 0 or shift < 0:
        raise ZipRefused(NOT_A_ZIP)
    if large is None and shift >= _WRAP:
        if shift % _WRAP:  # something in front of it as well: nobody's zip is like that
            raise ZipRefused(WRAPPED_ZIP)
        return start, at, 0, True
    return start, at, shift, False


def _end64(file: ObjectReader, end_at: int) -> tuple[int, int, int, int, int] | None:
    """The same of a large zip: position, disk, first disk, length, offset."""
    raw = file.read(end_at - _LOCATOR.size, _LOCATOR.size)
    if len(raw) != _LOCATOR.size or not raw.startswith(_LOCATOR_MARK):
        return None
    _, _, said, _ = _LOCATOR.unpack(raw)
    # Where it says, or right before when something was put in front of the zip.
    for at in (said, end_at - _LOCATOR.size - _END64.size):
        if not 0 <= at <= end_at - _LOCATOR.size - _END64.size:
            continue
        raw = file.read(at, _END64.size)
        if raw.startswith(_END64_MARK):
            _, _, _, _, disk, first_disk, _, _, length, offset = _END64.unpack(raw)
            return at, disk, first_disk, length, offset
    raise ZipRefused(NOT_A_ZIP)


def _extra(data: bytes) -> dict[int, bytes]:
    """The extra field's parts by their id; the first of each, and what is broken left out."""
    parts: dict[int, bytes] = {}
    at = 0
    while at + 4 <= len(data):
        kind, length = struct.unpack_from("<2H", data, at)
        at += 4
        if at + length > len(data):
            break
        parts.setdefault(kind, data[at : at + length])
        at += length
    return parts


def _unicode_name(raw: bytes, unicode_path: bytes) -> str | None:
    """The name that stands beside the old one, if it does.

    Some programs write the name in an old encoding and the right one beside it, with the
    checksum of the first, so that it counts only while both belong together.
    """
    if (
        len(unicode_path) > 5
        and unicode_path[0] == 1
        and int.from_bytes(unicode_path[1:5], "little") == zlib.crc32(raw)
    ):
        try:
            return unicode_path[5:].decode("utf-8")
        except UnicodeDecodeError:
            pass
    return None


def _name(raw: bytes, unicode_path: bytes) -> str:
    """The name as text: UTF-8 if it is that, whatever the zip says, else CP437."""
    beside = _unicode_name(raw, unicode_path)
    if beside is not None:
        return beside
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("cp437")


def _path(name: str) -> str:
    """For people and for matching: ``/`` between folders, no control characters, no dots."""
    parts = name.translate(_CONTROL).replace("\\", "/").split("/")
    return "/".join(part for part in parts if part.strip() not in ("", ".", ".."))


def ignored(path: str) -> bool:
    """What an operating system leaves in a zip, which nobody meant to add."""
    parts = path.split("/")
    return (
        any(part.startswith(".") or part == "__MACOSX" for part in parts)
        or not parts[-1].strip()
        or parts[-1].lower() in ("thumbs.db", "desktop.ini")
    )


__all__ = [
    "DAMAGED",
    "ENCRYPTED",
    "Entry",
    "EntryRefused",
    "Member",
    "ObjectReader",
    "TooLarge",
    "UntrustedZip",
    "ZipRefused",
    "ignored",
    "list_members",
]
