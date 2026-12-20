"""Unit tests for the storage module: no network."""

from urllib.parse import parse_qs, urlsplit

import pytest

from karta_worker.storage import (
    MIN_PART_SIZE,
    Storage,
    StorageConfigError,
    StorageKeyError,
    StorageSettings,
)

SECRET = "test-secret-key-do-not-leak"  # noqa: S105 (a fake secret)

BASE_ENV = {
    "KARTA_STORAGE_ENDPOINT": "http://rustfs:9000",
    "KARTA_STORAGE_BUCKET": "karta",
    "KARTA_STORAGE_PREFIX": "dev/",
    "KARTA_STORAGE_REGION": "eu-west-1",
    "KARTA_STORAGE_ACCESS_KEY": "test-access",
    "KARTA_STORAGE_SECRET_KEY": SECRET,
    "KARTA_PUBLIC_STORAGE_URL": "http://localhost:9000",
}


def env(**overrides: str | None) -> dict[str, str]:
    result = dict(BASE_ENV)
    for name, value in overrides.items():
        if value is None:
            result.pop(name, None)
        else:
            result[name] = value
    return result


def storage(**overrides: str | None) -> Storage:
    return Storage.from_env(env(**overrides))


# --- Settings -----------------------------------------------------------------


def test_settings_from_env() -> None:
    s = StorageSettings.from_env(BASE_ENV)
    assert s.endpoint == "http://rustfs:9000"
    assert s.bucket == "karta"
    assert s.prefix == "dev/"
    assert s.region == "eu-west-1"
    assert s.public_url == "http://localhost:9000"


def test_secret_not_in_repr() -> None:
    assert SECRET not in repr(StorageSettings.from_env(BASE_ENV))


@pytest.mark.parametrize(
    "name",
    [
        "KARTA_STORAGE_ENDPOINT",
        "KARTA_STORAGE_BUCKET",
        "KARTA_STORAGE_ACCESS_KEY",
        "KARTA_STORAGE_SECRET_KEY",
        "KARTA_PUBLIC_STORAGE_URL",
    ],
)
@pytest.mark.parametrize("value", [None, "", "  "])
def test_required_settings(name: str, value: str | None) -> None:
    with pytest.raises(StorageConfigError, match=name):
        StorageSettings.from_env(env(**{name: value}))


def test_region_defaults_to_us_east_1() -> None:
    assert StorageSettings.from_env(env(KARTA_STORAGE_REGION=None)).region == "us-east-1"
    assert StorageSettings.from_env(env(KARTA_STORAGE_REGION="")).region == "us-east-1"


@pytest.mark.parametrize(
    ("value", "expected"),
    [(None, ""), ("", ""), ("dev", "dev/"), ("dev/", "dev/"), ("a/b", "a/b/")],
)
def test_prefix_normalised(value: str | None, expected: str) -> None:
    assert StorageSettings.from_env(env(KARTA_STORAGE_PREFIX=value)).prefix == expected


@pytest.mark.parametrize("value", ["/dev/", "a//b/", "../x/", "a/../b", "./a"])
def test_prefix_rejected(value: str) -> None:
    with pytest.raises(StorageConfigError, match="KARTA_STORAGE_PREFIX"):
        StorageSettings.from_env(env(KARTA_STORAGE_PREFIX=value))


@pytest.mark.parametrize(
    "value",
    [
        "rustfs:9000",
        "ftp://rustfs:9000",
        "http://",
        "http://rustfs:9000/path",
        "http://user:pw@rustfs:9000",
        "http://rustfs:9000?x=1",
        "http://rustfs:notaport",
    ],
)
def test_endpoint_rejected(value: str) -> None:
    with pytest.raises(StorageConfigError, match="KARTA_STORAGE_ENDPOINT"):
        StorageSettings.from_env(env(KARTA_STORAGE_ENDPOINT=value))


def test_endpoint_trailing_slash_removed() -> None:
    s = StorageSettings.from_env(env(KARTA_STORAGE_ENDPOINT="https://s3.example.com/"))
    assert s.endpoint == "https://s3.example.com"


def test_public_url_may_have_a_path() -> None:
    s = StorageSettings.from_env(env(KARTA_PUBLIC_STORAGE_URL="https://example.com/storage/"))
    assert s.public_url == "https://example.com/storage"


@pytest.mark.parametrize("value", ["localhost:9000", "http://u:p@x", "https://x/#f"])
def test_public_url_rejected(value: str) -> None:
    with pytest.raises(StorageConfigError, match="KARTA_PUBLIC_STORAGE_URL"):
        StorageSettings.from_env(env(KARTA_PUBLIC_STORAGE_URL=value))


@pytest.mark.parametrize("value", ["ab", "a/b"])
def test_bucket_rejected(value: str) -> None:
    with pytest.raises(StorageConfigError, match="KARTA_STORAGE_BUCKET"):
        StorageSettings.from_env(env(KARTA_STORAGE_BUCKET=value))


# --- Keys ---------------------------------------------------------------------


def test_keys_are_relative_to_the_prefix() -> None:
    s = storage()
    assert s.full_key("builds/abc/tiles.pmtiles") == "dev/builds/abc/tiles.pmtiles"
    assert storage(KARTA_STORAGE_PREFIX="").full_key("a.txt") == "a.txt"


@pytest.mark.parametrize(
    "key",
    ["", "/abs", "a/../b", "..", "../x", "a/./b", "a//b", "dir/", "a\\b", "a\nb"],
)
def test_bad_keys_rejected(key: str) -> None:
    s = storage()
    with pytest.raises(StorageKeyError):
        s.full_key(key)
    with pytest.raises(StorageKeyError):
        s.vsis3_path(key)
    with pytest.raises(StorageKeyError):
        s.presign_get(key, 60)


def test_dots_inside_names_are_fine() -> None:
    assert storage().full_key("a/..b/c..d.fgb") == "dev/a/..b/c..d.fgb"


def test_part_size_minimum() -> None:
    with pytest.raises(ValueError, match="part_size"):
        storage().put_file("x.bin", "/nonexistent", part_size=MIN_PART_SIZE - 1)


def test_range_validation() -> None:
    s = storage()
    for start, end in [(-1, 5), (5, 5), (6, 5)]:
        with pytest.raises(ValueError, match="range"):
            s.get_range("x.bin", start, end)


# --- GDAL ---------------------------------------------------------------------


def test_gdal_config_http() -> None:
    cfg = storage().gdal_config()
    assert cfg["AWS_S3_ENDPOINT"] == "rustfs:9000"
    assert cfg["AWS_HTTPS"] == "NO"
    assert cfg["AWS_VIRTUAL_HOSTING"] == "FALSE"
    assert cfg["AWS_REGION"] == "eu-west-1"
    assert cfg["AWS_ACCESS_KEY_ID"] == "test-access"
    assert cfg["AWS_SECRET_ACCESS_KEY"] == SECRET
    assert cfg["AWS_SESSION_TOKEN"] == ""
    assert all(isinstance(v, str) for v in cfg.values())


def test_gdal_config_https_without_port() -> None:
    cfg = storage(KARTA_STORAGE_ENDPOINT="https://s3.example.com").gdal_config()
    assert cfg["AWS_S3_ENDPOINT"] == "s3.example.com"
    assert cfg["AWS_HTTPS"] == "YES"


def test_gdal_config_args() -> None:
    s = storage()
    args = s.gdal_config_args()
    assert args[0::3] == ["--config"] * len(s.gdal_config())
    assert dict(zip(args[1::3], args[2::3], strict=True)) == s.gdal_config()


def test_vsis3_path() -> None:
    assert storage().vsis3_path("uploads/1/a.geojson") == "/vsis3/karta/dev/uploads/1/a.geojson"
    assert storage(KARTA_STORAGE_PREFIX="").vsis3_path("a.fgb") == "/vsis3/karta/a.fgb"


def test_gdal_config_does_not_touch_os_environ(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AWS_S3_ENDPOINT", raising=False)
    storage().gdal_config()
    import os

    assert "AWS_S3_ENDPOINT" not in os.environ


# --- Pre-signed URLs (signing is local: no network) ----------------------------


@pytest.mark.parametrize("method", ["GET", "PUT"])
def test_presigned_url_shape(method: str) -> None:
    s = storage()
    sign = s.presign_get if method == "GET" else s.presign_put
    url = sign("uploads/1/a b.geojson", 900)
    parts = urlsplit(url)
    # Public host, path-style: /bucket/prefix/key.
    assert parts.scheme == "http"
    assert parts.netloc == "localhost:9000"
    assert parts.path == "/karta/dev/uploads/1/a%20b.geojson"
    query = parse_qs(parts.query)
    assert query["X-Amz-Algorithm"] == ["AWS4-HMAC-SHA256"]
    assert query["X-Amz-Expires"] == ["900"]
    assert query["X-Amz-SignedHeaders"] == ["host"]
    assert query["X-Amz-Credential"][0].startswith("test-access/")
    assert query["X-Amz-Credential"][0].endswith("/eu-west-1/s3/aws4_request")
    assert len(query["X-Amz-Signature"][0]) == 64
    assert "X-Amz-Security-Token" not in query
    assert SECRET not in url
    assert "rustfs" not in url


def test_presigned_url_with_public_path_and_https() -> None:
    url = storage(KARTA_PUBLIC_STORAGE_URL="https://example.com/storage").presign_get("a.fgb", 60)
    assert url.startswith("https://example.com/storage/karta/dev/a.fgb?")


def test_presigned_urls_ignore_stray_aws_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AWS_SESSION_TOKEN", "stray-token")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "stray-key")
    url = storage().presign_get("a.fgb", 60)
    assert "stray" not in url
    assert "X-Amz-Security-Token" not in url


@pytest.mark.parametrize("seconds", [0, -1, 7 * 24 * 3600 + 1])
def test_presign_expiry_bounds(seconds: int) -> None:
    with pytest.raises(ValueError, match="expires_in"):
        storage().presign_put("a.fgb", seconds)
