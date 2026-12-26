"""Makes a GeoJSON file of parcels, as the memory test's: SIDE x SIDE polygons of twelve
corners in a square of 10 degrees at 100°E 5°S, each with a code, a use, a value and a year.

    python3 -I scripts/speed-test/data.py FILE SIDE

SIDE 448 gives 200,704 polygons in 83 MB; SIDE 1590 gives 2,528,100 in a little over 1 GB.
"""

import json
import random
import sys

path, side = sys.argv[1], int(sys.argv[2])
# Not for secrets: the same file every time.
rng = random.Random(7)  # noqa: S311
size = 10 / side
shape = (
    (0, 0), (0.3, 0.02), (0.6, 0.05), (0.93, 0.03), (0.95, 0.3), (0.9, 0.6),
    (0.94, 0.93), (0.6, 0.9), (0.3, 0.95), (0.02, 0.92), (0.05, 0.6), (0.01, 0.3),
)  # fmt: skip
uses = ["Housing", "Farm", "Forest", "Industry", "Other"]
with open(path, "w") as f:
    f.write('{"type":"FeatureCollection","features":[\n')
    for n in range(side * side):
        x, y = 100 + n // side * size, -5 + n % side * size
        ring = [
            [
                round(x + (a + rng.random() * 0.03) * size, 6),
                round(y + (b + rng.random() * 0.03) * size, 6),
            ]
            for a, b in shape
        ]
        feature = {
            "type": "Feature",
            "geometry": {"type": "Polygon", "coordinates": [[*ring, ring[0]]]},
            "properties": {
                "code": f"P-{n + 1:07d}",
                "use": rng.choice(uses),
                "value": rng.randint(1000, 900000),
                "year": rng.randint(1950, 2026),
            },
        }
        f.write((",\n" if n else "") + json.dumps(feature, separators=(",", ":")))
    f.write("\n]}")
