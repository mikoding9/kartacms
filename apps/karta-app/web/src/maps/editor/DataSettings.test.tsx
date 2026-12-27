import type { ChartBlock, DataBlock } from "@karta/job-types/map-data";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import type { StyleLayer } from "../../api/types.ts";
import { deriveLegend } from "../../legend/derive.ts";
import { PageContext, type PageData } from "../../page/context.ts";
import type { AskRows } from "../../page/data/rows.ts";
import { useTellShown } from "../../page/data/shown.ts";
import { chooseOption } from "../../ui/testing.ts";
import { DataSettings } from "./DataSettings.tsx";
import type { DataSource } from "./dataSource.ts";

const field = (name: string, type: string, label = name) => ({ name, type, label, key: false });
const SOURCES: DataSource[] = [
  {
    id: "l1",
    title: "Quakes",
    fields: [
      field("status", "text", "Status"),
      field("net", "text", "Network"),
      field("mag", "double precision", "Magnitude"),
    ],
  },
  { id: "l2", title: "Parks", fields: [field("area", "double precision", "Area of the park")] },
];

let now: DataBlock;
function Holder({ heading, start }: { heading?: string; start?: Partial<ChartBlock> }) {
  const [block, setBlock] = useState<DataBlock>({
    id: "c",
    type: "chart",
    form: "bars",
    layer: "l1",
    field: "status",
    ...(heading !== undefined && { heading }),
    ...start,
  } satisfies ChartBlock);
  now = block;
  return (
    <DataSettings
      block={block}
      sources={SOURCES}
      onChange={(change) =>
        setBlock((before) => {
          const all = Object.entries({ ...before, ...change }).filter(([, v]) => v !== undefined);
          return Object.fromEntries(all) as unknown as DataBlock;
        })
      }
    />
  );
}
const choose = (name: string, option: string) =>
  chooseOption(screen.getByRole("combobox", { name }), option);

it("names a chart after its new field while its heading is the old field's", async () => {
  render(<Holder heading="Status" />);
  await choose("A part for each", "Network");
  expect(now).toMatchObject({ field: "net", heading: "Network" });
  // With the kind of chart and with the layer, too.
  await choose("Kind of chart", "Histogram");
  expect(now).toMatchObject({ field: "mag", heading: "Magnitude" });
  await choose("Layer", "Parks");
  expect(now).toMatchObject({ layer: "l2", field: "area", heading: "Area of the park" });
});

it("keeps a heading that the author wrote, and gives none to a chart without one", async () => {
  const { unmount } = render(<Holder heading="Where they were reviewed" />);
  await choose("A part for each", "Network");
  expect(now).toMatchObject({ field: "net", heading: "Where they were reviewed" });
  unmount();
  render(<Holder />);
  await choose("A part for each", "Network");
  expect(now).toMatchObject({ field: "net" });
  expect(now).not.toHaveProperty("heading");
});

/** The settings as the editor shows them, with values to ask for. */
function withPage(values: (string | null)[], start: Partial<ChartBlock>) {
  const ask = vi.fn<AskRows>(async () => ({
    kind: "parts",
    rows: 9,
    parts: values.map((value) => ({ value, y: 1 })),
    rest: null,
  }));
  const paint = {
    "circle-color": ["match", ["get", "status"], "open", "#00ff00", "shut", "#0000ff", "#999999"],
  };
  const layers = [{ id: "c", type: "circle", paint } as StyleLayer];
  const page = {
    layers: [{ layerId: "l1", fields: [] }],
    legends: new Map([["l1", deriveLegend({ layers })]]),
    rows: { ask, choices: {}, onChoose: () => {} },
  } as unknown as PageData;
  render(
    <PageContext value={page}>
      <Holder start={start} />
    </PageContext>,
  );
  return ask;
}
const colourOf = (name: string) => screen.getByRole("textbox", { name });

it("chooses a colour for a value, beside those of the map (D-233)", async () => {
  const ask = withPage(["open", "shut", null], { rows: "view", limit: 3 });
  expect(ask).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Colours by value" }));
  // What the map gives is shown beside it, and is no choice.
  expect(await screen.findByRole("textbox", { name: "open" })).toHaveValue("");
  const chip = screen.getByRole("img", { name: "open: now as on the map" });
  expect(chip).toHaveStyle({ background: "#00ff00" });
  expect(ask.mock.calls[0]?.[0]).toEqual({
    id: "c",
    type: "chart",
    form: "bars",
    layer: "l1",
    field: "status",
    rows: "all",
    limit: 20,
  });
  expect(now).not.toHaveProperty("colors");
  await userEvent.clear(colourOf("open"));
  await userEvent.type(colourOf("open"), "#ff0000");
  await userEvent.clear(colourOf("No value"));
  await userEvent.type(colourOf("No value"), "#111111");
  expect(now).toMatchObject({
    colors: [
      { value: "open", color: "#ff0000" },
      { value: null, color: "#111111" },
    ],
  });
  await userEvent.click(screen.getByRole("button", { name: "open: take the colour off" }));
  expect(now).toMatchObject({ colors: [{ value: null, color: "#111111" }] });
  expect(ask).toHaveBeenCalledTimes(1);
  // The colours are of this field's values.
  await choose("A part for each", "Network");
  expect(now).toMatchObject({ field: "net" });
  expect(now).not.toHaveProperty("colors");
});

it("lists a chosen value that the data no longer has, and finds one in a long list", async () => {
  const values = Array.from({ length: 20 }, (_, index) => `net ${index}`);
  withPage(values, { field: "net", colors: [{ value: "gone", color: "#ff0000" }] });
  await userEvent.click(screen.getByRole("button", { name: "Colours by value (1)" }));
  await waitFor(() => expect(screen.getByText("net 19")).toBeInTheDocument());
  await userEvent.type(screen.getByRole("searchbox", { name: "Find a value" }), "gone");
  expect(screen.queryByText("net 19")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "gone: take the colour off" }));
  expect(now).not.toHaveProperty("colors");
});

it("offers one colour for a chart that has one", async () => {
  withPage([], { form: "histogram", field: "mag" });
  expect(screen.queryByRole("button", { name: /Colours by value/ })).toBeNull();
  await userEvent.type(colourOf("Colour of the steps"), "#ff0000");
  expect(now).toMatchObject({ color: "#ff0000" });
  await userEvent.click(
    screen.getByRole("button", { name: "Colour of the steps: take the colour off" }),
  );
  expect(now).not.toHaveProperty("color");
});

function Told() {
  useTellShown("c", [{ value: "rare", colour: "var(--karta-series-1)" }]);
  return null;
}

it("lists first what the chart shows now, with the colours it has there", async () => {
  render(<Told />);
  withPage(["net 1"], { field: "net" });
  await userEvent.click(screen.getByRole("button", { name: "Colours by value" }));
  const here = screen.getByRole("list", { name: "In the chart now" });
  expect(within(here).getByRole("textbox", { name: "rare" })).toBeVisible();
  expect(within(here).getByRole("img", { name: "rare: now one of Karta's own" })).toBeVisible();
  const later = await screen.findByRole("list", { name: "Not in the chart now" });
  expect(within(later).getByRole("textbox", { name: "net 1" })).toBeVisible();
  await userEvent.type(colourOf("Colour of the bars"), "#ff0000");
  expect(screen.getByRole("img", { name: "rare: now the colour of the bars" })).toBeVisible();
});
