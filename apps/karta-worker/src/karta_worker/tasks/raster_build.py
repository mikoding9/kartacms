"""raster_build: process an uploaded raster into a COG and display tiles (D-102 to D-106).

Flow (M12 contract, section 1):

1. Mark the job ``running`` (guarded); a cancelled or finished job returns at once.
2. A new upload is marked ``processing``. With ``layer_id``, the layer is read
   first and must be a raster layer: the same upload as the layer's is a
   reprocess; a different one is a replace (D-116), and its upload is claimed
   like a new one.
3. **Open and inspect** the upload through ``/vsis3/`` (``/vsizip/`` for a zip
   holding one raster), with the driver allowlist and the hardening in
   :mod:`karta_worker.raster`. Settings are the given ones, else (reprocess)
   the layer's, else the proposal. A replace uses the layer's only if they fit
   the new file, else the proposal, and says which in ``settings_source``.
4. **COG**: warp to EPSG:3857 with the COG driver (``GoogleMapsCompatible``).
5. **Display tiles**: imagery from the COG; data encoded to 24-bit RGB by
   :mod:`karta_worker.dem_encode`. MBTiles with GDAL, the lower zooms with
   ``gdaladdo`` (average for imagery, nearest for data and palettes), then
   PMTiles with the ``pmtiles`` package.
6. **Upload** both files under new keys (rule 7).
7. One transaction (D-049): a new layer (published) with its style and build,
   or for a reprocess: lock the layer, insert the build, swap the pointer,
   supersede the old build and bump the revision (rule 4). A replace does the
   same, and also points the layer at the new upload and marks it ``done``.

A failure or cancel deletes the uploaded files and changes nothing in the catalog.

Tile formats: GDAL's MBTiles driver cannot write lossless WebP (its WebP tiles
are always lossy), so the tiles that must be exact, data values and palettes,
are PNG; the others WebP at quality 90.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import tempfile
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path
from typing import Any

import psycopg
from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow

from karta_job_types import RasterBuildJob
from karta_worker import gdal, loads, messages, pmtiles, raster, teams
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord, safe_error
from karta_worker.raster import RasterError, RasterLimits
from karta_worker.slots import MAX_REASSIGNMENTS, heavy_slot_cost
from karta_worker.storage import Storage
from karta_worker.styles import load_raster_styles, raster_style
from karta_worker.tasks.vector_ingest import (
    MAX_UNZIPPED_BYTES,
    UNPACKS_TOO_LARGE,
    IngestError,
    file_stem,
    gdal_message,
    list_zip,
    readable_title,
)
from karta_worker.tasks.vector_tile_build import (
    CLEANUP_MARGIN_SECONDS,
    TIMEOUT_ENV,
    build_timeout_seconds,
)
from karta_worker.waiting import LOAD_WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "raster_build"
READ_TOO_SLOW = (
    "Reading the raster took too long and was stopped. Cut it into smaller parts or lower its "
    "resolution, and upload it again."
)
TOO_SLOW = (
    "Processing the raster took too long and was stopped. Cut it into smaller parts or lower "
    f"its resolution, and upload it again, or {messages.more_time(TIMEOUT_ENV)}."
)
# The image's own Python, with the GDAL bindings and numpy (D-021).
GDAL_PYTHON = "/usr/bin/python3"
ENCODE_SCRIPT = Path(raster.__file__).with_name("dem_encode.py")
COG_CONTENT_TYPE = "image/tiff; application=geotiff; profile=cloud-optimized"
PMTILES_CONTENT_TYPE = "application/vnd.pmtiles"
PROBE_TIMEOUT_SECONDS = 1800
DISK_FACTOR = 3

# Progress (contract): inspect 5 %, COG 40 %, tiles 85 %, upload 100 %.
INSPECT_DONE = 0.05
COG_DONE = 0.40
TILES_DONE = 0.85


class Stopped(Exception):
    """The job was cancelled in the app, or the task runner stopped the task."""


def cog_key(layer_id: uuid.UUID | str, build_id: uuid.UUID | str) -> str:
    return f"builds/{layer_id}/{build_id}.tif"


def tiles_key(layer_id: uuid.UUID | str, build_id: uuid.UUID | str) -> str:
    return f"builds/{layer_id}/{build_id}.pmtiles"


def tile_format(mode: str) -> str:
    """PNG where tiles must be exact (data values, palette classes), else WebP."""
    return "png" if mode in ("data", "palette") else "webp"


@dataclass(slots=True)
class RasterDeps:
    db: Database
    storage: Storage
    styles: dict[str, dict[str, Any]]
    limits: RasterLimits = field(default_factory=RasterLimits)
    timeout_seconds: float = 2 * 3600
    environ: dict[str, str] = field(default_factory=lambda: dict(os.environ))
    tmp_root: str | None = None
    python: str = GDAL_PYTHON

    @classmethod
    def from_env(cls) -> RasterDeps:
        return cls(
            db=Database.from_env(),
            storage=Storage.from_env(),
            styles=load_raster_styles(),
            limits=RasterLimits.from_env(),
            timeout_seconds=build_timeout_seconds(),
        )


@dataclass(slots=True)
class Source:
    path: str
    """The GDAL path: ``/vsis3/b/k`` or ``/vsizip//vsis3/b/k/member``."""
    driver: str
    config: dict[str, str]
    name: str
    """The raster's file name (the zip member's, for a zip)."""
    size: int


class _Build:
    def __init__(
        self,
        payload: RasterBuildJob,
        deps: RasterDeps,
        stop: Callable[[], bool],
        run_id: str | None = None,
    ) -> None:
        self.payload = payload
        self.deps = deps
        self.db = deps.db
        self.job_id = str(payload.job_id)
        self.upload_id = str(payload.upload_id)
        self.reprocess = payload.layer_id is not None
        # Set once the layer is read: a reprocess with a different upload.
        self.replace = False
        self.old_upload_id: str | None = None
        self.layer_id = str(payload.layer_id) if self.reprocess else str(uuid.uuid4())
        self.build_id = str(uuid.uuid4())
        self.cog_key = cog_key(self.layer_id, self.build_id)
        self.tiles_key = tiles_key(self.layer_id, self.build_id)
        self.job = JobRecord(payload.job_id, lambda: deps.db.connect())
        self.hatchet_stop = stop
        self.run_id = run_id
        self.deadline = time.monotonic() + max(30.0, deps.timeout_seconds - CLEANUP_MARGIN_SECONDS)
        self.uploaded: list[str] = []
        self.filename = ""
        self.claimed = False

    # --- Stops and time ---

    def should_stop(self) -> bool:
        return self.hatchet_stop() or self.job.cancelled

    def busy_stop(self) -> bool:
        return self.should_stop() or not self.job.heartbeat()

    def check_stop(self) -> None:
        if self.busy_stop():
            raise Stopped

    def remaining(self, cap: float | None = None) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise RasterError(TOO_SLOW)
        return min(left, cap) if cap else left

    def tool(
        self,
        args: list[str],
        *,
        env: Mapping[str, str],
        what: str,
        start: float | None = None,
        end: float | None = None,
        cap: float | None = None,
    ) -> gdal.ToolResult:
        on_progress = None
        if start is not None and end is not None:

            def on_progress(value: float) -> None:
                self.job.progress(start + (end - start) * value)

        try:
            return gdal.run_tool(
                args,
                env=env,
                timeout=self.remaining(cap),
                on_progress=on_progress,
                should_stop=self.busy_stop,
            )
        except gdal.ToolFailed as e:
            detail = gdal_message(e.result.stderr, self.filename)
            raise RasterError(f"{what} failed: {detail}" if detail else f"{what} failed.") from e
        except gdal.ToolTimeout as e:
            # A step's own cap can't be raised.
            capped = cap is not None and time.monotonic() < self.deadline
            raise RasterError(READ_TOO_SLOW if capped else TOO_SLOW) from e
        except gdal.ToolCancelled as e:
            raise Stopped from e

    # --- The run ---

    def run(self) -> dict[str, Any]:
        if self.job.start(self.run_id) is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        tmp = Path(tempfile.mkdtemp(prefix="karta-raster-", dir=self.deps.tmp_root))
        try:
            return self._run(tmp)
        except Stopped, JobNotRunning:
            return self._stopped()
        except RasterError as e:
            self._failed(str(e))
            raise
        except Exception as e:
            log.exception("raster_build %s failed", self.job_id)
            self._failed(messages.internal_error("The raster could not be processed."))
            raise RasterError("internal error") from e
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def _run(self, tmp: Path) -> dict[str, Any]:
        layer = self._layer() if self.reprocess else None
        upload = self._upload()
        self.filename = str(upload["filename"])
        source = self._open(str(upload["storage_key"]), int(upload["size"]))
        self._check_disk(tmp, source.size)
        self.check_stop()

        info = self._gdalinfo(source, stats="approx")
        inspection = raster.inspect(info, driver=source.driver, limits=self.deps.limits)
        proposed = raster.propose(inspection, source.name)
        given = (
            self.payload.settings.model_dump(mode="json", exclude_none=True)
            if self.payload.settings
            else None
        )
        settings_source = "given" if given is not None else "proposed"
        kept = ((layer.get("raster") or {}).get("settings")) or None if layer else None
        if given is None and self.replace and kept:
            # A replace keeps the layer's settings only when they fit the new file.
            try:
                settings = raster.resolve_settings(kept, inspection, source.name)
                settings_source = "kept"
            except RasterError:
                settings = raster.resolve_settings(None, inspection, source.name)
        else:
            if given is None and layer is not None:
                given = kept
            settings = raster.resolve_settings(given, inspection, source.name)
        self.job.progress(INSPECT_DONE, force=True)
        self.check_stop()

        mode = raster.image_mode(settings, inspection)
        cog = tmp / "cog.tif"
        self._cog(source, inspection, settings, mode, cog, tmp)
        cog_info = self._local_info(cog)
        max_zoom = raster.zoom_for_resolution(abs(float(cog_info["geoTransform"][1])))
        extent = inspection["extent4326"]
        min_zoom = raster.min_zoom_for(extent, max_zoom)
        self.job.progress(COG_DONE, force=True)
        self.check_stop()

        encoding: dict[str, float] | None = None
        statistics: dict[str, float] | None = None
        if mode == "data":
            display = tmp / "encoded.tif"
            encoded = self._encode(cog, display)
            encoding = {"scale": encoded["scale"], "offset": encoded["offset"]}
            statistics = {"min": encoded["min"], "max": encoded["max"]}
        else:
            display = cog
        mbtiles = tmp / "tiles.mbtiles"
        self._tiles(display, mbtiles, mode, extent, max_zoom, min_zoom)
        if display != cog:
            display.unlink(missing_ok=True)
        out = tmp / "tiles.pmtiles"
        try:
            raster.mbtiles_to_pmtiles(mbtiles, out, should_stop=self.busy_stop)
        except InterruptedError as e:
            raise Stopped from e
        mbtiles.unlink(missing_ok=True)
        header = pmtiles.read(out)
        self.job.progress(TILES_DONE, force=True)
        self.check_stop()

        cog_size, tiles_size = cog.stat().st_size, out.stat().st_size
        for key, path, content_type in (
            (self.cog_key, cog, COG_CONTENT_TYPE),
            (self.tiles_key, out, PMTILES_CONTENT_TYPE),
        ):
            self.uploaded.append(key)  # before the call: a partial upload is deleted too
            self.deps.storage.put_file(key, path, content_type)
            self.check_stop()

        record = {
            "inspection": inspection,
            "settings": settings,
            "proposed": proposed,
            # The served tile format, from the PMTiles header: the server's
            # tileset metadata and TileJSON read it from the catalog.
            "tileFormat": header.tile_type,
        }
        if statistics is not None:
            record["statistics"] = statistics
        build = {
            "size": cog_size,
            "tiles_size": tiles_size,
            "min_zoom": header.min_zoom,
            "max_zoom": header.max_zoom,
            "bounds": list(header.bounds),
            "tile_encoding": "dem" if mode == "data" else "image",
            "encoding": encoding,
        }
        result = {
            "layer_ids": [self.layer_id],
            "layer_id": self.layer_id,
            "build_id": self.build_id,
            "kind": settings["kind"],
        }
        if self.replace:
            result["upload_id"] = self.upload_id
            result["settings_source"] = settings_source
        self._complete(record, build, settings, statistics, encoding, extent, result)
        log.info(
            "job %s: raster %s built (%s, zooms %d-%d, %d + %d bytes)",
            self.job_id,
            self.layer_id,
            settings["kind"],
            header.min_zoom,
            header.max_zoom,
            cog_size,
            tiles_size,
        )
        return result

    # --- Steps ---

    def _layer(self) -> dict[str, Any]:
        with self.db.connect() as conn:
            layer = conn.execute(
                "SELECT id, kind, source_type, upload_id, raster FROM karta.layers WHERE id = %s",
                (self.layer_id,),
            ).fetchone()
        if layer is None:
            raise RasterError("The layer no longer exists.")
        if layer["kind"] != "raster":
            raise RasterError("Only raster layers can be reprocessed.")
        if layer["source_type"] != "upload":
            raise RasterError("Only an uploaded raster layer can have its data replaced.")
        self.old_upload_id = str(layer["upload_id"]) if layer["upload_id"] else None
        self.replace = self.old_upload_id != self.upload_id
        return layer

    def _upload(self) -> dict[str, Any]:
        with self.db.connect() as conn:
            if self.reprocess and not self.replace:
                row = conn.execute(
                    "SELECT storage_key, filename, size, status FROM karta.uploads WHERE id = %s",
                    (self.upload_id,),
                ).fetchone()
                if row is None:
                    raise RasterError("The upload was not found.")
                return row
            row = conn.execute(
                """
                UPDATE karta.uploads SET status = 'processing', error = NULL, updated_at = now()
                WHERE id = %s AND status IN ('uploaded', 'processing', 'failed')
                RETURNING storage_key, filename, size
                """,
                (self.upload_id,),
            ).fetchone()
            if row is not None:
                self.claimed = True
                return row
            current = conn.execute(
                "SELECT status FROM karta.uploads WHERE id = %s", (self.upload_id,)
            ).fetchone()
        if current is None:
            raise RasterError("The upload was not found.")
        log.warning("job %s: upload %s is %s", self.job_id, self.upload_id, current["status"])
        raise RasterError(messages.UPLOAD_NOT_WAITING)

    def _open(self, key: str, size: int) -> Source:
        storage = self.deps.storage
        remote = storage.vsis3_path(key)
        base = gdal.hardened_read_config(storage, remote)
        if self.filename.lower().endswith(".zip"):
            try:
                members = list_zip(storage, key)
            except IngestError as e:
                raise RasterError(str(e)) from e
            member = raster.zip_raster([m.filename for m in members])
            unzipped = sum(m.file_size for m in members)
            if unzipped > MAX_UNZIPPED_BYTES:
                raise RasterError(UNPACKS_TOO_LARGE)
            return Source(
                path=f"/vsizip/{remote}/{member}",
                driver=raster.input_driver(member),
                config=raster.read_config(base, zipped=True),
                name=member.rsplit("/", 1)[-1],
                size=max(size, unzipped),
            )
        return Source(
            path=remote,
            driver=raster.input_driver(self.filename),
            config=raster.read_config(base, zipped=False),
            name=self.filename,
            size=size,
        )

    def _check_disk(self, tmp: Path, size: int) -> None:
        free = shutil.disk_usage(tmp).free
        if free < DISK_FACTOR * size:
            raise RasterError(
                "The server has too little free disk space for this raster: it needs "
                f"{messages.size_text(DISK_FACTOR * size)} and has {messages.size_text(free)}. "
                "Retry the job later, or ask whoever runs this server to make room."
            )

    def _env(self, config: Mapping[str, str] | None, tmp: Path | None = None) -> dict[str, str]:
        extra = {"CPL_TMPDIR": str(tmp)} if tmp is not None else None
        return gdal.tool_environment(config, extra, base=self.deps.environ)

    def _gdalinfo(
        self, source: Source, *, stats: raster.Stats = None, hist: bool = False
    ) -> dict[str, Any]:
        result = self.tool(
            raster.gdalinfo_args(source.path, source.driver, source.config, stats=stats, hist=hist),
            env=self._env(source.config),
            what=f"Reading the file as {raster.FORMAT_NAMES.get(source.driver, source.driver)}",
            cap=PROBE_TIMEOUT_SECONDS,
        )
        try:
            return json.loads(result.stdout)
        except ValueError as e:
            raise RasterError(
                "The file could not be read as a raster. It may be damaged. Save it again as "
                "GeoTIFF and upload that."
            ) from e

    def _local_info(self, path: Path) -> dict[str, Any]:
        result = self.tool(
            ["gdalinfo", *gdal.config_args(raster.LOCAL_CONFIG), "-json", "-nomd", str(path)],
            env=self._env(None),
            what="Reading the COG",
            cap=PROBE_TIMEOUT_SECONDS,
        )
        return json.loads(result.stdout)

    def _cog(
        self,
        source: Source,
        inspection: dict[str, Any],
        settings: dict[str, Any],
        mode: str,
        out: Path,
        tmp: Path,
    ) -> None:
        stretch = None
        if mode == "multiband":
            stretch = self._stretch(source, inspection, settings)
        path, driver = source.path, source.driver
        if settings.get("nodata") is not None:
            # The override on a local VRT over the upload; the next step reads our VRT.
            vrt = tmp / "nodata.vrt"
            self.tool(
                raster.nodata_vrt_args(path, driver, source.config, settings["nodata"], vrt),
                env=self._env(source.config, tmp),
                what="Setting the nodata value",
            )
            path, driver = str(vrt), "VRT"
        native = raster.native_zoom(inspection["extent4326"], inspection["width"])
        zoom_level = self.deps.limits.max_zoom if native > self.deps.limits.max_zoom else None
        band_type = ""
        if mode == "data":
            band_type = inspection["bands"][settings["band"] - 1]["type"]
        args = raster.cog_args(
            source=path,
            driver=driver,
            config=source.config,
            out=out,
            mode=mode,
            settings=settings,
            nodata=raster.has_nodata(inspection, settings),
            zoom_level=zoom_level,
            stretch=stretch,
            float_data=band_type.startswith("Float"),
        )
        self.tool(
            args,
            env=self._env(source.config, tmp),
            what="Writing the COG",
            start=INSPECT_DONE,
            end=COG_DONE,
        )

    def _stretch(
        self, source: Source, inspection: dict[str, Any], settings: dict[str, Any]
    ) -> list[tuple[float, float]]:
        if settings["stretch"] == "minmax":
            # The inspection's own are of a part of the pixels.
            exact = raster.inspect(
                self._gdalinfo(source, stats="exact"),
                driver=source.driver,
                limits=self.deps.limits,
            )
            # What the panel shows is then exact too.
            inspection["bands"] = exact["bands"]
            out = []
            for b in settings["bands"]:
                band = exact["bands"][b - 1]
                if band["min"] is None or band["max"] is None:
                    raise RasterError(f"Band {b} has no values to stretch.")
                out.append((band["min"], band["max"]))
            return out
        info = self._gdalinfo(source, hist=True)
        by_index = {int(b.get("band") or i + 1): b for i, b in enumerate(info.get("bands") or [])}
        return [raster.percentiles(by_index[b]) for b in settings["bands"]]

    def _encode(self, cog: Path, out: Path) -> dict[str, float]:
        start = COG_DONE
        end = COG_DONE + (TILES_DONE - COG_DONE) * 0.4
        try:
            result = gdal.run_tool(
                raster.encode_args(self.deps.python, ENCODE_SCRIPT, cog, out),
                env=self._env(raster.LOCAL_CONFIG),
                timeout=self.remaining(),
                on_progress=lambda v: self.job.progress(start + (end - start) * v),
                should_stop=self.busy_stop,
            )
        except gdal.ToolFailed as e:
            if e.result.returncode == 2:
                raise RasterError(
                    "Every pixel of the raster is marked as empty (nodata). Check its nodata "
                    "value, then upload it again."
                ) from e
            log.warning("job %s: dem_encode: %s", self.job_id, e.result.stderr[-2000:])
            raise RasterError(messages.internal_error("The raster could not be processed.")) from e
        except gdal.ToolTimeout as e:
            raise RasterError(TOO_SLOW) from e
        except gdal.ToolCancelled as e:
            raise Stopped from e
        return raster.parse_encode_output(result.stdout)

    def _tiles(
        self,
        display: Path,
        out: Path,
        mode: str,
        extent: list[float],
        max_zoom: int,
        min_zoom: int,
    ) -> None:
        start = COG_DONE + (TILES_DONE - COG_DONE) * (0.4 if mode == "data" else 0.0)
        middle = start + (TILES_DONE - start) * 0.6
        env = self._env(raster.LOCAL_CONFIG, out.parent)
        self.tool(
            raster.mbtiles_args(
                source=display,
                out=out,
                tile_format=tile_format(mode),
                add_mask=mode == "rgb",
                bounds=extent,
                name=self.layer_id,
            ),
            env=env,
            what="Making the tiles",
            start=start,
            end=middle,
        )
        levels = max_zoom - min_zoom
        resampling = "average" if mode in ("rgb", "rgba", "multiband") else "nearest"
        if levels > 0:
            self.tool(
                raster.add_overviews_args(out, resampling=resampling, levels=levels),
                env=env,
                what="Making the lower zooms",
                start=middle,
                end=TILES_DONE - 0.03,
            )
        self._low_zooms(out, mode, extent, resampling, env)

    def _low_zooms(
        self, out: Path, mode: str, extent: list[float], resampling: str, env: dict[str, str]
    ) -> None:
        """The levels below GDAL's, so a small raster stays on the map when zoomed out."""
        lowest = raster.mbtiles_lowest_zoom(out)
        if lowest is None:
            return
        floor = min(lowest, raster.low_zoom_floor(extent))
        work = out.parent / "low-zooms"
        work.mkdir(exist_ok=True)
        fmt = tile_format(mode)
        tiles: list[tuple[int, int, int, Path]] = []
        for z in range(lowest - 1, floor - 1, -1):
            for x, y in raster.extent_tile_list(extent, z):
                path = work / f"{z}-{x}-{y}.{fmt}"
                self.tool(
                    raster.low_tile_args(
                        out,
                        path,
                        z=z,
                        x=x,
                        y=y,
                        tile_format=fmt,
                        dem=mode == "data",
                        resampling=resampling,
                    ),
                    env=env,
                    what="Making the lowest zooms",
                )
                tiles.append((z, x, y, path))
            self.check_stop()
        raster.mbtiles_add_tiles(out, tiles)

    def _style(
        self,
        settings: Mapping[str, Any],
        statistics: Mapping[str, float] | None,
        encoding: Mapping[str, float] | None,
    ) -> dict[str, Any]:
        return raster_style(
            self.deps.styles,
            settings["kind"],
            elevation=bool(settings.get("elevation")),
            statistics=dict(statistics) if statistics else None,
            offset=encoding["offset"] if encoding else None,
        )

    def _complete(
        self,
        record: dict[str, Any],
        build: dict[str, Any],
        settings: dict[str, Any],
        statistics: dict[str, float] | None,
        encoding: dict[str, float] | None,
        extent: list[float],
        result: dict[str, Any],
    ) -> None:
        style = self._style(settings, statistics, encoding)
        with self.db.transaction() as conn:
            if self.reprocess:
                self._complete_reprocess(conn, record, build, style, extent)
            else:
                self._complete_new(conn, record, build, style, extent)
                team_id = self.payload.team_id
                if team_id is not None and not teams.give_new_layers(
                    conn, team_id, [str(self.layer_id)], teams.RASTER_ACTIONS
                ):
                    result["team_gone"] = True
            if self.claimed:
                updated = conn.execute(
                    "UPDATE karta.uploads SET status = 'done', error = NULL, updated_at = now() "
                    "WHERE id = %s AND status = 'processing'",
                    (self.upload_id,),
                ).rowcount
                if updated == 0:
                    raise RasterError("The upload changed while it was being processed.")
            self.job.complete(conn, result, self.layer_id)
        self.uploaded.clear()  # they belong to the build now

    def _insert_build(self, conn: psycopg.Connection, build: dict[str, Any]) -> None:
        conn.execute(
            "INSERT INTO karta.builds (id, layer_id, format, storage_key, size, min_zoom, "
            "max_zoom, bounds, job_id, tiles_key, tiles_size, tile_encoding, encoding) "
            "VALUES (%s, %s, 'cog', %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)",
            (
                self.build_id,
                self.layer_id,
                self.cog_key,
                build["size"],
                build["min_zoom"],
                build["max_zoom"],
                build["bounds"],
                self.job_id,
                self.tiles_key,
                build["tiles_size"],
                build["tile_encoding"],
                json.dumps(build["encoding"]) if build["encoding"] is not None else None,
            ),
        )

    def _complete_new(
        self,
        conn: psycopg.Connection,
        record: dict[str, Any],
        build: dict[str, Any],
        style: dict[str, Any],
        extent: list[float],
    ) -> None:
        title = readable_title(file_stem(self.filename))
        base = conn.execute("SELECT karta.slugify(%s) AS slug", (title,)).fetchone()["slug"]
        # The layer starts live without a build (the check ties published to a
        # build, and the build references the layer); it is published below,
        # in the same transaction (D-105).
        for n in range(1, 10_000):
            slug = base if n == 1 else f"{base}-{n}"
            row = conn.execute(
                "INSERT INTO karta.layers (id, slug, kind, source_type, upload_id, attributes, "
                "title, extent, min_zoom, max_zoom, raster, visibility) "
                "VALUES (%s, %s, 'raster', 'upload', %s, '[]'::jsonb, %s, %s, %s, %s, "
                "%s::jsonb, 'private') ON CONFLICT (slug) DO NOTHING RETURNING id",
                (
                    self.layer_id,
                    slug,
                    self.upload_id,
                    title,
                    extent,
                    build["min_zoom"],
                    build["max_zoom"],
                    json.dumps(record),
                ),
            ).fetchone()
            if row is not None:
                break
        else:  # pragma: no cover
            raise RasterError("No free layer slug was found.")
        style_id = conn.execute(
            "INSERT INTO karta.styles (layer_id, name, spec) VALUES (%s, 'Default', %s::jsonb) "
            "RETURNING id",
            (self.layer_id, json.dumps(style)),
        ).fetchone()["id"]
        self._insert_build(conn, build)
        conn.execute(
            "UPDATE karta.layers SET default_style_id = %s, current_build_id = %s, "
            "mode = 'published' WHERE id = %s",
            (style_id, self.build_id, self.layer_id),
        )
        conn.execute(
            "SELECT pg_notify('karta_catalog', %s)",
            (json.dumps({"entity": "layer", "id": self.layer_id, "action": "insert"}),),
        )

    def _complete_reprocess(
        self,
        conn: psycopg.Connection,
        record: dict[str, Any],
        build: dict[str, Any],
        style: dict[str, Any],
        extent: list[float],
    ) -> None:
        layer = conn.execute(
            "SELECT id, kind, upload_id, current_build_id, default_style_id, raster "
            "FROM karta.layers WHERE id = %s FOR UPDATE",
            (self.layer_id,),
        ).fetchone()
        if layer is None:
            raise RasterError("The layer was deleted while it was being processed.")
        current_upload = str(layer["upload_id"]) if layer["upload_id"] else None
        if layer["kind"] != "raster" or current_upload != self.old_upload_id:
            raise RasterError("The layer changed while it was being processed.")
        self._insert_build(conn, build)
        previous = layer["current_build_id"]
        if previous is not None:
            conn.execute(
                "UPDATE karta.builds SET superseded_at = now() "
                "WHERE id = %s AND superseded_at IS NULL",
                (str(previous),),
            )
        conn.execute(
            "UPDATE karta.layers SET current_build_id = %s, mode = 'published', "
            "raster = %s::jsonb, extent = %s, min_zoom = %s, max_zoom = %s, upload_id = %s, "
            "revision = revision + 1, updated_at = now() WHERE id = %s",
            (
                self.build_id,
                json.dumps(record),
                extent,
                build["min_zoom"],
                build["max_zoom"],
                self.upload_id,
                self.layer_id,
            ),
        )
        # The default style follows the kind only when the tiles change between
        # pictures and values; otherwise the admin's style stays.
        old_settings = (layer["raster"] or {}).get("settings") or {}
        old_dem = old_settings.get("kind") == "data"
        new_dem = record["settings"]["kind"] == "data"
        if old_settings and old_dem != new_dem:
            self._replace_default_style(conn, layer["default_style_id"], style)
        conn.execute(
            "SELECT pg_notify('karta_catalog', %s)",
            (json.dumps({"entity": "layer", "id": self.layer_id, "action": "update"}),),
        )

    def _replace_default_style(
        self, conn: psycopg.Connection, style_id: Any, spec: dict[str, Any]
    ) -> None:
        if style_id is not None:
            conn.execute(
                "UPDATE karta.styles SET spec = %s::jsonb, updated_at = now() WHERE id = %s",
                (json.dumps(spec), str(style_id)),
            )
            return
        taken = {
            r["name"].lower()
            for r in conn.execute(
                "SELECT name FROM karta.styles WHERE layer_id = %s", (self.layer_id,)
            ).fetchall()
        }
        name = next(
            n
            for n in ("Default", *(f"Default {i}" for i in range(2, 1000)))
            if n.lower() not in taken
        )
        new_id = conn.execute(
            "INSERT INTO karta.styles (layer_id, name, spec) VALUES (%s, %s, %s::jsonb) "
            "RETURNING id",
            (self.layer_id, name, json.dumps(spec)),
        ).fetchone()["id"]
        conn.execute(
            "UPDATE karta.layers SET default_style_id = %s WHERE id = %s", (new_id, self.layer_id)
        )

    # --- Endings ---

    def _discard(self) -> None:
        """Delete the files of a build that did not complete (best effort)."""
        keys, self.uploaded = self.uploaded, []
        for key in keys:
            try:
                self.deps.storage.delete(key)
            except Exception:
                log.exception("job %s: could not delete %s; cleanup removes it", self.job_id, key)

    def _mark_upload_failed(self, message: str) -> None:
        if not self.claimed:
            return
        try:
            with self.db.connect() as conn:
                conn.execute(
                    "UPDATE karta.uploads SET status = 'failed', error = %s, updated_at = now() "
                    "WHERE id = %s AND status = 'processing'",
                    (safe_error(message), self.upload_id),
                )
        except Exception:
            log.exception("job %s: could not mark upload %s failed", self.job_id, self.upload_id)

    def _failed(self, message: str) -> None:
        self._discard()
        self.job.fail(message)
        self._mark_upload_failed(message)

    def _stopped(self) -> dict[str, Any]:
        self._discard()
        if self.job.cancelled or not self.job.is_running():
            self.job.cancelled = True
            self._mark_upload_failed("Processing was cancelled.")
            log.info("job %s was cancelled; cleaned up", self.job_id)
            return {"status": "cancelled"}
        message = messages.stopped()
        self.job.fail(message)
        self._mark_upload_failed(message)
        return {"status": "stopped"}


def run(
    payload: RasterBuildJob,
    *,
    run_id: str | None = None,
    stop: Callable[[], bool] = lambda: False,
    deps: RasterDeps | None = None,
) -> dict[str, Any]:
    """Run one raster build. Raises :class:`RasterError` after recording a failure."""
    return _Build(payload, deps or RasterDeps.from_env(), stop, run_id).run()


def register(hatchet: Hatchet, env: Mapping[str, str] | None = None) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=RasterBuildJob,
        execution_timeout=timedelta(seconds=build_timeout_seconds(env)),
        schedule_timeout=LOAD_WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
        slot_cost=heavy_slot_cost(env),
        max_reassignments_allowed=MAX_REASSIGNMENTS,
        # One build per upload at a time (contract).
        concurrency=[
            ConcurrencyStrategy(
                expression="input.upload_id", max_runs=1, strategy="GROUP_ROUND_ROBIN"
            ),
            loads.per_person(),
        ],
    )
    def raster_build(payload: RasterBuildJob, ctx: Context) -> dict[str, Any]:
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled)

    return [raster_build]


__all__ = [
    "TASK_NAME",
    "RasterDeps",
    "cog_key",
    "register",
    "run",
    "tile_format",
    "tiles_key",
]
