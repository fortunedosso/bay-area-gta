#!/usr/bin/env python3
"""Fetch a ground elevation grid for the map area from USGS 3DEP.

Writes public/elevation.json: heights in meters above the lowest grid point,
row-major, with row 0 on the north edge and column 0 on the west edge. The
outermost points lie exactly on the bounds. Uses only the standard library.
"""
import json
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SOUTH, NORTH = 37.7960, 37.8050
WEST, EAST = -122.4162, -122.4048
ROWS = COLS = 100

URL = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/getSamples"
BATCH_SIZE = 500
WORKERS = 4
ATTEMPTS = 5
OUTPUT = Path(__file__).resolve().parent.parent / "public" / "elevation.json"


def grid_points():
    for row in range(ROWS):
        lat = NORTH + (SOUTH - NORTH) * row / (ROWS - 1)
        for col in range(COLS):
            yield [round(WEST + (EAST - WEST) * col / (COLS - 1), 8), round(lat, 8)]


def fetch_batch(points):
    """Return the elevation of each [lon, lat] point, in order."""
    geometry = {"points": points, "spatialReference": {"wkid": 4326}}
    body = urllib.parse.urlencode({
        "geometry": json.dumps(geometry),
        "geometryType": "esriGeometryMultipoint",
        "returnFirstValueOnly": "true",
        "interpolation": "RSP_BilinearInterpolation",
        "f": "json",
    }).encode()

    for attempt in range(1, ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(URL, data=body, timeout=60) as response:
                samples = json.load(response)["samples"]
            values = {s["locationId"]: float(s["value"]) for s in samples}
            heights = [values[i] for i in range(len(points))]
            if not all(-100 < h < 1000 for h in heights):
                raise ValueError("response contains no-data values")
            return heights
        except (OSError, KeyError, ValueError) as error:
            # The service often returns gateway errors that clear on a retry.
            if attempt == ATTEMPTS:
                raise
            print(f"  attempt {attempt} failed ({error!r}), retrying")
            time.sleep(2 ** attempt)


def main():
    points = list(grid_points())
    batches = [points[i:i + BATCH_SIZE] for i in range(0, len(points), BATCH_SIZE)]
    print(f"Fetching {len(points)} points in {len(batches)} batches")

    heights = []
    with ThreadPoolExecutor(WORKERS) as pool:
        for done, batch in enumerate(pool.map(fetch_batch, batches), 1):
            heights.extend(batch)
            print(f"  {done}/{len(batches)}")

    lowest = min(heights)
    grid = {
        "rows": ROWS,
        "cols": COLS,
        "bounds": {"south": SOUTH, "north": NORTH, "west": WEST, "east": EAST},
        "minElevation": round(lowest, 2),
        "heights": [round(h - lowest, 2) for h in heights],
    }
    OUTPUT.write_text(json.dumps(grid, separators=(",", ":")) + "\n")
    print(f"Wrote {OUTPUT}: 0 to {max(grid['heights'])} m (lowest point is {lowest:.2f} m above sea level)")


if __name__ == "__main__":
    main()
