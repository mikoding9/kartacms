import type { BlockData, Choices, DataBlock } from "@karta/job-types/map-data";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { PageContext, type PageData } from "../context.ts";
import DataBlockView from "./DataBlocks.tsx";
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
  map: unknown = null,
) {
  const ask = vi.fn<AskRows>(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const onChoose = vi.fn();
  const page = {
    map,
    layers: [{ layerId: "l", fields: [{ name: "kind", kind: "text", label: "Kind" }] }],
    legends: new Map(),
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

  it("counts what is in view while the map's tiles still load", async () => {
    // Its "style.load" is over: nothing but a move would tell where the map is.
    const map = {
      isStyleLoaded: () => false,
      getStyle: () => ({ version: 8 }),
      getBounds: () => ({
        getWest: () => 13,
        getSouth: () => 52,
        getEast: () => 14,
        getNorth: () => 53,
      }),
      on: () => {},
      off: () => {},
    };
    const { ask } = show(
      { type: "number", rows: undefined },
      { kind: "number", rows: 5, value: 5 },
      {},
      map,
    );
    await waitFor(() => expect(ask).toHaveBeenCalled());
    expect(ask.mock.calls[0]?.[1].bbox).toBe("13,52,14,53");
  });

  it("says why there is no number", async () => {
    show({ type: "number" }, new RowsError("Too much to add up in time."));
    expect(await screen.findByText("Too much to add up in time.")).toBeInTheDocument();
  });
});
