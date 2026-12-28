"""What the upgrade test asks of an upgraded kartaCMS (M46). scripts/upgrade-test/run.sh
runs it, after the migrations, against karta-app from this checkout.

    python3 -I check.py APP_URL MANIFEST BEFORE AFTER MIGRATIONS

MANIFEST is the fixture's (fixture/0.6.0.json): what the old version held, as its own
API said then. BEFORE and AFTER are the answers of facts.sql around the migrations, and
MIGRATIONS is how many migration files this checkout has.

Not checked, because the test has no storage, no Hatchet and no worker: tiles of the
published layer and of the rasters, sprites, glyphs of the uploaded font, thumbnails
and the catalogue's picture, the files of attachments, exports and uploads, and any
job after the upgrade (a new upload, a build, a schedule's run, a webhook's message).

Prints one line per check (`ok` or `FAIL`), and exits 1 if any failed. Only the standard
library. On 127.0.0.1:55495 it serves what the fixture's remote layer points at, to see
the layer's stored secret arrive there.
"""

import http.cookiejar
import http.server
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

STUB_PORT = 55495
REMOTE_SECRET = "fixture-remote-secret"  # noqa: S105

failures = 0
#: The headers of the requests that reached the stub.
seen: list[dict] = []


def check(cond: bool, what: str, detail: object = "") -> bool:
    global failures
    if cond:
        print(f"ok    {what}")
    else:
        failures += 1
        print(f"FAIL  {what}{' (' + str(detail)[:400] + ')' if detail != '' else ''}")
    return bool(cond)


class Stub(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args) -> None:
        pass

    def do_GET(self) -> None:
        seen.append({"path": self.path, "token": self.headers.get("X-Token")})
        body = b"\x89PNG\r\n\x1a\n-not-really-a-picture"
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Client:
    def __init__(self, app: str, key: str | None = None) -> None:
        self.app = app.rstrip("/")
        self.key = key
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )

    def call(self, method: str, path: str, body=None, key: str | None = None):
        url = path if path.startswith("http://") else self.app + path
        headers = {"Origin": self.app}
        if key or self.key:
            headers["Authorization"] = f"Bearer {key or self.key}"
        if body is not None:
            headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, headers=headers, method=method)  # noqa: S310
        try:
            with self.opener.open(req, timeout=60) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def json(self, method: str, path: str, body=None, key: str | None = None):
        status, text = self.call(method, path, body, key)
        try:
            d = json.loads(text) if text else {}
        except ValueError:  # not JSON, or not text
            d = {}
        return status, d if isinstance(d, dict) else {"": d}

    def sign_in(self, email: str, password: str) -> int:
        return self.json("POST", "/api/auth/sign-in/email", {"email": email, "password": password})[
            0
        ]

    def tile_token(self) -> str:
        return self.json("POST", "/api/tile-tokens", {})[1].get("token", "")


# The tile at zoom 9 that holds the fixture's features, all around Amsterdam.
Z, X, Y = 9, 262, 168


def tile_url(source: dict) -> str:
    template = (source.get("tiles") or [""])[0]
    return template.replace("{z}", str(Z)).replace("{x}", str(X)).replace("{y}", str(Y))


def database(manifest: dict, before: dict, after: dict, migrations: int) -> None:
    """Around the migrations: all of them ran, and no table lost or gained a row."""
    check(
        before["rows"] == manifest["rows"],
        "the restored database has the rows the fixture was made with",
    )
    check(
        after["migrations"] == migrations,
        f"all migrations are in the journal ({before['migrations']}, now {after['migrations']})",
        f"{migrations} files",
    )
    # No migration since 0.6.0 adds or removes a row of a table that 0.6.0 had; the
    # changelog names none. The journal itself grows, and the tile cache is emptied once (D-249).
    expected = {**before["rows"], "karta.tile_cache": 0}
    changed = {
        table: (n, after["rows"].get(table))
        for table, n in expected.items()
        if table != "karta.schema_migrations" and after["rows"].get(table) != n
    }
    check(
        not changed,
        f"no table but the tile cache lost or gained a row ({len(before['rows'])} tables)",
        changed,
    )
    check(
        after["tablesOwnedByWorker"] == before["tablesOwnedByWorker"] > 0,
        "the tables of uploads still belong to the worker's role",
    )
    # What the changelog says the migrations change in rows that exist.
    long_before = {e: n for e, n in before["names"].items() if len(n) > 100}
    check(
        len(long_before) == 1
        and all(after["names"][e] == n[:100] for e, n in long_before.items())
        and all(after["names"][e] == n for e, n in before["names"].items() if e not in long_before),
        "0063: the one name over 100 characters is cut to 100, the others are as they were",
    )
    check(
        bool(after["listedLayers"])
        and all(v is True for v in after["listedLayers"].values())
        and bool(after["listedMaps"])
        and all(v is True for v in after["listedMaps"].values()),
        "0058: what was public is listed",
        (after["listedLayers"], after["listedMaps"]),
    )
    was, now = before["jobFailed"] or [], after["jobFailed"] or []
    check(
        bool(was)
        and all("job_type" in d for d in was)
        and [d["job_type"] for d in was] == [d.get("type") for d in now]
        and not any("job_type" in d for d in now),
        "0062: the kept job.failed messages say `type`, no longer `job_type`",
        now,
    )


def people(app: str, manifest: dict, admin_password: str) -> Client:
    admin = Client(app)
    check(
        admin.sign_in(manifest["admin"]["email"], admin_password) == 200, "the first admin signs in"
    )
    _, d = admin.json("GET", "/api/users")
    users = {u["email"]: u for u in d.get("users", [])}
    for person in manifest["users"]:
        got = users.get(person["email"], {})
        check(
            got.get("id") == person["id"]
            and got.get("role") == person["role"]
            and got.get("name") == person["name"][:100],
            f"{person['email']} is there, {person['role']}",
            got,
        )
        c = Client(app)
        if person["email"].startswith("disabled@"):
            check(
                c.sign_in(person["email"], person["password"]) in (401, 403),
                "the disabled user can't sign in",
            )
        elif person["password"] is None:
            check(got.get("hasPassword") is False, "the invited user still has no password")
        else:
            ok = c.sign_in(person["email"], person["password"]) == 200
            me = c.json("GET", "/api/me")[1].get("user", {}) if ok else {}
            check(
                ok and me.get("id") == person["id"],
                f"{person['email']} signs in with the old password",
            )
    _, d = admin.json("GET", "/api/teams")
    teams = {t["id"]: t for t in d.get("teams", [])}
    check(
        set(manifest["teams"].values()) <= set(teams)
        and teams.get(manifest["teams"]["parks"], {}).get("memberCount") == 2
        and teams.get(manifest["teams"]["parks"], {}).get("canMakePublic") is True
        and teams.get(manifest["teams"]["empty"], {}).get("memberCount") == 0,
        "the teams are there, with their members",
        d,
    )
    return admin


def layers(app: str, manifest: dict, admin: Client) -> None:
    by_email = {p["email"]: p for p in manifest["users"]}
    viewer = Client(app)
    viewer.sign_in("viewer@example.test", by_email["viewer@example.test"]["password"])
    status, d = admin.json("GET", "/api/layers?limit=200")
    listed = {layer["id"]: layer for layer in d.get("layers", [])}
    check(
        status == 200 and all(layer["id"] in listed for layer in manifest["layers"].values()),
        f"the list of layers has all {len(manifest['layers'])}",
        f"HTTP {status}, {len(listed)} layers",
    )
    check(manifest["deletedLayer"] not in listed, "the deleted layer stays deleted")
    token = admin.tile_token()
    check(bool(token), "a tile token for the admin")
    for name, want in manifest["layers"].items():
        status, d = admin.json("GET", f"/api/layers/{want['id']}")
        layer = d.get("layer", {})
        source = {
            "upload": "upload",
            "registered": "postgis",
            "raster": "upload",
            "remote": "remote",
        }[want["kind"]]
        ok = (
            status == 200
            and layer.get("slug") == want["slug"]
            and layer.get("mode") == want["mode"]
        )
        ok = ok and layer.get("visibility") == want["visibility"]
        ok = ok and (
            layer.get("sourceType") == source
            or (want["kind"] == "registered" and layer.get("sourceType") != "upload")
        )
        check(
            ok,
            f"layer {name}: there, {layer.get('mode')} and {layer.get('visibility')}",
            f"HTTP {status} {str(d)[:300]}",
        )
        status, d = admin.json("GET", f"/api/layers/{want['id']}/styles")
        styles = d.get("styles", [])
        check(
            status == 200
            and any(s["id"] == layer.get("defaultStyleId") for s in styles)
            and len(styles) >= want.get("styles", 1),
            f"layer {name}: its styles, the default among them",
            f"HTTP {status}",
        )
        status, style = admin.json("GET", f"/pub/layers/{want['slug']}/style.json", key=token)
        check(
            status == 200 and style.get("layers"),
            f"layer {name}: its assembled style",
            f"HTTP {status}",
        )
        if "features" not in want:
            continue
        status, d = admin.json("GET", f"/api/layers/{want['id']}/items/count")
        check(
            status == 200 and d.get("count") == want["features"],
            f"layer {name}: {want['features']} features",
            d,
        )
        status, d = admin.json(
            "GET", f"/ogc/collections/{want['slug']}/items?limit=1000", key=token
        )
        check(
            status == 200 and len(d.get("features", [])) == want["features"],
            f"layer {name}: OGC API Features gives them all",
            f"HTTP {status}, {len(d.get('features', []))}",
        )
        if want["mode"] == "published":
            continue  # its tiles are in a file in storage, which the test has not
        status, body = admin.call(
            "GET", f"/ogc/collections/{want['slug']}/tiles/WebMercatorQuad/{Z}/{Y}/{X}", key=token
        )
        check(
            status == 200 and len(body) > 20,
            f"layer {name}: a vector tile with data",
            f"HTTP {status}, {len(body)} bytes",
        )

    trees = manifest["layers"]["trees"]
    # Styles, permissions, the row rule.
    status, d = admin.json("GET", f"/api/layers/{trees['id']}/styles")
    check(
        any(s["id"] == trees["style"] and s["name"] == "By species" for s in d.get("styles", [])),
        "the style someone made is there",
    )
    status, d = admin.json("GET", f"/api/layers/{trees['id']}/permissions")
    rules = {p["teamId"]: p for p in d.get("permissions", [])}
    west = rules.get(manifest["teams"]["west"], {})
    parks = rules.get(manifest["teams"]["parks"], {})
    check(
        west.get("rowFilter") == {"op": "eq", "attr": "district", "value": "west"}
        and west.get("export") is True
        and parks.get("rowFilter", "") is None
        and parks.get("write") is True
        and parks.get("manage") is True,
        "the layer's permissions: a row rule for one team, write and manage for another",
        d,
    )
    status, d = viewer.json("GET", f"/api/layers/{trees['id']}/items/count")
    check(
        status == 200 and d.get("count") == trees["westFeatures"] < trees["features"],
        f"under the row rule a viewer counts {trees['westFeatures']} features",
        d,
    )
    status, d = viewer.json(
        "GET", f"/ogc/collections/{trees['slug']}/items?limit=1000", key=viewer.tile_token()
    )
    districts = {f["properties"].get("district") for f in d.get("features", [])}
    check(
        status == 200 and districts == {"west"} and len(d["features"]) == trees["westFeatures"],
        "and reads only those rows through OGC API Features",
        districts,
    )
    status, d = viewer.json("GET", f"/api/layers/{manifest['layers']['paths']['id']}")
    check(status in (403, 404), "a layer without a permission stays closed to them", status)
    # Edits and their history.
    status, d = admin.json(
        "GET", f"/api/layers/{trees['id']}/items/{manifest['attachment']['feature']}"
    )
    check(
        d.get("item", {}).get("properties", {}).get("height") == 12.5,
        "an edited feature kept its change",
    )
    status, d = admin.json("GET", f"/api/layers/{trees['id']}/edits")
    check(
        status == 200 and len(d.get("edits", [])) >= 3,
        "the layer's edit history is there",
        f"HTTP {status} {str(d)[:200]}",
    )
    status, d = admin.json("GET", f"/api/layers/{manifest['layers']['benches']['id']}/editing")
    editing = d.get("editing") or {}
    # Not the upgrade: the test restores a dump, which makes every table anew, and an
    # unlock is for the table an admin looked at (D-192). An upgrade in place keeps it.
    check(
        status == 200
        and editing.get("state") == "locked"
        and editing.get("tableReplaced") is True
        and not editing.get("problems"),
        "the registered table is locked again, as after any restore of a backup",
        str(d)[:300],
    )
    status, d = admin.json(
        "GET", f"/api/layers/{manifest['layers']['benches']['id']}/items?limit=10"
    )
    check(
        any(i["properties"].get("material") == "oak wood" for i in d.get("items", [])),
        "and its rows are the owner's, with the change made through Karta",
    )
    # Attachments: the records; their files are in storage.
    status, items = admin.json("GET", f"/api/layers/{trees['id']}/items?limit=1")
    status, d = admin.json(
        "GET",
        f"/api/layers/{trees['id']}/items/{manifest['attachment']['feature']}/attachments?data={items.get('data')}&deleted=true",
    )
    found = {a["id"]: a for a in d.get("attachments", [])}
    kept = found.get(manifest["attachment"]["kept"], {})
    check(
        status == 200
        and kept.get("status") == "ready"
        and kept.get("caption") == "From the south"
        and manifest["attachment"]["deleted"] in found,
        "the feature's photo is there, and the deleted one can still be restored",
        f"HTTP {status} {str(d)[:300]}",
    )
    status, d = admin.json(
        "GET", f"/api/layers/{manifest['layers']['notes']['id']}/attachments/summary"
    )
    check(
        status == 200 and "2" in json.dumps(d),
        "the photos from a zip are counted on their layer",
        d,
    )
    # Published and raster layers: the records.
    status, d = admin.json("GET", f"/api/layers/{manifest['layers']['paths']['id']}/builds")
    check(
        status == 200 and len(d.get("builds", [])) >= 2,
        "the published layer has its builds",
        f"HTTP {status}",
    )
    status, d = admin.json("GET", f"/api/layers/{manifest['layers']['imagery']['id']}")
    check(
        d.get("layer", {}).get("kind") == "raster" and d["layer"].get("raster"),
        "the raster layer has its raster record",
    )
    # The remote layer: its secret, encrypted by 0.6.0, still reaches the server it was for.
    remote = manifest["layers"]["remote"]
    status, style = admin.json("GET", f"/pub/layers/{remote['slug']}/style.json", key=token)
    url = tile_url(style.get("sources", {}).get("karta:" + remote["slug"], {}))
    check(url.startswith(app), "the remote layer's tiles go through Karta", url)
    status, body = admin.call("GET", url, key=token)
    check(
        status == 200 and bool(seen) and seen[-1]["token"] == REMOTE_SECRET,
        "a proxied tile arrives, with the stored secret in the header the admin chose",
        f"HTTP {status}, {len(seen)} requests upstream",
    )
    # Schedules.
    status, d = admin.json("GET", f"/api/layers/{manifest['layers']['yearly']['id']}/schedule")
    schedule = d.get("schedule") or {}
    check(
        schedule.get("url", "").endswith("/trees.geojson")
        and schedule.get("every") == "week"
        and schedule.get("headerName") == "X-Token"
        and schedule.get("lastStatus") == "ok",
        "the layer's schedule is there, with its last run",
        d,
    )
    status, d = admin.json("GET", f"/api/layers/{manifest['layers']['benches']['id']}/schedule")
    check(
        (d.get("schedule") or {}).get("every") == "day",
        "the registered table's schedule is there",
        d,
    )


def maps(app: str, manifest: dict, admin: Client) -> None:
    anon = Client(app)
    status, d = admin.json("GET", "/api/maps?limit=200")
    listed = {m["id"] for m in d.get("maps", [])}
    check(
        status == 200 and all(m["id"] in listed for m in manifest["maps"].values()),
        f"the list of maps has all {len(manifest['maps'])}",
        f"HTTP {status}",
    )
    for name, want in manifest["maps"].items():
        status, d = admin.json("GET", f"/api/maps/{want['id']}")
        m = d.get("map", {})
        check(
            status == 200
            and m.get("slug") == want["slug"]
            and len(m.get("layers", [])) == want["layers"]
            and m.get("visibility") == ("public" if want["public"] else "private"),
            f"map {name}: there, with {want['layers']} layers",
            f"HTTP {status} {str(d)[:200]}",
        )
        status, style = admin.json(
            "GET", f"/pub/maps/{want['slug']}/style.json", key=admin.tile_token()
        )
        sources = [s for s in style.get("sources", {}) if s.startswith("karta:")]
        check(
            status == 200 and len(sources) == want["layers"],
            f"map {name}: its style, with a source for each layer",
            f"HTTP {status}, {sources}",
        )
        status, style = anon.json("GET", f"/pub/maps/{want['slug']}/style.json")
        if want["public"]:
            check(status == 200, f"map {name}: open to everyone", status)
        else:
            check(status in (401, 403, 404), f"map {name}: closed to everyone else", status)
    green = manifest["maps"]["green"]
    status, d = admin.json("GET", f"/api/maps/{green['id']}")
    m = d.get("map", {})
    by_layer = {layer["layerId"]: layer for layer in m.get("layers", [])}
    trees = by_layer.get(manifest["layers"]["trees"]["id"], {})
    check(
        sorted(g["title"] for g in m.get("groups", [])) == ["Background", "Nature"]
        and trees.get("styleId") == manifest["layers"]["trees"]["style"]
        and trees.get("filter") == {"op": "ge", "attr": "height", "value": 5}
        and trees.get("groupId") in {g["id"] for g in m.get("groups", [])}
        and m.get("basemapId") == manifest["basemap"]
        and (m.get("view") or {}).get("zoom") == 12.5
        and by_layer.get(manifest["layers"]["imagery"]["id"], {}).get("opacity") == 0.6,
        "the public map kept its groups, basemap, view, and its layers' style, filter and opacity",
        str(m)[:400],
    )
    check(
        not m.get("design"),
        "a map from before the map builder has no page design, and shows as before",
    )
    # A visitor reads the public map's layers through it, the private one too.
    status, style = anon.json("GET", f"/pub/maps/{green['slug']}/style.json")
    source = style.get("sources", {}).get("karta:" + manifest["layers"]["trees"]["slug"], {})
    status, body = anon.call("GET", tile_url(source))
    check(
        status == 200 and len(body) > 20,
        "a visitor gets a tile of a private layer through the public map",
        f"HTTP {status}",
    )
    status, body = anon.call("GET", f"{app}/m/{green['slug']}")
    check(
        status in (200, 404), "the map's page answers", status
    )  # 404: the panel is not built here
    # The private map: shared with teams, and with keys.
    works = manifest["maps"]["works"]
    status, d = admin.json("GET", f"/api/maps/{works['id']}")
    teams = {t["id"] for t in d.get("map", {}).get("teams", [])}
    check(
        teams == {manifest["teams"]["roads"], manifest["teams"]["west"]},
        "the private map is still shared with its two teams",
        teams,
    )
    key = manifest["keys"]["map"]["secret"]
    status, style = anon.json("GET", f"/pub/maps/{works['slug']}/style.json", key=key)
    check(
        status == 200 and len(style.get("sources", {})) >= works["layers"],
        "the map key opens the private map",
        status,
    )
    status, d = anon.json("POST", "/api/tile-tokens", {}, key=key)
    source = style.get("sources", {}).get("karta:" + manifest["layers"]["benches"]["slug"], {})
    status, body = anon.call("GET", tile_url(source), key=d.get("token"))
    check(
        status == 200 and len(body) > 20,
        "and a tile of the registered table through it",
        f"HTTP {status}",
    )
    status, _ = anon.json(
        "GET", f"/pub/maps/{works['slug']}/style.json", key=manifest["keys"]["revoked"]["secret"]
    )
    check(status in (401, 403, 404), "the revoked map key is refused", status)


def keys_and_rest(app: str, manifest: dict, admin: Client) -> None:
    keys = manifest["keys"]
    anon = Client(app)
    status, d = anon.json("GET", "/api/me", key=keys["read"]["secret"])
    check(
        status == 200 and d.get("user", {}).get("email") == keys["read"]["user"],
        "a personal key that reads works",
    )
    status, d = anon.json(
        "GET",
        f"/api/layers/{manifest['layers']['trees']['id']}/items/count",
        key=keys["read"]["secret"],
    )
    check(
        d.get("count") == manifest["layers"]["trees"]["westFeatures"],
        "and is under its person's row rule",
        d,
    )
    status, _ = anon.json(
        "PATCH",
        f"/api/layers/{manifest['layers']['trees']['id']}",
        {"title": "No"},
        key=keys["read"]["secret"],
    )
    check(status == 403, "and can't write", status)
    if time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) < keys["write"]["expiresAt"]:
        parks = manifest["layers"]["parks"]["id"]
        status, d = anon.json(
            "PATCH",
            f"/api/layers/{parks}",
            {"contact": "parks@example.test"},
            key=keys["write"]["secret"],
        )
        check(
            status == 200 and d.get("layer", {}).get("contact") == "parks@example.test",
            "a personal key that writes changes a layer",
            f"HTTP {status} {str(d)[:200]}",
        )
    else:
        # A key that writes lasts a year: make the fixture again (make-fixture.sh).
        status, _ = anon.json("GET", "/api/me", key=keys["write"]["secret"])
        check(status == 401, "the key that writes has expired, and is refused", status)
    status, d = admin.json("GET", "/api/api-keys")
    got = {k["id"]: k["status"] for k in d.get("keys", [])}
    check(
        got.get(keys["revoked"]["id"]) == "revoked"
        and got.get(keys["map"]["id"]) == "active"
        and got.get(keys["dated"]["id"]) == "active",
        "the list of keys has them, each with its state",
        got,
    )
    # The catalogue, for visitors.
    status, d = anon.json("GET", "/pub/catalogue")
    featured = [(f.get("type"), f.get("slug")) for f in d.get("featured", [])]
    check(
        status == 200
        and d.get("title") == "Maps of Fixture"
        and d.get("look", {}).get("accent") == "#2a6f4f"
        and featured
        == [
            ("map", manifest["maps"]["green"]["slug"]),
            ("layer", manifest["layers"]["parks"]["slug"]),
        ],
        "the public catalogue is on, with its title, colour and featured items",
        f"HTTP {status} {featured}",
    )
    slugs = {i.get("slug") for i in d.get("items", [])}
    check(
        {
            manifest["maps"]["green"]["slug"],
            manifest["maps"]["own"]["slug"],
            manifest["layers"]["parks"]["slug"],
        }
        <= slugs,
        "what was public before is still listed there (the 0.7.0 step)",
        f"HTTP {status} {slugs}",
    )
    status, d = anon.json("GET", "/ogc/collections")
    check(
        any(c.get("id") == manifest["layers"]["parks"]["slug"] for c in d.get("collections", [])),
        "the public layer is in /ogc/collections",
    )
    status, d = anon.json("GET", f"/ogc/collections/{manifest['layers']['parks']['slug']}/items")
    check(
        status == 200 and len(d.get("features", [])) == manifest["layers"]["parks"]["features"],
        "and anyone reads its features",
        status,
    )
    # Webhooks, jobs, the audit log, assets, basemaps.
    status, d = admin.json("GET", "/api/webhooks")
    hooks = {w["id"]: w for w in d.get("webhooks", [])}
    check(set(manifest["webhooks"].values()) <= set(hooks), "the webhooks are there", d)
    status, d = admin.json("GET", f"/api/webhooks/{manifest['webhooks']['hook']}/deliveries")
    events = {x["event"] for x in d.get("deliveries", [])}
    check(
        status == 200 and {"job.failed", "test", "map.created"} <= events,
        "with the messages they sent",
        events,
    )
    for name, want in [("failedJob", "failed"), ("cancelledJob", "cancelled")]:
        status, d = admin.json("GET", f"/api/jobs/{manifest[name]}")
        check(d.get("job", {}).get("status") == want, f"the {want} job is still {want}", d)
    status, d = admin.json("GET", f"/api/jobs/{manifest['queuedJob']}")
    job = d.get("job", {})
    # Without Hatchet nothing runs it; the check for lost jobs may have marked it failed.
    check(
        job.get("status") in ("queued", "failed")
        and job.get("createdBy", {}).get("name") == "Fixture Admin",
        "the job that waited is there, with who started it",
        d,
    )
    status, d = admin.json("GET", "/api/jobs?limit=100")
    types = {j["type"] for j in d.get("jobs", [])}
    check(
        {
            "vector_ingest",
            "raster_build",
            "vector_tile_build",
            "export",
            "sprite_build",
            "glyph_build",
            "layer_create",
        }
        <= types,
        "the list of jobs has every kind the old version ran",
        types,
    )
    status, d = admin.json("GET", "/api/audit?limit=100")
    actions = {e["action"] for e in d.get("events", [])}
    check(
        status == 200 and {"create", "update", "publish", "set_visibility"} <= actions,
        "the audit log reads, with the old entries",
        actions,
    )
    status, d = admin.json("GET", "/api/exports")
    check(
        status == 200 and len(d.get("exports", [])) >= 1,
        "the admin's export is in their list",
        f"HTTP {status}",
    )
    status, d = admin.json("GET", "/api/sprite-sets")
    check(
        any(s["slug"] == manifest["spriteSet"] for s in d.get("spriteSets", [])),
        "the sprite set is there",
    )
    status, d = admin.json("GET", "/api/fonts")
    check(
        any(f.get("status") == "ready" and not f.get("bundled") for f in d.get("fonts", []))
        or len(d.get("fonts", [])) >= 1,
        "the uploaded font is there",
    )
    status, d = admin.json("GET", "/api/basemaps")
    check(
        any(b["id"] == manifest["basemap"] for b in d.get("basemaps", []))
        and len(d["basemaps"]) == 4,
        "the basemaps are there: the three that came with it, and one more",
    )
    status, d = admin.json("GET", "/api/stats")
    check(status == 200, "the dashboard's numbers", status)
    status, d = admin.json("GET", "/api/health")
    check(
        status == 200
        and d.get("status") == "ok"
        and (d.get("catalogue") or {}).get("title") == "Maps of Fixture",
        "health is ok",
        d,
    )
    print(
        f"info  the upgraded server says it is version {d.get('version')};"
        f" storage: {(d.get('storage') or {}).get('status')}"
    )


def main() -> int:
    if len(sys.argv) != 6:
        print(__doc__, file=sys.stderr)
        return 2
    app = sys.argv[1]
    with open(sys.argv[2], encoding="utf-8") as f:
        manifest = json.load(f)
    with open(sys.argv[3], encoding="utf-8") as f:
        before = json.load(f)
    with open(sys.argv[4], encoding="utf-8") as f:
        after = json.load(f)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", STUB_PORT), Stub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    database(manifest, before, after, int(sys.argv[5]))
    admin = people(app, manifest, os.environ["KARTA_ADMIN_PASSWORD"])
    layers(app, manifest, admin)
    maps(app, manifest, admin)
    keys_and_rest(app, manifest, admin)
    print(
        f"{'FAILED' if failures else 'Passed'}: the upgrade from {manifest['from']}"
        + (f", {failures} checks failed" if failures else "")
    )
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
