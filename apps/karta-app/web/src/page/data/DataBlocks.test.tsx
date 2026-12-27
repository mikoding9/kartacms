import type { BlockData, Choices, DataBlock } from "@karta/job-types/map-data";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { StyleLayer } from "../../api/types.ts";
import { deriveLegend } from "../../legend/derive.ts";
import { PageContext, type PageData } from "../context.ts";
import DataBlockView from "./DataBlocks.tsx";
import { endHint } from "./FilterView.tsx";
import { type AskRows, RowsError } from "./rows.ts";

const LINE: BlockData = {
  kind: "line",
  rows: 6,
  every: "month",
  lines: [
    {
      value: "Park",
      points: [
        ["2024-01-01", 2],
        ["2024-03-01", 3],
      ],
    },
    { value: null, rest: true, points: [["2024-02-01", 1]] },
  ],
};

function show(
  block: object,
  answer: BlockData | RowsError,
  choices: Choices = {},
  map: object | null = null,
  legends: PageData["legends"] = new Map(),
) {
  const ask = vi.fn<AskRows>(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const onChoose = vi.fn();
  const page = {
    map,
    layers: [
      {
        layerId: "l",
        fields: [
          { name: "kind", kind: "text", label: "Kind" },
          { name: "depth", kind: "number", label: "Depth", format: { decimals: 1, suffix: " km" } },
        ],
      },
    ],
    legends,
    rows: { ask, choices, onChoose },
  } as unknown as PageData;
  const whole = { id: "b", layer: "l", rows: "all", ...block } as DataBlock;
  render(
    <PageContext value={page}>
      <DataBlockView block={whole} />
    </PageContext>,
  );
  return { ask, onChoose };
}

describe("charts and filters on a map's page", () => {
  it("asks for what is in view while the map still loads tiles", async () => {
    const at = { getWest: () => 13, getSouth: () => 52, getEast: () => 14, getNorth: () => 53 };
    const map = {
      on: vi.fn(),
      off: vi.fn(),
      getBounds: () => at,
      getStyle: vi.fn((): object | undefined => ({ version: 8 })),
      // MapLibre says so until every tile is there, long after `style.load`.
      isStyleLoaded: () => false,
    };
    const block = { type: "chart", form: "line", field: "day", rows: "view" };
    const { ask } = show(block, LINE, {}, map);
    await waitFor(() => expect(ask).toHaveBeenCalled());
    expect(ask.mock.calls[0]?.[1].bbox).toBe("13,52,14,53");
  });

  it("reads a line with the arrow keys, and as a table with the months between", async () => {
    show({ type: "chart", form: "line", field: "day", by: "kind" }, LINE);
    const plot = await screen.findByRole("img", { name: /By month/ });
    plot.focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    const said = screen.getByRole("status");
    expect(said).toHaveTextContent(/Feb.*2024.*0.*Park.*1.*Other/);
    await userEvent.click(screen.getByRole("button", { name: "Table" }));
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(rows.map((row) => row.children.length)).toEqual([3, 3, 3, 3]);
    expect(rows[3]).toHaveTextContent(/2024\s*30/);
  });

  it("offers parts as buttons, and tells the others", async () => {
    const parts: BlockData = {
      kind: "parts",
      rows: 9,
      parts: [
        { value: "Park", y: 6 },
        { value: "9007199254740993", y: 1, inexact: true },
      ],
      rest: { values: 2, y: 2 },
    };
    const chosen = { b: { in: ["Park"] } };
    const { onChoose } = show({ type: "chart", form: "ring", field: "kind" }, parts, chosen);
    const [park, ...others] = await screen.findAllByRole("button");
    expect(others).toEqual([]);
    expect(park).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("2 others")).toBeInTheDocument();
    await userEvent.click(park as HTMLElement);
    expect(onChoose).toHaveBeenCalledWith("b", null);
  });

  it("keeps a chosen value in the list when no row has it any more", async () => {
    const data: BlockData = {
      kind: "parts",
      rows: 1,
      parts: [{ value: "Park", y: 1 }],
      rest: null,
    };
    const { onChoose } = show({ type: "filter", form: "values", field: "kind" }, data, {
      b: { in: ["Lake"] },
    });
    expect(await screen.findByRole("group", { name: "Kind" })).toBeInTheDocument();
    expect(await screen.findByRole("checkbox", { name: /Lake/ })).toBeChecked();
    await userEvent.click(screen.getByRole("checkbox", { name: /Park/ }));
    expect(onChoose).toHaveBeenLastCalledWith("b", { in: ["Lake", "Park"] });
  });

  it("takes one end of a range, after a pause", async () => {
    const { onChoose } = show(
      { type: "filter", form: "range", field: "size" },
      { kind: "range", rows: 5, min: 2, max: 40 },
    );
    const from = await screen.findByRole("spinbutton", { name: "From" });
    expect(from).toHaveAttribute("placeholder", "2");
    await userEvent.type(from, "12");
    await waitFor(() => expect(onChoose).toHaveBeenCalledWith("b", { from: 12 }));
    expect(onChoose).toHaveBeenCalledTimes(1);
  });

  it("hints at a range's ends with the field's decimals", async () => {
    show(
      { type: "filter", form: "range", field: "depth" },
      { kind: "range", rows: 5, min: 2.04999, max: 640.26 },
    );
    expect(await screen.findByRole("spinbutton", { name: "From" })).toHaveAttribute(
      "placeholder",
      "2.0",
    );
    expect(screen.getByRole("spinbutton", { name: "To" })).toHaveAttribute("placeholder", "640.3");
    const whole = { name: "n", kind: "number", format: { decimals: 0 } } as const;
    expect(endHint(-0.2, whole)).toBe("0");
    expect(endHint(1234.5, { name: "n", kind: "number", format: { thousands: true } })).toBe(
      "1234.5",
    );
    expect(endHint("2024-01-01", undefined)).toBe("2024-01-01");
  });

  it("says why there is no number", async () => {
    show({ type: "number" }, new RowsError("Too much to add up in time."));
    expect(await screen.findByText("Too much to add up in time.")).toBeInTheDocument();
  });

  describe("the author's colours (D-233)", () => {
    const parts: BlockData = {
      kind: "parts",
      rows: 9,
      parts: [
        { value: "Park", y: 6 },
        { value: "Lake", y: 2 },
        { value: null, y: 1 },
      ],
      rest: null,
    };
    const bars = { type: "chart", form: "bars", field: "kind" };
    const legends = new Map([
      [
        "l",
        deriveLegend({
          layers: [
            {
              id: "c",
              type: "circle",
              paint: {
                "circle-color": [
                  "match",
                  ["get", "kind"],
                  "Park",
                  "#00ff00",
                  "Lake",
                  "#0000ff",
                  "#999999",
                ],
              },
            } as StyleLayer,
          ],
        }),
      ],
    ]);
    const painted = async () => {
      await screen.findByText("Park");
      return [...document.querySelectorAll<HTMLElement>(".karta-bar")].map(
        (bar) => bar.getAttribute("style")?.match(/background(?:-color)?: ([^;]+)/)?.[1],
      );
    };
    const PLAIN = "var(--color-primary-600)";
    const [red, green, blue, grey] = [
      "rgb(255, 0, 0)",
      "rgb(0, 255, 0)",
      "rgb(0, 0, 255)",
      "rgb(153, 153, 153)",
    ];
    const RED = "#ff0000";

    it("are drawn for the values they are for; the others keep theirs", async () => {
      show({ ...bars, colors: [{ value: "Lake", color: RED }] }, parts, {}, null, legends);
      expect(await painted()).toEqual([green, red, grey]);
    });

    it("leave the usual ones where the map says nothing", async () => {
      show({ ...bars, colors: [{ value: null, color: RED }] }, parts);
      expect(await painted()).toEqual([PLAIN, PLAIN, red]);
    });

    it("change nothing where none are chosen", async () => {
      show(bars, parts, {}, null, legends);
      expect(await painted()).toEqual([green, blue, grey]);
    });

    it("are one for all bars, but for a value with its own", async () => {
      const own = { color: "#0000ff", colors: [{ value: "Park", color: RED }] };
      show({ ...bars, ...own }, parts, {}, null, legends);
      expect(await painted()).toEqual([red, blue, blue]);
    });

    it("are drawn for a histogram and for lines", async () => {
      const counts: BlockData = { kind: "histogram", rows: 3, from: 0, step: 1, counts: [1, 2] };
      show({ type: "chart", form: "histogram", field: "depth", color: RED }, counts);
      const plot = await screen.findByRole("img", { name: /How often/ });
      expect(plot.querySelector("path")).toHaveStyle({ fill: RED });
      const line = { type: "chart", form: "line", field: "day" };
      show({ ...line, by: "kind", colors: [{ value: "Park", color: RED }] }, LINE);
      const lines = await screen.findByRole("img", { name: /By month/ });
      const strokes = [...lines.querySelectorAll<SVGPathElement>("path")].map(
        (p) => p.style.stroke,
      );
      expect(strokes).toEqual([red, "var(--color-neutral-400)"]);
    });

    it("are drawn for a line alone", async () => {
      const [first] = LINE.kind === "line" ? LINE.lines : [];
      const alone = { ...LINE, lines: [first] } as BlockData;
      show({ type: "chart", form: "line", field: "day", color: RED }, alone);
      const plot = await screen.findByRole("img", { name: /By month/ });
      expect(plot.querySelector("path")).toHaveStyle({ stroke: RED });
    });
  });
});
