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
