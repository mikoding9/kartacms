"""Build the bundled fonts' glyph PBFs (D-064). Python standard library only.

    python3 -I deploy/fonts/build_glyphs.py --cache <dir> --out <glyphs dir> [--download]

Reads ``fonts.json`` next to this file. Each TTF is taken from ``--cache`` when its
sha256 matches, otherwise downloaded (with ``--download``) and checked; a file
whose checksum does not match is never used. The fonts are then copied as
``<font name>.ttf`` and passed to ``build_pbf_glyphs``, which names each output
directory after the file. Every PBF must carry that same font-stack name and
all 256 ranges must exist, or the script fails.

Output: ``<out>/<Font Name>/<start>-<end>.pbf``. Directories of other fonts in
``<out>`` are left alone. Used by ``scripts/build-glyphs.sh`` (development) and
by the glyph stage of ``apps/karta-app/Dockerfile``.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

FONTS_JSON = Path(__file__).with_name("fonts.json")
RANGES = [f"{start}-{start + 255}" for start in range(0, 65536, 256)]
MAX_FONT_BYTES = 20 * 1024 * 1024
# Seconds before each new try, when the server is busy or the connection breaks.
WAITS = (2, 5, 15, 30, 60)
SAFE_NAME = re.compile(r"^[A-Za-z0-9 ]{1,100}$")
SAFE_FILE = re.compile(r"^[A-Za-z0-9._-]{1,100}\.ttf$")


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fetch(url: str, dest: Path, expected: str) -> None:
    for wait in (*WAITS, None):
        try:
            return fetch_once(url, dest, expected)
        except (OSError, http.client.HTTPException) as error:
            # An answer such as 404 stays the same; 429 and 5xx pass, and so does the
            # 403 that GitHub gives when it is asked too often.
            final = isinstance(error, urllib.error.HTTPError) and not (
                error.code in (403, 429) or error.code >= 500
            )
            if final or wait is None:
                sys.exit(f"could not download {url}: {error}")
            print(f"{error}; trying again in {wait} s", flush=True)
            time.sleep(wait)


def fetch_once(url: str, dest: Path, expected: str) -> None:
    if not url.startswith("https://"):
        sys.exit(f"refusing a non-https font URL: {url}")
    tmp = dest.with_suffix(".part")
    with urllib.request.urlopen(url, timeout=60) as response, tmp.open("wb") as out:  # noqa: S310
        size = 0
        while chunk := response.read(1 << 16):
            size += len(chunk)
            if size > MAX_FONT_BYTES:
                tmp.unlink()
                sys.exit(f"{url} is larger than {MAX_FONT_BYTES} bytes")
            out.write(chunk)
    actual = sha256(tmp)
    if actual != expected:
        tmp.unlink()
        sys.exit(f"checksum mismatch for {url}: expected {expected}, got {actual}")
    tmp.replace(dest)


def varint(data: bytes, pos: int) -> tuple[int, int]:
    result = shift = 0
    while True:
        byte = data[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, pos
        shift += 7


def first_len_field(data: bytes, number: int) -> bytes | None:
    """The first length-delimited field ``number`` of a protobuf message."""
    pos = 0
    while pos < len(data):
        key, pos = varint(data, pos)
        wire = key & 7
        if wire == 0:
            _, pos = varint(data, pos)
        elif wire == 2:
            length, pos = varint(data, pos)
            if key >> 3 == number:
                return data[pos : pos + length]
            pos += length
        elif wire == 1:
            pos += 8
        elif wire == 5:
            pos += 4
        else:
            return None
    return None


def stack_name(pbf: bytes) -> str | None:
    """``glyphs.stacks[0].name``."""
    stack = first_len_field(pbf, 1)
    name = first_len_field(stack, 1) if stack is not None else None
    return name.decode("utf-8") if name is not None else None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--cache", type=Path, required=True, help="where the TTFs are kept")
    parser.add_argument("--out", type=Path, required=True, help="the glyphs directory")
    parser.add_argument("--download", action="store_true", help="download missing TTFs")
    parser.add_argument("--tool", default="build_pbf_glyphs")
    args = parser.parse_args()

    fonts = json.loads(FONTS_JSON.read_text(encoding="utf-8"))["fonts"]
    args.cache.mkdir(parents=True, exist_ok=True)
    args.out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="karta-fonts-") as tmp:
        staging, built = Path(tmp, "fonts"), Path(tmp, "glyphs")
        staging.mkdir()
        for font in fonts:
            name, file, expected = font["name"], font["file"], font["sha256"].lower()
            if not SAFE_NAME.match(name) or not SAFE_FILE.match(file):
                sys.exit(f"fonts.json: unexpected name or file: {name!r}, {file!r}")
            cached = args.cache / file
            if not (cached.is_file() and sha256(cached) == expected):
                if not args.download:
                    sys.exit(f"{cached} is missing or does not match its sha256 (use --download)")
                print(f"downloading {font['url']}")
                fetch(font["url"], cached, expected)
            shutil.copyfile(cached, staging / f"{name}.ttf")

        subprocess.run([args.tool, str(staging), str(built)], check=True, timeout=600)  # noqa: S603

        for font in fonts:
            name = font["name"]
            directory = built / name
            for rng in RANGES:
                path = directory / f"{rng}.pbf"
                if not path.is_file():
                    sys.exit(f"{name}: range {rng} was not built")
                found = stack_name(path.read_bytes())
                if found != name:
                    sys.exit(f"{name}: {rng}.pbf names the font {found!r}, not {name!r}")
            target = args.out / name
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(directory, target)
            print(f"built {name}: {len(RANGES)} ranges")


if __name__ == "__main__":
    main()
