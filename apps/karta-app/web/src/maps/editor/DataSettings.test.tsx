import type { ChartBlock, DataBlock } from "@karta/job-types/map-data";
import { render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it } from "vitest";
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
function Holder({ heading }: { heading?: string }) {
  const [block, setBlock] = useState<DataBlock>({
    id: "c",
    type: "chart",
    form: "bars",
    layer: "l1",
    field: "status",
    ...(heading !== undefined && { heading }),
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
