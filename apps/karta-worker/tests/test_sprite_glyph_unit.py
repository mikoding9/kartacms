"""sprite_build and glyph_build: the parts that need no tools, database or storage."""

from __future__ import annotations

import json
import struct
import zlib
from pathlib import Path

import pytest

from karta_worker import fonts
from karta_worker.tasks import glyph_build, sprite_build

REPO = Path(__file__).resolve().parents[3]


# --- sprite_build --------------------------------------------------------------------------


def test_spreet_args() -> None:
    icons = Path("/t/icons")
    assert sprite_build.spreet_args(icons, Path("/t/out/sprite"), retina=False, sdf=False) == [
        "spreet",
        "--minify-index-file",
        "/t/icons",
        "/t/out/sprite",
    ]
    assert sprite_build.spreet_args(icons, Path("/t/out/sprite@2x"), retina=True, sdf=True) == [
        "spreet",
        "--retina",
        "--sdf",
        "--minify-index-file",
        "/t/icons",
        "/t/out/sprite@2x",
    ]


@pytest.mark.parametrize("name", ["pin", "bus-stop", "a_1", "x" * 64])
def test_icon_path_accepts_valid_names(tmp_path: Path, name: str) -> None:
    assert sprite_build.icon_path(tmp_path, name) == tmp_path / f"{name}.svg"


@pytest.mark.parametrize(
    "name", ["", "../escape", "a/b", "UPPER", "dot.name", "x" * 65, "sp ace", "..", "a\x00"]
)
def test_icon_path_refuses_other_names(tmp_path: Path, name: str) -> None:
    with pytest.raises(sprite_build.SpriteError):
        sprite_build.icon_path(tmp_path, name)


def test_build_prefix_is_new_each_time() -> None:
    a = sprite_build.build_prefix("set-1")
    b = sprite_build.build_prefix("set-1")
    assert a.startswith("sprites/set-1/builds/") and a != b
    assert sprite_build.build_prefix("s", "b") == "sprites/s/builds/b"


def _png_size(data: bytes) -> tuple[int, int]:
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    length, kind = struct.unpack(">I4s", data[8:16])
    assert kind == b"IHDR" and length == 13
    width, height, depth, color = struct.unpack(">IIBB", data[16:26])
    assert (depth, color) == (8, 6)  # RGBA
    return width, height


def test_transparent_png_is_a_valid_1x1_rgba_png() -> None:
    png = sprite_build.transparent_png()
    assert _png_size(png) == (1, 1)
    # Every chunk's CRC is right, and the pixel is fully transparent.
    pos, idat = 8, b""
    while pos < len(png):
        (length,) = struct.unpack(">I", png[pos : pos + 4])
        body = png[pos + 4 : pos + 8 + length]
        (crc,) = struct.unpack(">I", png[pos + 8 + length : pos + 12 + length])
        assert zlib.crc32(body) == crc
        if body[:4] == b"IDAT":
            idat += body[4:]
        pos += 12 + length
    assert zlib.decompress(idat) == b"\0" + b"\0\0\0\0"


def test_write_empty_sprite(tmp_path: Path) -> None:
    sprite_build.write_empty_sprite(tmp_path)
    assert sorted(p.name for p in tmp_path.iterdir()) == sorted(sprite_build.OUTPUTS)
    assert json.loads((tmp_path / "sprite.json").read_text()) == {}
    assert json.loads((tmp_path / "sprite@2x.json").read_text()) == {}


def _index(tmp_path: Path, entries: dict[str, int]) -> Path:
    path = tmp_path / "sprite.json"
    path.write_text(
        json.dumps(
            {
                n: {"x": 0, "y": 0, "width": 1, "height": 1, "pixelRatio": r}
                for n, r in entries.items()
            }
        )
    )
    return path


def test_check_index(tmp_path: Path) -> None:
    sprite_build.check_index(_index(tmp_path, {"a": 2, "b": 2}), {"a", "b"}, 2)
    with pytest.raises(sprite_build.SpriteError, match="could not be drawn: b"):
        sprite_build.check_index(_index(tmp_path, {"a": 1}), {"a", "b"}, 1)
    with pytest.raises(sprite_build.SpriteFault, match="unexpected"):
        sprite_build.check_index(_index(tmp_path, {"a": 1, "z": 1}), {"a"}, 1)
    with pytest.raises(sprite_build.SpriteFault, match="unexpected"):
        sprite_build.check_index(_index(tmp_path, {"a": 1}), {"a"}, 2)
    (tmp_path / "sprite.json").write_text("not json")
    with pytest.raises(sprite_build.SpriteFault, match="unreadable"):
        sprite_build.check_index(tmp_path / "sprite.json", {"a"}, 1)


# --- glyph_build ---------------------------------------------------------------------------


def test_build_pbf_glyphs_args() -> None:
    assert glyph_build.build_pbf_glyphs_args(Path("/t/font"), Path("/t/out")) == [
        "build_pbf_glyphs",
        "/t/font",
        "/t/out",
    ]


def test_source_filename() -> None:
    assert glyph_build.source_filename("fonts/1/source.ttf") == "source.ttf"
    assert glyph_build.source_filename("fonts/1/source.OTF") == "source.otf"
    assert glyph_build.source_filename("fonts/1/source", "Open Sans.ttf") == "source.ttf"
    with pytest.raises(glyph_build.GlyphError):
        glyph_build.source_filename("fonts/1/source.woff2", "x.woff2")
    with pytest.raises(glyph_build.GlyphError):
        glyph_build.source_filename("fonts/1/../../etc/passwd")


def test_glyph_build_prefix() -> None:
    assert glyph_build.build_prefix("f", "b") == "fonts/f/builds/b"
    assert glyph_build.build_prefix("f") != glyph_build.build_prefix("f")


def test_name_clash_rule() -> None:
    bundled = frozenset({"Noto Sans Regular", "Noto Sans Bold"})
    glyph_build.check_clash("Open Sans Regular", bundled, taken_by_ready_font=False)
    with pytest.raises(glyph_build.GlyphError) as e:
        glyph_build.check_clash("Noto Sans Regular", bundled, taken_by_ready_font=False)
    assert str(e.value) == 'A font named "Noto Sans Regular" already exists.'
    with pytest.raises(glyph_build.GlyphError, match='"Open Sans Regular" already exists'):
        glyph_build.check_clash("Open Sans Regular", bundled, taken_by_ready_font=True)
    # Exact names: another case is another font-stack name.
    glyph_build.check_clash("noto sans regular", bundled, taken_by_ready_font=False)


def test_tool_message() -> None:
    stderr = "thread panicked at main.rs:122:43:\nUnable to load font: UnknownFileFormat"
    assert "could not be read" in glyph_build.tool_message(stderr)
    assert "can't be used on maps" in glyph_build.tool_message("something else")


# --- fonts ---------------------------------------------------------------------------------


def test_glyph_ranges() -> None:
    assert len(fonts.GLYPH_RANGES) == 256
    assert fonts.GLYPH_RANGES[0] == "0-255"
    assert fonts.GLYPH_RANGES[-1] == "65280-65535"


def test_bundled_fonts_come_from_fonts_json() -> None:
    names = fonts.bundled_font_names()
    assert names == {"Noto Sans Regular", "Noto Sans Bold", "Noto Sans Italic"}
    data = json.loads((REPO / "deploy" / "fonts" / "fonts.json").read_text())
    assert {f["name"] for f in data["fonts"]} == names
    for font in data["fonts"]:
        assert font["url"].startswith("https://raw.githubusercontent.com/notofonts/")
        assert len(font["sha256"]) == 64


def test_fonts_file_from_environment(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "fonts.json"
    path.write_text(
        json.dumps({"fonts": [{"name": "X", "file": "x.ttf", "url": "u", "sha256": "s"}]})
    )
    monkeypatch.setenv("KARTA_FONTS_FILE", str(path))
    assert fonts.fonts_file() == path
    assert [f["name"] for f in fonts.load_bundled_fonts()] == ["X"]
    path.write_text(json.dumps({"fonts": [{"name": "X"}]}))
    with pytest.raises(fonts.FontError):
        fonts.load_bundled_fonts()


@pytest.mark.parametrize("name", ["Open Sans Regular", "Noto Sans CJK JP Bold", "Ünïcode Sans"])
def test_check_font_name_accepts(name: str) -> None:
    assert fonts.check_font_name(name) == name


@pytest.mark.parametrize("name", ["", " Lead", "A,B", "A/B", "A\\B", "Tab\tName", "x" * 201])
def test_check_font_name_refuses(name: str) -> None:
    with pytest.raises(fonts.FontError):
        fonts.check_font_name(name)


def _field(number: int, payload: bytes) -> bytes:
    def varint(n: int) -> bytes:
        out = b""
        while True:
            byte, n = n & 0x7F, n >> 7
            out += bytes([byte | (0x80 if n else 0)])
            if not n:
                return out

    return varint(number << 3 | 2) + varint(len(payload)) + payload


def _pbf(name: str, rng: str) -> bytes:
    # glyphs { stacks { name, range, glyphs { id: 65 (varint field) } } }
    glyph = b"\x08\x41"
    stack = _field(1, name.encode()) + _field(2, rng.encode()) + _field(3, glyph)
    return _field(1, stack)


def test_pbf_stack_name() -> None:
    assert fonts.pbf_stack_name(_pbf("Karta Test Regular", "0-255")) == (
        "Karta Test Regular",
        "0-255",
    )
    long_name = "N" * 300  # a two-byte length
    assert fonts.pbf_stack_name(_pbf(long_name, "256-511"))[0] == long_name
    with pytest.raises(fonts.FontError):
        fonts.pbf_stack_name(b"")
    with pytest.raises(fonts.FontError):
        fonts.pbf_stack_name(b"\x0a\xff")  # truncated


def _glyph_dir(tmp_path: Path, name: str, skip: str | None = None, odd: str | None = None) -> Path:
    directory = tmp_path / "source"
    directory.mkdir()
    for rng in fonts.GLYPH_RANGES:
        if rng != skip:
            (directory / f"{rng}.pbf").write_bytes(
                _pbf(odd if rng == "256-511" and odd else name, rng)
            )
    return directory


def test_read_glyph_dir(tmp_path: Path) -> None:
    name, files = fonts.read_glyph_dir(_glyph_dir(tmp_path, "Karta Test Regular"))
    assert name == "Karta Test Regular"
    assert list(files) == list(fonts.GLYPH_RANGES)


def test_read_glyph_dir_incomplete(tmp_path: Path) -> None:
    with pytest.raises(fonts.FontError, match="1 of 256 ranges missing"):
        fonts.read_glyph_dir(_glyph_dir(tmp_path, "A", skip="512-767"))


def test_read_glyph_dir_two_names(tmp_path: Path) -> None:
    with pytest.raises(fonts.FontError, match="more than one font"):
        fonts.read_glyph_dir(_glyph_dir(tmp_path, "A", odd="B"))


def test_build_glyphs_script_reads_the_same_name() -> None:
    """deploy/fonts/build_glyphs.py has its own (stdlib) reader; it must agree."""
    import importlib.util

    script = REPO / "deploy" / "fonts" / "build_glyphs.py"
    if not script.is_file():
        pytest.skip("deploy/fonts/build_glyphs.py is not in this image")
    spec = importlib.util.spec_from_file_location("build_glyphs", script)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.stack_name(_pbf("Noto Sans Bold", "0-255")) == "Noto Sans Bold"
    assert module.RANGES == list(fonts.GLYPH_RANGES)
