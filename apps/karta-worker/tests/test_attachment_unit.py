"""What a file is, by its content, and the clean-up's names of files (D-187)."""

from __future__ import annotations

import uuid

import pytest

from karta_worker import attachment_files as files
from karta_worker.tasks import cleanup


@pytest.mark.parametrize(
    ("head", "form"),
    [
        (b"\xff\xd8\xff\xe0\0\x10JFIF", "JPEG"),
        (b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "PNG"),
        (b"RIFF\x10\0\0\0WEBPVP8 ", "WEBP"),
        (b"%PDF-1.7\n", "PDF"),
        (b"\n" * 1019 + b"%PDF-", "PDF"),
        # Two in one: a picture that is made anew, never a PDF that is handed on.
        (b"\xff\xd8\xff\xfe\0\x10%PDF-1.7", "JPEG"),
    ],
)
def test_file_type(head: bytes, form: str) -> None:
    assert files.file_type(head) == form


@pytest.mark.parametrize("brand", [b"heic", b"heix", b"mif1", b"avif"])
def test_heic_gets_a_hint(brand: bytes) -> None:
    with pytest.raises(files.Refused, match="Save it as JPEG"):
        files.file_type(b"\0\0\0\x18ftyp" + brand + b"\0\0\0\0")


@pytest.mark.parametrize(
    "head",
    [
        b"",
        b"GIF89a",
        b"II*\0",
        b"<svg xmlns='http://www.w3.org/2000/svg'/>",
        b"<!doctype html><script>",
        b"RIFF\x10\0\0\0WAVEfmt ",
        b"\0\0\0\x18ftypisom",
        b"\n" * 1020 + b"%PDF-1.7",
        b"PK\x03\x04 a zip with a.pdf in it: %PDF-1.7",
    ],
)
def test_other_files_are_refused(head: bytes) -> None:
    with pytest.raises(files.Refused, match="Only JPEG, PNG and WebP"):
        files.file_type(head)


def test_parse_attachment_key() -> None:
    layer, attachment = uuid.uuid4(), uuid.uuid4()
    for name in ("original", "original.jpg", f"large-{uuid.uuid4()}-1.webp"):
        key = f"attachments/{layer}/{attachment}/{name}"
        assert cleanup.parse_attachment_key(key) == attachment
    for key in (
        f"attachments/{attachment}/x",
        f"attachments/{layer}/{attachment}",
        f"attachments/{layer}/{attachment}/a/b",
        f"attachments/{layer}/x/original",
        f"builds/{layer}/{attachment}/x",
    ):
        assert cleanup.parse_attachment_key(key) is None


def test_limits_from_the_environment() -> None:
    assert files.Limits.from_env({}) == files.Limits(20 * 1024**2, 20)
    assert files.Limits.from_env({files.MAX_BYTES_ENV: " ", files.PER_FEATURE_ENV: "3"}) == (
        files.Limits(20 * 1024**2, 3)
    )
    for name, value in (
        (files.MAX_BYTES_ENV, "20MB"),
        (files.MAX_BYTES_ENV, "0"),
        (files.MAX_BYTES_ENV, str(200 * 1024**2 + 1)),
        (files.PER_FEATURE_ENV, "-1"),
        (files.PER_FEATURE_ENV, "201"),
    ):
        with pytest.raises(ValueError, match=name):
            files.Limits.from_env({name: value})
