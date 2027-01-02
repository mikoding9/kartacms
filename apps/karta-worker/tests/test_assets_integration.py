"""sprite_build and glyph_build against spreet, build_pbf_glyphs, PostgreSQL and RustFS.

Runs only when KARTA_TEST_INGEST=true and spreet and build_pbf_glyphs are on
PATH, which in practice means inside the worker container (see
test_ingest_integration.py for the command; KARTA_TEST_ADMIN_DATABASE_URL is
needed too). The tests create the sprite sets, icons, fonts and jobs rows that
karta-app would create, run the tasks directly without the queue, and remove
every row and object they made.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import struct
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import GlyphBuildJob, SpriteBuildJob
from karta_worker import fonts
from karta_worker.db import Database
from karta_worker.storage import Storage
from karta_worker.tasks import glyph_build, sprite_build

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("KARTA_TEST_INGEST", "").lower() != "true",
        reason="set KARTA_TEST_INGEST=true to run the worker integration tests",
    ),
    pytest.mark.skipif(
        shutil.which("spreet") is None or shutil.which("build_pbf_glyphs") is None,
        reason="spreet and build_pbf_glyphs not on PATH (run inside the worker image)",
    ),
]

FIXTURES = Path(__file__).parent / "fixtures"
BUNDLED = frozenset({"Noto Sans Regular", "Noto Sans Bold", "Noto Sans Italic"})


class Env:
    def __init__(self) -> None:
        self.storage = Storage.from_env()
        self.db = Database.from_env()
        admin = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        admin["dbname"] = conninfo_to_dict(self.db.settings.url).get("dbname", "karta")
        self.admin_conninfo = make_conninfo(**admin)
        self.admin = psycopg.connect(self.admin_conninfo, autocommit=True, row_factory=dict_row)
        self.base = f"test-assets/{secrets.token_hex(6)}"
        self.keys: list[str] = []
        self.sets: list[str] = []
        self.fonts: list[str] = []
        self.jobs: list[str] = []

    def q(self, query: str, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params)
        return cur.fetchall() if cur.description else []

    def one(self, query: str, *params: Any) -> dict[str, Any]:
        rows = self.q(query, *params)
        assert rows, query
        return rows[0]

    def new_job(self, job_type: str, payload: dict[str, Any]) -> str:
        job_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload) "
            "VALUES (%s, %s, 'queued', %s::jsonb)",
            job_id,
            job_type,
            json.dumps({"job_id": job_id, **payload}),
        )
        self.jobs.append(job_id)
        return job_id

    def job(self, job_id: str) -> dict[str, Any]:
        return self.one("SELECT * FROM karta.jobs WHERE id = %s", job_id)

    # --- Sprites ---

    def sprite_set(self, icons: list[str], *, sdf: bool = False) -> str:
        set_id = str(uuid.uuid4())
        suffix = secrets.token_hex(4)
        self.q(
            "INSERT INTO karta.sprite_sets (id, name, slug, sdf) VALUES (%s, %s, %s, %s)",
            set_id,
            f"Test icons {suffix}",
            f"test-icons-{suffix}",
            sdf,
        )
        self.sets.append(set_id)
        for name in icons:
            self.add_icon(set_id, name, (FIXTURES / "icons" / f"{name}.svg").read_bytes())
        return set_id

    def add_icon(self, set_id: str, name: str, svg: bytes) -> None:
        icon_id = str(uuid.uuid4())
        key = f"{self.base}/sprites/{set_id}/icons/{icon_id}.svg"
        self.storage.put(key, svg, "image/svg+xml")
        self.keys.append(key)
        self.q(
            "INSERT INTO karta.icons (id, sprite_set_id, name, storage_key) "
            "VALUES (%s, %s, %s, %s)",
            icon_id,
            set_id,
            name,
            key,
        )

    def build_sprite(self, set_id: str) -> tuple[str, dict[str, Any]]:
        job_id = self.new_job("sprite_build", {"sprite_set_id": set_id})
        payload = SpriteBuildJob(job_id=uuid.UUID(job_id), sprite_set_id=uuid.UUID(set_id))
        result = sprite_build.run(payload, db=self.db, storage=self.storage)
        row = self.one("SELECT storage_prefix FROM karta.sprite_sets WHERE id = %s", set_id)
        if row["storage_prefix"]:
            self.keys += [f"{row['storage_prefix']}/{name}" for name in sprite_build.OUTPUTS]
        return job_id, result

    # --- Fonts ---

    def font(self, fixture: str) -> str:
        font_id = str(uuid.uuid4())
        key = f"{self.base}/fonts/{font_id}/source.ttf"
        self.storage.put(key, (FIXTURES / fixture).read_bytes(), "font/ttf")
        self.keys.append(key)
        self.q(
            "INSERT INTO karta.fonts (id, filename, source_key) VALUES (%s, %s, %s)",
            font_id,
            fixture,
            key,
        )
        self.fonts.append(font_id)
        return font_id

    def build_glyphs(self, font_id: str) -> tuple[str, dict[str, Any] | None, Exception | None]:
        job_id = self.new_job("glyph_build", {"font_id": font_id})
        payload = GlyphBuildJob(job_id=uuid.UUID(job_id), font_id=uuid.UUID(font_id))
        result, error = None, None
        try:
            result = glyph_build.run(payload, db=self.db, storage=self.storage, bundled=BUNDLED)
        except glyph_build.GlyphError as e:
            error = e
        row = self.one("SELECT storage_prefix FROM karta.fonts WHERE id = %s", font_id)
        if row["storage_prefix"]:
            self.keys += [f"{row['storage_prefix']}/{r}.pbf" for r in fonts.GLYPH_RANGES]
        return job_id, result, error

    def listen(self) -> psycopg.Connection:
        conn = psycopg.connect(self.admin_conninfo, autocommit=True)
        conn.execute("LISTEN karta_catalog")
        return conn

    def cleanup(self) -> None:
        if self.jobs:
            self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        if self.sets:
            self.q("DELETE FROM karta.sprite_sets WHERE id = ANY(%s::uuid[])", self.sets)
        if self.fonts:
            self.q("DELETE FROM karta.fonts WHERE id = ANY(%s::uuid[])", self.fonts)
        for key in self.keys:
            self.storage.delete(key)
        self.admin.close()


@pytest.fixture(scope="module")
def env() -> Iterator[Env]:
    e = Env()
    default = e.one("SELECT revision, storage_prefix FROM karta.sprite_sets WHERE slug = 'default'")
    try:
        yield e
    finally:
        e.cleanup()
    check = Env()
    try:
        # Nothing left behind, and the seeded Default set untouched.
        assert check.q("SELECT 1 FROM karta.jobs WHERE id = ANY(%s::uuid[])", e.jobs) == []
        assert check.q("SELECT 1 FROM karta.sprite_sets WHERE id = ANY(%s::uuid[])", e.sets) == []
        assert check.q("SELECT 1 FROM karta.fonts WHERE id = ANY(%s::uuid[])", e.fonts) == []
        for key in e.keys:
            assert not check.storage.exists(key), key
        after = check.one(
            "SELECT revision, storage_prefix FROM karta.sprite_sets WHERE slug = 'default'"
        )
        assert after == default
    finally:
        check.admin.close()


def notifications(conn: psycopg.Connection) -> list[dict[str, Any]]:
    return [json.loads(n.payload) for n in conn.notifies(timeout=1.0, stop_after=20)]


def png_size(data: bytes) -> tuple[int, int]:
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    return struct.unpack(">II", data[16:24])


# --- sprite_build ---------------------------------------------------------------------------


def test_an_older_sprite_build_gives_way(env: Env) -> None:
    """One that was given back to the queue may end after the one for the newer icons."""
    set_id = env.sprite_set(["circle"])
    job_id = env.new_job("sprite_build", {"sprite_set_id": set_id})
    newer: list[dict[str, Any]] = []

    def stop() -> None:
        if not newer:
            newer.append(env.build_sprite(set_id)[1])

    payload = SpriteBuildJob(job_id=uuid.UUID(job_id), sprite_set_id=uuid.UUID(set_id))
    result = sprite_build.run(payload, db=env.db, storage=env.storage, stop=stop)
    row = env.one("SELECT revision, storage_prefix FROM karta.sprite_sets WHERE id = %s", set_id)
    assert result == {"revision": row["revision"], "icons": 1, "newer": True}
    assert newer[0]["revision"] == row["revision"]
    assert env.one("SELECT status FROM karta.jobs WHERE id = %s", job_id)["status"] == "succeeded"
    builds = env.storage.list(f"{row['storage_prefix'].rsplit('/', 1)[0]}/")
    assert {o.key.rsplit("/", 1)[0] for o in builds} == {row["storage_prefix"]}


def test_sprite_with_two_icons(env: Env) -> None:
    set_id = env.sprite_set(["circle", "square"])
    listener = env.listen()
    try:
        job_id, result = env.build_sprite(set_id)
        notified = notifications(listener)
    finally:
        listener.close()

    assert result == {"revision": 1, "icons": 2}
    job = env.job(job_id)
    assert (job["status"], job["progress"], job["result"], job["error"]) == (
        "succeeded",
        1,
        result,
        None,
    )
    row = env.one("SELECT revision, storage_prefix FROM karta.sprite_sets WHERE id = %s", set_id)
    assert row["revision"] == 1
    prefix = row["storage_prefix"]
    assert prefix.startswith(f"sprites/{set_id}/builds/") and not prefix.endswith("/")
    assert {"entity": "sprite_set", "id": set_id, "action": "update"} in notified

    files = {name: env.storage.get(f"{prefix}/{name}") for name in sprite_build.OUTPUTS}
    index1, index2 = json.loads(files["sprite.json"]), json.loads(files["sprite@2x.json"])
    assert set(index1) == set(index2) == {"circle", "square"}
    for name in ("circle", "square"):
        assert index1[name]["pixelRatio"] == 1 and index2[name]["pixelRatio"] == 2
        assert index2[name]["width"] == 2 * index1[name]["width"]
        assert index2[name]["height"] == 2 * index1[name]["height"]
    assert (index1["circle"]["width"], index1["circle"]["height"]) == (12, 12)
    w1, h1 = png_size(files["sprite.png"])
    assert png_size(files["sprite@2x.png"]) == (2 * w1, 2 * h1)
    assert env.storage.head(f"{prefix}/sprite.png")["size"] == len(files["sprite.png"])

    # A rebuild: the next revision under a new key; the old build stays (rule 7).
    _, again = env.build_sprite(set_id)
    assert again == {"revision": 2, "icons": 2}
    new_prefix = env.one("SELECT storage_prefix FROM karta.sprite_sets WHERE id = %s", set_id)[
        "storage_prefix"
    ]
    assert new_prefix != prefix
    assert env.storage.exists(f"{prefix}/sprite.json")


def test_recolourable_sprite_is_a_distance_field(env: Env) -> None:
    set_id = env.sprite_set(["circle", "square"], sdf=True)
    env.build_sprite(set_id)
    prefix = env.one("SELECT storage_prefix FROM karta.sprite_sets WHERE id = %s", set_id)[
        "storage_prefix"
    ]
    for ratio in ("", "@2x"):
        index = json.loads(env.storage.get(f"{prefix}/sprite{ratio}.json"))
        assert set(index) == {"circle", "square"}
        assert all(entry["sdf"] is True for entry in index.values())


def test_empty_sprite_set(env: Env) -> None:
    set_id = env.sprite_set([])
    job_id, result = env.build_sprite(set_id)
    assert result == {"revision": 1, "icons": 0}
    assert env.job(job_id)["status"] == "succeeded"
    prefix = env.one("SELECT storage_prefix FROM karta.sprite_sets WHERE id = %s", set_id)[
        "storage_prefix"
    ]
    for ratio in ("", "@2x"):
        assert json.loads(env.storage.get(f"{prefix}/sprite{ratio}.json")) == {}
        assert png_size(env.storage.get(f"{prefix}/sprite{ratio}.png")) == (1, 1)


def test_sprite_refuses_an_unsafe_icon_name(env: Env) -> None:
    set_id = env.sprite_set(["circle"])
    try:
        env.add_icon(set_id, "../escape", (FIXTURES / "icons" / "square.svg").read_bytes())
    except psycopg.errors.CheckViolation:
        pytest.skip("the database already refuses this name")
    with pytest.raises(sprite_build.SpriteError):
        env.build_sprite(set_id)
    job = env.job(job_id := env.jobs[-1])
    assert job["status"] == "failed", job_id
    assert "not valid" in job["error"]
    row = env.one("SELECT revision, storage_prefix FROM karta.sprite_sets WHERE id = %s", set_id)
    assert (row["revision"], row["storage_prefix"]) == (0, None)


def test_sprite_job_cancelled_before_start(env: Env) -> None:
    set_id = env.sprite_set(["circle"])
    job_id = env.new_job("sprite_build", {"sprite_set_id": set_id})
    env.q("UPDATE karta.jobs SET status = 'cancelled', finished_at = now() WHERE id = %s", job_id)
    payload = SpriteBuildJob(job_id=uuid.UUID(job_id), sprite_set_id=uuid.UUID(set_id))
    assert sprite_build.run(payload, db=env.db, storage=env.storage) == {"status": "skipped"}
    assert env.one("SELECT revision FROM karta.sprite_sets WHERE id = %s", set_id)["revision"] == 0


# --- glyph_build ----------------------------------------------------------------------------


def test_glyphs_from_a_font(env: Env) -> None:
    font_id = env.font("karta-test.ttf")
    listener = env.listen()
    try:
        job_id, result, error = env.build_glyphs(font_id)
        notified = notifications(listener)
    finally:
        listener.close()

    assert error is None
    assert result == {"name": "Karta Test Regular", "ranges": 256}
    job = env.job(job_id)
    assert (job["status"], job["result"]) == ("succeeded", result)
    font = env.one("SELECT * FROM karta.fonts WHERE id = %s", font_id)
    assert (font["name"], font["status"], font["error"]) == ("Karta Test Regular", "ready", None)
    prefix = font["storage_prefix"]
    assert prefix.startswith(f"fonts/{font_id}/builds/")
    assert {"entity": "font", "id": font_id, "action": "update"} in notified
    for rng in ("0-255", "256-511", "65280-65535"):
        data = env.storage.get(f"{prefix}/{rng}.pbf")
        assert fonts.pbf_stack_name(data) == ("Karta Test Regular", rng)

    # Another upload of a font with the same name clashes with this ready one.
    other = env.font("karta-test.ttf")
    job_id, result, error = env.build_glyphs(other)
    message = 'A font named "Karta Test Regular" already exists.'
    assert result is None and str(error) == message
    assert (env.job(job_id)["status"], env.job(job_id)["error"]) == ("failed", message)
    row = env.one("SELECT * FROM karta.fonts WHERE id = %s", other)
    assert (row["name"], row["status"], row["error"], row["storage_prefix"]) == (
        None,
        "failed",
        message,
        None,
    )


def test_corrupt_font_fails(env: Env) -> None:
    font_id = env.font("corrupt.ttf")
    job_id, result, error = env.build_glyphs(font_id)
    assert result is None and error is not None
    job = env.job(job_id)
    assert job["status"] == "failed"
    assert "could not be read" in job["error"]
    font = env.one("SELECT * FROM karta.fonts WHERE id = %s", font_id)
    assert (font["status"], font["error"], font["name"], font["storage_prefix"]) == (
        "failed",
        job["error"],
        None,
        None,
    )


def test_font_named_like_a_bundled_font_fails(env: Env) -> None:
    font_id = env.font("noto-clash.ttf")
    job_id, result, error = env.build_glyphs(font_id)
    message = 'A font named "Noto Sans Regular" already exists.'
    assert result is None and str(error) == message
    assert env.job(job_id)["error"] == message
    font = env.one("SELECT status, error, name FROM karta.fonts WHERE id = %s", font_id)
    assert font == {"status": "failed", "error": message, "name": None}


def test_bundled_names_default_to_fonts_json() -> None:
    assert fonts.bundled_font_names() == BUNDLED
