"""Fills a running kartaCMS 0.13.0 with content of every kind it had, through its own API
(M46). scripts/upgrade-test/make-fixture.sh runs it; the database is then dumped as the
upgrade test's fixture.

    python3 -I fill.py main APP_URL SOURCE_DIR MANIFEST    with the worker running
    python3 -I fill.py last APP_URL SOURCE_DIR MANIFEST    with the worker stopped

SOURCE_DIR is the checkout of the tag v0.13.0: its smoke test's raster maker and its
worker's test font are used. MANIFEST is written by `main` and read by `last`: what the
test must know of the fixture (people and their throwaway passwords, keys, ids).

It signs in as KARTA_ADMIN_EMAIL / KARTA_ADMIN_PASSWORD from the environment, and serves
on 127.0.0.1:STUB_PORT what 0.13.0 fetches: a schedule's file, a remote layer's tiles, a
basemap's tiles and the address of a webhook. The server must allow that address
(KARTA_PROXY_ALLOW_PRIVATE, KARTA_OUTBOUND_ALLOW_PRIVATE).

Only the standard library. It stops at the first answer it did not expect.
"""

import http.cookiejar
import http.server
import io
import json
import os
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
import zipfile
import zlib

STUB_PORT = 55495
STUB = f"http://127.0.0.1:{STUB_PORT}"
# Throwaway, and public: the test signs in with them after the upgrade.
PASSWORD = "upgrade-fixture-user-1"  # noqa: S105
# The smallest WebP there is, one pixel: the thumbnails and the catalogue's picture.
WEBP = bytes.fromhex("524946461a000000574542505650384c0d0000002f0000001007101111888808080000")


def png(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    row = b"\x00" + bytes(rgb) * width
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(row * height))
        + chunk(b"IEND", b"")
    )


def collection(features: list[dict]) -> bytes:
    return json.dumps({"type": "FeatureCollection", "features": features}).encode()


def feature(geometry: dict, **properties) -> dict:
    return {"type": "Feature", "properties": properties, "geometry": geometry}


def point(lon: float, lat: float) -> dict:
    return {"type": "Point", "coordinates": [round(lon, 6), round(lat, 6)]}


def square(lon: float, lat: float, size: float) -> dict:
    ring = [[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat]]
    return {"type": "Polygon", "coordinates": [[[round(x, 6), round(y, 6)] for x, y in ring]]}


SPECIES = ["oak", "lime", "plane", "elm", "birch"]
# 60 trees around Amsterdam; `district` is what the row rule and the map's filter use.
TREES = collection(
    [
        feature(
            point(4.86 + (i % 10) * 0.006, 52.35 + (i // 10) * 0.006),
            n=i,
            species=SPECIES[i % 5],
            height=round(4 + (i * 7 % 23) * 0.9, 1),
            district=["centre", "west", "south"][i % 3],
            planted=f"20{10 + i % 15:02d}-03-{1 + i % 28:02d}",
            protected=i % 7 == 0,
        )
        for i in range(60)
    ]
)
# The same trees a year on, for the replace and the schedule: 62 of them.
TREES_NEXT = collection(
    json.loads(TREES)["features"]
    + [
        feature(
            point(4.93, 52.39 + i * 0.001),
            n=60 + i,
            species="oak",
            height=3.5,
            district="centre",
            planted="2026-11-20",
            protected=False,
        )
        for i in range(2)
    ]
)
PARKS = collection(
    [
        feature(square(4.86 + i * 0.012, 52.352 + (i % 3) * 0.01, 0.006), name=name, area_ha=area)
        for i, (name, area) in enumerate(
            [
                ("Vondelpark", 47.0),
                ("Westerpark", 14.5),
                ("Oosterpark", 12.0),
                ("Rembrandtpark", 45.0),
                ("Sarphatipark", 4.5),
            ]
        )
    ]
)
PATHS = collection(
    [
        feature(
            {
                "type": "LineString",
                "coordinates": [
                    [4.86 + i * 0.01, 52.35],
                    [4.87 + i * 0.01, 52.36],
                    [4.88 + i * 0.01, 52.355],
                ],
            },
            name=f"Path {i + 1}",
            surface=["gravel", "asphalt"][i % 2],
        )
        for i in range(8)
    ]
)
STOPS_CSV = (
    b"name,lat,lon,lines\nCentraal,52.3791,4.9003,12\nDam,52.3731,4.8926,6\n"
    b"Leidseplein,52.3641,4.8828,8\n"
)


class Stub(http.server.BaseHTTPRequestHandler):
    """What 0.13.0 fetches from elsewhere: a file, tiles, and a webhook's address."""

    def log_message(self, *args) -> None:
        pass

    def answer(self, status: int, kind: str, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self) -> None:
        path = self.path.split("?")[0]
        if path == "/trees.geojson":
            self.answer(200, "application/geo+json", TREES_NEXT)
        elif path.startswith(("/tiles/", "/basemap/")) and path.endswith(".png"):
            self.answer(200, "image/png", png(256, 256, (120, 160, 120)))
        else:
            self.answer(404, "text/plain", b"not found")

    do_HEAD = do_GET

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path == "/hook-broken":
            self.answer(500, "text/plain", b"no")
        else:
            self.answer(200, "application/json", b"{}")


class Unexpected(Exception):
    pass


class Client:
    def __init__(self, app: str, key: str | None = None) -> None:
        self.app = app.rstrip("/")
        self.key = key
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )

    def call(self, method: str, path: str, body=None, raw: bytes | None = None, headers=None):
        url = path if path.startswith("http://") else self.app + path
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        h = {"Origin": self.app, **(headers or {})}
        if self.key:
            h["Authorization"] = f"Bearer {self.key}"
        if body is not None:
            h["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=h, method=method)  # noqa: S310
        try:
            with self.opener.open(req, timeout=120) as r:
                return r.status, r.read(), dict(r.headers)
        except urllib.error.HTTPError as e:
            return e.code, e.read(), dict(e.headers)

    def do(self, method: str, path: str, body=None, expect=(200, 201, 202, 204), **more) -> dict:
        """The JSON of an answer that must be one of `expect`."""
        status, text, headers = self.call(method, path, body, **more)
        if status not in expect:
            raise Unexpected(
                f"{method} {path}: HTTP {status} {text[:600].decode(errors='replace')}"
            )
        try:
            d = json.loads(text) if text else {}
        except ValueError:  # not JSON, or not text
            d = {}
        if isinstance(d, dict):
            d["_etag"] = headers.get("ETag") or headers.get("Etag") or headers.get("etag")
        return d

    def sign_in(self, email: str, password: str):
        self.do("POST", "/api/auth/sign-in/email", {"email": email, "password": password})
        return self

    def wait_job(self, job_id: str, want: str | None = "succeeded", timeout: float = 300) -> dict:
        end = time.time() + timeout
        job: dict = {}
        while time.time() < end:
            job = self.do("GET", f"/api/jobs/{job_id}")["job"]
            if job["status"] in ("succeeded", "failed", "cancelled"):
                break
            time.sleep(1)
        if want and job.get("status") != want:
            raise Unexpected(
                f"job {job_id} ({job.get('type')}): {job.get('status')} {job.get('error')}"
            )
        return job

    def multipart(self, path: str, filename: str, kind: str, data: bytes) -> dict:
        boundary = uuid.uuid4().hex
        raw = (
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
                f"Content-Type: {kind}\r\n\r\n"
            ).encode()
            + data
            + f"\r\n--{boundary}--\r\n".encode()
        )
        return self.do(
            "POST",
            path,
            raw=raw,
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        )

    def upload(
        self, filename: str, content_type: str, data: bytes, team: str | None = None, **complete
    ) -> dict:
        """Sends a file as the panel does; the job that loads it, not waited for."""
        body = {"filename": filename, "size": len(data), "contentType": content_type}
        if team:
            body["teamId"] = team
        up = self.do("POST", "/api/uploads", body)
        Client(self.app).do(
            "PUT",
            up["url"],
            raw=data,
            headers={"Content-Type": content_type, **up.get("headers", {})},
        )
        return self.do("POST", f"/api/uploads/{up['upload']['id']}/complete", complete)["job"]

    def layer_of(self, job: dict) -> dict:
        done = self.wait_job(job["id"])
        ids = (done.get("result") or {}).get("layer_ids") or [done.get("layerId")]
        return self.do("GET", f"/api/layers/{ids[0]}")["layer"]


def person(
    admin: Client, name: str, email: str, role: str, teams: list[str], accept: bool = True
) -> dict:
    """A user an admin adds, who then sets a password through the invite link."""
    d = admin.do(
        "POST", "/api/users", {"name": name, "email": email, "role": role, "teamIds": teams}
    )
    if accept:
        token = d["link"]["url"].rsplit("/", 1)[1]
        Client(admin.app).do("POST", f"/api/invitations/{token}", {"password": PASSWORD})
    return {
        "id": d["user"]["id"],
        "name": name,
        "email": email,
        "role": role,
        "password": PASSWORD if accept else None,
    }


def main(app: str, source: str, manifest_file: str) -> None:
    admin_email = os.environ["KARTA_ADMIN_EMAIL"]
    admin_password = os.environ["KARTA_ADMIN_PASSWORD"]
    # A wrong password first: the audit log has a failed sign-in.
    Client(app).do(
        "POST",
        "/api/auth/sign-in/email",
        {"email": admin_email, "password": "wrong-password"},
        expect=(401,),
    )
    admin = Client(app).sign_in(admin_email, admin_password)
    admin_id = admin.do("GET", "/api/me")["user"]["id"]

    # --- Teams and people of every role -------------------------------------------
    parks_team = admin.do(
        "POST",
        "/api/teams",
        {"name": "Parks", "description": "Trees and parks", "canMakePublic": True},
    )["team"]["id"]
    roads_team = admin.do("POST", "/api/teams", {"name": "Roads and bridges"})["team"]["id"]
    west_team = admin.do(
        "POST", "/api/teams", {"name": "District West", "description": "Sees the west only"}
    )["team"]["id"]
    empty_team = admin.do("POST", "/api/teams", {"name": "Nobody yet"})["team"]["id"]
    publisher = person(
        admin, "Petra Publisher", "publisher@example.test", "publisher", [parks_team]
    )
    editor = person(
        admin, "Edgar Editor", "editor@example.test", "editor", [parks_team, roads_team]
    )
    viewer = person(admin, "Vera Viewer", "viewer@example.test", "viewer", [west_team])
    second_admin = person(admin, "Ada Admin", "ada@example.test", "admin", [])
    disabled = person(admin, "Dan Disabled", "disabled@example.test", "viewer", [roads_team])
    admin.do("PATCH", f"/api/users/{disabled['id']}", {"status": "disabled"})
    invited = person(
        admin, "Ina Invited", "invited@example.test", "editor", [roads_team], accept=False
    )
    as_publisher = Client(app).sign_in(publisher["email"], PASSWORD)
    as_editor = Client(app).sign_in(editor["email"], PASSWORD)
    as_viewer = Client(app).sign_in(viewer["email"], PASSWORD)
    admin.do("PATCH", "/api/me", {"name": "Fixture Admin"})

    # --- Assets: a sprite set, a font, a basemap -----------------------------------
    sprites = admin.do("POST", "/api/sprite-sets", {"name": "Fixture icons"})["spriteSet"]
    pin = (
        b'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">'
        b'<title>pin</title><circle cx="8" cy="8" r="6" fill="#2a7"/></svg>'
    )
    admin.wait_job(
        admin.multipart(
            f"/api/sprite-sets/{sprites['id']}/icons", "tree.svg", "image/svg+xml", pin
        )["job"]["id"]
    )
    with open(os.path.join(source, "apps/karta-worker/tests/fixtures/karta-test.ttf"), "rb") as f:
        font = admin.multipart("/api/fonts", "karta-test.ttf", "font/ttf", f.read())
    admin.wait_job(font["job"]["id"])
    basemap = admin.do(
        "POST",
        "/api/basemaps",
        {
            "name": "Fixture tiles",
            "type": "raster_tiles",
            "url": f"{STUB}/basemap/{{z}}/{{x}}/{{y}}.png",
            "attribution": "Fixture",
        },
    )["basemap"]

    # --- Layers ---------------------------------------------------------------------
    # 1. An uploaded layer with everything on it.
    trees = admin.layer_of(admin.upload("trees.geojson", "application/geo+json", TREES))
    admin.do(
        "PATCH",
        f"/api/layers/{trees['id']}",
        {
            "title": "Street trees",
            "attribution": "City of Fixture",
            "licence": "CC BY 4.0",
            "keywords": ["trees", "green"],
            "contact": "trees@example.test",
            "timeAttribute": "planted",
            "searchAttributes": ["species", "district"],
        },
    )
    trees_fields = admin.do("GET", f"/api/layers/{trees['id']}")["layer"].get("fields") or []
    if trees_fields:
        fields = [
            {"name": f["name"], "label": f["name"].title(), "popup": f["name"] != "n"}
            for f in trees_fields
        ]
        admin.do("PATCH", f"/api/layers/{trees['id']}", {"fields": fields})
    by_species = admin.do(
        "POST",
        f"/api/layers/{trees['id']}/styles",
        {
            "name": "By species",
            "spec": {
                "layers": [
                    {
                        "id": "trees",
                        "type": "circle",
                        "paint": {
                            "circle-radius": 5,
                            "circle-color": [
                                "match",
                                ["get", "species"],
                                "oak",
                                "#2a7",
                                "lime",
                                "#9c3",
                                "plane",
                                "#4a8",
                                "#888",
                            ],
                        },
                    },
                    {
                        "id": "labels",
                        "type": "symbol",
                        "layout": {
                            "icon-image": f"karta-{sprites['slug']}:tree",
                            "text-field": ["get", "species"],
                            "text-font": ["Noto Sans Regular"],
                            "text-offset": [0, 1.2],
                        },
                    },
                ]
            },
        },
    )["style"]
    # Permissions: one team manages it, one reads a part of it.
    admin.do(
        "PUT",
        f"/api/layers/{trees['id']}/permissions/{parks_team}",
        {"rowFilter": None, "export": True, "write": True, "manage": True},
    )
    admin.do(
        "PUT",
        f"/api/layers/{trees['id']}/permissions/{west_team}",
        {"rowFilter": {"attr": "district", "op": "eq", "value": "west"}, "export": True},
    )
    # Edits, as an editor: a change, a new tree, a deleted one.
    admin.do("PATCH", f"/api/layers/{trees['id']}", {"attachments": {"enabled": True}})
    items = as_editor.do("GET", f"/api/layers/{trees['id']}/items?limit=5")
    first, second = items["items"][0], items["items"][1]
    as_editor.do(
        "PATCH",
        f"/api/layers/{trees['id']}/items/{first['id']}",
        {"properties": {"height": 12.5}},
        headers={"If-Match": f'"{first["etag"]}"'},
    )
    as_editor.do(
        "POST",
        f"/api/layers/{trees['id']}/items",
        {
            "properties": {"n": 100, "species": "oak", "district": "west", "height": 2.0},
            "geometry": point(4.875, 52.371),
        },
    )
    as_editor.do(
        "DELETE",
        f"/api/layers/{trees['id']}/items/{second['id']}",
        headers={"If-Match": f'"{second["etag"]}"'},
    )
    # A photo and a PDF on a tree; one of them deleted again.
    attachments = []
    for filename, kind, data, caption in [
        ("tree.png", "image/png", png(64, 48, (40, 140, 70)), "From the south"),
        ("old.png", "image/png", png(32, 32, (140, 90, 40)), None),
    ]:
        a = as_editor.do(
            "POST",
            f"/api/layers/{trees['id']}/items/{first['id']}/attachments",
            {
                "data": items["data"],
                "filename": filename,
                "size": len(data),
                "contentType": kind,
                "caption": caption,
            },
        )
        up = a["upload"]
        Client(app).do(
            "PUT", up["url"], raw=data, headers=up.get("headers") or {"Content-Type": kind}
        )
        as_editor.do(
            "POST", f"/api/layers/{trees['id']}/attachments/{a['attachment']['id']}/complete"
        )
        attachments.append(a["attachment"]["id"])
    for _ in range(120):
        listed = as_editor.do(
            "GET", f"/api/layers/{trees['id']}/items/{first['id']}/attachments?data={items['data']}"
        )
        if all(a["status"] in ("ready", "failed") for a in listed["attachments"]):
            break
        time.sleep(1)
    as_editor.do("DELETE", f"/api/layers/{trees['id']}/attachments/{attachments[1]}")
    admin.do(
        "PUT",
        f"/api/layers/{trees['id']}/thumbnail",
        raw=WEBP,
        headers={"Content-Type": "image/webp"},
    )

    # 2. A publisher's layer, in their team: cached, and public.
    parks = as_publisher.layer_of(
        as_publisher.upload("parks.geojson", "application/geo+json", PARKS, team=parks_team)
    )
    as_publisher.do(
        "PATCH",
        f"/api/layers/{parks['id']}",
        {"title": "Parks", "mode": "cached", "cacheMaxAgeSeconds": 3600},
    )
    as_publisher.do("PATCH", f"/api/layers/{parks['id']}", {"visibility": "public"})
    # What a publisher makes public is listed once an admin says so (D-208).
    admin.do("PUT", f"/api/layers/{parks['id']}/listing", {"listed": True})
    # A cached tile, read by nobody in particular.
    Client(app).do(
        "GET",
        f"/ogc/collections/{parks['slug']}/tiles/WebMercatorQuad/12/1346/2103",
        expect=(200, 204),
    )

    # 3. A published layer: a PMTiles build, and a second one that replaces it.
    paths = admin.layer_of(admin.upload("paths.geojson", "application/geo+json", PATHS))
    admin.do("PATCH", f"/api/layers/{paths['id']}", {"title": "Footpaths"})
    admin.wait_job(
        admin.do("POST", f"/api/layers/{paths['id']}/publish", {"maxZoom": 12})["job"]["id"]
    )
    admin.wait_job(
        admin.do("POST", f"/api/layers/{paths['id']}/publish", {"maxZoom": 13})["job"]["id"]
    )

    # 4. A table of the database owner's, registered, unlocked and changed once.
    benches = admin.do(
        "POST", "/api/layers", {"schema": "city", "table": "benches", "title": "Benches"}
    )["layer"]
    editing = admin.do("GET", f"/api/layers/{benches['id']}/editing")
    fingerprint = (editing.get("editing") or editing).get("fingerprint")
    admin.do(
        "PUT",
        f"/api/layers/{benches['id']}/editing",
        {"unlocked": True, "fingerprint": fingerprint},
    )
    admin.do(
        "PUT",
        f"/api/layers/{benches['id']}/permissions/{roads_team}",
        {"rowFilter": None, "write": True},
    )
    bench = as_editor.do("GET", f"/api/layers/{benches['id']}/items?limit=1")["items"][0]
    as_editor.do(
        "PATCH",
        f"/api/layers/{benches['id']}/items/{bench['id']}",
        {"properties": {"material": "oak wood"}},
        headers={"If-Match": f'"{bench["etag"]}"'},
    )
    admin.do(
        "PUT",
        f"/api/layers/{benches['id']}/schedule",
        {"every": "day", "atHour": 3, "atMinute": 15},
    )

    # 5. A raster.
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(  # noqa: S603
            [sys.executable, "-I", os.path.join(source, "scripts/smoke/make-rasters.py"), tmp],
            check=True,
        )
        with open(os.path.join(tmp, "rgb.tif"), "rb") as f:
            imagery = admin.layer_of(admin.upload("imagery.tif", "image/tiff", f.read()))
        with open(os.path.join(tmp, "elevation.zip"), "rb") as f:
            elevation = admin.layer_of(
                admin.upload("elevation.zip", "application/zip", f.read(), kind="raster")
            )
    admin.do("PATCH", f"/api/layers/{imagery['id']}", {"title": "Aerial picture"})

    # 6. Remote layers: one through the proxy with a secret, one that browsers read.
    remote = admin.do(
        "POST",
        "/api/layers/remote",
        {
            "title": "Partner tiles",
            "protocol": "xyz",
            "url": f"{STUB}/tiles/{{z}}/{{x}}/{{y}}.png",
            "options": {"tileSize": 256, "maxZoom": 14, "attribution": "Partner"},
            "proxy": True,
            "secret": "fixture-remote-secret",
            "headerRules": [{"name": "X-Token", "value": "{secret}"}],
            "queryRules": [{"name": "client", "value": "karta"}],
        },
    )["layer"]
    direct = admin.do(
        "POST",
        "/api/layers/remote",
        {
            "title": "Open tiles",
            "protocol": "xyz",
            "url": "https://tiles.example.test/{z}/{x}/{y}.png",
            "proxy": False,
        },
    )["layer"]

    # 7. An empty layer, filled by hand, by a publisher.
    notes = as_publisher.layer_of(
        as_publisher.do(
            "POST",
            "/api/layers/empty",
            {
                "title": "Field notes",
                "teamId": parks_team,
                "geometryType": "point",
                "fields": [
                    {"name": "note", "type": "text"},
                    {"name": "seen", "type": "date"},
                    {"name": "count", "type": "integer"},
                ],
            },
        )["job"]
    )
    for i in range(3):
        as_publisher.do(
            "POST",
            f"/api/layers/{notes['id']}/items",
            {
                "properties": {"note": f"Note {i + 1}", "seen": f"2026-12-{10 + i}", "count": i},
                "geometry": point(4.89 + i * 0.002, 52.37),
            },
        )
    as_publisher.wait_job(
        as_publisher.do(
            "POST", f"/api/layers/{notes['id']}/fields", {"name": "checked", "type": "boolean"}
        )["job"]["id"]
    )

    # Photos for the notes from a zip: two find their note by its name, one finds none.
    as_publisher.do("PATCH", f"/api/layers/{notes['id']}", {"attachments": {"enabled": True}})
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w") as z:
        z.writestr("Note 1.png", png(40, 30, (200, 60, 60)))
        z.writestr("Note 2.png", png(40, 30, (60, 60, 200)))
        z.writestr("nobody.png", png(8, 8, (0, 0, 0)))
    photos = packed.getvalue()
    imports = f"/api/layers/{notes['id']}/attachment-imports"
    started = as_publisher.do(
        "POST",
        imports,
        {
            "data": as_publisher.do("GET", f"/api/layers/{notes['id']}/items?limit=1")["data"],
            "filename": "photos.zip",
            "size": len(photos),
            "contentType": "application/zip",
        },
    )
    Client(app).do("PUT", started["url"], raw=photos, headers=started["headers"])
    imports += f"/{started['import']['id']}"
    as_publisher.do("POST", f"{imports}/complete", {})

    def import_status(*waiting: str) -> str:
        for _ in range(120):
            status = as_publisher.do("GET", imports)["import"]["status"]
            if status not in waiting:
                break
            time.sleep(1)
        return status

    if import_status("uploading", "reading") != "preview":
        raise Unexpected("the zip of photos was not read")
    preview = as_publisher.do("GET", f"{imports}/preview")["preview"]
    as_publisher.do(
        "POST",
        f"{imports}/start",
        {"field": preview["field"], "way": preview["way"], "fingerprint": preview["fingerprint"]},
    )
    if import_status("preview", "importing") != "done":
        raise Unexpected(f"the photos were not added: {as_publisher.do('GET', imports)['import']}")

    # A layer made from another one, by a recipe (D-253).
    near_paths = admin.layer_of(
        admin.do(
            "POST",
            "/api/recipes",
            {
                "title": "Near a path",
                "recipe": {
                    "version": 1,
                    "source": paths["id"],
                    "steps": [{"tool": "buffer", "distance": 50}],
                },
            },
        )["job"]
    )

    # 8. A CSV with coordinates, its data replaced once, and a schedule that fetched once.
    stops = admin.layer_of(admin.upload("stops.csv", "text/csv", STOPS_CSV))
    yearly = admin.layer_of(admin.upload("trees-yearly.geojson", "application/geo+json", TREES))
    admin.do("PATCH", f"/api/layers/{yearly['id']}", {"title": "Trees, fetched daily"})
    admin.wait_job(
        admin.upload(
            "trees-2.geojson", "application/geo+json", TREES_NEXT, replaceLayerId=yearly["id"]
        )["id"]
    )
    admin.do(
        "PUT",
        f"/api/layers/{yearly['id']}/schedule",
        {
            "url": f"{STUB}/trees.geojson",
            "header": {"name": "X-Token", "value": "fixture-schedule-secret"},
            "every": "week",
            "onWeekday": 2,
            "atHour": 4,
        },
    )
    admin.do("POST", f"/api/layers/{yearly['id']}/schedule/run")
    for _ in range(120):
        schedule = admin.do("GET", f"/api/layers/{yearly['id']}/schedule")["schedule"]
        if schedule["lastStatus"] not in (None, "running"):
            break
        time.sleep(1)
    if schedule["lastStatus"] not in ("ok", "unchanged"):
        raise Unexpected(f"the schedule's run: {schedule['lastStatus']} {schedule['lastError']}")

    # 9. A layer that was deleted again, and a file that could not be loaded.
    doomed = admin.layer_of(admin.upload("doomed.geojson", "application/geo+json", PARKS))
    admin.do("DELETE", f"/api/layers/{doomed['id']}")
    broken = admin.wait_job(
        admin.upload(
            "broken.geojson", "application/geo+json", b'{"type": "FeatureCollection", "features": ['
        )["id"],
        want="failed",
    )

    # --- Webhooks: one that answers, one that fails ---------------------------------
    hook = admin.do(
        "POST",
        "/api/webhooks",
        {
            "name": "Fixture hook",
            "url": f"{STUB}/hook",
            "events": [
                "layer.created",
                "layer.updated",
                "layer.data_changed",
                "map.created",
                "map.updated",
                "job.failed",
            ],
        },
    )
    admin.do("POST", f"/api/webhooks/{hook['webhook']['id']}/test")
    broken_hook = admin.do(
        "POST",
        "/api/webhooks",
        {
            "name": "Broken hook",
            "url": f"{STUB}/hook-broken",
            "events": ["job.failed"],
            "layerIds": [trees["id"]],
        },
    )
    admin.do("POST", f"/api/webhooks/{broken_hook['webhook']['id']}/test")
    # A failed job and a new layer after the webhook exists: `job.failed` is the message
    # that migration 0062 rewrites.
    admin.wait_job(
        admin.upload("broken-2.geojson", "application/geo+json", b"not a file at all")["id"],
        want="failed",
    )

    # --- Exports ----------------------------------------------------------------------
    export = admin.do(
        "POST",
        f"/api/layers/{trees['id']}/exports",
        {"format": "gpkg", "attributes": ["species", "height"]},
    )
    admin.wait_job(
        (export.get("job") or export["export"])["id"]
        if "job" in export
        else export["export"]["jobId"]
    )
    viewer_export = as_viewer.do("POST", f"/api/layers/{trees['id']}/exports", {"format": "csv"})
    as_viewer_job = (viewer_export.get("job") or {}).get("id") or viewer_export["export"].get(
        "jobId"
    )
    admin.wait_job(as_viewer_job)

    # --- Maps ---------------------------------------------------------------------------
    # A public map with groups, a style of its own choice, a filter and a view.
    green = admin.do(
        "POST",
        "/api/maps",
        {
            "title": "Green city",
            "description": "Trees, parks and paths",
            "layerIds": [trees["id"], parks["id"], paths["id"], imagery["id"]],
        },
    )["map"]
    nature, background = str(uuid.uuid4()), str(uuid.uuid4())
    green = admin.do(
        "PUT",
        f"/api/maps/{green['id']}",
        {
            "revision": green["revision"],
            "slug": "green-city",
            "title": "Green city",
            "description": "Trees, parks and paths",
            "keywords": ["green", "parks"],
            "basemapId": basemap["id"],
            "noBasemap": False,
            "view": {"center": [4.89, 52.37], "zoom": 12.5, "bearing": 10, "pitch": 0},
            "groups": [
                {"id": nature, "title": "Nature", "folded": False},
                {"id": background, "title": "Background", "folded": True},
            ],
            "layers": [
                {
                    "layerId": trees["id"],
                    "styleId": by_species["id"],
                    "visible": True,
                    "opacity": 1,
                    "groupId": nature,
                    "filter": {"attr": "height", "op": "ge", "value": 5},
                },
                {
                    "layerId": parks["id"],
                    "styleId": None,
                    "visible": True,
                    "opacity": 0.8,
                    "groupId": nature,
                },
                {
                    "layerId": paths["id"],
                    "styleId": None,
                    "visible": False,
                    "opacity": 1,
                    "groupId": None,
                },
                {
                    "layerId": imagery["id"],
                    "styleId": None,
                    "visible": True,
                    "opacity": 0.6,
                    "groupId": background,
                },
            ],
        },
    )["map"]
    admin.do("POST", f"/api/maps/{green['id']}/visibility", {"visibility": "public"})
    admin.do(
        "PUT",
        f"/api/maps/{green['id']}/thumbnail",
        raw=WEBP,
        headers={"Content-Type": "image/webp"},
    )
    # A private map, shared with two teams, with a key that works and one that was revoked.
    works = admin.do(
        "POST",
        "/api/maps",
        {"title": "Maintenance", "layerIds": [benches["id"], trees["id"], remote["id"]]},
    )["map"]
    admin.do("PUT", f"/api/maps/{works['id']}/teams/{roads_team}", {"grantLayers": True})
    admin.do("PUT", f"/api/maps/{works['id']}/teams/{west_team}", {"grantLayers": True})
    map_key = admin.do("POST", f"/api/maps/{works['id']}/keys", {"name": "Kiosk"})
    old_key = admin.do("POST", f"/api/maps/{works['id']}/keys", {"name": "Old kiosk"})
    admin.do("POST", f"/api/api-keys/{old_key['key']['id']}/revoke")
    # A publisher's own map, public, and a copy of it that stays private.
    own = as_publisher.do(
        "POST", "/api/maps", {"title": "Parks of the city", "layerIds": [parks["id"], notes["id"]]}
    )["map"]
    as_publisher.do("POST", f"/api/maps/{own['id']}/visibility", {"visibility": "public"})
    admin.do("PUT", f"/api/maps/{own['id']}/listing", {"listed": True})
    copy = as_publisher.do("POST", f"/api/maps/{own['id']}/duplicate", {"title": "Parks, a draft"})[
        "map"
    ]
    # A map without layers.
    bare = admin.do("POST", "/api/maps", {"title": "Nothing yet"})["map"]

    # --- Personal API keys ----------------------------------------------------------
    read_key = as_viewer.do("POST", "/api/api-keys", {"name": "Notebook", "access": "read"})
    # A key that writes lasts a year at most: the test checks it until then.
    write_expires = time.strftime("%Y-%m-%dT00:00:00Z", time.gmtime(time.time() + 360 * 86400))
    write_key = as_publisher.do(
        "POST",
        "/api/api-keys",
        {"name": "Nightly script", "access": "write", "expiresAt": write_expires},
    )
    dated_key = admin.do(
        "POST",
        "/api/api-keys",
        {"name": "Until 2030", "access": "read", "expiresAt": "2030-01-01T00:00:00Z"},
    )
    # Used once, so that `lastUsedAt` is set.
    Client(app, write_key["secret"]).do("GET", "/api/layers")

    # --- The catalogue ----------------------------------------------------------------
    hero = admin.do(
        "POST",
        "/api/settings/catalogue/images/hero",
        raw=WEBP,
        headers={"Content-Type": "image/webp"},
    )["image"]
    admin.do(
        "PATCH",
        "/api/settings/catalogue",
        {
            "enabled": True,
            "title": "Maps of Fixture",
            "intro": "What the city publishes.",
            "name": "City of Fixture",
            "hero": "picture",
            "heroImage": hero,
            "heroShade": 60,
            "accent": "#2a6f4f",
            "about": "## About\n\nMade for the **upgrade test**.",
            "featured": [{"type": "map", "id": green["id"]}, {"type": "layer", "id": parks["id"]}],
            "headerLinks": [{"label": "City", "url": "https://example.test/"}],
            "footerLinks": [{"label": "Contact", "url": "https://example.test/contact"}],
            "signIn": True,
        },
    )

    # The webhooks' messages are sent in the background: wait for the failed job's.
    for _ in range(120):
        deliveries = admin.do("GET", f"/api/webhooks/{hook['webhook']['id']}/deliveries")[
            "deliveries"
        ]
        if any(d["event"] == "job.failed" for d in deliveries) and not any(
            d["status"] == "pending" for d in deliveries
        ):
            break
        time.sleep(1)
    else:
        raise Unexpected(f"no job.failed message was sent: {[d['event'] for d in deliveries]}")

    def brief(layer: dict, kind: str, **more) -> dict:
        """What the test asks of a layer again, as 0.13.0 itself answers now."""
        now = admin.do("GET", f"/api/layers/{layer['id']}")["layer"]
        told = {
            "id": now["id"],
            "slug": now["slug"],
            "kind": kind,
            "mode": now["mode"],
            "visibility": now["visibility"],
            **more,
        }
        if kind in ("upload", "made", "registered"):
            told["features"] = admin.do("GET", f"/api/layers/{layer['id']}/items/count")["count"]
        return told

    west = as_viewer.do("GET", f"/api/layers/{trees['id']}/items/count")["count"]
    styles = {
        name: len(admin.do("GET", f"/api/layers/{layer['id']}/styles")["styles"])
        for name, layer in [("trees", trees), ("parks", parks)]
    }
    manifest = {
        "from": "0.13.0",
        "admin": {"id": admin_id, "email": admin_email},
        "users": [publisher, editor, viewer, second_admin, disabled, invited],
        "teams": {"parks": parks_team, "roads": roads_team, "west": west_team, "empty": empty_team},
        "layers": {
            "trees": brief(
                trees,
                "upload",
                style=by_species["id"],
                styles=styles["trees"],
                westFeatures=west,
                attachments=True,
            ),
            "parks": brief(parks, "upload"),
            "paths": brief(paths, "upload"),
            "nearPaths": brief(near_paths, "made", madeFrom=paths["id"]),
            "benches": brief(benches, "registered"),
            "imagery": brief(imagery, "raster"),
            "elevation": brief(elevation, "raster"),
            "remote": brief(remote, "remote"),
            "direct": brief(direct, "remote"),
            "notes": brief(notes, "upload"),
            "stops": brief(stops, "upload"),
            "yearly": brief(yearly, "upload"),
        },
        "deletedLayer": doomed["id"],
        "maps": {
            "green": {"id": green["id"], "slug": green["slug"], "public": True, "layers": 4},
            "works": {"id": works["id"], "slug": works["slug"], "public": False, "layers": 3},
            "own": {"id": own["id"], "slug": own["slug"], "public": True, "layers": 2},
            "copy": {"id": copy["id"], "slug": copy["slug"], "public": False, "layers": 2},
            "bare": {"id": bare["id"], "slug": bare["slug"], "public": False, "layers": 0},
        },
        "keys": {
            "map": {"id": map_key["key"]["id"], "secret": map_key["secret"], "map": "works"},
            "revoked": {"id": old_key["key"]["id"], "secret": old_key["secret"], "map": "works"},
            "read": {
                "id": read_key["key"]["id"],
                "secret": read_key["secret"],
                "user": viewer["email"],
            },
            "write": {
                "id": write_key["key"]["id"],
                "secret": write_key["secret"],
                "user": publisher["email"],
                "expiresAt": write_expires,
            },
            "dated": {
                "id": dated_key["key"]["id"],
                "secret": dated_key["secret"],
                "user": admin_email,
            },
        },
        "webhooks": {"hook": hook["webhook"]["id"], "broken": broken_hook["webhook"]["id"]},
        "spriteSet": sprites["slug"],
        "basemap": basemap["id"],
        "failedJob": broken["id"],
        "attachment": {
            "layer": "trees",
            "feature": first["id"],
            "kept": attachments[0],
            "deleted": attachments[1],
        },
    }
    with open(manifest_file, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)


def last(app: str, _source: str, manifest_file: str) -> None:
    """With the worker stopped: a job that was cancelled while it waited, and one that
    still waits when the database is dumped."""
    with open(manifest_file, encoding="utf-8") as f:
        manifest = json.load(f)
    admin = Client(app).sign_in(os.environ["KARTA_ADMIN_EMAIL"], os.environ["KARTA_ADMIN_PASSWORD"])
    cancelled = admin.upload("cancelled.geojson", "application/geo+json", PARKS)
    admin.do("POST", f"/api/jobs/{cancelled['id']}/cancel")
    queued = admin.upload("still-waiting.geojson", "application/geo+json", PATHS)
    manifest["cancelledJob"] = cancelled["id"]
    manifest["queuedJob"] = queued["id"]
    with open(manifest_file, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)


if __name__ == "__main__":
    if len(sys.argv) != 5 or sys.argv[1] not in ("main", "last"):
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", STUB_PORT), Stub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        (main if sys.argv[1] == "main" else last)(*sys.argv[2:])
    except Unexpected as e:
        print(f"fill: {e}", file=sys.stderr)
        sys.exit(1)
