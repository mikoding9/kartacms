#!/usr/bin/env bash
# Makes the memory test's data in the directory given: parcels.geojson (200,704
# polygons, about 83 MB) and photo.tif (100 megapixels, about 149 MB).
set -euo pipefail
cd "${1:?usage: $0 DIRECTORY}"

python3 -I - <<'P'
import json
import os
import random

random.seed(7)
side = 448
size = 10 / side
shape = (
    (0, 0), (0.3, 0.02), (0.6, 0.05), (0.93, 0.03), (0.95, 0.3), (0.9, 0.6),
    (0.94, 0.93), (0.6, 0.9), (0.3, 0.95), (0.02, 0.92), (0.05, 0.6), (0.01, 0.3),
)  # fmt: skip
with open("parcels.geojson", "w") as f:
    f.write('{"type":"FeatureCollection","features":[\n')
    for n in range(side * side):
        x, y = 100 + n // side * size, -5 + n % side * size
        ring = [
            [
                round(x + (a + random.random() * 0.03) * size, 6),
                round(y + (b + random.random() * 0.03) * size, 6),
            ]
            for a, b in shape
        ]
        feature = {
            "type": "Feature",
            "geometry": {"type": "Polygon", "coordinates": [[*ring, ring[0]]]},
            "properties": {
                "code": f"P-{n + 1:06d}",
                "use": random.choice(["Housing", "Farm", "Forest", "Industry", "Other"]),
                "value": random.randint(1000, 900000),
                "year": random.randint(1950, 2026),
            },
        }
        f.write((",\n" if n else "") + json.dumps(feature, separators=(",", ":")))
    f.write("\n]}")
# Random colours, enlarged by gdalwarp below: hard to compress, like a photo.
with open("seed.ppm", "wb") as f:
    f.write(b"P6 600 600 255\n" + os.urandom(600 * 600 * 3))
P
gdal_translate -q -a_srs EPSG:4326 -a_ullr 106 -6 107.2 -7.2 seed.ppm seed.tif
gdalwarp -q -overwrite -ts 10000 10000 -r cubic -co TILED=YES -co COMPRESS=DEFLATE -co PREDICTOR=2 seed.tif photo.tif
rm -f seed.ppm seed.ppm.aux.xml seed.tif
