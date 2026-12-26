"""Storage smoke test against a real S3-compatible store (D-056).

Runs only when KARTA_TEST_STORAGE=true, with the KARTA_STORAGE_* settings and
KARTA_PUBLIC_STORAGE_URL in the environment. Every object goes under a unique
``attachments/smoke-<random>/`` key, where the worker's limited key may do all of this
(D-221), and is deleted afterwards. With KARTA_TEST_STORAGE_LIMITED=true the key must
also be refused elsewhere.

Pre-signed URLs are fetched with plain HTTP (urllib) on the public storage URL.
Where that URL is not reachable from the test (inside a container, where
``localhost`` is the container itself), set KARTA_TEST_STORAGE_PUBLIC_VIA to a
reachable base URL (e.g. ``http://rustfs:9000``): the request is sent there with
the ``Host`` header of the public URL, as a reverse proxy or port forward would.

The GDAL checks run only where ``ogrinfo`` and ``ogr2ogr`` are on PATH (the
worker image).
"""

import json
import os
import secrets
import shutil
import subprocess
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import pytest

from karta_worker.storage import MIN_PART_SIZE, Storage, StorageRefused

pytestmark = pytest.mark.skipif(
    os.environ.get("KARTA_TEST_STORAGE", "").lower() != "true",
    reason="set KARTA_TEST_STORAGE=true to run the storage smoke test",
)

MiB = 1024 * 1024


class Smoke:
    """A storage client whose keys live under one unique prefix, deleted at the end."""

    def __init__(self, storage: Storage) -> None:
        self.storage = storage
        self.base = f"attachments/smoke-{secrets.token_hex(8)}/"
        self.keys: set[str] = set()

    def key(self, name: str) -> str:
        key = self.base + name
        self.keys.add(key)
        return key


@pytest.fixture(scope="module")
def smoke() -> Iterator[Smoke]:
    s = Smoke(Storage.from_env())
    yield s
    for key in s.keys:
        s.storage.delete(key)
    for key in s.keys:
        assert not s.storage.exists(key), f"{key} was not deleted"


def http(
    method: str,
    url: str,
    data: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    """A plain HTTP request; returns status, headers (lower-case names) and body."""
    headers = dict(headers or {})
    via = os.environ.get("KARTA_TEST_STORAGE_PUBLIC_VIA")
    if via:
        parts, target = urlsplit(url), urlsplit(via)
        headers.setdefault("Host", parts.netloc)
        url = urlunsplit((target.scheme, target.netloc, parts.path, parts.query, ""))
    request = urllib.request.Request(url, data=data, headers=headers, method=method)  # noqa: S310
    try:
        with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310
            return response.status, _lower(response.headers), response.read()
    except urllib.error.HTTPError as e:
        return e.code, _lower(e.headers), e.read()


def _lower(headers: object) -> dict[str, str]:
    return {k.lower(): v for k, v in headers.items()}  # type: ignore[attr-defined]


def pattern(size: int) -> bytes:
    """Deterministic bytes where every offset is distinguishable."""
    block = bytes(range(251))  # prime length: parts never line up with it
    return (block * (size // len(block) + 1))[:size]


# --- What the key may do (D-221) ---------------------------------------------------


def test_the_key_may_do_what_the_worker_needs(smoke: Smoke) -> None:
    smoke.storage.put(smoke.key("to-read.txt"), b"x")
    assert smoke.storage.refusals() == []
    assert smoke.storage.exists("attachments/karta-check") is False


@pytest.mark.skipif(
    os.environ.get("KARTA_TEST_STORAGE_LIMITED", "").lower() != "true",
    reason="set KARTA_TEST_STORAGE_LIMITED=true where the worker has a limited key",
)
def test_a_limited_key_cannot_change_an_upload(smoke: Smoke) -> None:
    for key in ("uploads/smoke/smoke.zip", "map-images/smoke.png", "smoke.txt"):
        with pytest.raises(StorageRefused):
            smoke.storage.put(key, b"x")
    status, _, _ = http("PUT", smoke.storage.presign_put("uploads/smoke/smoke.zip", 300), data=b"x")
    assert status == 403
    with pytest.raises(StorageRefused):
        list(smoke.storage.list("map-images/"))


# --- Basic objects --------------------------------------------------------------


def test_put_get_head_delete(smoke: Smoke) -> None:
    key = smoke.key("hello.txt")
    smoke.storage.put(key, b"hello, storage", content_type="text/plain")
    assert smoke.storage.get(key) == b"hello, storage"
    meta = smoke.storage.head(key)
    assert meta["size"] == 14
    assert meta["e_tag"]
    smoke.storage.delete(key)
    assert not smoke.storage.exists(key)
    with pytest.raises(FileNotFoundError):
        smoke.storage.head(key)
    smoke.storage.delete(key)  # deleting a missing key is not an error


def test_objects_live_under_the_prefix(smoke: Smoke) -> None:
    key = smoke.key("prefix-check.txt")
    smoke.storage.put(key, b"x")
    status, _, body = http("GET", smoke.storage.presign_get(key, 60))
    assert status == 200
    assert body == b"x"
    assert urlsplit(smoke.storage.presign_get(key, 60)).path == (
        f"/{smoke.storage.settings.bucket}/{smoke.storage.settings.prefix}{key}"
    )


def test_range_get(smoke: Smoke) -> None:
    key = smoke.key("range.bin")
    data = pattern(100)
    smoke.storage.put(key, data)
    chunk = smoke.storage.get_range(key, 10, 20)  # bytes 10..19
    assert len(chunk) == 10
    assert chunk == data[10:20]


# --- Multipart upload -------------------------------------------------------------


def test_multipart_upload(smoke: Smoke, tmp_path: Path) -> None:
    key = smoke.key("multipart.bin")
    data = pattern(11 * MiB)
    path = tmp_path / "multipart.bin"
    path.write_bytes(data)

    smoke.storage.put_file(key, path, part_size=MIN_PART_SIZE)

    meta = smoke.storage.head(key)
    assert meta["size"] == len(data)
    # S3 convention: a multipart object's ETag is "<md5 of part md5s>-<part count>".
    assert meta["e_tag"] is not None
    assert meta["e_tag"].strip('"').endswith("-3"), meta["e_tag"]
    boundary = MIN_PART_SIZE
    assert (
        smoke.storage.get_range(key, boundary - 7, boundary + 9)
        == (data[boundary - 7 : boundary + 9])
    )
    tail = len(data) - 5
    assert smoke.storage.get_range(key, tail, len(data)) == data[tail:]
    assert smoke.storage.get(key) == data


def test_small_file_single_put(smoke: Smoke, tmp_path: Path) -> None:
    key = smoke.key("small.bin")
    path = tmp_path / "small.bin"
    path.write_bytes(b"small file")
    smoke.storage.put_file(key, path, content_type="application/octet-stream")
    meta = smoke.storage.head(key)
    assert meta["size"] == 10
    assert "-" not in (meta["e_tag"] or "")


# --- Pre-signed URLs ----------------------------------------------------------------


def test_presigned_get(smoke: Smoke) -> None:
    key = smoke.key("signed-get.bin")
    data = pattern(1000)
    smoke.storage.put(key, data)
    url = smoke.storage.presign_get(key, 300)
    assert url.startswith(smoke.storage.settings.public_url + "/")

    status, _, body = http("GET", url)
    assert status == 200
    assert body == data

    # A pre-signed GET also serves ranges (PMTiles clients rely on it).
    status, headers, body = http("GET", url, headers={"Range": "bytes=10-19"})
    assert status == 206
    assert body == data[10:20]
    assert headers["content-range"] == "bytes 10-19/1000"


def test_presigned_put(smoke: Smoke) -> None:
    key = smoke.key("signed-put.bin")
    data = pattern(2048)
    url = smoke.storage.presign_put(key, 300)
    status, _, body = http(
        "PUT", url, data=data, headers={"Content-Type": "application/octet-stream"}
    )
    assert status == 200, body
    assert smoke.storage.get(key) == data


def tamper(url: str) -> str:
    parts = urlsplit(url)
    query = parts.query.split("&")
    for i, item in enumerate(query):
        if item.startswith("X-Amz-Signature="):
            sig = item.split("=", 1)[1]
            query[i] = "X-Amz-Signature=" + ("0" if sig[0] != "0" else "1") + sig[1:]
    return urlunsplit(parts._replace(query="&".join(query)))


def test_tampered_signature_is_refused(smoke: Smoke) -> None:
    key = smoke.key("tampered.bin")
    smoke.storage.put(key, b"secret bytes")
    status, _, _ = http("GET", tamper(smoke.storage.presign_get(key, 300)))
    assert status == 403
    put_key = smoke.key("tampered-put.bin")
    status, _, _ = http("PUT", tamper(smoke.storage.presign_put(put_key, 300)), data=b"x")
    assert status == 403
    assert not smoke.storage.exists(put_key)


def test_signature_is_bound_to_the_key(smoke: Smoke) -> None:
    key = smoke.key("bound.bin")
    smoke.storage.put(key, b"bound")
    url = smoke.storage.presign_get(key, 300)
    other = url.replace("bound.bin", "other.bin", 1)
    status, _, _ = http("GET", other)
    assert status == 403


def test_cors_preflight_for_presigned_put(smoke: Smoke) -> None:
    origin = os.environ.get("KARTA_STORAGE_CORS_ORIGINS", "http://localhost:5173")
    origin = origin.split(",")[0].strip()
    url = smoke.storage.presign_put(smoke.key("cors.bin"), 300)
    status, headers, _ = http(
        "OPTIONS",
        url,
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "PUT",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert status in (200, 204)
    assert headers.get("access-control-allow-origin") in (origin, "*")
    assert "PUT" in headers.get("access-control-allow-methods", "").upper()


# --- GDAL /vsis3/ -------------------------------------------------------------------

needs_gdal = pytest.mark.skipif(
    shutil.which("ogrinfo") is None or shutil.which("ogr2ogr") is None,
    reason="GDAL command-line tools not on PATH (run inside the worker image)",
)

GEOJSON = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "properties": {"name": "Monas"},
            "geometry": {"type": "Point", "coordinates": [106.8272, -6.1754]},
        }
    ],
}


def gdal(storage: Storage, *args: str) -> str:
    # GDAL settings go on the command line only, never into os.environ.
    tool, rest = args[0], list(args[1:])
    result = subprocess.run(  # noqa: S603 (fixed tool names, test-controlled arguments)
        [tool, *storage.gdal_config_args(), *rest],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout


@needs_gdal
def test_gdal_reads_from_vsis3(smoke: Smoke) -> None:
    key = smoke.key("gdal/point.geojson")
    smoke.storage.put(key, json.dumps(GEOJSON).encode(), content_type="application/geo+json")
    out = gdal(smoke.storage, "ogrinfo", "-ro", "-so", "-al", smoke.storage.vsis3_path(key))
    assert "Feature Count: 1" in out


@needs_gdal
def test_gdal_writes_flatgeobuf_to_vsis3(smoke: Smoke, tmp_path: Path) -> None:
    src = smoke.key("gdal/source.geojson")
    dst = smoke.key("gdal/out.fgb")
    smoke.storage.put(src, json.dumps(GEOJSON).encode())
    gdal(
        smoke.storage,
        "ogr2ogr",
        "-f",
        "FlatGeobuf",
        # The spatial index is built in a local temporary file, not in the bucket.
        "-lco",
        f"TEMPORARY_DIR={tmp_path}",
        smoke.storage.vsis3_path(dst),
        smoke.storage.vsis3_path(src),
    )
    meta = smoke.storage.head(dst)
    assert meta["size"] > 8
    # FlatGeobuf magic bytes: "fgb", major version 3, "fgb", patch version.
    assert smoke.storage.get_range(dst, 0, 7) == b"fgb\x03fgb"
    out = gdal(smoke.storage, "ogrinfo", "-ro", "-so", "-al", smoke.storage.vsis3_path(dst))
    assert "Feature Count: 1" in out


def test_cors_preflight_refuses_other_origins(smoke: Smoke) -> None:
    url = smoke.storage.presign_put(smoke.key("cors-other.bin"), 300)
    _, headers, _ = http(
        "OPTIONS",
        url,
        headers={"Origin": "http://not-allowed.example", "Access-Control-Request-Method": "PUT"},
    )
    assert "access-control-allow-origin" not in headers


def test_expired_url_is_refused(smoke: Smoke) -> None:
    key = smoke.key("expired.bin")
    smoke.storage.put(key, b"x")
    url = smoke.storage.presign_get(key, 1)
    time.sleep(2.5)
    assert http("GET", url)[0] == 403


def test_signature_covers_the_public_host(smoke: Smoke) -> None:
    """A URL signed for the public host is refused when sent with another Host."""
    key = smoke.key("host.bin")
    smoke.storage.put(key, b"x")
    url = smoke.storage.presign_get(key, 300)
    status, _, _ = http("GET", url, headers={"Host": "other-host.example:9000"})
    assert status == 403
