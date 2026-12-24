import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Geometry, Item } from "../api/types.ts";
import { makeLayer, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { FeatureForm } from "./FeatureForm.tsx";

const layer = makeLayer({
  sourceType: "upload",
  sourceSchema: "karta_data",
  geometryType: "MultiPoint",
  attributes: [
    { name: "karta_fid", type: "integer" },
    { name: "geom", type: "geometry" },
    { name: "name", type: "text" },
    { name: "capacity", type: "integer" },
    { name: "rating", type: "double precision" },
    { name: "open", type: "boolean" },
    { name: "opened_on", type: "date" },
    { name: "tags", type: "jsonb" },
  ],
  effectiveFeatureId: "karta_fid",
  canEdit: true,
  editBlock: null,
});
const ITEMS = `/api/layers/${layer.id}/items`;
const point: Geometry = { type: "Point", coordinates: [1, 2] };

const item = (overrides: Partial<Item> = {}): Item => ({
  id: 7,
  properties: {
    karta_fid: 7,
    name: "Depot",
    capacity: 12,
    rating: 4.5,
    open: true,
    opened_on: "2024-05-01",
    tags: { a: 1 },
  },
  geometry: point,
  etag: "abc123",
  editable: true,
  ...overrides,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderForm(routes: StubRoutes, props: Partial<Parameters<typeof FeatureForm>[0]> = {}) {
  const stub = stubFetch(routes);
  const onSaved = vi.fn();
  const onCancel = vi.fn();
  const onLoadVersion = vi.fn();
  render(
    <FeatureForm
      layer={layer}
      featureId="karta_fid"
      item={item()}
      geometry={point}
      geometryChanged={false}
      onSaved={onSaved}
      onCancel={onCancel}
      onLoadVersion={onLoadVersion}
      {...props}
    />,
  );
  const headersOf = (index: number) =>
    (stub.fetchMock.mock.calls[index]?.[1]?.headers ?? {}) as Record<string, string>;
  return { ...stub, onSaved, onCancel, onLoadVersion, headersOf };
}

const saved = (overrides: Partial<Item> = {}) => ({ body: { item: item(overrides), revision: 9 } });

describe("FeatureForm", () => {
  it("shows a field per attribute by type, the feature id read only", () => {
    renderForm({});
    const form = screen.getByRole("form", { name: "Feature 7" });
    expect(within(form).getByLabelText("karta_fid (feature id)")).toHaveAttribute("readonly");
    expect(within(form).getByLabelText("karta_fid (feature id)")).toHaveValue("7");
    expect(within(form).getByLabelText("name text")).toHaveValue("Depot");
    expect(within(form).getByLabelText("capacity integer")).toHaveAttribute("type", "number");
    expect(within(form).getByLabelText("capacity integer")).toHaveValue(12);
    expect(within(form).getByLabelText("open boolean")).toHaveTextContent("true");
    expect(within(form).getByLabelText("opened_on date")).toHaveAttribute("type", "date");
    expect(within(form).getByLabelText("tags jsonb")).toHaveValue('{"a":1}');
    // The geometry column is drawn on the map, not a field.
    expect(within(form).queryByLabelText(/^geom/)).toBeNull();
  });

  it("sends only the changed attributes with the etag in If-Match", async () => {
    const { calls, onSaved, headersOf } = renderForm({ [`PATCH ${ITEMS}/7`]: saved() });
    const name = screen.getByLabelText("name text");
    await userEvent.clear(name);
    await userEvent.type(name, "Main depot");
    await userEvent.click(screen.getByRole("checkbox", { name: "rating is empty" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.body).toEqual({ properties: { name: "Main depot", rating: null } });
    expect(headersOf(0)["If-Match"]).toBe('"abc123"');
    expect(onSaved).toHaveBeenCalledWith({ action: "update", revision: 9, item: item() });
  });

  it("sends the geometry when it was reshaped", async () => {
    const moved: Geometry = { type: "Point", coordinates: [3, 4] };
    const { calls, onSaved } = renderForm(
      { [`PATCH ${ITEMS}/7`]: saved({ geometry: moved }) },
      { geometry: moved, geometryChanged: true },
    );
    expect(screen.getByText("Geometry changed")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls[0]?.body).toEqual({ geometry: moved });
  });

  it("says when there is nothing to save", async () => {
    const { calls } = renderForm({});
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("status")).toHaveTextContent("No changes to save.");
    expect(calls).toHaveLength(0);
  });

  it("checks an integer before sending", async () => {
    const { calls } = renderForm({});
    await userEvent.click(screen.getByRole("checkbox", { name: "capacity is empty" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "capacity is empty" }));
    const capacity = screen.getByLabelText("capacity integer");
    await userEvent.clear(capacity);
    await userEvent.type(capacity, "1.5");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("capacity must be an integer.")).toBeInTheDocument();
    expect(capacity).toHaveAttribute("aria-invalid", "true");
    expect(calls).toHaveLength(0);
  });

  it("shows a value PostgreSQL refused on its field", async () => {
    renderForm({
      [`PATCH ${ITEMS}/7`]: {
        status: 400,
        body: {
          error: "invalid_value",
          message: "name must be at most 20 characters.",
          attribute: "name",
        },
      },
    });
    await userEvent.type(screen.getByLabelText("name text"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("name must be at most 20 characters.")).toBeInTheDocument();
    expect(screen.getByLabelText("name text")).toHaveAttribute("aria-invalid", "true");
  });

  it("shows why a geometry was refused", async () => {
    renderForm(
      {
        [`PATCH ${ITEMS}/7`]: {
          status: 400,
          body: {
            error: "invalid_geometry",
            message: "The geometry is not valid.",
            reason: "This layer holds points; the geometry is a LineString.",
          },
        },
      },
      { geometryChanged: true },
    );
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The geometry was refused");
    expect(alert).toHaveTextContent("This layer holds points; the geometry is a LineString.");
  });

  it("shows a value outside the team's rows", async () => {
    renderForm({
      [`PATCH ${ITEMS}/7`]: {
        status: 403,
        body: {
          error: "out_of_scope",
          message: "The new values are outside the rows your team may edit.",
        },
      },
    });
    await userEvent.type(screen.getByLabelText("name text"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The new values are outside the rows your team may edit.",
    );
  });

  it("offers their version after a conflict", async () => {
    const theirs = item({ etag: "def456", properties: { ...item().properties, name: "Theirs" } });
    const { onLoadVersion } = renderForm({
      [`PATCH ${ITEMS}/7`]: {
        status: 412,
        body: {
          error: "edit_conflict",
          message: "Someone changed this feature since you opened it.",
          current: theirs,
        },
      },
    });
    await userEvent.type(screen.getByLabelText("name text"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("Someone changed this feature since you opened it."),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Load their version" }));
    expect(onLoadVersion).toHaveBeenCalledWith(theirs);
  });

  it("says when the feature is gone after a conflict", async () => {
    renderForm({
      [`PATCH ${ITEMS}/7`]: {
        status: 412,
        body: { error: "edit_conflict", message: "Someone changed…", current: null },
      },
    });
    await userEvent.type(screen.getByLabelText("name text"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("It was deleted, or it is no longer in the rows you can edit."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load their version" })).toBeNull();
  });

  it("adds a new feature with the values set and the drawn geometry", async () => {
    const { calls, onSaved } = renderForm(
      { [`POST ${ITEMS}`]: { status: 201, body: { item: item({ id: 8 }), revision: 4 } } },
      { item: null, geometry: point, geometryChanged: true },
    );
    expect(screen.getByRole("form", { name: "New feature" })).toBeInTheDocument();
    expect(screen.getByLabelText("karta_fid (feature id)")).toHaveAttribute(
      "placeholder",
      "Set when saved",
    );
    expect(screen.queryByRole("button", { name: "Delete feature" })).toBeNull();
    await userEvent.type(screen.getByLabelText("name text"), "New depot");
    await chooseOption(screen.getByLabelText("open boolean"), "false");
    await userEvent.type(screen.getByLabelText("capacity integer"), "3");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      properties: { name: "New depot", open: false, capacity: 3 },
      geometry: point,
    });
    expect(onSaved).toHaveBeenCalledWith({ action: "insert", revision: 4, item: item({ id: 8 }) });
  });

  it("deletes after confirmation, with If-Match", async () => {
    const { calls, onSaved, headersOf } = renderForm({
      [`DELETE ${ITEMS}/7`]: { body: { revision: 10 } },
    });
    await userEvent.click(screen.getByRole("button", { name: "Delete feature" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "Feature 7 is removed from the layer. Whoever manages the layer can bring it back from the edit history.",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete feature" }));
    await waitFor(() =>
      expect(onSaved).toHaveBeenCalledWith({ action: "delete", revision: 10, item: null }),
    );
    expect(calls[0]?.method).toBe("DELETE");
    expect(headersOf(0)["If-Match"]).toBe('"abc123"');
  });

  it("cancels", async () => {
    const { onCancel } = renderForm({});
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe("FeatureForm with field settings (D-158)", () => {
  it("uses labels and descriptions, and keeps the raw value to edit", async () => {
    const { calls } = renderForm(
      { [`PATCH ${ITEMS}/7`]: saved() },
      {
        layer: {
          ...layer,
          fields: [
            {
              name: "rating",
              label: "Score",
              description: "From 0 to 5",
              format: { decimals: 0, suffix: " pts" },
            },
          ],
        },
      },
    );
    const score = screen.getByLabelText("Score double precision");
    expect(score).toHaveValue(4.5);
    expect(score).toHaveAccessibleDescription("From 0 to 5");
    await userEvent.clear(score);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Score must be a number.")).toBeInTheDocument();
    expect(score).toHaveAccessibleDescription("From 0 to 5 Score must be a number.");
    await userEvent.type(score, "3");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toEqual({ properties: { rating: 3 } });
  });
});

describe("the fields' rules (D-180)", () => {
  const ruled = {
    ...layer,
    fields: [
      { name: "name", label: "Name", rules: { required: true as const, maxLength: 6 } },
      { name: "capacity", rules: { min: 1, max: 20, default: 10 } },
      {
        name: "rating",
        rules: {
          choices: [
            { value: "4.50", label: "Good" },
            { value: 2, label: "Poor" },
          ],
        },
      },
    ],
  };
  const saveIt = () => userEvent.click(screen.getByRole("button", { name: "Save" }));

  it("sends an untouched default as the rule holds it, and a value the column may round", async () => {
    const attributes = layer.attributes.map((attribute) =>
      ["rating", "capacity"].includes(attribute.name)
        ? { ...attribute, type: "numeric(10,2)" }
        : attribute,
    );
    const fields = [
      { name: "capacity", rules: { default: "10.50" } },
      { name: "rating", rules: { max: 5 } },
    ];
    const { calls } = renderForm(
      { [`POST ${ITEMS}`]: saved() },
      { layer: { ...layer, attributes, fields }, item: null },
    );
    const rating = screen.getByLabelText("rating numeric(10,2)");
    await userEvent.type(rating, "5.006");
    await saveIt();
    expect(rating).toHaveAccessibleDescription("5 or less. Must be 5 or less.");
    await userEvent.clear(rating);
    await userEvent.type(rating, "5.004");
    await saveIt();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toMatchObject({ properties: { rating: 5.004, capacity: "10.50" } });
  });

  it("starts a new feature with the defaults, and checks every field", async () => {
    const { calls, onSaved } = renderForm(
      { [`POST ${ITEMS}`]: saved() },
      { layer: ruled, item: null },
    );
    const name = screen.getByLabelText(/^Name text/);
    expect(name).toBeRequired();
    expect(name).toHaveAccessibleDescription("At most 6 characters.");
    const capacity = screen.getByLabelText("capacity integer");
    expect(capacity).toHaveValue(10);
    expect(capacity).toHaveAccessibleDescription("From 1 to 20.");
    await userEvent.clear(capacity);
    await userEvent.type(capacity, "21");
    await saveIt();
    expect(calls).toHaveLength(0);
    expect(name).toHaveAccessibleDescription("At most 6 characters. Enter a value.");
    expect(capacity).toHaveAccessibleDescription("From 1 to 20. Must be 20 or less.");
    await waitFor(() => expect(name).toHaveFocus());
    await userEvent.type(name, "Depot");
    await userEvent.clear(capacity);
    await userEvent.type(capacity, "10");
    await saveIt();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls[0]?.body).toEqual({
      properties: { name: "Depot", capacity: 10 },
      geometry: point,
    });
  });

  it("sends null where a default was emptied", async () => {
    const { calls } = renderForm({ [`POST ${ITEMS}`]: saved() }, { layer: ruled, item: null });
    await userEvent.type(screen.getByLabelText(/^Name text/), "Depot");
    await userEvent.click(screen.getByRole("checkbox", { name: "capacity is empty" }));
    await saveIt();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toMatchObject({ properties: { name: "Depot", capacity: null } });
  });

  it("offers choices as a list by label, and checks only what changed", async () => {
    const { calls } = renderForm(
      { [`PATCH ${ITEMS}/7`]: saved() },
      { layer: ruled, item: item({ properties: { ...item().properties, capacity: 99 } }) },
    );
    const rating = screen.getByRole("combobox", { name: /^rating/ });
    // 4.5 is the 4.50 of the list.
    expect(rating).toHaveTextContent("Good");
    await chooseOption(rating, "Poor");
    await saveIt();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toEqual({ properties: { rating: 2 } });
  });

  it("keeps a value that isn't in the list, and can go back to it", async () => {
    renderForm(
      {},
      { layer: ruled, item: item({ properties: { ...item().properties, rating: 3 } }) },
    );
    const rating = screen.getByRole("combobox", { name: /^rating/ });
    expect(rating).toHaveTextContent("3 (not in the list)");
    await chooseOption(rating, "Poor");
    await chooseOption(rating, "3 (not in the list)");
    await saveIt();
    expect(await screen.findByText("No changes to save.")).toBeInTheDocument();
  });

  it("puts the server's problems at their fields, all at once", async () => {
    renderForm({
      [`PATCH ${ITEMS}/7`]: {
        status: 422,
        body: {
          error: "rules_broken",
          message: "“name”: Must be at most 3 characters. “capacity”: Must be 5 or less.",
          problems: [
            { field: "name", rule: "maxLength", message: "Must be at most 3 characters." },
            { field: "capacity", rule: "max", message: "Must be 5 or less." },
          ],
        },
      },
    });
    await userEvent.type(screen.getByLabelText("name text"), "s");
    await saveIt();
    expect(await screen.findByText("Must be at most 3 characters.")).toBeInTheDocument();
    expect(screen.getByLabelText("capacity integer")).toBeInvalid();
    await waitFor(() => expect(screen.getByLabelText("name text")).toHaveFocus());
  });
});

describe("a Markdown field (D-189)", () => {
  const text = "# Oak\r\n\r\nOld *tree*";
  const props = {
    layer: {
      ...layer,
      fields: [{ name: "name", display: "markdown" as const, rules: { required: true as const } }],
    },
    item: item({ properties: { ...item().properties, name: text } }),
  };
  const box = () => screen.getByRole("textbox", { name: /^name text/ });

  it("is a text box with a preview, and its line breaks survive", async () => {
    const { calls, onSaved } = renderForm({ [`PATCH ${ITEMS}/7`]: saved() }, props);
    expect(box().tagName).toBe("TEXTAREA");
    expect(box()).toHaveValue("# Oak\n\nOld *tree*");
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));
    const preview = screen.getByRole("region", { name: "Preview of name" });
    expect(await within(preview).findByRole("heading", { name: "Oak" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /^name text/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("status")).toHaveTextContent("No changes to save.");

    await userEvent.click(screen.getByRole("button", { name: "Write" }));
    await userEvent.type(box(), "{Enter}more");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls[0]?.body).toEqual({ properties: { name: "# Oak\n\nOld *tree*\nmore" } });
  });

  it("goes back to the text box when a save finds a problem", async () => {
    renderForm({}, props);
    await userEvent.clear(box());
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByText("Nothing to preview.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(box()).toHaveFocus();
    expect(box()).toBeInvalid();
  });
});

describe("a registered table's feature (D-192, D-193)", () => {
  const PATCH = `PATCH ${ITEMS}/7`;
  const table = makeLayer({
    ...layer,
    sourceType: "postgis_table",
    sourceSchema: "public",
    editing: { add: false, delete: false, shape: true, readOnlyFields: ["capacity", "tags"] },
  });
  const refusal = (error: string, details = {}, status = 409) => ({
    [PATCH]: { status, body: { error, message: "The server's words.", ...details } },
    [`GET /api/layers/${layer.id}`]: { body: { layer: table } },
  });
  const saveName = async () => {
    await userEvent.type(screen.getByLabelText("name text"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
  };

  it("shows read-only fields with their value, and never sends them", async () => {
    const { calls } = renderForm({ [PATCH]: saved() }, { layer: table });
    const capacity = screen.getByLabelText("capacity (read-only)");
    expect(capacity).toHaveAttribute("readonly");
    expect(capacity).toHaveValue("12");
    expect(screen.queryByLabelText("capacity is empty")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete feature" })).toBeNull();
    await saveName();
    expect(calls[0]?.body).toEqual({ properties: { name: "Depot!" } });
  });

  it("leaves out a field that turned read-only after it was changed", async () => {
    stubFetch({ [PATCH]: saved() });
    const props = {
      featureId: "karta_fid",
      item: item(),
      geometry: point,
      geometryChanged: false,
      onSaved: vi.fn(),
      onCancel: vi.fn(),
      onLoadVersion: vi.fn(),
    };
    const { rerender } = render(<FeatureForm layer={layer} {...props} />);
    await userEvent.type(screen.getByLabelText("capacity integer"), "3");
    rerender(<FeatureForm layer={table} {...props} />);
    expect(screen.getByLabelText("capacity (read-only)")).toHaveValue("12");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("No changes to save.")).toBeInTheDocument();
  });

  it("puts a refused read-only field on that field", async () => {
    renderForm(refusal("read_only_field", { attribute: "name" }, 400), { layer: table });
    await saveName();
    await waitFor(() =>
      expect(screen.getByLabelText("name text")).toHaveAccessibleDescription("The server's words."),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("puts a broken link to another table on its field", async () => {
    renderForm(refusal("invalid_value", { attribute: "name" }, 400), { layer: table });
    await saveName();
    await waitFor(() =>
      expect(screen.getByLabelText("name text")).toHaveAccessibleDescription("The server's words."),
    );
  });

  it.each([
    ["read_only_field", { attribute: "" }, "The shape can't be changed", "The server's words."],
    [
      "change_refused",
      { reason: "Locked by audit." },
      "The table refused the change",
      "Locked by audit.",
    ],
    ["row_busy", {}, "Another program is changing this feature", "Try again in a moment."],
    ["not_editable", {}, "This feature can't be edited now", "The server's words."],
  ])("says %s above the buttons and keeps what was typed", async (code, details, title, text) => {
    const { onSaved } = renderForm(refusal(code, details), { layer: table });
    await saveName();
    const alert = (await screen.findByText(title)).parentElement;
    expect(alert).toHaveTextContent(text);
    expect(screen.getByLabelText("name text")).toHaveValue("Depot!");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it.each([
    ["Geometry", 4326, /shapes of any kind/],
    ["PointZ", 4326, /have heights/],
    ["PointZM", 4326, /have measured values/],
    ["Point", 0, /doesn't name its coordinate system/],
    ["Point", 4326, /the table doesn't allow it/],
  ])("says why a %s (%i) stays as it is", (geometryType, srid, text) => {
    const editing = { add: false, delete: false, shape: false, readOnlyFields: [] };
    renderForm({}, { layer: { ...table, geometryType, srid, editing } });
    expect(screen.getByText(/^The shape can't be changed here/)).toHaveTextContent(text);
  });
});
