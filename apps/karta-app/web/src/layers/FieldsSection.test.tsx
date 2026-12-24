import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import useSWR from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Layer } from "../api/types.ts";
import { findToast, makeLayer, renderAt, type StubHandler, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { FieldsSection } from "./FieldsSection.tsx";

const base = makeLayer({
  attributes: [
    { name: "name", type: "text" },
    { name: "area_ha", type: "double precision" },
    { name: "opened", type: "date" },
    { name: "open", type: "boolean" },
  ],
});
const PATH = `/api/layers/${base.id}`;
const FEATURES = [
  { name: null, area_ha: 2, opened: null, open: null },
  { name: "Mauerpark", area_ha: 1234.567, opened: "2026-12-23", open: true },
];

afterEach(() => vi.unstubAllGlobals());

/** The page's part: the section shows the layer in the cache, as after a save. */
function Host() {
  const { data } = useSWR<{ layer: Layer }>(PATH);
  return data ? <FieldsSection layer={data.layer} /> : null;
}

/** The same for a layer that the test loads again. */
function Loaded({ box }: { box: { load?: (layer: Layer) => void } }) {
  const [layer, setLayer] = useState(base);
  box.load = setLayer;
  return <FieldsSection layer={layer} />;
}

async function renderSection(
  overrides: Partial<Layer> = {},
  { patch, features = FEATURES }: { patch?: StubHandler; features?: object[] } = {},
) {
  const layer = { ...base, ...overrides };
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { layer } },
    [`GET ${PATH}/items`]: {
      body: {
        rows: features.map((properties, id) => ({
          id,
          properties,
          geometryType: null,
          bbox: null,
        })),
        next: null,
        prev: null,
        estimatedCount: null,
        featureId: null,
        sorting: { columns: [], limited: "no_feature_id" },
        elapsedMs: 1,
      },
    },
    [`PATCH ${PATH}`]:
      patch ?? (({ body }) => ({ body: { layer: { ...layer, ...(body as Partial<Layer>) } } })),
  });
  renderAt(`/layers/${layer.id}`, <Host />);
  await screen.findByRole("region", { name: "Fields" });
  /** What is asked for; `previousFields` has a test of its own. */
  const sent = () =>
    stub.calls
      .filter((call) => call.method === "PATCH")
      .map(({ body }) => {
        const { previousFields: _read, ...changes } = body as Record<string, unknown>;
        return changes;
      });
  return { sent };
}

const order = () =>
  within(screen.getByRole("list", { name: "Fields, in order" }))
    .getAllByRole("listitem")
    .map((item) => item.getAttribute("aria-label"));
const save = () => screen.getByRole("button", { name: "Save" });
const preview = () => screen.findByTestId("popup-preview");
const more = (name: string) =>
  userEvent.click(
    screen.getByRole("button", { name: new RegExp(`^More settings for ${name}( |$)`) }),
  );

describe("FieldsSection", () => {
  it("says what it does not do, and starts with nothing to save", async () => {
    await renderSection();
    expect(
      screen.getByText(/Hidden fields are still in the tiles, the API and exports\./),
    ).toBeInTheDocument();
    expect(order()).toEqual(["name", "area_ha", "opened", "open"]);
    expect(save()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reset to defaults" })).toBeDisabled();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("previews a real feature, the fullest first, and follows every edit", async () => {
    await renderSection();
    const popup = await preview();
    expect(popup).toHaveTextContent("Mauerpark");
    expect(popup).toHaveTextContent("1234.567");

    await userEvent.type(screen.getByRole("textbox", { name: "Label of area_ha" }), "Area");
    await more("Area");
    fireEvent.change(screen.getByRole("textbox", { name: "Decimals" }), { target: { value: "1" } });
    await userEvent.type(screen.getByRole("textbox", { name: "Text after" }), " ha");
    expect(within(popup).getByText("Area")).toBeInTheDocument();
    expect(popup).toHaveTextContent(/1234[.,]6 ha/);
    expect(popup).not.toHaveTextContent("area_ha");

    await userEvent.click(screen.getByRole("checkbox", { name: "opened in popup" }));
    expect(popup).not.toHaveTextContent("2026-12-23");
    expect(screen.getByText("3 of 4 in the popup")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Another feature" }));
    expect(popup).not.toHaveTextContent("Mauerpark");
  });

  it("saves everything at once, and is clean again", async () => {
    const { sent } = await renderSection();
    await userEvent.type(screen.getByRole("textbox", { name: "Label of area_ha" }), "Area");
    await chooseOption(screen.getByRole("combobox", { name: "Popup title" }), "name");
    await userEvent.click(save());
    await findToast("Saved.");
    expect(sent()).toEqual([
      { fields: [{ name: "name" }, { name: "area_ha", label: "Area" }], popupTitle: "name" },
    ]);
    await waitFor(() => expect(save()).toBeDisabled());
    expect(screen.getByRole("textbox", { name: "Label of area_ha" })).toHaveValue("Area");
  });

  it("offers only the settings that suit the type", async () => {
    await renderSection();
    await more("name");
    expect(screen.getByRole("combobox", { name: "Show as" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Decimals" })).toBeNull();
    await more("name");
    await more("opened");
    expect(screen.getByRole("combobox", { name: "Date format" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Show as" })).toBeNull();
    await more("opened");
    await more("open");
    expect(screen.getByRole("textbox", { name: "Description" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: /Date format|Show as/ })).toBeNull();
  });

  it("reorders with the buttons and the keyboard, keeping the focus", async () => {
    const { sent } = await renderSection();
    const down = screen.getByRole("button", { name: "Move name down" });
    await userEvent.click(down);
    expect(order()).toEqual(["area_ha", "name", "opened", "open"]);
    expect(screen.getByText("name moved to position 2 of 4.")).toBeInTheDocument();
    await waitFor(() => expect(down).toHaveFocus());

    screen.getByRole("button", { name: "Reorder open" }).focus();
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(order()).toEqual(["area_ha", "name", "open", "opened"]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Reorder open" })).toHaveFocus());
    await userEvent.click(save());
    await findToast("Saved.");
    expect(sent()).toEqual([{ fields: [{ name: "area_ha" }, { name: "name" }, { name: "open" }] }]);
  });

  it("reorders by dragging a row by its handle", async () => {
    await renderSection();
    const items = screen.getAllByRole("listitem") as HTMLElement[];
    const [first, , third] = items as [HTMLElement, HTMLElement, HTMLElement];
    expect(third).not.toHaveAttribute("draggable", "true");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Reorder opened" }));
    expect(third).toHaveAttribute("draggable", "true");
    const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(third, { dataTransfer });
    fireEvent.dragOver(first, { dataTransfer });
    fireEvent.drop(first, { dataTransfer });
    expect(order()).toEqual(["opened", "name", "area_ha", "open"]);
  });

  it("resets to the defaults once saved, and can discard instead", async () => {
    const stored = {
      fields: [{ name: "opened", label: "Opened" }],
      popupTitle: "name",
    };
    const { sent } = await renderSection(stored);
    expect(order()).toEqual(["Opened", "name", "area_ha", "open"]);
    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(order()).toEqual(["name", "area_ha", "opened", "open"]);
    await userEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(order()).toEqual(["Opened", "name", "area_ha", "open"]);
    expect(save()).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await userEvent.click(save());
    await findToast("Saved.");
    expect(sent()).toEqual([{ fields: [], popupTitle: null }]);
  });

  it("ignores a stale entry and a stale title, and leaves both out of the next save", async () => {
    const { sent } = await renderSection({
      fields: [
        { name: "dropped", label: "Dropped" },
        { name: "name", label: "Name" },
      ],
      popupTitle: "dropped",
    });
    expect(order()).toEqual(["Name", "area_ha", "opened", "open"]);
    expect(screen.getByRole("combobox", { name: "Popup title" })).toHaveTextContent(
      "Layer title (Country borders)",
    );
    // Leftovers alone are nothing to save.
    expect(save()).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Discard changes" })).toBeNull();

    await userEvent.type(screen.getByRole("textbox", { name: "Label of name" }), "s");
    await userEvent.click(save());
    await findToast("Saved.");
    expect(sent()).toEqual([{ fields: [{ name: "name", label: "Names" }] }]);
  });

  it("sends only what changed", async () => {
    const { sent } = await renderSection({ fields: [{ name: "name", label: "Name" }] });
    await chooseOption(screen.getByRole("combobox", { name: "Popup title" }), "opened");
    await userEvent.click(save());
    await waitFor(() => expect(sent()).toEqual([{ popupTitle: "opened" }]));
    await waitFor(() => expect(save()).toBeDisabled());
    await userEvent.type(screen.getByRole("textbox", { name: "Label of name" }), "s");
    await userEvent.click(save());
    await waitFor(() => expect(sent()[1]).toEqual({ fields: [{ name: "name", label: "Names" }] }));
  });

  it("keeps the rules someone else saved while a label was typed here (D-180)", async () => {
    const theirs = [{ name: "name", rules: { required: true as const } }];
    let refused = false;
    const layer = { ...base, fields: [] as Layer["fields"] };
    const stub = stubFetch({
      [`GET ${PATH}`]: () => ({ body: { layer } }),
      [`GET ${PATH}/items`]: { body: { rows: [], next: null } },
      [`PATCH ${PATH}`]: ({ body }) => {
        if (!refused) {
          refused = true;
          layer.fields = theirs;
          return { status: 409, body: { error: "fields_changed", message: "Changed." } };
        }
        layer.fields = (body as Layer).fields;
        return { body: { layer: { ...layer } } };
      },
    });
    renderAt(`/layers/${base.id}`, <Host />);
    await userEvent.type(await screen.findByRole("textbox", { name: "Label of name" }), "Name");
    await userEvent.click(save());
    expect(await screen.findByText("The layer's fields changed meanwhile")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Label of name" })).toHaveValue("Name");
    await userEvent.click(save());
    await findToast("Saved.");
    const bodies = stub.calls.filter((call) => call.method === "PATCH").map((call) => call.body);
    expect(bodies).toEqual([
      { fields: [{ name: "name", label: "Name" }], previousFields: [] },
      { fields: [{ name: "name", label: "Name", ...theirs[0] }], previousFields: theirs },
    ]);
    expect(screen.queryByText("The layer's fields changed meanwhile")).toBeNull();
  });

  it("says when the same setting was saved by someone else, and keeps this one", async () => {
    stubFetch({ [`GET ${PATH}/items`]: { body: { rows: [], next: null } } });
    const box: { load?: (layer: Layer) => void } = {};
    renderAt("/", <Loaded box={box} />);
    await userEvent.type(screen.getByRole("textbox", { name: "Label of name" }), "Mine");
    act(() => box.load?.({ ...base, fields: [{ name: "name", label: "Theirs" }] }));
    expect(await screen.findByText("The layer's fields changed meanwhile")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Label of name" })).toHaveValue("Mine");
    await userEvent.click(screen.getByRole("button", { name: "Load the saved settings" }));
    expect(screen.getByRole("textbox", { name: "Label of name" })).toHaveValue("Theirs");
  });

  it("lets text be dropped into a label, and says where images load", async () => {
    await renderSection({ fields: [{ name: "name", display: "image" }] });
    // fireEvent answers false when the drop was taken over.
    expect(fireEvent.drop(screen.getByRole("textbox", { name: "Label of name" }))).toBe(true);
    await more("name");
    expect(
      screen.getByText(/load in this preview, and when a popup or the feature panel opens/),
    ).toBeInTheDocument();
  });

  it("shows the server's refusal on the row it is about", async () => {
    await renderSection(
      {},
      {
        patch: () => ({
          status: 400,
          body: {
            error: "invalid_fields",
            message: "“opened” is not an attribute of the layer.",
            attribute: "opened",
          },
        }),
      },
    );
    await userEvent.type(screen.getByRole("textbox", { name: "Label of opened" }), "Opened");
    await userEvent.click(save());
    const row = await screen.findByRole("listitem", { name: "Opened" });
    expect(await within(row).findByRole("alert")).toHaveTextContent(
      "“opened” is not an attribute of the layer.",
    );
    expect(within(row).getByRole("textbox", { name: "Label of opened" })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    // Opened, so that whatever is wrong can be seen; the edits are still there.
    expect(within(row).getByRole("combobox", { name: "Date format" })).toBeInTheDocument();
    expect(save()).toBeEnabled();
    await userEvent.type(screen.getByRole("textbox", { name: "Label of opened" }), "!");
    expect(within(row).queryByRole("alert")).toBeNull();
  });

  it("shows a refused popup title above the buttons", async () => {
    await renderSection(
      {},
      { patch: () => ({ status: 400, body: { error: "invalid_popup_title", message: "No." } }) },
    );
    await chooseOption(screen.getByRole("combobox", { name: "Popup title" }), "name");
    await userEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("No.");
  });

  it("finds a field in a long table, where the order waits for the search to end", async () => {
    await renderSection({
      attributes: Array.from({ length: 60 }, (_, i) => ({ name: `column_${i}`, type: "text" })),
      fields: [{ name: "column_0", label: "Street" }],
    });
    expect(order()).toHaveLength(60);
    const search = screen.getByRole("searchbox", { name: "Find a field" });
    await userEvent.type(search, "stre{Enter}");
    expect(order()).toEqual(["Street"]);
    expect(screen.getByRole("button", { name: "Move Street down" })).toBeDisabled();
    await userEvent.clear(search);
    await userEvent.type(search, "zzz");
    expect(screen.getByText("No field matches “zzz”.")).toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.click(screen.getByRole("button", { name: "Hide all" }));
    expect(screen.getByText("0 of 60 in the popup")).toBeInTheDocument();
    await more("column_59");
    await userEvent.click(screen.getByRole("button", { name: "Move to the top" }));
    expect(order()[0]).toBe("column_59");
  });

  it("says when there is no feature to preview", async () => {
    await renderSection({}, { features: [] });
    expect(await screen.findByText("The layer has no features to show yet.")).toBeInTheDocument();
  });
});

describe("rules for editing (D-180)", () => {
  const upload = {
    sourceType: "upload" as const,
    attributes: [{ name: "karta_fid", type: "bigint" }, ...base.attributes],
    primaryKey: "karta_fid",
    effectiveFeatureId: "karta_fid",
  };
  const row = (name: string) => within(screen.getByRole("listitem", { name }));

  it("are only on an uploaded layer, and not on its feature id", async () => {
    await renderSection();
    await more("name");
    expect(screen.queryByRole("group", { name: "Rules" })).toBeNull();
  });

  it("offers what suits each type and saves it", async () => {
    const { sent } = await renderSection(upload);
    await more("karta_fid");
    expect(screen.queryByRole("group", { name: "Rules" })).toBeNull();

    await more("name");
    const name = row("name");
    await userEvent.click(name.getByRole("checkbox", { name: "Required" }));
    expect(name.queryByLabelText("Minimum")).toBeNull();
    await userEvent.click(name.getByRole("button", { name: "Add choice" }));
    await waitFor(() => expect(name.getByLabelText("Choice 1")).toHaveFocus());
    await userEvent.type(name.getByLabelText("Choice 1"), "park{Enter}");
    await waitFor(() => expect(name.getByLabelText("Choice 2")).toHaveFocus());
    await userEvent.type(name.getByLabelText("Choice 2"), "wood");
    await userEvent.type(name.getByLabelText("Label of choice 1"), "A park");
    await chooseOption(name.getByRole("combobox", { name: "Default for new features" }), "A park");

    await more("area_ha");
    await userEvent.type(row("area_ha").getByLabelText("Minimum"), "0.5");
    expect(sent()).toEqual([]);
    await userEvent.click(save());
    await waitFor(() => expect(save()).toBeDisabled());
    expect(sent()).toEqual([
      {
        fields: [
          { name: "karta_fid" },
          {
            name: "name",
            rules: {
              required: true,
              choices: [{ value: "park", label: "A park" }, { value: "wood" }],
              default: "park",
            },
          },
          { name: "area_ha", rules: { min: 0.5 } },
        ],
      },
    ]);
    expect(
      screen.getByRole("button", { name: "More settings for name (some are set)" }),
    ).toBeInTheDocument();
  });

  it("says what is wrong at the field, before a request", async () => {
    const { sent } = await renderSection(upload);
    await more("area_ha");
    const area = row("area_ha");
    await userEvent.type(area.getByLabelText("Minimum"), "5");
    await userEvent.type(area.getByLabelText("Maximum"), "4");
    await userEvent.click(save());
    expect(await area.findByRole("alert")).toHaveTextContent("The minimum is above the maximum.");
    expect(sent()).toEqual([]);
  });

  it("adds a pasted list, and removes a choice", async () => {
    await renderSection(upload);
    await more("name");
    const name = row("name");
    await userEvent.click(name.getByRole("button", { name: "Add choice" }));
    await userEvent.click(name.getByLabelText("Choice 1"));
    await userEvent.paste("a\tFirst\nb\nc");
    expect(name.getByLabelText("Label of choice 1")).toHaveValue("First");
    expect(name.getByLabelText("Choice 3")).toHaveValue("c");
    await userEvent.click(name.getByRole("button", { name: "Remove choice 2" }));
    expect(name.getByLabelText("Choice 2")).toHaveValue("c");
    await waitFor(() => expect(name.getByLabelText("Choice 2")).toHaveFocus());
  });
});

describe("addresses and Markdown (D-188, D-189)", () => {
  const numbered = {
    attributes: [
      { name: "photo", type: "integer" },
      { name: "about", type: "text" },
      { name: "area", type: "double precision" },
    ],
  };
  const features = [
    { photo: 12, about: "**Old** oak", area: 1 },
    { photo: null, about: "x", area: 2 },
  ];
  const address = () => screen.getByRole("textbox", { name: "Address" });
  const type = (text: string) => fireEvent.change(address(), { target: { value: text } });

  it("needs an address for a number, checks it, and previews it with a real row", async () => {
    const { sent } = await renderSection(numbered, { features });
    await more("photo");
    await chooseOption(screen.getByRole("combobox", { name: "Show as" }), "Image");
    expect(screen.getByText(/everyone who sees the layer sees it/)).toBeInTheDocument();

    await userEvent.click(save());
    expect(address()).toHaveAccessibleDescription(/A number needs an address/);
    expect(address()).toBeInvalid();
    expect(sent()).toEqual([]);

    type("https://{value}/a");
    expect(address()).toBeValid();
    fireEvent.blur(address());
    expect(address()).toHaveAccessibleDescription(/can only stand after the host/);

    type("https://example.org/{value}.jpg");
    expect(address()).toBeValid();
    const popup = await preview();
    expect(popup.querySelector("img")?.getAttribute("src")).toBe("https://example.org/12.jpg");
    expect(screen.queryByText(/gives no address/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Another feature" }));
    expect(screen.getByText("This feature's value gives no address: photo.")).toBeInTheDocument();

    await userEvent.click(save());
    await findToast("Saved.");
    expect(sent()).toEqual([
      {
        fields: [{ name: "photo", display: "image", template: "https://example.org/{value}.jpg" }],
      },
    ]);
  });

  it("draws Markdown in the preview, for text only", async () => {
    const { sent } = await renderSection(numbered, { features });
    await more("area");
    expect(screen.queryByRole("combobox", { name: "Show as" })).toBeNull();
    await more("about");
    await chooseOption(screen.getByRole("combobox", { name: "Show as" }), "Markdown");
    expect(screen.queryByRole("textbox", { name: "Address" })).toBeNull();
    await waitFor(async () =>
      expect((await preview()).querySelector("strong")).toHaveTextContent("Old"),
    );
    await userEvent.click(save());
    await findToast("Saved.");
    expect(sent()).toEqual([
      { fields: [{ name: "photo" }, { name: "about", display: "markdown" }] },
    ]);
  });
});
