"""The backup round trip of CI (D-131): `prepare` makes a published layer and a public
map and records them; `verify`, after backup, wipe and restore, checks they still serve.

    python3 -I scripts/smoke/backup-roundtrip.py prepare APP_URL STATE_FILE
    python3 -I scripts/smoke/backup-roundtrip.py verify APP_URL STATE_FILE

Signs in as KARTA_ADMIN_EMAIL / KARTA_ADMIN_PASSWORD from the environment. Prints one
`ok`/`FAIL` line per check and exits non-zero on any failure.
"""

import http.cookiejar
import json
import os
import sys
import time
import urllib.error
import urllib.request

FEATURES = 25


class Client:
    def __init__(self, app: str) -> None:
        self.app = app.rstrip("/")
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )

    def call(self, method: str, path: str, body=None, raw: bytes | None = None, headers=None):
        url = path if path.startswith("http") else self.app + path
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        h = {"Origin": self.app, **(headers or {})}
        if body is not None:
            h["Content-Type"] = "application/json"
        if not url.startswith(("http://", "https://")):
            raise ValueError(f"not an HTTP URL: {url}")
        req = urllib.request.Request(url, data=data, headers=h, method=method)  # noqa: S310
        try:
            with self.opener.open(req, timeout=60) as r:
                return r.status, r.read(), dict(r.headers)
        except urllib.error.HTTPError as e:
            return e.code, e.read(), dict(e.headers)

    def json(self, method: str, path: str, body=None):
        status, text, _ = self.call(method, path, body)
        try:
            return status, json.loads(text) if text else {}
        except json.JSONDecodeError:
            return status, {}

    def sign_in(self) -> bool:
        status, _ = self.json(
            "POST",
            "/api/auth/sign-in/email",
            {
                "email": os.environ["KARTA_ADMIN_EMAIL"],
                "password": os.environ["KARTA_ADMIN_PASSWORD"],
            },
        )
        return status == 200

    def wait_job(self, job_id: str, timeout: float = 300) -> dict:
        end = time.time() + timeout
        job: dict = {}
        while time.time() < end:
            status, d = self.json("GET", f"/api/jobs/{job_id}")
            job = d.get("job", {}) if status == 200 else {}
            if job.get("status") in ("succeeded", "failed", "cancelled"):
                break
            time.sleep(2)
        return job


failures = 0
#: What the checks are printed under; background-failover.py sets its own.
label = "backup"


def check(cond: bool, what: str, detail: str = "") -> bool:
    global failures
    if cond:
        print(f"ok    {label}: {what}")
    else:
        failures += 1
        print(f"FAIL  {label}: {what}{' (' + detail + ')' if detail else ''}")
    return cond


def upload_layer(c: Client) -> str | None:
    """Uploads FEATURES points and waits for the ingest; the new layer's id."""
    features = [
        {
            "type": "Feature",
            "properties": {"n": i},
            "geometry": {"type": "Point", "coordinates": [13.3 + i * 0.01, 52.5]},
        }
        for i in range(FEATURES)
    ]
    data = json.dumps({"type": "FeatureCollection", "features": features}).encode()
    status, up = c.json(
        "POST",
        "/api/uploads",
        {
            "filename": f"{label}_check_{int(time.time())}.geojson",
            "size": len(data),
            "contentType": "application/geo+json",
        },
    )
    if not check(status == 201, "upload created", str(status)):
        return None
    status, _, _ = c.call(
        "PUT", up["url"], raw=data, headers={"Content-Type": "application/geo+json"}
    )
    if not check(status == 200, "file PUT to storage", str(status)):
        return None
    status, d = c.json("POST", f"/api/uploads/{up['upload']['id']}/complete", {})
    job = c.wait_job(d.get("job", {}).get("id", "")) if status == 200 else {}
    layer_ids = (job.get("result") or {}).get("layer_ids") or []
    if not check(
        job.get("status") == "succeeded" and layer_ids, "ingested", job.get("error") or str(status)
    ):
        return None
    return layer_ids[0]


def prepare(c: Client, state_file: str) -> None:
    if not check(c.sign_in(), "signed in"):
        return
    layer = upload_layer(c)
    if layer is None:
        return
    status, d = c.json("POST", f"/api/layers/{layer}/publish", {})
    job = c.wait_job(d.get("job", {}).get("id", "")) if status == 202 else {}
    if not check(
        job.get("status") == "succeeded", "published as PMTiles", job.get("error") or str(status)
    ):
        return
    status, d = c.json("POST", "/api/maps", {"title": "Backup round trip", "layerIds": [layer]})
    if not check(status == 201, "map created", str(status)):
        return
    map_id, map_slug = d["map"]["id"], d["map"]["slug"]
    status, _ = c.json("POST", f"/api/maps/{map_id}/visibility", {"visibility": "public"})
    check(status == 200, "map made public", str(status))
    _, d = c.json("GET", f"/api/layers/{layer}")
    state = {
        "layer": layer,
        "slug": d["layer"]["slug"],
        "build": d["layer"].get("currentBuildId"),
        "map": map_id,
        "mapSlug": map_slug,
    }
    tile_ok = verify_serving(c, state)
    if tile_ok:
        with open(state_file, "w", encoding="utf-8") as f:
            json.dump(state, f)


def verify_serving(c: Client, state: dict) -> bool:
    anon = Client(c.app)
    status, style = anon.json("GET", f"/pub/maps/{state['mapSlug']}/style.json")
    if not check(status == 200, "the public map's style, anonymously", str(status)):
        return False
    source = style.get("sources", {}).get("karta:" + state["slug"], {})
    tiles = source.get("tiles") or []
    if not tiles and source.get("url"):
        _, tj = anon.json("GET", source["url"])
        tiles = tj.get("tiles") or []
    if not check(bool(tiles), "the style has the layer's tile URL"):
        return False
    url = tiles[0].replace("{z}", "0").replace("{x}", "0").replace("{y}", "0")
    status, body, _ = anon.call("GET", url)
    return check(
        status == 200 and len(body) > 0,
        "a tile of the published layer through the map",
        f"HTTP {status}, {len(body)} bytes",
    )


def verify(c: Client, state_file: str) -> None:
    with open(state_file, encoding="utf-8") as f:
        state = json.load(f)
    if not check(c.sign_in(), "the admin signs in after the restore"):
        return
    status, d = c.json("GET", f"/api/layers/{state['layer']}")
    layer = d.get("layer", {})
    check(
        status == 200
        and layer.get("mode") == "published"
        and layer.get("currentBuildId") == state["build"],
        "the layer is back, published with the same build",
        f"HTTP {status}, mode {layer.get('mode')}",
    )
    status, d = c.json("GET", f"/api/layers/{state['layer']}/items/count")
    check(
        status == 200 and d.get("count") == FEATURES,
        f"its table holds the {FEATURES} features",
        f"HTTP {status}, {d}",
    )
    verify_serving(c, state)
    status, d = c.json("GET", "/api/health")
    check(status == 200 and d.get("status") == "ok", "health")
    # The queue works again: a fresh Hatchet, the restore's new token, the worker.
    layer = upload_layer(c)
    if layer is not None:
        check(True, "a new upload is ingested after the restore")
        c.json("DELETE", f"/api/layers/{layer}")


def main() -> int:
    if len(sys.argv) != 4 or sys.argv[1] not in ("prepare", "verify"):
        print(__doc__, file=sys.stderr)
        return 2
    c = Client(sys.argv[2])
    (prepare if sys.argv[1] == "prepare" else verify)(c, sys.argv[3])
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
