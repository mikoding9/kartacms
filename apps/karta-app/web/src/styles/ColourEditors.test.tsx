/** The style form's colours by a field (D-233). */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeLayer, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { CategorizedEditor, GraduatedEditor, keepColors } from "./ColourEditors.tsx";
import { categoryColor, classColors } from "./colors.ts";
import type { CategorizedSettings, GraduatedSettings } from "./model.ts";

const layer = makeLayer({
  attributes: [
    { name: "id", type: "integer" },
    { name: "kind", type: "text" },
    { name: "pop", type: "integer" },
    { name: "area", type: "double precision" },
  ],
});
const url = (field: string) => `GET /api/layers/${layer.id}/attributes/${field}/stats`;
const numbers = (field: string, min: number, max: number, quantile: number[]) => ({
  [url(field)]: {
    body: {
      attribute: { name: field, type: "integer" },
      count: 10,
      nulls: 0,
      values: [],
      numeric: { min, max, breaks: { equalInterval: quantile.map((n) => n + 1), quantile } },
    },
  },
});

afterEach(() => vi.unstubAllGlobals());

function open<S>(
  Editor: (props: {
    layer: typeof layer;
    settings: S | null;
    disabled: boolean;
    gone: undefined;
    onChange: (settings: S) => void;
  }) => React.ReactNode,
  start: S | null,
) {
  const held = { now: start };
  const editor = () => (
    <Editor
      layer={layer}
      settings={held.now}
      disabled={false}
      gone={undefined}
      onChange={(next) => {
        held.now = next;
        view.rerender(editor());
      }}
    />
  );
  const view = render(editor());
  return Object.assign(held as { now: S }, {
    /** Settings from outside, as after an undo. */
    put(settings: S) {
      held.now = settings;
      view.rerender(editor());
    },
  });
}

const classes = (change: Partial<GraduatedSettings> = {}): GraduatedSettings => ({
  attribute: "pop",
  method: "quantile",
  classes: 3,
  ramp: "blues",
  breaks: [10, 20],
  colors: classColors("blues", 3),
  noDataColor: "#d1d5db",
  ...change,
});
const select = (name: string) => screen.getByRole("combobox", { name });
const field = (name: string) => screen.getByRole("textbox", { name });
async function type(name: string, text: string) {
  await userEvent.clear(field(name));
  await userEvent.type(field(name), text);
}

describe("classes", () => {
  it("lets each colour be changed, keeps it with another ramp, and gives the ramp back", async () => {
    stubFetch({});
    const held = open(GraduatedEditor, classes());
    await type("10 to 20", "#ff0000");
    expect(held.now.colors[1]).toBe("#ff0000");
    expect(screen.getByText(/1 colour is changed by hand and stays with its class/)).toBeVisible();
    await chooseOption(select("Colour ramp"), "Greens");
    expect(held.now.colors).toEqual(classColors("greens", 3).with(1, "#ff0000"));
    await userEvent.click(screen.getByRole("button", { name: "All colours from the ramp" }));
    expect(held.now.colors).toEqual(classColors("greens", 3));
    expect(screen.queryByText(/changed by hand/)).toBeNull();
    expect(field("below 10")).toHaveFocus();
  });

  it.each([
    ["an edge", {}, "Edge 1", "breaks"],
    ["a value", { smooth: [10, 5000, 6000] }, "Value 1", "smooth"],
  ] as const)("changes nothing at any key while %s is typed", async (_, more, label, key) => {
    stubFetch({});
    const start = classes({ method: "own", breaks: [10, 5000], ...more } as never);
    const held = open(GraduatedEditor, start);
    const before = held.now[key];
    await userEvent.clear(field(label));
    for (const letter of "1,234") {
      await userEvent.type(field(label), letter);
      expect(held.now[key]).toEqual(before);
    }
    expect(screen.getByText(/the comma could mean both/)).toBeVisible();
    await userEvent.tab();
    expect(held.now[key]).toEqual(before);
    expect(field(label)).toHaveValue("1,234");
    await type(label, "1234");
    expect(held.now[key]).toEqual(before);
    await userEvent.tab();
    expect(held.now[key]?.[0]).toBe(1234);
  });

  it("takes two edges that are only in order together", async () => {
    stubFetch({});
    const held = open(GraduatedEditor, classes({ method: "own" }));
    await type("Edge 1", "30");
    await type("Edge 2", "40");
    expect(held.now.breaks).toEqual([10, 20]);
    await userEvent.tab();
    expect(held.now.breaks).toEqual([30, 40]);
  });

  it("says where the data lies when a style with typed edges is opened", async () => {
    stubFetch(numbers("pop", 3, 44, [7]));
    open(GraduatedEditor, classes({ method: "own" }));
    expect(await screen.findByText(/The data goes from 3 to 44/)).toBeVisible();
  });

  it("says which colour went with its class", async () => {
    stubFetch(numbers("pop", 0, 100, [50]));
    const held = open(GraduatedEditor, classes({ colors: ["#eff6ff", "#ff0000", "#1e3a8a"] }));
    const before = held.now;
    await chooseOption(select("Classes"), "2");
    expect(screen.getByText(/went with its class: #ff0000/)).toBeVisible();
    await waitFor(() => expect(held.now.breaks).toEqual([50]));
    expect(held.now.colors).toEqual(classColors("blues", 2));
    // As Undo does it.
    held.put(before);
    expect(screen.queryByText(/went with its class/)).toBeNull();
  });

  it("takes typed edges, only in order, with a decimal comma", async () => {
    stubFetch(numbers("pop", 0, 100, [50]));
    const held = open(GraduatedEditor, classes());
    await chooseOption(select("Method"), "Own (type the edges)");
    expect(held.now).toMatchObject({ method: "own", breaks: [10, 20] });
    expect(screen.queryByRole("combobox", { name: "Classes" })).toBeNull();

    await type("Edge 1", "12,5");
    expect(held.now.breaks).toEqual([10, 20]);
    await userEvent.tab();
    expect(held.now.breaks).toEqual([12.5, 20]);
    expect(field("Edge 1")).toHaveValue("12.5");

    await type("Edge 1", "20");
    expect(screen.getByText("Must be less than 20, the next one.")).toBeVisible();
    expect(screen.getByText("The map keeps the last numbers that were in order.")).toBeVisible();
    await userEvent.tab();
    // Still what it was before, and not the 2 on the way.
    expect(held.now.breaks).toEqual([12.5, 20]);
    expect(field("Edge 1")).toHaveValue("20");
    await type("Edge 1", "10{Enter}");
    expect(held.now.breaks).toEqual([10, 20]);

    // Outside the data is fine.
    await userEvent.type(field("Another edge"), "5000{Enter}");
    expect(held.now).toMatchObject({ classes: 4, breaks: [10, 20, 5000] });
    await userEvent.type(field("Another edge"), "20{Enter}");
    expect(screen.getByText("There is an edge at 20 already.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Remove edge 2" }));
    expect(held.now).toMatchObject({ classes: 3, breaks: [10, 5000] });
    expect(field("Edge 2")).toHaveFocus();
  });

  it("keeps typed edges for another field, and says where its data lies", async () => {
    stubFetch(numbers("area", 3, 44, [7]));
    const held = open(GraduatedEditor, classes({ method: "own" }));
    await chooseOption(select("Attribute"), "area (double precision)");
    expect(await screen.findByText(/The data goes from 3 to 44/)).toBeVisible();
    expect(held.now).toMatchObject({ attribute: "area", breaks: [10, 20] });
  });

  it("can be typed when the statistics can't be had", async () => {
    stubFetch({});
    const held = open<GraduatedSettings>(GraduatedEditor, null);
    await chooseOption(select("Attribute"), "pop (integer)");
    expect(await screen.findByText(/With the method “Own” you can type them/)).toBeVisible();
    await chooseOption(select("Method"), "Own (type the edges)");
    expect(held.now).toMatchObject({ method: "own", classes: 2, breaks: [0] });
  });

  it("runs smoothly between values, and back in steps", async () => {
    const { calls } = stubFetch(numbers("pop", 0, 100, [40]));
    const held = open(GraduatedEditor, classes());
    await userEvent.click(screen.getByRole("checkbox", { name: /Smooth/ }));
    await waitFor(() => expect(held.now.smooth).toEqual([0, 40, 100]));
    expect(calls[0]?.url).toContain("classes=2");
    const list = screen.getByRole("list", { name: "Classes" });
    expect(within(list).getByText("at 40")).toBeVisible();
    await chooseOption(select("Method"), "Own (type the edges)");
    await type("Value 1", "-50{Enter}");
    expect(held.now.smooth).toEqual([-50, 40, 100]);
    await userEvent.click(screen.getByRole("checkbox", { name: /Smooth/ }));
    expect(held.now).toMatchObject({ breaks: [40, 100], classes: 3 });
    expect("smooth" in held.now).toBe(false);
    // The value that steps have no place for is not lost.
    await userEvent.click(screen.getByRole("checkbox", { name: /Smooth/ }));
    expect(held.now.smooth).toEqual([-50, 40, 100]);
  });

  it("drops an answer that a later choice has overtaken, and keeps a colour picked meanwhile", async () => {
    let answer: (value: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    );
    const held = open(GraduatedEditor, classes());
    await chooseOption(select("Method"), "Equal interval");
    const first = answer;
    await chooseOption(select("Method"), "Own (type the edges)");
    const { body } = numbers("pop", 0, 9, [1, 2])[url("pop")] as { body: unknown };
    await act(async () => first(Response.json(body)));
    expect(held.now).toMatchObject({ method: "own", breaks: [10, 20] });
  });
});

describe("categories", () => {
  const values = Array.from({ length: 50 }, (_, index) => ({
    value: `v${index}`,
    count: 50 - index,
  }));
  const many = {
    [url("kind")]: {
      body: {
        attribute: { name: "kind", type: "text" },
        count: 2000,
        nulls: 25,
        values,
      },
    },
  };

  it("gives fifty values a colour, finds one, and says how many features are left", async () => {
    stubFetch(many);
    const held = open<CategorizedSettings>(CategorizedEditor, null);
    await chooseOption(select("Attribute"), "kind (text)");
    const list = await screen.findByRole("list", { name: "Categories" });
    expect(held.now.categories).toHaveLength(50);
    expect(within(list).getAllByRole("listitem")).toHaveLength(50);
    // 1975 with a value, of which 1275 have a listed one.
    expect(screen.getByText(/700 features have other values/)).toBeVisible();

    await userEvent.type(screen.getByRole("searchbox", { name: "Find a value" }), "V49");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    await type("“v49”", "#ff0000");
    expect(held.now.categories[49]?.color).toBe("#ff0000");

    await userEvent.clear(screen.getByRole("searchbox", { name: "Find a value" }));
    await userEvent.click(screen.getByRole("button", { name: "Draw “v0” as other values" }));
    expect(held.now.categories).toHaveLength(49);
    expect(screen.getByRole("button", { name: "Draw “v1” as other values" })).toHaveFocus();
    expect(screen.getByText(/750 features have other values/)).toBeVisible();

    // Loading again leaves the value out and keeps the colours.
    await userEvent.click(screen.getByRole("button", { name: "Reload values" }));
    await screen.findByRole("list", { name: "Categories" });
    expect(held.now).toMatchObject({ others: ["v0"] });
    expect(held.now.categories).toHaveLength(49);
    expect(held.now.categories[48]?.color).toBe("#ff0000");
    expect(held.now.categories[0]).toEqual({ value: "v1", color: categoryColor(1) });
    await chooseOption(select("Add a value"), "v0");
    expect(held.now.categories[49]).toEqual({ value: "v0", color: categoryColor(0) });
    expect(held.now).not.toHaveProperty("others");
    expect(screen.queryByRole("combobox", { name: "Add a value" })).toBeNull();
  });

  it("says that long texts take room", async () => {
    const long = values.map(({ count }, index) => ({ value: `${index}`.padEnd(200, "x"), count }));
    const kind = many[url("kind")] as { body: object };
    stubFetch({ [url("kind")]: { body: { ...kind.body, values: long } } });
    const held = open<CategorizedSettings>(CategorizedEditor, null);
    await chooseOption(select("Attribute"), "kind (text)");
    expect(
      await screen.findByText(/Long texts take room: this field gets 30 values/),
    ).toBeVisible();
    expect(held.now.categories).toHaveLength(30);
  });

  it("stays at the field chosen last, whichever answers first", async () => {
    const answers: ((value: Response) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => answers.push(resolve))),
    );
    const held = open<CategorizedSettings>(CategorizedEditor, null);
    await chooseOption(select("Attribute"), "kind (text)");
    await chooseOption(select("Attribute"), "pop (integer)");
    const body = (value: string) =>
      Response.json({ count: 1, nulls: 0, values: [{ value, count: 1 }] });
    await act(async () => answers[0]?.(body("old")));
    expect(held.now).toMatchObject({ attribute: "pop", categories: [] });
    expect(screen.getByRole("status", { name: /Loading values/ })).toBeInTheDocument();
    await act(async () => answers[1]?.(body("new")));
    expect(held.now).toMatchObject({ attribute: "pop", categories: [{ value: "new" }] });
  });

  it("has no search for a short list", () => {
    const categories = [{ value: "a", color: "#111111" }];
    open(CategorizedEditor, { attribute: "kind", categories, otherColor: "#999999" });
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("gives a new value a colour that no other has", () => {
    const next = keepColors(
      [
        { value: "new", color: categoryColor(0) },
        { value: "a", color: categoryColor(1) },
      ],
      [{ value: "a", color: categoryColor(0) }],
    );
    expect(next.map((item) => item.color)).toEqual([categoryColor(1), categoryColor(0)]);
  });
});
