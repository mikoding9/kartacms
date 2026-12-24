"""Object storage for the worker (D-006, D-056).

This is the only module that imports obstore. GDAL reads and writes datasets
itself through ``/vsis3/``; :meth:`Storage.gdal_config` and
:meth:`Storage.vsis3_path` give it the same settings.

Storage is endpoint + bucket + prefix + credentials, all from the environment
(rule 5). Every key passed to this module is relative to the prefix, and only the
small S3 feature set is used (rule 6): GET (with ranges), HEAD, PUT (multipart
for large files), DELETE and pre-signed URLs. Nothing here touches bucket
settings.
"""

from __future__ import annotations

import os
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Literal
from urllib.parse import urlsplit

import obstore
from obstore.exceptions import BaseError as StorageError
from obstore.store import S3Store

if TYPE_CHECKING:
    from obstore import ObjectMeta
    from obstore.store import S3Credential

__all__ = [
    "DEFAULT_PART_SIZE",
    "MIN_PART_SIZE",
    "Storage",
    "StorageConfigError",
    "StorageError",
    "StorageKeyError",
    "StorageSettings",
    "StoredObject",
]

# S3 requires every part of a multipart upload except the last to be at least 5 MiB.
MIN_PART_SIZE = 5 * 1024 * 1024
DEFAULT_PART_SIZE = 8 * 1024 * 1024
# The S3 limit for pre-signed URLs (SigV4).
MAX_PRESIGN_SECONDS = 7 * 24 * 3600


class StorageConfigError(ValueError):
    """The storage settings in the environment are missing or invalid."""


class StorageKeyError(ValueError):
    """An object key is not a valid key relative to the storage prefix."""


def _http_url(name: str, value: str, *, allow_path: bool) -> str:
    parts = urlsplit(value)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise StorageConfigError(f"{name} must be an http:// or https:// URL, got {value!r}")
    if parts.username or parts.password:
        raise StorageConfigError(f"{name} must not contain credentials")
    if parts.query or parts.fragment:
        raise StorageConfigError(f"{name} must not have a query or fragment")
    try:
        parts.port  # noqa: B018 (validates the port)
    except ValueError as e:
        raise StorageConfigError(f"{name} has an invalid port: {value!r}") from e
    path = parts.path.rstrip("/")
    if path and not allow_path:
        raise StorageConfigError(f"{name} must not have a path, got {value!r}")
    return f"{parts.scheme}://{parts.netloc}{path}"


def _prefix(value: str) -> str:
    if value.startswith("/"):
        raise StorageConfigError('KARTA_STORAGE_PREFIX must not start with "/"')
    if value and not value.endswith("/"):
        value += "/"
    if any(seg in ("", ".", "..") for seg in value.split("/")[:-1]):
        raise StorageConfigError(
            f"KARTA_STORAGE_PREFIX has an empty, '.' or '..' segment: {value!r}"
        )
    return value


@dataclass(frozen=True, slots=True)
class StorageSettings:
    """Storage settings, read from the ``KARTA_STORAGE_*`` environment variables."""

    endpoint: str
    """Where the worker reaches the store, e.g. ``http://rustfs:9000``. No path."""
    bucket: str
    prefix: str
    """Empty, or ends with ``/``. Every key is relative to it (rule 5)."""
    region: str
    access_key: str
    secret_key: str = field(repr=False)
    public_url: str
    """Where browsers reach the store (``KARTA_PUBLIC_STORAGE_URL``); pre-signed URLs use it."""

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> StorageSettings:
        env = os.environ if env is None else env

        def required(name: str) -> str:
            value = env.get(name, "").strip()
            if not value:
                raise StorageConfigError(f"{name} is not set")
            return value

        bucket = required("KARTA_STORAGE_BUCKET")
        if len(bucket) < 3 or "/" in bucket:
            raise StorageConfigError(
                f"KARTA_STORAGE_BUCKET must be a bucket name (3+ characters, no '/'), "
                f"got {bucket!r}"
            )
        return cls(
            endpoint=_http_url(
                "KARTA_STORAGE_ENDPOINT", required("KARTA_STORAGE_ENDPOINT"), allow_path=False
            ),
            bucket=bucket,
            prefix=_prefix(env.get("KARTA_STORAGE_PREFIX", "").strip()),
            region=env.get("KARTA_STORAGE_REGION", "").strip() or "us-east-1",
            access_key=required("KARTA_STORAGE_ACCESS_KEY"),
            secret_key=required("KARTA_STORAGE_SECRET_KEY"),
            public_url=_http_url(
                "KARTA_PUBLIC_STORAGE_URL", required("KARTA_PUBLIC_STORAGE_URL"), allow_path=True
            ),
        )


@dataclass(frozen=True, slots=True)
class StoredObject:
    """One object from :meth:`Storage.list`."""

    key: str
    """Relative to the storage prefix."""
    size: int
    last_modified: datetime


def _check_key(key: str) -> str:
    if not isinstance(key, str) or not key:
        raise StorageKeyError("object key must be a non-empty string")
    if key.startswith("/"):
        raise StorageKeyError(f'object key must not start with "/": {key!r}')
    if key.endswith("/"):
        raise StorageKeyError(f'object key must not end with "/": {key!r}')
    if any(seg in ("", ".", "..") for seg in key.split("/")):
        raise StorageKeyError(f"object key has an empty, '.' or '..' segment: {key!r}")
    if any(ord(c) < 0x20 or c == "\x7f" or c == "\\" for c in key):
        raise StorageKeyError(f"object key has a control character or backslash: {key!r}")
    return key


def _make_store(settings: StorageSettings, endpoint: str) -> S3Store:
    # obstore also reads AWS_* variables from the environment. A static credential
    # provider keeps a stray AWS_SESSION_TOKEN (or profile) from being mixed in.
    credential: S3Credential = {
        "access_key_id": settings.access_key,
        "secret_access_key": settings.secret_key,
        "token": None,
        "expires_at": None,
    }
    return S3Store(
        settings.bucket,
        endpoint=endpoint,
        region=settings.region,
        credential_provider=lambda: credential,
        # Path-style (endpoint/bucket/key): works with any S3-compatible store.
        virtual_hosted_style_request=False,
        # Explicit, so stray AWS_* variables in the environment cannot change them.
        skip_signature=False,
        request_payer=False,
        client_options={"allow_http": endpoint.startswith("http://")},
    )


class Storage:
    """The worker's object store. Keys are relative to the configured prefix."""

    def __init__(self, settings: StorageSettings) -> None:
        self.settings = settings
        self._store = _make_store(settings, settings.endpoint)
        # Signing is local, but the host is part of the signature: sign with a store
        # configured on the URL the client will actually use.
        self._public_store = _make_store(settings, settings.public_url)

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Storage:
        return cls(StorageSettings.from_env(env))

    def full_key(self, key: str) -> str:
        """The key in the bucket: the prefix followed by ``key``."""
        return self.settings.prefix + _check_key(key)

    # --- Objects --------------------------------------------------------------

    def put(self, key: str, data: bytes, content_type: str | None = None) -> None:
        """Store ``data`` at ``key`` in one PUT."""
        attributes = {"Content-Type": content_type} if content_type else None
        obstore.put(
            self._store, self.full_key(key), data, attributes=attributes, use_multipart=False
        )

    def put_file(
        self,
        key: str,
        path: str | os.PathLike[str],
        content_type: str | None = None,
        *,
        part_size: int = DEFAULT_PART_SIZE,
        max_concurrency: int = 4,
    ) -> None:
        """Upload a local file, streamed from disk.

        A file larger than ``part_size`` goes up as a multipart upload; a smaller
        one in a single PUT. Either way the object appears whole or not at all.
        """
        if part_size < MIN_PART_SIZE:
            raise ValueError(f"part_size must be at least {MIN_PART_SIZE} bytes (S3 minimum)")
        attributes = {"Content-Type": content_type} if content_type else None
        obstore.put(
            self._store,
            self.full_key(key),
            Path(path),
            attributes=attributes,
            chunk_size=part_size,
            max_concurrency=max_concurrency,
        )

    def get(self, key: str) -> bytes:
        return obstore.get(self._store, self.full_key(key)).bytes().to_bytes()

    def get_range(self, key: str, start: int, end: int) -> bytes:
        """Bytes ``start`` up to but not including ``end`` (like ``data[start:end]``)."""
        if start < 0 or end <= start:
            raise ValueError("range must satisfy 0 <= start < end")
        return obstore.get_range(self._store, self.full_key(key), start=start, end=end).to_bytes()

    def head(self, key: str) -> ObjectMeta:
        """Size, ETag and last-modified time. Raises ``FileNotFoundError`` if absent."""
        return obstore.head(self._store, self.full_key(key))

    def exists(self, key: str) -> bool:
        try:
            self.head(key)
        except FileNotFoundError:
            return False
        return True

    def delete(self, key: str) -> None:
        """Delete ``key``. Deleting a missing key is not an error."""
        obstore.delete(self._store, self.full_key(key))

    def list(self, prefix: str) -> Iterator[StoredObject]:
        """The objects whose key starts with ``prefix`` (relative to the storage prefix).

        ``prefix`` names a "directory" and ends with ``/``, e.g. ``builds/``.
        Keys come back relative to the storage prefix, like every key here.
        """
        if not prefix.endswith("/"):
            raise StorageKeyError(f'list prefix must end with "/": {prefix!r}')
        full = self.full_key(prefix[:-1]) + "/"
        strip = len(self.settings.prefix)
        for chunk in obstore.list(self._store, prefix=full, chunk_size=1000):
            for meta in chunk:
                path = str(meta["path"])
                if not path.startswith(full):  # pragma: no cover (the store filtered)
                    continue
                yield StoredObject(
                    key=path[strip:], size=int(meta["size"]), last_modified=meta["last_modified"]
                )

    # --- Pre-signed URLs ------------------------------------------------------

    def _presign(self, method: Literal["GET", "PUT"], key: str, expires_in: int) -> str:
        if not 1 <= expires_in <= MAX_PRESIGN_SECONDS:
            raise ValueError(f"expires_in must be 1..{MAX_PRESIGN_SECONDS} seconds")
        return obstore.sign(
            self._public_store, method, self.full_key(key), timedelta(seconds=expires_in)
        )

    def presign_get(self, key: str, expires_in: int) -> str:
        """A pre-signed GET URL on the public storage URL."""
        return self._presign("GET", key, expires_in)

    def presign_put(self, key: str, expires_in: int) -> str:
        """A pre-signed PUT URL on the public storage URL (no Content-Type is signed)."""
        return self._presign("PUT", key, expires_in)

    # --- GDAL (/vsis3/) -------------------------------------------------------

    def gdal_config(self) -> dict[str, str]:
        """GDAL configuration options for ``/vsis3/`` from the same settings.

        Pass them as ``--config KEY VALUE`` (or as a subprocess's environment);
        never set them in ``os.environ`` globally.
        """
        endpoint = urlsplit(self.settings.endpoint)
        return {
            "AWS_S3_ENDPOINT": endpoint.netloc,
            "AWS_HTTPS": "YES" if endpoint.scheme == "https" else "NO",
            "AWS_VIRTUAL_HOSTING": "FALSE",
            "AWS_REGION": self.settings.region,
            "AWS_DEFAULT_REGION": self.settings.region,
            "AWS_ACCESS_KEY_ID": self.settings.access_key,
            "AWS_SECRET_ACCESS_KEY": self.settings.secret_key,
            # Only these credentials: no stray session token, no anonymous access.
            "AWS_SESSION_TOKEN": "",
            "AWS_NO_SIGN_REQUEST": "NO",
            # Do not list the "directory" before opening a file.
            "GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",
            # Writing to /vsis3/ streams a multipart upload; same part size as obstore (MB).
            "VSIS3_CHUNK_SIZE": str(DEFAULT_PART_SIZE // (1024 * 1024)),
        }

    def gdal_config_args(self) -> list[str]:
        """:meth:`gdal_config` as ``--config KEY VALUE`` command-line arguments."""
        args: list[str] = []
        for name, value in self.gdal_config().items():
            args += ["--config", name, value]
        return args

    def vsis3_path(self, key: str) -> str:
        """The GDAL path of ``key``: ``/vsis3/{bucket}/{prefix}{key}``."""
        return f"/vsis3/{self.settings.bucket}/{self.full_key(key)}"
