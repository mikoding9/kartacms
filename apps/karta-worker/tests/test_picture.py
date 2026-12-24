"""The versions of a photo that people see (karta_worker/picture.py, D-187).

Every picture is made here with Pillow, and goes through the real child process, as
the task runs it: its own memory limit, its own exit code, only its two files left.
"""

from __future__ import annotations

import io
import json
import struct
import subprocess
import sys
import zlib
from pathlib import Path
from typing import Any

import pytest

from karta_worker import attachment_files

# A dev image from before 0.6.0 has none, and the worker still runs on it.
pytest.importorskip("PIL")

from PIL import Image, ImageCms, PngImagePlugin

RED, GREEN, BLUE, WHITE = (255, 0, 0), (0, 160, 0), (0, 0, 255), (255, 255, 255)


def child(tmp: Path, data: bytes, form: str) -> tuple[dict[str, Any], list[Path]]:
    """What the child says, and the versions it wrote."""
    original = tmp / "original"
    original.write_bytes(data)
    files = [tmp / "large.webp", tmp / "small.webp"]
    done = subprocess.run(  # noqa: S603
        attachment_files.picture_args(form, original, *files),
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout), files


def versions(tmp: Path, data: bytes, form: str) -> tuple[dict[str, Any], Image.Image, Image.Image]:
    said, files = child(tmp, data, form)
    assert "refused" not in said, said
    for path in files:
        assert chunks(path.read_bytes()) <= {b"VP8 ", b"VP8L", b"VP8X", b"ALPH"}
    large, small = (Image.open(path) for path in files)
    assert (large.format, small.format) == ("WEBP", "WEBP")
    return said, large, small


def refused(tmp: Path, data: bytes, form: str) -> str:
    said, files = child(tmp, data, form)
    assert not any(path.exists() for path in files)
    return str(said["refused"])


def chunks(webp: bytes) -> set[bytes]:
    """The kinds of parts a WebP file has; metadata would be EXIF, ICCP or 'XMP '."""
    found, at = set(), 12
    while at < len(webp):
        found.add(webp[at : at + 4])
        size = int.from_bytes(webp[at + 4 : at + 8], "little")
        at += 8 + size + size % 2
    return found


def saved(im: Image.Image, form: str, **options: Any) -> bytes:
    out = io.BytesIO()
    im.save(out, form, **options)
    return out.getvalue()


def quarters(width: int = 120, height: int = 80) -> Image.Image:
    """Red, green / blue, white: shows which side is up."""
    im = Image.new("RGB", (width, height), WHITE)
    im.paste(RED, (0, 0, width // 2, height // 2))
    im.paste(GREEN, (width // 2, 0, width, height // 2))
    im.paste(BLUE, (0, height // 2, width // 2, height))
    return im


def near(im: Image.Image, at: tuple[float, float], colour: tuple[int, ...], off: int = 12) -> bool:
    """The colour at a place given as shares of width and height."""
    pixel = im.convert("RGB").getpixel((int(im.width * at[0]), int(im.height * at[1])))
    return all(abs(a - b) <= off for a, b in zip(pixel, colour, strict=True))


def assert_upright(im: Image.Image) -> None:
    places = {(0.25, 0.25): RED, (0.75, 0.25): GREEN, (0.25, 0.75): BLUE, (0.75, 0.75): WHITE}
    for at, colour in places.items():
        assert near(im, at, colour), (at, im.convert("RGB").getpixel((0, 0)))


# --- Sizes ---------------------------------------------------------------------------


@pytest.mark.parametrize("form", ["JPEG", "PNG", "WEBP"])
def test_two_versions(tmp_path: Path, form: str) -> None:
    said, large, small = versions(tmp_path, saved(quarters(3000, 1500), form), form)
    assert said == {"width": 3000, "height": 1500}
    assert (large.size, small.size) == ((2000, 1000), (400, 200))
    assert_upright(large)
    assert_upright(small)


def test_a_small_picture_is_not_made_larger(tmp_path: Path) -> None:
    said, large, small = versions(tmp_path, saved(quarters(), "PNG"), "PNG")
    assert said == {"width": 120, "height": 80}
    assert large.size == small.size == (120, 80)


@pytest.mark.parametrize("form", ["JPEG", "PNG"])
def test_a_very_long_picture(tmp_path: Path, form: str) -> None:
    said, large, small = versions(tmp_path, saved(quarters(20_000, 4), form), form)
    assert said == {"width": 20_000, "height": 4}
    assert (large.size, small.size) == ((2000, 1), (400, 1))


# --- What a photo says about itself --------------------------------------------------


@pytest.mark.parametrize("form", ["JPEG", "PNG", "WEBP"])
@pytest.mark.parametrize("turn", range(1, 9))
def test_a_turned_photo_is_upright(tmp_path: Path, form: str, turn: int) -> None:
    # What the camera stores when it is held that way: the opposite of what puts it right.
    back = {
        2: Image.Transpose.FLIP_LEFT_RIGHT,
        3: Image.Transpose.ROTATE_180,
        4: Image.Transpose.FLIP_TOP_BOTTOM,
        5: Image.Transpose.TRANSPOSE,
        6: Image.Transpose.ROTATE_90,
        7: Image.Transpose.TRANSVERSE,
        8: Image.Transpose.ROTATE_270,
    }
    im = quarters(2400, 1200)
    stored = im.transpose(back[turn]) if turn in back else im
    exif = Image.Exif()
    exif[0x0112] = turn
    said, large, small = versions(tmp_path, saved(stored, form, exif=exif), form)
    assert said == {"width": 2400, "height": 1200}
    assert (large.size, small.size) == ((2000, 1000), (400, 200))
    assert_upright(large)
    assert_upright(small)


SECRET = b"SECRET-PLACE"
XMP = b"<x:xmpmeta xmlns:x='adobe:ns:meta/'>SECRET-PLACE</x:xmpmeta>"


def telling(form: str) -> bytes:
    """A photo with its place, camera and time in every place the format has for it."""
    exif = Image.Exif()
    exif[0x010F] = SECRET.decode()  # the camera's maker
    exif[0x9286] = SECRET
    exif.get_ifd(0x8825).update({1: "N", 2: (52.0, 31.0, 12.0), 3: "E", 4: (13.0, 24.0, 18.0)})
    options: dict[str, Any] = {
        "exif": exif,
        "icc_profile": ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes(),
    }
    if form == "PNG":
        info = PngImagePlugin.PngInfo()
        info.add_text("Comment", SECRET.decode())
        info.add_text("Location", SECRET.decode(), zip=True)
        info.add_itxt("XML:com.adobe.xmp", XMP.decode())
        options["pnginfo"] = info
    else:
        options["xmp"] = XMP
    if form == "JPEG":
        options["comment"] = SECRET
    return saved(quarters(), form, **options)


@pytest.mark.parametrize("form", ["JPEG", "PNG", "WEBP"])
def test_nothing_but_the_picture_is_left(tmp_path: Path, form: str) -> None:
    data = telling(form)
    assert data.count(SECRET) >= 2  # the test would prove nothing otherwise
    with Image.open(io.BytesIO(data)) as before:
        assert before.getexif().get_ifd(0x8825)[1] == "N"
        assert "icc_profile" in before.info
    _, large, small = versions(tmp_path, data, form)  # which looks at the parts too
    for im in (large, small):
        assert not im.getexif()
        assert not {"exif", "xmp", "icc_profile", "comment", "Comment"} & set(im.info)
    for path in (tmp_path / "large.webp", tmp_path / "small.webp"):
        assert SECRET not in path.read_bytes()


def test_broken_exif_is_no_reason_to_refuse(tmp_path: Path) -> None:
    data = saved(quarters(), "JPEG", exif=b"Exif\0\0II*\0\xff\xff\xff\x7f" + b"\xff" * 40)
    _, large, _ = versions(tmp_path, data, "JPEG")
    assert_upright(large)


# --- Colours -------------------------------------------------------------------------


def display_p3() -> bytes:
    """An ICC profile with Display P3's primaries (D50-adapted) and a plain 2.2 curve."""

    def fixed(value: float) -> bytes:
        return struct.pack(">i", round(value * 65536))

    def xyz(*values: float) -> bytes:
        return b"XYZ \0\0\0\0" + b"".join(fixed(v) for v in values)

    curve = b"curv\0\0\0\0" + struct.pack(">IH", 1, round(2.2 * 256)) + b"\0\0"
    text = b"P3"
    desc = b"desc\0\0\0\0" + struct.pack(">I", len(text) + 1) + text + b"\0" + b"\0" * 78
    desc += b"\0" * (-len(desc) % 4)
    tags = {
        b"desc": desc,
        b"cprt": b"text\0\0\0\0none\0\0\0\0",
        b"wtpt": xyz(0.9642, 1.0, 0.8249),
        b"rXYZ": xyz(0.5151, 0.2412, -0.0011),
        b"gXYZ": xyz(0.2920, 0.6922, 0.0419),
        b"bXYZ": xyz(0.1571, 0.0666, 0.7841),
        b"rTRC": curve,
        b"gTRC": curve,
        b"bTRC": curve,
    }
    table, body, at = struct.pack(">I", len(tags)), b"", 128 + 4 + 12 * len(tags)
    for name, data in tags.items():
        table += name + struct.pack(">II", at + len(body), len(data))
        body += data
    size = at + len(body)
    header = struct.pack(">I4sI4s4s4s", size, b"\0" * 4, 0x02100000, b"mntr", b"RGB ", b"XYZ ")
    header += b"\0" * 12 + b"acsp" + b"\0" * 28 + b"".join(map(fixed, (0.9642, 1.0, 0.8249)))
    return header.ljust(128, b"\0") + table + body


@pytest.mark.parametrize(("form", "mode"), [("JPEG", "RGB"), ("PNG", "RGB"), ("PNG", "RGBA")])
def test_a_wide_colour_photo_keeps_its_look(tmp_path: Path, form: str, mode: str) -> None:
    # This green of Display P3 is a stronger one in sRGB. Dropped, the profile would
    # leave the numbers as they are, and the photo pale.
    im = Image.new(mode, (300, 200), (100, 200, 100) if mode == "RGB" else (100, 200, 100, 128))
    _, large, _ = versions(tmp_path, saved(im, form, icc_profile=display_p3()), form)
    red, green, blue = large.convert("RGB").getpixel((150, 100))
    assert red < 80 and 197 <= green <= 210 and blue < 95
    if mode == "RGBA":
        assert large.mode == "RGBA" and large.getpixel((150, 100))[3] == 128


@pytest.mark.parametrize("profile", [b"not a profile", display_p3()[:200]])
def test_a_broken_colour_profile_is_ignored(tmp_path: Path, profile: bytes) -> None:
    _, large, _ = versions(tmp_path, saved(quarters(), "JPEG", icc_profile=profile), "JPEG")
    assert_upright(large)


@pytest.mark.parametrize("profile", [None, display_p3()])  # one for RGB does not fit it
def test_cmyk(tmp_path: Path, profile: bytes | None) -> None:
    im = Image.new("CMYK", (300, 200), (0, 255, 255, 0))
    options = {"icc_profile": profile} if profile else {}
    _, large, _ = versions(tmp_path, saved(im, "JPEG", quality=95, **options), "JPEG")
    assert large.mode == "RGB" and near(large, (0.5, 0.5), RED)


def png16(width: int, height: int, colour: int, value: tuple[int, ...]) -> bytes:
    """A PNG with 16 bits per channel, which Pillow does not write in colour."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        )

    row = b"\0" + struct.pack(f">{len(value)}H", *value) * width
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 16, colour, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(row * height))
        + chunk(b"IEND", b"")
    )


@pytest.mark.parametrize(
    ("colour", "value", "shown"),
    [
        (0, (0x8080,), (128, 128, 128)),
        (0, (0xFFFF,), WHITE),
        (0, (0x0100,), (1, 1, 1)),  # nearly black; read as 8 bits it would be white
        (2, (0xFFFF, 0, 0), RED),
        (6, (0, 0, 0xFFFF, 0x8080), BLUE),
    ],
)
def test_16_bits(
    tmp_path: Path, colour: int, value: tuple[int, ...], shown: tuple[int, ...]
) -> None:
    said, large, _ = versions(tmp_path, png16(64, 32, colour, value), "PNG")
    assert said == {"width": 64, "height": 32}
    assert near(large, (0.5, 0.5), shown, 3)
    assert large.mode == ("RGBA" if colour == 6 else "RGB")


def test_palette_grey_and_black_and_white(tmp_path: Path) -> None:
    for im in (quarters().quantize(8), quarters().convert("L"), quarters().convert("1")):
        _, large, small = versions(tmp_path, saved(im, "PNG"), "PNG")
        assert large.mode == small.mode == "RGB"
        assert near(large, (0.75, 0.75), WHITE)


def test_transparency(tmp_path: Path) -> None:
    clear = quarters().convert("RGBA")
    clear.paste((0, 0, 0, 0), (0, 0, 60, 40))
    grey = Image.merge("LA", (clear.convert("L"), clear.getchannel("A")))
    # By a palette entry and by one colour, too.
    palette = quarters().quantize(8)
    entry = palette.getpixel((1, 1))
    cases = [
        saved(clear, "PNG"),
        saved(grey, "PNG"),
        saved(palette, "PNG", transparency=entry),
        saved(quarters(), "PNG", transparency=RED),
    ]
    for data in cases:
        _, large, small = versions(tmp_path, data, "PNG")
        for im in (large, small):
            assert im.mode == "RGBA"
            assert im.getpixel((20, 10))[3] == 0
            assert im.getpixel((100, 60))[3] == 255


@pytest.mark.parametrize("form", ["PNG", "WEBP"])
def test_an_animation_shows_its_first_picture(tmp_path: Path, form: str) -> None:
    others = [Image.new("RGB", (120, 80), BLUE), Image.new("RGB", (120, 80), WHITE)]
    data = saved(quarters(), form, save_all=True, append_images=others, duration=100)
    _, large, small = versions(tmp_path, data, form)
    for im in (large, small):
        assert getattr(im, "n_frames", 1) == 1
        assert_upright(im)


def test_mpo(tmp_path: Path) -> None:
    """Two JPEGs in one file, as many phones write them."""
    data = saved(quarters(2400, 1200), "MPO", save_all=True, append_images=[quarters()])
    assert Image.open(io.BytesIO(data)).format == "MPO"
    assert attachment_files.file_type(data) == "JPEG"
    said, large, _ = versions(tmp_path, data, "JPEG")
    assert said == {"width": 2400, "height": 1200}
    assert_upright(large)


def scans(count: int, **options: Any) -> bytes:
    """A progressive JPEG whose last scan is there again and again, up to ``count`` in all."""
    data = saved(quarters(), "JPEG", progressive=True, **options)
    last, had = data.rindex(b"\xff\xda"), data.count(b"\xff\xda")
    return data[:last] + data[last:-2] * (count - had + 1) + data[-2:]


def test_many_scans(tmp_path: Path) -> None:
    versions(tmp_path, scans(200), "JPEG")
    assert "too long to read" in refused(tmp_path / "..", scans(201), "JPEG")


def test_only_scans_are_counted(tmp_path: Path) -> None:
    """Not what looks like one in a comment, behind the end, or between restarts."""
    data = saved(quarters(), "JPEG", restart_marker_blocks=1)
    comment = b"\xff\xfe" + (1002).to_bytes(2, "big") + b"\xff\xda\0\2" * 250
    versions(tmp_path, data[:2] + comment + data[2:] + b"\xff\xda\0\2" * 250, "JPEG")


# --- What is refused -----------------------------------------------------------------


def png_header(width: int, height: int) -> bytes:
    """A PNG that says it is large and holds nothing."""
    data = bytearray(png16(1, 1, 2, (0, 0, 0)))
    data[16:24] = struct.pack(">II", width, height)
    data[29:33] = struct.pack(">I", zlib.crc32(bytes(data[12:29])))
    return bytes(data)


def webp_canvas(width: int, height: int) -> bytes:
    size = (width - 1).to_bytes(3, "little") + (height - 1).to_bytes(3, "little")
    body = b"WEBPVP8X" + struct.pack("<I", 10) + b"\0\0\0\0" + size
    return b"RIFF" + struct.pack("<I", len(body)) + body


def jpeg_header(width: int, height: int) -> bytes:
    data = bytearray(saved(quarters(), "JPEG"))
    at = data.index(b"\xff\xc0")
    data[at + 5 : at + 9] = struct.pack(">HH", height, width)
    return bytes(data)


@pytest.mark.parametrize(
    ("form", "data", "megapixels"),
    [
        ("PNG", png_header(50_000, 50_000), 2500),
        ("PNG", png_header(5001, 10_000), 51),
        ("WEBP", webp_canvas(16_000_000, 200), 3200),
        ("WEBP", webp_canvas(5001, 5000), 26),
        ("JPEG", jpeg_header(65_000, 65_000), 4225),
    ],
)
def test_too_many_pixels(tmp_path: Path, form: str, data: bytes, megapixels: int) -> None:
    said = refused(tmp_path, data, form)
    most = 25 if form == "WEBP" else 50
    assert said.startswith(f"The picture has {megapixels} megapixels, and a {form} file can ")
    assert f"at most {most}. " in said
    # Only where it helps: as JPEG it may have twice as many.
    assert ("Save it as JPEG" in said) == (megapixels == 26)


def test_webp_at_its_limit(tmp_path: Path) -> None:
    im = Image.new("RGBA", (5000, 5000), (0, 0, 255, 128))
    said, large, _ = versions(tmp_path, saved(im, "WEBP", method=0), "WEBP")
    assert said == {"width": 5000, "height": 5000}
    assert large.size == (2000, 2000)


def test_a_bomb(tmp_path: Path) -> None:
    """45 megapixels in some 50 kB is allowed, and does no harm."""
    data = saved(Image.new("1", (9000, 5000)), "PNG")
    assert len(data) < 100_000
    said, large, _ = versions(tmp_path, data, "PNG")
    assert said == {"width": 9000, "height": 5000}
    assert large.size == (2000, 1111)


@pytest.mark.parametrize("form", ["JPEG", "PNG", "WEBP"])
def test_a_truncated_file(tmp_path: Path, form: str) -> None:
    data = saved(Image.effect_noise((600, 400), 80).convert("RGB"), form)
    for part in (len(data) // 2, 60, 20):
        assert "can't be read" in refused(tmp_path, data[:part], form)


@pytest.mark.parametrize(("form", "real"), [("JPEG", "PNG"), ("PNG", "WEBP"), ("WEBP", "JPEG")])
def test_only_the_format_that_was_found_is_opened(tmp_path: Path, form: str, real: str) -> None:
    assert "can't be read" in refused(tmp_path, saved(quarters(), real), form)


@pytest.mark.skipif(sys.platform != "linux", reason="the limit is the image's")
def test_the_child_has_a_memory_limit(tmp_path: Path) -> None:
    probe = (
        "import runpy, sys, resource, karta_worker, PIL.Image as I\n"
        "I.open = lambda *a, **k: bytearray(2 * 1024**3)\n"
        "sys.argv = ['picture', 'PNG', 'x', 'y', 'z']\n"
        "runpy.run_module('karta_worker.picture', run_name='__main__')\n"
    )
    done = subprocess.run(  # noqa: S603
        [sys.executable, "-c", probe], capture_output=True, text=True, check=True, cwd=tmp_path
    )
    assert "too much memory" in json.loads(done.stdout)["refused"]


# --- The worker's own process --------------------------------------------------------


def test_the_worker_never_loads_pillow() -> None:
    """It must start on an image that has none; and a decoder must not run in it."""
    probe = (
        "import sys\n"
        "sys.modules['PIL'] = None\n"  # importing it now fails
        "import karta_worker.app\n"
        "assert 'karta_worker.picture' not in sys.modules\n"
    )
    subprocess.run([sys.executable, "-c", probe], check=True)  # noqa: S603
