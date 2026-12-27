import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { deriveLegend } from "./derive.ts";
import { iconCanvas, type LegendImage } from "./icon.ts";
import { LegendView } from "./Legend.tsx";
import { dashes } from "./swatch.ts";
import type { LegendRow } from "./types.ts";

const row = (index: number): LegendRow => ({
  key: `value:${index}`,
  label: `Row ${index}`,
  defaultLabel: `${index}`,
  symbols: [{ kind: "unknown" }],
});

it("ends with how many rows it leaves out, and does not say it shows all", async () => {
  const rows = Array.from({ length: 5 }, (_, index) => row(index));
  const legend = { blocks: [{ kind: "rows" as const, heading: null, rows }], more: 40 };
  render(<LegendView legend={legend} getImage={() => null} limit={3} />);
  expect(screen.getByText("and 40 more")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Show 5" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(5);
});

it("draws a picture without a known colour, but not an image that needs one", () => {
  const putImageData = vi.fn();
  const context = {
    createImageData: (width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
    }),
    putImageData,
    fillRect: vi.fn(),
  };
  const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
  const image = (sdf: boolean) => (): LegendImage => ({
    data: { width: 1, height: 1, data: new Uint8Array(4) },
    sdf,
  });
  expect(iconCanvas(image(false), "a", null)).not.toBeNull();
  expect(iconCanvas(image(true), "a", null)).toBeNull();
  expect(iconCanvas(image(true), "a", "red")).not.toBeNull();
  spy.mockRestore();
});

it("draws dashes as the map does: round ones with their dots, flat ones as they were", () => {
  const swatch = (cap: string, dash: number[], width: number) => {
    const legend = deriveLegend({
      layers: [
        {
          id: "a",
          type: "line",
          layout: { "line-cap": cap },
          paint: { "line-color": "#ff0000", "line-width": width, "line-dasharray": dash },
        },
      ],
    });
    if (!legend) throw new Error("no legend");
    const { container, unmount } = render(<LegendView legend={legend} getImage={() => null} />);
    const line = container.querySelector('line[stroke="#ff0000"]');
    const drawn = [line?.getAttribute("stroke-linecap"), line?.getAttribute("stroke-dasharray")];
    unmount();
    return drawn;
  };
  expect(swatch("round", [0, 2.5], 2)).toEqual(["round", "0 5"]);
  expect(swatch("butt", [2, 2], 2)).toEqual([null, "4 4"]);
  // A wide line's gap is not closed by its round ends.
  const wide = { color: "#ff0000", width: 9, opacity: 1, dash: [1, 3], round: true } as const;
  expect(dashes({ ...wide, dash: [...wide.dash] }, 9)).toEqual([8, 12]);
});
