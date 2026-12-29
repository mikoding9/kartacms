/** Four squares around 10°E 50°N, each with a name, a kind and a number. */
export const COLOUR = "#e0007a";

const names = ["North Field", "East Field", "South Field", "West Field"];

export const fields = {
  type: "FeatureCollection",
  features: names.map((name, i) => {
    const x = 10 + (i % 2) * 0.5;
    const y = 50 + Math.floor(i / 2) * 0.5;
    return {
      type: "Feature",
      properties: { name, kind: i % 2 ? "meadow" : "forest", hectares: (i + 1) * 10 },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [x, y],
            [x + 0.45, y],
            [x + 0.45, y + 0.45],
            [x, y + 0.45],
            [x, y],
          ],
        ],
      },
    };
  }),
};

/**
 * Heights as a GeoTIFF of 60 by 60 cells of 100 m, near 10.4° E 50.5° N: level ground in the
 * west, and in the east a slope of 45 degrees. Float32, without compression, in UTM zone 32.
 */
export function heights(): Buffer {
  const size = 60;
  const cell = 100;
  // Each: tag, type (3 is SHORT, 4 LONG, 12 DOUBLE), values.
  const tags: [number, 3 | 4 | 12, number[]][] = [
    [256, 3, [size]],
    [257, 3, [size]],
    [258, 3, [32]],
    [259, 3, [1]],
    [262, 3, [1]],
    [273, 4, [0]], // Where the cells begin: filled in below.
    [277, 3, [1]],
    [278, 3, [size]],
    [279, 4, [size * size * 4]],
    [339, 3, [3]],
    [33550, 12, [cell, cell, 0]],
    [33922, 12, [0, 0, 0, 600_000, 5_600_000, 0]],
    // Projected, cells are areas, EPSG:32632.
    [34735, 3, [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 32632]],
  ];
  const bytes = { 3: 2, 4: 4, 12: 8 };
  const directory = 8 + 2 + tags.length * 12 + 4;
  const long = tags.reduce((sum, [, type, values]) => {
    const length = bytes[type] * values.length;
    return length > 4 ? sum + length : sum;
  }, 0);
  const cells = directory + long;
  const file = Buffer.alloc(cells + size * size * 4);
  file.write("II", 0, "latin1");
  file.writeUInt16LE(42, 2);
  file.writeUInt32LE(8, 4);
  file.writeUInt16LE(tags.length, 8);
  let free = directory;
  tags.forEach(([tag, type, values], index) => {
    const entry = 10 + index * 12;
    file.writeUInt16LE(tag, entry);
    file.writeUInt16LE(type, entry + 2);
    file.writeUInt32LE(values.length, entry + 4);
    const length = bytes[type] * values.length;
    // What is longer than four bytes stands elsewhere.
    let at = entry + 8;
    if (length > 4) {
      file.writeUInt32LE(free, at);
      at = free;
      free += length;
    }
    for (const value of tag === 273 ? [cells] : values) {
      if (type === 3) file.writeUInt16LE(value, at);
      else if (type === 4) file.writeUInt32LE(value, at);
      else file.writeDoubleLE(value, at);
      at += bytes[type];
    }
  });
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const height = Math.max(0, column - size / 2) * cell;
      file.writeFloatLE(height, cells + (row * size + column) * 4);
    }
  }
  return file;
}
