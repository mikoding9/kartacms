"""cleanup: delete superseded builds, expired exports, orphaned files and retired tables.

Decisions D-052, D-081, D-100, D-117, D-123, D-145, D-157, D-177, D-181,
D-187 and D-190.

Runs on the Hatchet cron in ``KARTA_CLEANUP_CRON`` (hourly by default, ``off``
for none) and records its own job row of type ``cleanup`` with no layer.

1. **Superseded builds**: a build whose ``superseded_at`` is older than the
   grace period and that no layer points at. Its files (a raster build has
   two, the COG and the tiles, D-102) are deleted first, then its row, each
   in a short step of its own; a file already gone is fine. A deleted
   layer's builds are among these: karta-app supersedes them at the
   deletion and their ``layer_id`` becomes null (D-081).
2. **Orphaned files**: objects under ``builds/`` named
   ``<layer id>/<build id>.pmtiles`` or ``.tif`` with no ``builds`` row
   (a build that failed, was cancelled or crashed), once their last-modified
   time is older than the grace period. Keys that do not parse are logged and
   left alone.
3. **Exports** (D-100): an export whose ``expires_at`` has passed (deleting
   one through the API sets it to now), or whose layer or requester is gone
   (``layer_id`` or ``requested_by`` null), at once. Never one whose job is
   still queued or running. Its file is deleted first, then its row.
4. **Orphaned export files**: objects under ``exports/`` named
   ``<export id>/<filename>`` with no ``exports`` row, once older than the
   grace period.
5. **Retired tables** (D-117): the table a vector re-ingest replaced, listed in
   ``karta.retired_tables``, once its ``retired_at`` is older than the grace
   period and no layer points at it. Only tables in the data schema are
   dropped (``DROP TABLE IF EXISTS``, quoted identifiers), then the row is
   deleted, in one short transaction per table. Rows naming another schema
   are left alone.
6. **Orphaned thumbnails** (D-123): objects named ``thumbnails/<id>`` that
   no ``thumbnail_id`` of ``karta.layers``, ``karta.maps`` or
   ``karta.basemaps`` points at, once their last-modified time is older than the grace period. A new
   thumbnail always gets a new key, so the one it replaced becomes such an
   orphan. A storage error on one object is logged and counted
   (``thumbnail_errors``), and the run goes on. So do the catalogue's own
   pictures (D-199), ``catalogue/<name>``, that its setting doesn't name.
7. **Unused icon, sprite and font files** (D-157): an icon's SVG or a font's
   source that no row points at, and the files of a sprite or glyph build that
   is not the current one. Only once the file is older than the grace period,
   the set or font is gone or has not changed for the grace period (a file's
   date is when it was built, not when it was replaced), and no build of it is
   queued or running. Keys that do not parse are logged and left alone. Storage
   errors are logged and counted (``asset_errors``), and the run goes on.
8. **Old audit events** (D-145): rows of ``karta.audit_events`` older than
   ``KARTA_AUDIT_RETENTION_DAYS`` (365 by default; ``0`` keeps them forever),
   in one statement. Skipped in a scoped run (tests).
9. **Old webhook deliveries** (D-177): rows of ``karta.webhook_deliveries``
   made more than 30 days ago, but never one that is still to be sent. Skipped
   in a scoped run (tests).
10. **Old edit history** (D-181): rows of ``karta.feature_edits`` older than
   ``KARTA_EDIT_HISTORY_DAYS`` (365 by default; ``0`` keeps them forever), the
   same way.
11. **Attachments** (D-186, D-187): deleted more than 30 days ago; those of a
   deleted layer, or that no longer belong to a feature because the layer's data
   was replaced, after the grace period; and those that never became ready, a
   day after their last change, unless a job for them is still open. The files
   go first, then the row, with the row locked, so that nobody restores one
   halfway.
12. **Orphaned attachment files**: objects named
   ``attachments/<layer id>/<attachment id>/<file>`` that no row points at, also
   beside those of an attachment that is in use, once older than the grace period and
   when no job for the attachment is open and no import adds photos to the layer.
13. **Imports of photos** (D-190): one that is adding files and has no open job any more
   ends as failed. One that nobody answered for a day, or whose zip was never read, goes
   with its zip, unless a job for it is open; while its zip is being sent, karta-app
   watches over it. The row of a finished one goes 30 days after its end; what it added
   stays. Zips that no import waits for go after the grace period: the file is deleted
   and the upload aborted, and its row goes 8 days later, when nothing can arrive for it
   any more. Storage errors in steps 11 to 13 are logged and counted
   (``attachment_errors``), and the run goes on.

The grace period (``KARTA_BUILD_GRACE_PERIOD``, 24 hours by default) must be
at least the catalog-cache TTL and the signed-URL lifetime, so no replica and
no signed URL can still point at a file when it goes, and no replica's
catalog cache, running export or build can still read a retired table. The worker refuses to
start otherwise (:func:`check_settings`).

The job row is checked between items, so a cancel stops the run.
"""

from __future__ import annotations

import json
import logging
import os
import re
import uuid
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import psycopg
from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import sql

from karta_worker import messages
from karta_worker.attachment_imports import DROP_ZIP_SQL
from karta_worker.attachments import BELONGS_SQL
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord
from karta_worker.schedule import crons_from_env
from karta_worker.storage import Storage
from karta_worker.tasks import attachment_import

log = logging.getLogger(__name__)

TASK_NAME = "cleanup"
JOB_TYPE = "cleanup"
EXECUTION_TIMEOUT = timedelta(minutes=30)
BUILDS_PREFIX = "builds/"
EXPORTS_PREFIX = "exports/"
THUMBNAILS_PREFIX = "thumbnails/"
CATALOGUE_PREFIX = "catalogue/"
SPRITES_PREFIX = "sprites/"
FONTS_PREFIX = "fonts/"
ATTACHMENTS_PREFIX = "attachments/"

CRON_ENV = "KARTA_CLEANUP_CRON"
DEFAULT_CRON = "0 * * * *"
GRACE_ENV = "KARTA_BUILD_GRACE_PERIOD"
DEFAULT_GRACE = "24h"
CATALOG_TTL_ENV = "KARTA_CATALOG_TTL_SECONDS"
DEFAULT_CATALOG_TTL = 60
SIGNED_URL_TTL_ENV = "KARTA_SIGNED_URL_TTL_SECONDS"
DEFAULT_SIGNED_URL_TTL = 300
AUDIT_RETENTION_ENV = "KARTA_AUDIT_RETENTION_DAYS"
DEFAULT_AUDIT_RETENTION_DAYS = 365
EDIT_HISTORY_ENV = "KARTA_EDIT_HISTORY_DAYS"
DEFAULT_EDIT_HISTORY_DAYS = 365

_DURATION = re.compile(r"^(\d+)\s*([smhd]?)$")
_UNITS = {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}
_UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_BUILD_KEY = re.compile(rf"^{re.escape(BUILDS_PREFIX)}({_UUID})/({_UUID})\.(?:pmtiles|tif)$")
_EXPORT_KEY = re.compile(rf"^{re.escape(EXPORTS_PREFIX)}({_UUID})/[^/]+$")
_THUMBNAIL_KEY = re.compile(rf"^{re.escape(THUMBNAILS_PREFIX)}({_UUID})$")
_CATALOGUE_IMAGE_KEY = re.compile(rf"^{re.escape(CATALOGUE_PREFIX)}({_UUID}\.(?:png|jpg|webp))$")
_ATTACHMENT_KEY = re.compile(rf"^{re.escape(ATTACHMENTS_PREFIX)}{_UUID}/({_UUID})/[^/]+$")
# Group 1 is what a row points at (the whole key of an icon or a font's source, the
# directory of a build), group 2 the set or font.
_SPRITE_KEYS = (
    re.compile(rf"({re.escape(SPRITES_PREFIX)}({_UUID})/icons/{_UUID}\.svg)"),
    re.compile(rf"({re.escape(SPRITES_PREFIX)}({_UUID})/builds/{_UUID})/[^/]+"),
)
_FONT_KEYS = (
    re.compile(rf"({re.escape(FONTS_PREFIX)}({_UUID})/source\.(?:ttf|otf))"),
    re.compile(rf"({re.escape(FONTS_PREFIX)}({_UUID})/builds/{_UUID})/\d+-\d+\.pbf"),
)

INSERT_JOB_SQL = """
INSERT INTO karta.jobs (id, type, status, payload, hatchet_run_id, started_at)
VALUES (%s, %s, 'running', %s::jsonb, %s, now())
"""
SUPERSEDED_SQL = """
SELECT b.id, b.storage_key, b.tiles_key FROM karta.builds b
WHERE b.superseded_at IS NOT NULL
  AND b.superseded_at <= now() - make_interval(secs => %(grace)s)
  AND NOT EXISTS (SELECT 1 FROM karta.layers l WHERE l.current_build_id = b.id)
  AND (%(layers)s::uuid[] IS NULL OR b.layer_id = ANY(%(layers)s::uuid[]))
ORDER BY b.superseded_at
"""
# Builds whose layer was deleted without kartaCMS superseding them (by SQL
# outside kartaCMS, say): their grace period starts when cleanup first sees them.
SUPERSEDE_DETACHED_SQL = """
UPDATE karta.builds SET superseded_at = now()
WHERE layer_id IS NULL AND superseded_at IS NULL
"""
DELETE_BUILD_SQL = """
DELETE FROM karta.builds b
WHERE b.id = %s AND b.superseded_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM karta.layers l WHERE l.current_build_id = b.id)
"""
KNOWN_BUILDS_SQL = "SELECT id FROM karta.builds WHERE id = ANY(%s::uuid[])"
# Expired, deleted (expires_at = now()) or orphaned by its layer or user (D-100);
# never while its job may still write the file.
_EXPORT_GONE = """
(e.expires_at <= now() OR e.layer_id IS NULL OR e.requested_by IS NULL)
AND NOT EXISTS (
  SELECT 1 FROM karta.jobs j WHERE j.id = e.job_id AND j.status IN ('queued', 'running')
)
"""
EXPORTS_SQL = f"""
SELECT e.id, e.storage_key FROM karta.exports e
WHERE {_EXPORT_GONE}
  AND (%(exports)s::uuid[] IS NULL OR e.id = ANY(%(exports)s::uuid[]))
ORDER BY e.expires_at
"""  # noqa: S608 (fixed text, no input)
DELETE_EXPORT_SQL = f"DELETE FROM karta.exports e WHERE e.id = %s AND {_EXPORT_GONE}"  # noqa: S608
KNOWN_EXPORTS_SQL = "SELECT id FROM karta.exports WHERE id = ANY(%s::uuid[])"
# Thumbnails a layer, a map or a basemap points at (D-123, D-198).
KNOWN_THUMBNAILS_SQL = """
SELECT thumbnail_id AS id FROM karta.layers WHERE thumbnail_id = ANY(%(ids)s::uuid[])
UNION
SELECT thumbnail_id AS id FROM karta.maps WHERE thumbnail_id = ANY(%(ids)s::uuid[])
UNION
SELECT thumbnail_id AS id FROM karta.basemaps WHERE thumbnail_id = ANY(%(ids)s::uuid[])
"""
# Pictures the catalogue's setting names, under whatever field (D-199).
KNOWN_CATALOGUE_IMAGES_SQL = """
SELECT n.name AS id FROM unnest(%(ids)s::text[]) AS n(name)
WHERE EXISTS (
  SELECT 1 FROM karta.instance_settings s
  WHERE s.key = 'catalogue' AND position(n.name IN s.value::text) > 0
)
"""
# Icon, sprite and font files that may go (D-157). Each query answers with the targets
# that are free, so anything it does not name is kept. A file's date is when it was
# built, not when it was replaced, so a set or font that changed after the cutoff keeps
# all its files. Ids in a payload are as the API got them, perhaps in capitals.
UNUSED_SPRITES_SQL = """
SELECT c.target FROM unnest(%(owners)s::uuid[], %(targets)s::text[]) AS c(owner, target)
WHERE NOT EXISTS (SELECT 1 FROM karta.icons i WHERE i.storage_key = c.target)
  AND NOT EXISTS (
    SELECT 1 FROM karta.sprite_sets s
    WHERE rtrim(s.storage_prefix, '/') = c.target
       OR (s.id = c.owner AND s.updated_at > %(cutoff)s)
  )
  AND NOT EXISTS (
    SELECT 1 FROM karta.jobs j
    WHERE j.type = 'sprite_build' AND j.status IN ('queued', 'running')
      AND lower(j.payload ->> 'sprite_set_id') = c.owner::text
  )
"""
UNUSED_FONTS_SQL = """
SELECT c.target FROM unnest(%(owners)s::uuid[], %(targets)s::text[]) AS c(owner, target)
WHERE NOT EXISTS (
    SELECT 1 FROM karta.fonts f
    WHERE f.source_key = c.target
       OR rtrim(f.storage_prefix, '/') = c.target
       OR (f.id = c.owner AND f.updated_at > %(cutoff)s)
  )
  AND NOT EXISTS (
    SELECT 1 FROM karta.jobs j
    WHERE j.type = 'glyph_build' AND j.status IN ('queued', 'running')
      AND lower(j.payload ->> 'font_id') = c.owner::text
  )
"""
# The audit log (D-145): karta-app only appends; the worker deletes old rows.
DELETE_AUDIT_SQL = "DELETE FROM karta.audit_events WHERE at < now() - make_interval(days => %s)"
# Webhook deliveries (D-177). The worker may read only these two columns. A pending one
# is locked by changes that add to it, so it is left alone, which also avoids waiting.
WEBHOOK_DELIVERY_DAYS = 30
DELETE_DELIVERIES_SQL = """
DELETE FROM karta.webhook_deliveries
WHERE status <> 'pending' AND created_at < now() - make_interval(days => %s)
"""
# The edit history (D-181), as for the audit log. Its created_at is all the worker reads of it.
DELETE_EDITS_SQL = (
    "DELETE FROM karta.feature_edits WHERE created_at < now() - make_interval(days => %s)"
)
# Attachments (D-186, D-187). `layers` limits a run to some layers by the key, because
# the row of a deleted layer no longer names it.
ATTACHMENT_KEEP_DAYS = 30
ATTACHMENT_UNFINISHED_HOURS = 24
_ATTACHMENT_SCOPE = (
    "(%(layers)s::text[] IS NULL OR split_part(a.original_key, '/', 2) = ANY(%(layers)s::text[]))"
)
_ATTACHMENT_LOST = f"""
NOT EXISTS (SELECT 1 FROM karta.layers l WHERE l.id = a.layer_id AND {BELONGS_SQL})
"""  # noqa: S608 (fixed text, no input)
# Nothing says when a layer was deleted, so the grace period of its attachments starts
# when the cleanup first sees them, as for builds. A replace marks its own.
DELETE_LOST_ATTACHMENTS_SQL = f"""
UPDATE karta.attachments a SET deleted_at = now(), updated_at = now()
WHERE a.deleted_at IS NULL AND {_ATTACHMENT_LOST} AND {_ATTACHMENT_SCOPE}
"""  # noqa: S608 (fixed text, no input)
_ATTACHMENT_GONE = f"""
(
  a.deleted_at <= now() - make_interval(days => {ATTACHMENT_KEEP_DAYS})
  OR (a.deleted_at <= now() - make_interval(secs => %(grace)s) AND {_ATTACHMENT_LOST})
  OR (a.status <> 'ready'
    AND a.updated_at <= now() - make_interval(hours => {ATTACHMENT_UNFINISHED_HOURS})
    AND NOT EXISTS (
      SELECT 1 FROM karta.jobs j
      WHERE j.type = 'attachment_process' AND j.status IN ('queued', 'running')
        AND lower(j.payload ->> 'attachment_id') = a.id::text
    ))
)
"""  # noqa: S608 (fixed text, no input)
ATTACHMENTS_SQL = f"""
SELECT a.id FROM karta.attachments a WHERE {_ATTACHMENT_GONE} AND {_ATTACHMENT_SCOPE}
ORDER BY a.created_at
"""  # noqa: S608 (fixed text, no input)
LOCK_ATTACHMENT_SQL = f"""
SELECT a.original_key, a.large_key, a.small_key FROM karta.attachments a
WHERE a.id = %(id)s AND {_ATTACHMENT_GONE} FOR UPDATE SKIP LOCKED
"""  # noqa: S608 (fixed text, no input)
# Which of these files a row points at, or may soon: a job names the files it stored only
# at its end, and the grace period can be set as short as a job may take.
KNOWN_ATTACHMENT_FILES_SQL = """
SELECT c.key FROM unnest(%(ids)s::uuid[], %(keys)s::text[]) AS c(id, key)
JOIN karta.attachments a ON a.id = c.id
WHERE c.key IN (a.original_key, a.large_key, a.small_key)
  OR EXISTS (
    SELECT 1 FROM karta.jobs j
    WHERE j.type = 'attachment_process' AND j.status IN ('queued', 'running')
      AND lower(j.payload ->> 'attachment_id') = a.id::text
  )
UNION
SELECT c.key FROM unnest(%(keys)s::text[]) AS c(key)
JOIN karta.attachment_imports i ON i.layer_id::text = split_part(c.key, '/', 2)
WHERE i.status = 'importing'
"""
# Imports of photos (D-190).
IMPORT_ANSWER_HOURS = 24
IMPORT_KEEP_DAYS = 30
_IMPORT_ACTIVE = "i.status IN ('uploading', 'reading', 'preview', 'importing')"
# While its zip is being sent only the upload's row changes. karta-app aborts one that
# stands still for a day, and deletes its import with it.
_IMPORT_GONE = f"""
(%(layers)s::uuid[] IS NULL OR i.layer_id = ANY(%(layers)s::uuid[])) AND (
  (i.status IN ('uploading', 'reading', 'preview')
    AND i.updated_at <= now() - make_interval(hours => {IMPORT_ANSWER_HOURS})
    AND NOT (i.status = 'uploading' AND EXISTS (
      SELECT 1 FROM karta.uploads u WHERE u.id = i.upload_id AND u.status = 'pending'
    ))
    AND NOT EXISTS (
      SELECT 1 FROM karta.jobs j
      WHERE j.type = 'attachment_import_read' AND j.status IN ('queued', 'running')
        AND lower(j.payload ->> 'import_id') = i.id::text
    ))
  OR (NOT {_IMPORT_ACTIVE}
    AND coalesce(i.finished_at, i.updated_at)
      <= now() - make_interval(days => {IMPORT_KEEP_DAYS}))
)
"""  # noqa: S608 (fixed text, no input)
IMPORTS_SQL = f"""
SELECT i.id FROM karta.attachment_imports i WHERE {_IMPORT_GONE} ORDER BY i.created_at
"""  # noqa: S608 (fixed text, no input)
LOCK_IMPORT_SQL = f"""
SELECT i.upload_id FROM karta.attachment_imports i
WHERE i.id = %(id)s AND {_IMPORT_GONE} FOR UPDATE SKIP LOCKED
"""  # noqa: S608 (fixed text, no input)
# Its job is over and it isn't: the worker was killed for good, or lost the database.
END_IMPORTS_SQL = """
UPDATE karta.attachment_imports i SET status = 'failed', error = %(error)s,
  finished_at = now(), updated_at = now()
WHERE i.status = 'importing' AND i.updated_at <= now() - interval '10 minutes'
  AND (%(layers)s::uuid[] IS NULL OR i.layer_id = ANY(%(layers)s::uuid[]))
  AND NOT EXISTS (
    SELECT 1 FROM karta.jobs j
    WHERE j.type = 'attachment_import' AND j.status IN ('queued', 'running')
      AND lower(j.payload ->> 'import_id') = i.id::text
  )
RETURNING i.id
"""
# A zip that didn't arrive (`pending`) is karta-app's, which aborts it after a day. For a
# week it deletes what still arrives for an aborted one, and needs the row to know of it.
# In a run for some layers, only what their imports name: a zip has no layer of its own.
_ZIP_UNUSED = f"""
u.for_attachments AND (
  (u.status NOT IN ('pending', 'aborted')
    AND u.updated_at <= now() - make_interval(secs => %(grace)s))
  OR (u.status = 'aborted' AND u.updated_at <= now() - interval '8 days')
)
AND NOT EXISTS (
  SELECT 1 FROM karta.attachment_imports i WHERE i.upload_id = u.id AND {_IMPORT_ACTIVE}
)
AND (%(layers)s::uuid[] IS NULL OR EXISTS (
  SELECT 1 FROM karta.attachment_imports i
  WHERE i.upload_id = u.id AND i.layer_id = ANY(%(layers)s::uuid[])
))
"""  # noqa: S608 (fixed text, no input)
ZIPS_SQL = f"SELECT u.id FROM karta.uploads u WHERE {_ZIP_UNUSED} ORDER BY u.created_at"  # noqa: S608
LOCK_ZIP_SQL = f"""
SELECT u.id, u.storage_key, u.status::text AS status FROM karta.uploads u
WHERE u.id = %(id)s AND {_ZIP_UNUSED} FOR UPDATE SKIP LOCKED
"""  # noqa: S608 (fixed text, no input)
# Retired tables (D-117): past the grace period, in the data schema, unused.
_TABLE_UNUSED = """
NOT EXISTS (
  SELECT 1 FROM karta.layers l
  WHERE l.source_schema = r.schema_name AND l.source_table = r.table_name
)
"""
RETIRED_SQL = f"""
SELECT r.schema_name, r.table_name FROM karta.retired_tables r
WHERE r.retired_at <= now() - make_interval(secs => %(grace)s)
  AND r.schema_name = %(schema)s
  AND {_TABLE_UNUSED}
  AND (%(layers)s::uuid[] IS NULL OR r.layer_id = ANY(%(layers)s::uuid[]))
ORDER BY r.retired_at
"""  # noqa: S608 (fixed text, no input)
DELETE_RETIRED_SQL = f"""
DELETE FROM karta.retired_tables r
WHERE r.schema_name = %s AND r.table_name = %s AND {_TABLE_UNUSED}
"""  # noqa: S608 (fixed text, no input)


class CleanupError(Exception):
    """A failure with a message for people."""


class SettingsError(ValueError):
    """A setting the cleanup depends on is invalid."""


# --- Settings ------------------------------------------------------------------------


def parse_duration(text: str) -> timedelta:
    """``30s``, ``15m``, ``24h``, ``7d`` or plain seconds (``86400``)."""
    match = _DURATION.match(text.strip().lower())
    if not match:
        raise SettingsError(f'expected "<n>s", "<n>m", "<n>h", "<n>d" or seconds, got {text!r}')
    return timedelta(seconds=int(match.group(1)) * _UNITS[match.group(2)])


def _seconds(env: Mapping[str, str], name: str, default: int, low: int, high: int) -> int:
    value = env.get(name, "").strip()
    if not value:
        return default
    try:
        seconds = int(value)
    except ValueError as e:
        raise SettingsError(f"{name} must be a whole number of seconds, got {value!r}") from e
    if not low <= seconds <= high:
        raise SettingsError(f"{name} must be between {low} and {high}, got {seconds}")
    return seconds


@dataclass(frozen=True, slots=True)
class CleanupSettings:
    grace: timedelta
    catalog_ttl: int
    signed_url_ttl: int
    #: Days to keep audit events (D-145); None keeps them forever.
    audit_retention_days: int | None = DEFAULT_AUDIT_RETENTION_DAYS
    #: Days to keep the edit history (D-181); None keeps it forever.
    edit_history_days: int | None = DEFAULT_EDIT_HISTORY_DAYS

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> CleanupSettings:
        """Read and check the settings; raises :class:`SettingsError` with a clear message."""
        env = os.environ if env is None else env
        raw = env.get(GRACE_ENV, "").strip() or DEFAULT_GRACE
        try:
            grace = parse_duration(raw)
        except SettingsError as e:
            raise SettingsError(f"{GRACE_ENV}: {e}") from e
        catalog_ttl = _seconds(env, CATALOG_TTL_ENV, DEFAULT_CATALOG_TTL, 1, 86400)
        signed_url_ttl = _seconds(env, SIGNED_URL_TTL_ENV, DEFAULT_SIGNED_URL_TTL, 60, 3600)
        floor = max(catalog_ttl, signed_url_ttl)
        if grace.total_seconds() < floor:
            raise SettingsError(
                f"{GRACE_ENV} ({raw}) is shorter than the catalog-cache TTL "
                f"({CATALOG_TTL_ENV}={catalog_ttl}s) or the signed-URL lifetime "
                f"({SIGNED_URL_TTL_ENV}={signed_url_ttl}s). A replaced build's file must "
                f"outlive both: set it to at least {floor}s (D-052)."
            )
        days = _seconds(env, AUDIT_RETENTION_ENV, DEFAULT_AUDIT_RETENTION_DAYS, 0, 36500)
        edit_days = _seconds(env, EDIT_HISTORY_ENV, DEFAULT_EDIT_HISTORY_DAYS, 0, 36500)
        return cls(
            grace=grace,
            catalog_ttl=catalog_ttl,
            signed_url_ttl=signed_url_ttl,
            audit_retention_days=days or None,
            edit_history_days=edit_days or None,
        )


def check_settings(env: Mapping[str, str] | None = None) -> CleanupSettings:
    """The start-up check (D-081): settings and cron are valid, or a SettingsError."""
    settings = CleanupSettings.from_env(env)
    try:
        cleanup_crons(env)
    except ValueError as e:
        raise SettingsError(str(e)) from e
    return settings


def cleanup_crons(env: Mapping[str, str] | None = None) -> list[str]:
    """The cleanup's cron from ``KARTA_CLEANUP_CRON``: ``[]`` for ``off``."""
    return crons_from_env(CRON_ENV, DEFAULT_CRON, env)


def parse_export_key(key: str) -> uuid.UUID | None:
    """``exports/<export id>/<filename>`` -> the export id, else None."""
    match = _EXPORT_KEY.match(key)
    return uuid.UUID(match.group(1)) if match else None


def parse_thumbnail_key(key: str) -> uuid.UUID | None:
    """``thumbnails/<thumbnail id>`` -> the thumbnail id, else None."""
    match = _THUMBNAIL_KEY.match(key)
    return uuid.UUID(match.group(1)) if match else None


def parse_attachment_key(key: str) -> uuid.UUID | None:
    """``attachments/<layer id>/<attachment id>/<file>`` -> the attachment id, else None."""
    match = _ATTACHMENT_KEY.match(key)
    return uuid.UUID(match.group(1)) if match else None


def parse_asset_key(key: str) -> tuple[uuid.UUID, str] | None:
    """An icon, sprite or font file's key -> (set or font id, target), else None.

    The target is what a row points at: the key itself for an icon's SVG and a
    font's source, the build's directory (no trailing slash) for a built file.
    """
    for pattern in (*_SPRITE_KEYS, *_FONT_KEYS):
        match = pattern.fullmatch(key)
        if match:
            return uuid.UUID(match.group(2)), match.group(1)
    return None


def parse_build_key(key: str) -> tuple[uuid.UUID, uuid.UUID] | None:
    """``builds/<layer id>/<build id>.pmtiles`` (or ``.tif``) -> (layer id, build id), else None."""
    match = _BUILD_KEY.match(key)
    if not match:
        return None
    return uuid.UUID(match.group(1)), uuid.UUID(match.group(2))


# --- The cleanup ---------------------------------------------------------------------


def _object_size(storage: Storage, key: str) -> int:
    try:
        return int(storage.head(key)["size"])
    except FileNotFoundError:
        return 0


def supersede_detached(conn: Any) -> int:
    """Marks builds with no layer and no ``superseded_at`` as superseded now."""
    return conn.execute(SUPERSEDE_DETACHED_SQL).rowcount


def cleanup(
    db: Database,
    storage: Storage,
    *,
    grace: timedelta,
    keep_going: Callable[[], bool] = lambda: True,
    only_layers: Sequence[uuid.UUID | str] | None = None,
    only_exports: Sequence[uuid.UUID | str] | None = None,
    only_thumbnails: Sequence[uuid.UUID | str] | None = None,
    only_assets: Sequence[uuid.UUID | str] | None = None,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
    audit_retention_days: int | None = None,
    edit_history_days: int | None = None,
) -> dict[str, Any]:
    """Delete superseded builds, expired exports and orphaned files; returns the counts.

    ``only_layers`` limits the build steps to some layers, ``only_exports``
    the export steps to some exports, ``only_thumbnails`` the thumbnail step
    to some thumbnail ids and ``only_assets`` the icon, sprite and font step to
    some sprite set and font ids; given any of them, the other kinds are
    limited to what they name (nothing when absent). Retired tables and
    attachments follow ``only_layers``. Tests use them so they never touch
    files they did not make. ``keep_going`` is asked before each item; when it
    says no, the run stops with ``complete: False``. ``audit_retention_days``
    deletes older audit events (D-145) and ``edit_history_days`` older edits
    (D-181), in an unscoped run only; None keeps them.
    """
    scoped = any(o is not None for o in (only_layers, only_exports, only_thumbnails, only_assets))
    layers = [str(i) for i in only_layers or []] if scoped else None
    exports = [str(i) for i in only_exports or []] if scoped else None
    thumbnails = [str(i) for i in only_thumbnails or []] if scoped else None
    assets = [str(i) for i in only_assets or []] if scoped else None
    images: list[str] | None = [] if scoped else None
    counts = {
        "deleted_builds": 0,
        "deleted_orphans": 0,
        "deleted_exports": 0,
        "deleted_export_orphans": 0,
        "dropped_tables": 0,
        "deleted_thumbnails": 0,
        "thumbnail_errors": 0,
        "deleted_asset_files": 0,
        "asset_errors": 0,
        "deleted_audit_events": 0,
        "deleted_webhook_deliveries": 0,
        "deleted_feature_edits": 0,
        "deleted_attachments": 0,
        "deleted_attachment_files": 0,
        "ended_attachment_imports": 0,
        "deleted_attachment_imports": 0,
        "deleted_attachment_zips": 0,
        "attachment_errors": 0,
        "bytes": 0,
    }

    # 0. Builds left by a layer deleted outside kartaCMS start their grace now
    #    (karta-app supersedes them itself when it deletes a layer, D-081).
    if layers is None:
        with db.connect() as conn:
            supersede_detached(conn)

    # 1. Superseded builds past the grace period.
    with db.connect() as conn:
        rows = conn.execute(
            SUPERSEDED_SQL, {"grace": grace.total_seconds(), "layers": layers}
        ).fetchall()
    for row in rows:
        if not keep_going():
            return {**counts, "complete": False}
        keys = [str(k) for k in (row["storage_key"], row.get("tiles_key")) if k]
        size = 0
        for key in keys:
            size += _object_size(storage, key)
            storage.delete(key)
        with db.connect() as conn:
            deleted = conn.execute(DELETE_BUILD_SQL, (str(row["id"]),)).rowcount
        if deleted:
            counts["deleted_builds"] += 1
            counts["bytes"] += size
            log.info("cleanup: deleted superseded build %s (%s)", row["id"], ", ".join(keys))

    # 2. Orphaned files past the grace period.
    prefixes = [f"{BUILDS_PREFIX}{i}/" for i in layers] if layers is not None else [BUILDS_PREFIX]
    cutoff = now() - grace
    for prefix in prefixes:
        if not keep_going():
            return {**counts, "complete": False}
        for batch in _batches(storage.list(prefix), 500):
            # A raster build has two files, so candidates are grouped by build id.
            candidates: dict[str, list[Any]] = {}
            for obj in batch:
                parsed = parse_build_key(obj.key)
                if parsed is None:
                    log.warning("cleanup: ignoring %s, not a build file name", obj.key)
                    continue
                if obj.last_modified <= cutoff:
                    candidates.setdefault(str(parsed[1]), []).append(obj)
            if not candidates:
                continue
            with db.connect() as conn:
                known = {
                    str(r["id"])
                    for r in conn.execute(KNOWN_BUILDS_SQL, (list(candidates),)).fetchall()
                }
            for build_id, objects in candidates.items():
                if build_id in known:
                    continue
                if not keep_going():
                    return {**counts, "complete": False}
                # Checked again just before: a row is never inserted for a file this
                # old (a build inserts its row right after its upload), but be sure.
                with db.connect() as conn:
                    if conn.execute(KNOWN_BUILDS_SQL, ([build_id],)).fetchone() is not None:
                        continue
                for obj in objects:
                    storage.delete(obj.key)
                    counts["deleted_orphans"] += 1
                    counts["bytes"] += obj.size
                    log.info("cleanup: deleted orphaned file %s", obj.key)

    if not _cleanup_exports(db, storage, counts, exports, keep_going, now() - grace):
        return {**counts, "complete": False}
    if not _drop_retired_tables(db, counts, layers, keep_going, grace):
        return {**counts, "complete": False}
    if not cleanup_thumbnails(db, storage, counts, thumbnails, keep_going, now() - grace):
        return {**counts, "complete": False}
    if not cleanup_catalogue_images(db, storage, counts, images, keep_going, now() - grace):
        return {**counts, "complete": False}
    if not cleanup_assets(db, storage, counts, assets, keep_going, now() - grace):
        return {**counts, "complete": False}
    if not cleanup_attachments(db, storage, counts, layers, keep_going, grace, now() - grace):
        return {**counts, "complete": False}
    if not cleanup_attachment_imports(db, storage, counts, layers, keep_going, grace):
        return {**counts, "complete": False}
    if not scoped and audit_retention_days:
        if not keep_going():
            return {**counts, "complete": False}
        with db.connect() as conn:
            counts["deleted_audit_events"] = delete_old_audit_events(conn, audit_retention_days)
    if not scoped:
        if not keep_going():
            return {**counts, "complete": False}
        with db.connect() as conn:
            counts["deleted_webhook_deliveries"] = delete_old_deliveries(conn)
    if not scoped and edit_history_days:
        if not keep_going():
            return {**counts, "complete": False}
        with db.connect() as conn:
            counts["deleted_feature_edits"] = delete_old_feature_edits(conn, edit_history_days)
    return {**counts, "complete": True}


def delete_old_audit_events(conn: Any, days: int) -> int:
    """Delete audit events older than ``days`` (D-145); returns how many."""
    deleted = conn.execute(DELETE_AUDIT_SQL, (days,)).rowcount
    if deleted:
        log.info("cleanup: deleted %d audit events older than %d days", deleted, days)
    return deleted


def delete_old_deliveries(conn: Any) -> int:
    """Delete webhook deliveries older than 30 days (D-177); returns how many."""
    deleted = conn.execute(DELETE_DELIVERIES_SQL, (WEBHOOK_DELIVERY_DAYS,)).rowcount
    if deleted:
        log.info("cleanup: deleted %d old webhook deliveries", deleted)
    return deleted


def delete_old_feature_edits(conn: Any, days: int) -> int:
    """Delete feature edits older than ``days`` (D-181); returns how many."""
    deleted = conn.execute(DELETE_EDITS_SQL, (days,)).rowcount
    if deleted:
        log.info("cleanup: deleted %d feature edits older than %d days", deleted, days)
    return deleted


def parse_catalogue_image_key(key: str) -> str | None:
    """``catalogue/<name>`` -> the picture's name, else None."""
    match = _CATALOGUE_IMAGE_KEY.match(key)
    return match[1] if match else None


def _known_pictures(db: Database, query: str, ids: list[str]) -> set[str]:
    with db.connect() as conn:
        rows = conn.execute(query, {"ids": ids}).fetchall()
    return {str(r["id"]) for r in rows}


def cleanup_thumbnails(
    db: Database,
    storage: Storage,
    counts: dict[str, int],
    only: list[str] | None,
    keep_going: Callable[[], bool],
    cutoff: datetime,
) -> bool:
    """Step 6: thumbnails no layer or map points at (D-123). False when stopped.

    ``only`` limits the step to those thumbnail ids (None: all). A storage
    error, listing or deleting, is logged and counted in ``thumbnail_errors``;
    it does not fail the run.
    """
    return _cleanup_pictures(
        db,
        storage,
        counts,
        only,
        keep_going,
        cutoff,
        prefix=THUMBNAILS_PREFIX,
        parse=parse_thumbnail_key,
        known_sql=KNOWN_THUMBNAILS_SQL,
    )


def cleanup_catalogue_images(
    db: Database,
    storage: Storage,
    counts: dict[str, int],
    only: list[str] | None,
    keep_going: Callable[[], bool],
    cutoff: datetime,
) -> bool:
    """The same for the catalogue's own pictures (D-199), counted with the thumbnails."""
    return _cleanup_pictures(
        db,
        storage,
        counts,
        only,
        keep_going,
        cutoff,
        prefix=CATALOGUE_PREFIX,
        parse=parse_catalogue_image_key,
        known_sql=KNOWN_CATALOGUE_IMAGES_SQL,
    )


def _cleanup_pictures(
    db: Database,
    storage: Storage,
    counts: dict[str, int],
    only: list[str] | None,
    keep_going: Callable[[], bool],
    cutoff: datetime,
    *,
    prefix: str,
    parse: Callable[[str], object | None],
    known_sql: str,
) -> bool:
    if only == []:
        return True
    wanted = set(only) if only is not None else None
    for batch in _batches(_listed(storage, prefix, counts, "thumbnail_errors"), 500):
        if not keep_going():
            return False
        candidates: dict[str, Any] = {}
        for obj in batch:
            picture = parse(obj.key)
            if picture is None:
                log.warning("cleanup: ignoring %s, not a picture's name", obj.key)
                continue
            if wanted is not None and str(picture) not in wanted:
                continue
            if obj.last_modified <= cutoff:
                candidates[str(picture)] = obj
        if not candidates:
            continue
        known = _known_pictures(db, known_sql, list(candidates))
        for name, obj in candidates.items():
            if name in known:
                continue
            if not keep_going():
                return False
            # Checked again just before: an upload points its row at a new
            # object at once, so one this old is not about to be used, but be sure.
            if _known_pictures(db, known_sql, [name]):
                continue
            try:
                storage.delete(obj.key)
            except Exception:
                counts["thumbnail_errors"] += 1
                log.warning("cleanup: could not delete picture %s", obj.key, exc_info=True)
                continue
            counts["deleted_thumbnails"] += 1
            counts["bytes"] += obj.size
            log.info("cleanup: deleted orphaned picture %s", obj.key)
    return True


def _unused_assets(
    db: Database, query: str, owners: Mapping[str, str], cutoff: datetime
) -> set[str]:
    """The targets (``owners`` maps each to its set or font) whose files may go."""
    with db.connect() as conn:
        rows = conn.execute(
            query,
            {"owners": list(owners.values()), "targets": list(owners), "cutoff": cutoff},
        ).fetchall()
    return {str(r["target"]) for r in rows}


def cleanup_assets(
    db: Database,
    storage: Storage,
    counts: dict[str, int],
    only: list[str] | None,
    keep_going: Callable[[], bool],
    cutoff: datetime,
) -> bool:
    """Step 7: icon, sprite and font files nothing points at (D-157). False when stopped.

    ``only`` limits the step to those sprite set and font ids (None: all). A
    storage error, listing or deleting, is logged and counted in
    ``asset_errors``; it does not fail the run.
    """
    for root, query in ((SPRITES_PREFIX, UNUSED_SPRITES_SQL), (FONTS_PREFIX, UNUSED_FONTS_SQL)):
        for prefix in [root] if only is None else [f"{root}{i}/" for i in only]:
            if not keep_going():
                return False
            for batch in _batches(_listed(storage, prefix, counts, "asset_errors"), 500):
                # A build has many files (a font's has 256): they are checked together.
                owners: dict[str, str] = {}
                files: dict[str, list[Any]] = {}
                for obj in batch:
                    parsed = parse_asset_key(obj.key)
                    if parsed is None:
                        log.warning("cleanup: ignoring %s, not an icon, sprite or font", obj.key)
                        continue
                    if obj.last_modified <= cutoff:
                        owners[parsed[1]] = str(parsed[0])
                        files.setdefault(parsed[1], []).append(obj)
                if not files:
                    continue
                unused = _unused_assets(db, query, owners, cutoff)
                for target, objects in files.items():
                    if target not in unused:
                        continue
                    if not keep_going():
                        return False
                    # Checked again just before: the set or font may have been
                    # rebuilt, or a build of it queued, since the batch was read.
                    if not _unused_assets(db, query, {target: owners[target]}, cutoff):
                        continue
                    if not _delete_assets(storage, counts, objects, keep_going):
                        return False
    return True


def _delete_assets(
    storage: Storage, counts: dict[str, int], objects: list[Any], keep_going: Callable[[], bool]
) -> bool:
    """Deletes the files of one icon, font source or build. False when stopped."""
    for obj in objects:
        if not keep_going():
            return False
        try:
            storage.delete(obj.key)
        except Exception:
            counts["asset_errors"] += 1
            log.warning("cleanup: could not delete %s", obj.key, exc_info=True)
            continue
        counts["deleted_asset_files"] += 1
        counts["bytes"] += obj.size
        log.info("cleanup: deleted unused file %s", obj.key)
    return True


def cleanup_attachments(
    db: Database,
    storage: Storage,
    counts: dict[str, int],
    layers: list[str] | None,
    keep_going: Callable[[], bool],
    grace: timedelta,
    cutoff: datetime,
) -> bool:
    """Steps 11 and 12: attachments nobody can see again (D-187). False when stopped.

    ``layers`` limits both to those layers' (None: all). A storage error is
    logged and counted in ``attachment_errors``; the row then stays for the next run.
    """
    if layers == []:
        return True
    params = {"layers": layers, "grace": grace.total_seconds()}
    with db.connect() as conn:
        conn.execute(DELETE_LOST_ATTACHMENTS_SQL, params)
        rows = conn.execute(ATTACHMENTS_SQL, params).fetchall()
    for row in rows:
        if not keep_going():
            return False
        _delete_attachment(db, storage, counts, str(row["id"]), params)

    for prefix in (
        [ATTACHMENTS_PREFIX] if layers is None else [f"{ATTACHMENTS_PREFIX}{i}/" for i in layers]
    ):
        if not keep_going():
            return False
        for batch in _batches(_listed(storage, prefix, counts, "attachment_errors"), 500):
            files: dict[str, tuple[str, Any]] = {}
            for obj in batch:
                attachment_id = parse_attachment_key(obj.key)
                if attachment_id is None:
                    log.warning("cleanup: ignoring %s, not an attachment's file name", obj.key)
                    continue
                if obj.last_modified <= cutoff:
                    files[obj.key] = (str(attachment_id), obj)
            if not files:
                continue
            # A key is never used again (rule 7), so one that no row has stays unused.
            with db.connect() as conn:
                known = {
                    str(r["key"])
                    for r in conn.execute(
                        KNOWN_ATTACHMENT_FILES_SQL,
                        {"ids": [i for i, _ in files.values()], "keys": list(files)},
                    ).fetchall()
                }
            for key, (_, obj) in files.items():
                if key in known:
                    continue
                if not keep_going():
                    return False
                try:
                    storage.delete(key)
                except Exception:
                    counts["attachment_errors"] += 1
                    log.warning("cleanup: could not delete %s", key, exc_info=True)
                    continue
                counts["deleted_attachment_files"] += 1
                counts["bytes"] += obj.size
                log.info("cleanup: deleted orphaned attachment file %s", key)
    return True


def _delete_attachment(
    db: Database, storage: Storage, counts: dict[str, int], attachment_id: str, params: Any
) -> None:
    """One attachment's files, then its row; the lock keeps a restore out meanwhile."""
    size = 0
    try:
        with db.transaction() as conn:
            row = conn.execute(LOCK_ATTACHMENT_SQL, {"id": attachment_id, **params}).fetchone()
            if row is None:  # restored, or changed, since the list was read
                return
            for key in (row["original_key"], row["large_key"], row["small_key"]):
                if key:
                    size += _object_size(storage, key)
                    storage.delete(key)
            conn.execute("DELETE FROM karta.attachments WHERE id = %s", (attachment_id,))
    except psycopg.Error:
        raise
    except Exception:
        counts["attachment_errors"] += 1
        log.warning("cleanup: could not delete attachment %s", attachment_id, exc_info=True)
        return
    counts["deleted_attachments"] += 1
    counts["bytes"] += size
    log.info("cleanup: deleted attachment %s", attachment_id)


def cleanup_attachment_imports(
    db: Database,
    storage: Storage,
    counts: dict[str, int],
    layers: list[str] | None,
    keep_going: Callable[[], bool],
    grace: timedelta,
) -> bool:
    """Step 13: imports nobody answered or asks about, and their zips. False when stopped."""
    if layers == []:
        return True
    params = {"layers": layers, "grace": grace.total_seconds()}
    with db.connect() as conn:
        ended = conn.execute(
            END_IMPORTS_SQL, {"error": attachment_import.AttachmentImport.fault, **params}
        ).fetchall()
    counts["ended_attachment_imports"] += len(ended)
    for row in ended:
        log.warning("cleanup: import of photos %s had no job any more; ended it", row["id"])
    # The imports first: a zip that one of them named may go in the same run then.
    for query, delete in ((IMPORTS_SQL, _delete_import), (ZIPS_SQL, _delete_unused_zip)):
        with db.connect() as conn:
            rows = conn.execute(query, params).fetchall()
        for row in rows:
            if not keep_going():
                return False
            try:
                with db.transaction() as conn:
                    size = delete(conn, storage, {"id": str(row["id"]), **params}, counts)
            except psycopg.Error:
                raise
            except Exception:
                counts["attachment_errors"] += 1
                log.warning("cleanup: could not delete %s", row["id"], exc_info=True)
                continue
            counts["bytes"] += size
    return True


def _delete_import(
    conn: psycopg.Connection[Any], storage: Storage, params: dict[str, Any], counts: dict[str, int]
) -> int:
    """One import with its zip; returns the bytes. Nothing if it moved on meanwhile."""
    found = conn.execute(LOCK_IMPORT_SQL, params).fetchone()
    if found is None:
        return 0
    size = 0
    if found["upload_id"] is not None:
        zipped = conn.execute(
            "SELECT id, storage_key, status::text AS status FROM karta.uploads WHERE id = %s "
            "AND for_attachments AND status NOT IN ('pending', 'aborted') FOR UPDATE",
            (found["upload_id"],),
        ).fetchone()
        if zipped is not None:
            size = _delete_zip(conn, storage, zipped, counts)
    conn.execute("DELETE FROM karta.attachment_imports WHERE id = %s", (params["id"],))
    counts["deleted_attachment_imports"] += 1
    log.info("cleanup: deleted import of photos %s", params["id"])
    return size


def _delete_unused_zip(
    conn: psycopg.Connection[Any], storage: Storage, params: dict[str, Any], counts: dict[str, int]
) -> int:
    found = conn.execute(LOCK_ZIP_SQL, params).fetchone()
    return _delete_zip(conn, storage, found, counts) if found is not None else 0


def _delete_zip(
    conn: psycopg.Connection[Any], storage: Storage, zipped: Any, counts: dict[str, int]
) -> int:
    """The object; the upload, which is locked, is aborted, and its row goes a week later."""
    size = _object_size(storage, str(zipped["storage_key"]))
    storage.delete(str(zipped["storage_key"]))
    if zipped["status"] == "aborted":
        conn.execute("DELETE FROM karta.uploads WHERE id = %s", (zipped["id"],))
        return size
    conn.execute(DROP_ZIP_SQL, (zipped["id"],))
    counts["deleted_attachment_zips"] += 1
    log.info("cleanup: deleted zip of photos %s", zipped["storage_key"])
    return size


def _listed(storage: Storage, prefix: str, counts: dict[str, int], errors: str) -> Iterable[Any]:
    """``storage.list(prefix)``; an error is logged, counted in ``errors``, and ends the list."""
    try:
        yield from storage.list(prefix)
    except Exception:
        # The rest waits for the next run.
        counts[errors] += 1
        log.warning("cleanup: could not list %s", prefix, exc_info=True)


def _drop_retired_tables(
    db: Database,
    counts: dict[str, int],
    layers: list[str] | None,
    keep_going: Callable[[], bool],
    grace: timedelta,
) -> bool:
    """Step 5: tables a re-ingest replaced (D-117). False when stopped."""
    if layers == []:
        return True
    schema = db.data_schema
    with db.connect() as conn:
        rows = conn.execute(
            RETIRED_SQL, {"grace": grace.total_seconds(), "schema": schema, "layers": layers}
        ).fetchall()
    for row in rows:
        if not keep_going():
            return False
        name = str(row["table_name"])
        # The row goes only if no layer points at the table (checked again here),
        # and the table with it, in one transaction.
        with db.transaction() as conn:
            deleted = conn.execute(DELETE_RETIRED_SQL, (schema, name)).rowcount
            if deleted:
                conn.execute(
                    sql.SQL("DROP TABLE IF EXISTS {}").format(sql.Identifier(schema, name))
                )
        if deleted:
            counts["dropped_tables"] += 1
            log.info("cleanup: dropped retired table %s.%s", schema, name)
    return True


def _cleanup_exports(
    db: Database,
    storage: Storage,
    counts: dict[str, int],
    exports: list[str] | None,
    keep_going: Callable[[], bool],
    cutoff: datetime,
) -> bool:
    """Steps 3 and 4: expired and orphaned exports. False when stopped."""
    if exports == []:
        return True
    # 3. Expired, deleted or orphaned exports: the file first, then the row.
    with db.connect() as conn:
        rows = conn.execute(EXPORTS_SQL, {"exports": exports}).fetchall()
    for row in rows:
        if not keep_going():
            return False
        key = str(row["storage_key"])
        size = _object_size(storage, key)
        storage.delete(key)
        with db.connect() as conn:
            deleted = conn.execute(DELETE_EXPORT_SQL, (str(row["id"]),)).rowcount
        if deleted:
            counts["deleted_exports"] += 1
            counts["bytes"] += size
            log.info("cleanup: deleted export %s (%s)", row["id"], key)

    # 4. Export files with no row, past the grace period.
    if exports is None:
        prefixes = [EXPORTS_PREFIX]
    else:
        prefixes = [f"{EXPORTS_PREFIX}{i}/" for i in exports]
    for prefix in prefixes:
        if not keep_going():
            return False
        for batch in _batches(storage.list(prefix), 500):
            candidates: dict[str, list[Any]] = {}
            for obj in batch:
                export_id = parse_export_key(obj.key)
                if export_id is None:
                    log.warning("cleanup: ignoring %s, not an export file name", obj.key)
                    continue
                if obj.last_modified <= cutoff:
                    candidates.setdefault(str(export_id), []).append(obj)
            if not candidates:
                continue
            with db.connect() as conn:
                known = {
                    str(r["id"])
                    for r in conn.execute(KNOWN_EXPORTS_SQL, (list(candidates),)).fetchall()
                }
            for export_id, objects in candidates.items():
                if export_id in known:
                    continue
                for obj in objects:
                    if not keep_going():
                        return False
                    storage.delete(obj.key)
                    counts["deleted_export_orphans"] += 1
                    counts["bytes"] += obj.size
                    log.info("cleanup: deleted orphaned export file %s", obj.key)
    return True


def _batches[T](items: Iterable[T], size: int) -> Iterable[list[T]]:
    batch: list[T] = []
    for item in items:
        batch.append(item)
        if len(batch) >= size:
            yield batch
            batch = []
    if batch:
        yield batch


def run(
    *,
    hatchet_run_id: str | None = None,
    db: Database | None = None,
    storage: Storage | None = None,
    settings: CleanupSettings | None = None,
    grace: timedelta | None = None,
    stop: Callable[[], bool] = lambda: False,
    only_layers: Sequence[uuid.UUID | str] | None = None,
    only_exports: Sequence[uuid.UUID | str] | None = None,
    only_thumbnails: Sequence[uuid.UUID | str] | None = None,
    only_assets: Sequence[uuid.UUID | str] | None = None,
) -> dict[str, Any]:
    """The ``cleanup`` task: records its own job row, then cleans up.

    ``grace`` overrides the setting (tests use it, with ``only_layers``,
    ``only_exports``, ``only_thumbnails`` and ``only_assets``).
    """
    db = db or Database.from_env()
    storage = storage or Storage.from_env()
    settings = settings or CleanupSettings.from_env()
    if grace is None:
        grace = settings.grace
    job_id = uuid.uuid4()
    with db.connect() as conn:
        conn.execute(
            INSERT_JOB_SQL,
            (str(job_id), JOB_TYPE, json.dumps({"job_id": str(job_id)}), hatchet_run_id),
        )
    job = JobRecord(job_id, lambda: db.connect())
    if job.start(hatchet_run_id) is None:  # counts the attempt and starts the throttling clocks
        return {"status": "skipped"}
    try:
        outcome = cleanup(
            db,
            storage,
            grace=grace,
            keep_going=lambda: not stop() and job.heartbeat(),
            only_layers=only_layers,
            only_exports=only_exports,
            only_thumbnails=only_thumbnails,
            only_assets=only_assets,
            audit_retention_days=settings.audit_retention_days,
            edit_history_days=settings.edit_history_days,
        )
        result = {k: v for k, v in outcome.items() if k != "complete"}
        if not outcome["complete"]:
            log.info("cleanup job %s stopped: %s", job_id, result)
            if not job.cancelled:  # Hatchet stopped the run; the row still says running
                job.fail(messages.stopped(messages.NEXT_CLEANUP))
            return {"job_id": str(job_id), "status": "cancelled", **result}
        with db.transaction() as conn:
            job.complete(conn, result)
    except JobNotRunning:
        log.info("cleanup job %s was cancelled; what was deleted stays deleted", job_id)
        return {"job_id": str(job_id), "status": "cancelled"}
    except Exception as e:
        log.exception("cleanup %s failed", job_id)
        job.fail(
            messages.internal_error("Old files could not be cleaned up.", messages.NEXT_CLEANUP)
        )
        raise CleanupError("internal error") from e
    log.info(
        "cleanup job %s: deleted %d builds, %d orphaned build files, %d exports, "
        "%d orphaned export files, %d orphaned thumbnails, %d unused icon, sprite and font "
        "files (%d bytes, %d storage errors), "
        "%d retired tables, %d audit events, %d webhook deliveries, %d feature edits, "
        "%d attachments, %d orphaned attachment files, %d imports of photos and %d of their zips",
        job_id,
        result["deleted_builds"],
        result["deleted_orphans"],
        result["deleted_exports"],
        result["deleted_export_orphans"],
        result["deleted_thumbnails"],
        result["deleted_asset_files"],
        result["bytes"],
        result["thumbnail_errors"] + result["asset_errors"] + result["attachment_errors"],
        result["dropped_tables"],
        result["deleted_audit_events"],
        result["deleted_webhook_deliveries"],
        result["deleted_feature_edits"],
        result["deleted_attachments"],
        result["deleted_attachment_files"],
        result["deleted_attachment_imports"],
        result["deleted_attachment_zips"],
    )
    return {"job_id": str(job_id), **result}


def register(hatchet: Hatchet, env: Mapping[str, str] | None = None) -> list[BaseWorkflow]:
    settings = CleanupSettings.from_env(env)

    @hatchet.task(
        name=TASK_NAME,
        on_crons=cleanup_crons(env),
        execution_timeout=EXECUTION_TIMEOUT,
        retries=0,  # the next cleanup runs on schedule
        # One cleanup at a time: a run that is still going makes the next one drop.
        concurrency=ConcurrencyStrategy(
            expression="'cleanup'", max_runs=1, strategy="CANCEL_NEWEST"
        ),
    )
    def cleanup_task(_input: Any, ctx: Context) -> dict[str, Any]:
        return run(
            hatchet_run_id=ctx.workflow_run_id,
            settings=settings,
            stop=lambda: ctx.is_cancelled,
        )

    return [cleanup_task]


__all__ = [
    "TASK_NAME",
    "CleanupError",
    "CleanupSettings",
    "SettingsError",
    "check_settings",
    "cleanup",
    "cleanup_assets",
    "cleanup_attachment_imports",
    "cleanup_attachments",
    "cleanup_catalogue_images",
    "cleanup_crons",
    "cleanup_thumbnails",
    "delete_old_audit_events",
    "delete_old_deliveries",
    "delete_old_feature_edits",
    "parse_asset_key",
    "parse_attachment_key",
    "parse_build_key",
    "parse_catalogue_image_key",
    "parse_duration",
    "parse_export_key",
    "parse_thumbnail_key",
    "register",
    "run",
]
