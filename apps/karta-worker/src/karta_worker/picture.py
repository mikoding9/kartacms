"""Make the versions of a photo that people see (D-187), in a process of its own.

Run by ``attachment_process``: ``python -I -m karta_worker.picture <format> <original>
<large.webp> <small.webp>``. The original is untrusted, so whatever it does to the
decoder, it does here: the process has a memory limit and its caller a timeout.

**The worker's own process never imports this module or Pillow.** That keeps a
decoder's crash out of it, and lets a worker start on an image without Pillow.

A JSON line on stdout says ``{"width", "height"}``, the size of the upright original,
or ``{"refused": "<a message for people>"}``. Any other end is a fault of ours.
"""

import io
import json
import mmap
import re
import resource
import sys

from PIL import Image, ImageCms

LARGE, SMALL = 2000, 400
MAX_PIXELS = 50_000_000
# Its decoder holds the picture several times, so it takes twice the memory of a PNG.
MAX_WEBP_PIXELS = 25_000_000
# A progressive JPEG goes over the whole picture again with each scan. Cameras and programs
# write a few dozen at most. Empty ones cost nothing to write, and time to read.
MAX_SCANS = 200
QUALITY = 82
# Of address space. The largest pictures allowed take up to 0.5 GB as JPEG, 0.7 GB as PNG
# (with one colour that means transparent) and 0.55 GB as WebP.
MEMORY_LIMIT = 896 * 1024**2

UNREADABLE = "The picture can't be read. It may be damaged or incomplete."
TOO_MUCH_MEMORY = "The picture takes too much memory to open. Save it again as JPEG, or smaller."

TOO_MANY_SCANS = "The picture is saved in a way that takes too long to read. Save it again as JPEG."

# Within a scan's data FF is followed by 00, or by one of D0 to D7, which go on with it.
_MARKER = re.compile(rb"\xff[\x01-\xcf\xd8-\xfe]")

ORIENTATION = 0x0112
UPRIGHT = {
    2: Image.Transpose.FLIP_LEFT_RIGHT,
    3: Image.Transpose.ROTATE_180,
    4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE,
    6: Image.Transpose.ROTATE_270,
    7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_90,
}
SIDEWAYS = (5, 6, 7, 8)
# A colour profile's own colour space -> the mode its pixels must have.
PROFILE_MODES = {"RGB": "RGB", "GRAY": "L", "CMYK": "CMYK"}


class Refused(Exception):
    """The picture can't be used; the message is for people."""


def webp_size(head: bytes) -> tuple[int, int] | None:
    """Width and height from a WebP's first 30 bytes; None when they don't say."""
    kind = head[12:16]
    if len(head) < 30:
        return None
    if kind == b"VP8X":
        return (
            int.from_bytes(head[24:27], "little") + 1,
            int.from_bytes(head[27:30], "little") + 1,
        )
    if kind == b"VP8L":
        bits = int.from_bytes(head[21:25], "little")
        return (bits & 0x3FFF) + 1, (bits >> 14 & 0x3FFF) + 1
    if kind == b"VP8 ":
        return (
            int.from_bytes(head[26:28], "little") & 0x3FFF,
            int.from_bytes(head[28:30], "little") & 0x3FFF,
        )
    return None


def check_size(size: tuple[int, int], form: str) -> None:
    pixels = size[0] * size[1]
    limit = MAX_WEBP_PIXELS if form == "WEBP" else MAX_PIXELS
    if pixels > limit:
        advice = "Save it as JPEG" if limit < pixels <= MAX_PIXELS else "Make it smaller"
        # Rounded up, so that one just above the limit doesn't read as the limit.
        raise Refused(
            f"The picture has {-(-pixels // 1_000_000)} megapixels, "
            f"and a {form} file can have at most {limit // 1_000_000}. {advice} and add it again."
        )


def check_scans(original: str) -> None:
    """Counts a JPEG's scans, without decoding, as the decoder will find them."""
    with open(original, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
        at, scans = 2, 0
        # What lies between two markers is skipped, as the decoder does.
        while (marker := _MARKER.search(data, at)) is not None:
            kind, at = data[marker.start() + 1], marker.end()
            if kind == 0xD9:  # the end: a phone may put a film or a second picture behind it
                return
            if kind in (0x01, 0xD8):  # these have no length
                continue
            if kind == 0xDA:
                scans += 1
                if scans > MAX_SCANS:
                    raise Refused(TOO_MANY_SCANS)
            at += max(2, int.from_bytes(data[at : at + 2], "big"))


def orientation(im: Image.Image) -> int:
    """How the camera was held (EXIF), 1 when the file doesn't say or says it badly."""
    try:
        value = im.getexif().get(ORIENTATION, 1)
    except Exception:  # broken EXIF doesn't make a picture unusable
        return 1
    return value if value in UPRIGHT else 1


def plain_mode(im: Image.Image) -> Image.Image:
    """8 bits per channel and no palette, so that it can be made smaller."""
    if im.mode.startswith("I;16"):
        grey = im.point(lambda v: v / 257).convert("L")
        # One 16-bit value that means transparent: it names no 8-bit one.
        grey.info.pop("transparency", None)
        return grey
    if im.mode in ("RGB", "L", "CMYK") and "transparency" not in im.info:
        return im
    if im.mode in ("RGBA", "LA"):
        return im
    if im.has_transparency_data:
        return im.convert("RGBA")
    return im.convert("RGB")


def to_srgb(im: Image.Image, profile: bytes | None) -> Image.Image:
    """RGB or RGBA in sRGB, which is how a file without a profile is shown."""
    alpha = im.getchannel("A") if im.mode in ("RGBA", "LA") else None
    colours = im.convert("RGB" if im.mode == "RGBA" else "L") if alpha is not None else im
    out = None
    if profile:
        try:
            source = ImageCms.ImageCmsProfile(io.BytesIO(profile))
            mode = PROFILE_MODES.get(source.profile.xcolor_space.strip())
            if mode == "RGB" and colours.mode == "L":  # a grey picture made in a photo editor
                colours = colours.convert("RGB")
            if mode == colours.mode:
                out = ImageCms.profileToProfile(
                    colours, source, ImageCms.createProfile("sRGB"), outputMode="RGB"
                )
        except ImageCms.PyCMSError, OSError, ValueError, TypeError:
            out = None  # a broken profile is ignored, as browsers do
    if out is None:
        out = colours.convert("RGB")
    if alpha is not None:
        out.putalpha(alpha)
    return out


def save(im: Image.Image, path: str) -> None:
    # Pillow may write what `info` holds; nothing of the original may pass (D-187).
    im.info = {}
    im.save(path, "WEBP", quality=QUALITY, method=4, exif=b"", xmp=b"", icc_profile=b"")


def shrink(im: Image.Image, side: int) -> None:
    """Fits the picture into a square, in place. Never makes it larger."""
    im.thumbnail((side, side), Image.Resampling.LANCZOS)


def read(form: str, original: str) -> tuple[Image.Image, tuple[int, int]]:
    """The upright picture in sRGB, at most LARGE; and the size it came in, upright."""
    if form == "WEBP":
        # Pillow's WebP decoder asks for the whole canvas before it tells the size.
        with open(original, "rb") as f:
            size = webp_size(f.read(30))
        if size is None:
            raise Refused(UNREADABLE)
        check_size(size, form)
    if form == "JPEG":
        check_scans(original)
    # Only the format the caller found; no other decoder ever sees the file.
    with Image.open(original, formats=[form]) as im:
        width, height = im.size
        check_size((width, height), form)
        profile = im.info.get("icc_profile")
        if form == "JPEG":
            # The decoder itself leaves out detail that would be thrown away: less memory
            # and time. Twice the size, so that the rest is made smaller well.
            scale = min(1.0, 2 * LARGE / max(width, height))
            im.draft(None, (max(1, int(width * scale)), max(1, int(height * scale))))
        im.load()  # an animated one shows its first picture
        turn = orientation(im)
        small = plain_mode(im)
        shrink(small, LARGE)
        if turn in UPRIGHT:
            small = small.transpose(UPRIGHT[turn])
        if turn in SIDEWAYS:
            width, height = height, width
        return to_srgb(small, profile), (width, height)


def main(form: str, original: str, large: str, small: str) -> dict[str, object]:
    # The size is checked by `check_size`, with a message; Pillow's own check would warn.
    Image.MAX_IMAGE_PIXELS = None
    try:
        im, (width, height) = read(form, original)
    except Refused as e:
        return {"refused": str(e)}
    except MemoryError:
        return {"refused": TOO_MUCH_MEMORY}
    except Exception as e:  # Pillow's decoders raise nearly everything
        print(f"{type(e).__name__}: {e}", file=sys.stderr)
        return {"refused": UNREADABLE}
    save(im, large)
    shrink(im, SMALL)
    save(im, small)
    return {"width": width, "height": height}


if __name__ == "__main__":
    if sys.platform == "linux":  # the image; macOS has no such limit
        resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT, MEMORY_LIMIT))
    print(json.dumps(main(*sys.argv[1:])))
