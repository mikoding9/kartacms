import type { ColumnDef } from "@tanstack/react-table";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { renderAt } from "../test/utils.tsx";
import { DataTable, type TableFilter, useTableView } from "./DataTable.tsx";
import { EmptyState } from "./index.tsx";
import { chooseOption } from "./testing.ts";

interface Fruit {
  id: string;
  name: string;
  colour: "red" | "yellow" | "green";
  weight: number;
}

const COLOURS = ["red", "yellow", "green"] as const;
const FRUITS: Fruit[] = Array.from({ length: 60 }, (_, at) => ({
  id: `f${at}`,
  name: `Fruit ${String(at).padStart(2, "0")}`,
  colour: COLOURS[at % 3] as Fruit["colour"],
  weight: (at * 37) % 101,
}));

const COLUMNS: ColumnDef<Fruit>[] = [
  {
    id: "name",
    header: "Name",
    accessorFn: (fruit) => fruit.name,
    enableSorting: true,
    enableHiding: false,
    cell: ({ row }) => row.original.name,
  },
  {
    id: "colour",
    header: "Colour",
    accessorFn: (fruit) => fruit.colour,
    cell: ({ row }) => row.original.colour,
  },
  {
    id: "weight",
    header: "Weight",
    accessorFn: (fruit) => fruit.weight,
    enableSorting: true,
    sortDescFirst: true,
    cell: ({ row }) => `${row.original.weight} g`,
  },
];

const FILTERS: TableFilter<Fruit>[] = [
  {
    id: "colour",
    label: "Colour",
    options: COLOURS.map((value) => ({ value, label: value })),
    value: (fruit) => fruit.colour,
  },
];

/** `rows: null` stands for "still loading". */
function Fruits({ rows = FRUITS }: { rows?: Fruit[] | null | undefined }) {
  const table = useTableView({ sort: "name", size: 25, filters: ["colour"] });
  return (
    <DataTable
      id="fruits"
      label="Fruits"
      mode="client"
      table={table}
      columns={COLUMNS}
      rows={rows ?? undefined}
      getRowId={(fruit) => fruit.id}
      rowLabel={(fruit) => fruit.name}
      filters={FILTERS}
      searchPlaceholder="Search fruits"
      searchText={(fruit) => fruit.name}
      empty={<EmptyState title="No fruit yet" />}
    />
  );
}

/** A page with state of its own beside the table. */
function ClickPage({ columns }: { columns: ColumnDef<Fruit>[] }) {
  const [clicks, setClicks] = useState(0);
  const table = useTableView({ sort: "name" });
  return (
    <>
      <button type="button" onClick={() => setClicks(clicks + 1)}>
        Clicked {clicks}
      </button>
      <DataTable
        id="fruits"
        label="Fruits"
        mode="client"
        table={table}
        columns={columns}
        rows={FRUITS.slice(0, 1)}
        getRowId={(fruit) => fruit.id}
        empty={null}
      />
    </>
  );
}

const names = () =>
  within(screen.getByRole("table", { name: "Fruits" }))
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.getAttribute("aria-label"));

afterEach(() => {
  localStorage.clear();
});

describe("DataTable, client mode", () => {
  it("settles when the page re-renders", async () => {
    let renders = 0;
    const columns: ColumnDef<Fruit>[] = [
      {
        id: "name",
        header: "Name",
        accessorFn: (fruit) => fruit.name,
        cell: ({ row }) => {
          renders += 1;
          // Ends a render loop, which would otherwise hang the test run.
          if (renders > 200) throw new Error("The table keeps rendering.");
          return row.original.name;
        },
      },
    ];
    renderAt("/fruits", <ClickPage columns={columns} />);
    await userEvent.click(screen.getByRole("button", { name: "Clicked 0" }));
    expect(screen.getByRole("button", { name: "Clicked 1" })).toBeInTheDocument();
    const settled = renders;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(renders).toBe(settled);
  });

  it("pages the rows and says where it is", async () => {
    const { location } = renderAt("/fruits", <Fruits />);
    expect(names()).toHaveLength(25);
    expect(names()[0]).toBe("Fruit 00");
    const pages = screen.getByRole("navigation", { name: "Pages" });
    expect(within(pages).getByText("1–25 of 60")).toBeInTheDocument();
    await userEvent.click(within(pages).getByRole("button", { name: "Last page" }));
    expect(within(pages).getByText("51–60 of 60")).toBeInTheDocument();
    expect(names()).toHaveLength(10);
    expect(within(pages).getByRole("button", { name: "Next page" })).toBeDisabled();
    expect(location.history.at(-1)).toBe("/fruits?page=3");

    await chooseOption(within(pages).getByRole("combobox", { name: "Rows per page" }), "100");
    expect(within(pages).getByText("1–60 of 60")).toBeInTheDocument();
    expect(location.history.at(-1)).toBe("/fruits?size=100");
  });

  it("sorts by a header, descending first where the column says so", async () => {
    renderAt("/fruits", <Fruits />);
    const weight = screen.getByRole("columnheader", { name: /Weight/ });
    expect(weight).not.toHaveAttribute("aria-sort");
    expect(screen.getByRole("columnheader", { name: /Name/ })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
    await userEvent.click(within(weight).getByRole("button"));
    expect(weight).toHaveAttribute("aria-sort", "descending");
    const heaviest = [...FRUITS].sort((a, b) => b.weight - a.weight)[0];
    expect(names()[0]).toBe(heaviest?.name);
    await userEvent.click(within(weight).getByRole("button"));
    expect(weight).toHaveAttribute("aria-sort", "ascending");
    // A column that cannot sort has no button.
    expect(
      within(screen.getByRole("columnheader", { name: "Colour" })).queryByRole("button"),
    ).toBeNull();
  });

  it("searches after a pause, filters, and clears both when nothing matches", async () => {
    const { location } = renderAt("/fruits", <Fruits />);
    await userEvent.type(screen.getByRole("searchbox", { name: "Search fruits" }), "Fruit 1");
    await waitFor(() => expect(names()).toHaveLength(10));
    expect(location.history.at(-1)).toBe("/fruits?q=Fruit+1");

    await chooseOption(screen.getByRole("combobox", { name: "Colour" }), "red");
    expect(names()).toEqual(["Fruit 12", "Fruit 15", "Fruit 18"]);

    await userEvent.clear(screen.getByRole("searchbox", { name: "Search fruits" }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search fruits" }), "plum");
    expect(await screen.findByText("No matches")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(names()).toHaveLength(25));
    expect(screen.getByRole("searchbox", { name: "Search fruits" })).toHaveValue("");
  });

  it("reads its view from the URL", () => {
    renderAt("/fruits?colour=green&sort=-weight&size=50", <Fruits />);
    expect(names()).toHaveLength(20);
    expect(screen.getByRole("columnheader", { name: /Weight/ })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    expect(screen.getByRole("combobox", { name: "Colour" })).toHaveTextContent("green");
  });

  it("hides columns from the menu and remembers it in the browser", async () => {
    const { unmount } = renderAt("/fruits", <Fruits />);
    await userEvent.click(screen.getByRole("button", { name: "Columns" }));
    // The first column cannot be hidden, so it is not in the menu.
    expect(screen.queryByRole("menuitemcheckbox", { name: "Name" })).toBeNull();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Weight" }));
    expect(screen.queryByRole("columnheader", { name: /Weight/ })).toBeNull();
    expect(JSON.parse(localStorage.getItem("karta.table.fruits.hidden") ?? "[]")).toEqual([
      "weight",
    ]);
    unmount();
    renderAt("/fruits", <Fruits />);
    expect(screen.queryByRole("columnheader", { name: /Weight/ })).toBeNull();
    expect(screen.getByRole("columnheader", { name: "Colour" })).toBeInTheDocument();
  });

  it("shows a skeleton while loading and the empty state when there is nothing", () => {
    const { unmount } = renderAt("/fruits", <Fruits rows={null} />);
    expect(screen.getByRole("status", { name: "Loading fruits" })).toBeInTheDocument();
    unmount();
    renderAt("/fruits", <Fruits rows={[]} />);
    expect(screen.getByText("No fruit yet")).toBeInTheDocument();
    expect(screen.queryByText("No matches")).toBeNull();
  });
});

function ServerFruits({ rows, total }: { rows: Fruit[]; total: number }) {
  const table = useTableView({ sort: "-weight", filters: ["colour"] });
  return (
    <>
      <output aria-label="Query">{table.query({ extra: "1" })}</output>
      <DataTable
        id="server-fruits"
        label="Fruits"
        mode="server"
        table={table}
        columns={COLUMNS}
        rows={rows}
        total={total}
        getRowId={(fruit) => fruit.id}
        rowLabel={(fruit) => fruit.name}
        filters={FILTERS}
        searchPlaceholder="Search fruits"
        empty={<EmptyState title="No fruit yet" />}
      />
    </>
  );
}

describe("DataTable, server mode", () => {
  it("draws the rows it is given, and builds the API query from the view", async () => {
    const page = FRUITS.slice(0, 50);
    renderAt("/fruits", <ServerFruits rows={page} total={1234} />);
    // The server sorted and paged: the rows stay in the order they came.
    expect(names()).toEqual(page.map((fruit) => fruit.name));
    expect(screen.getByText("1–50 of 1,234")).toBeInTheDocument();
    expect(screen.getByText("Page 1 of 25")).toBeInTheDocument();
    const query = () => screen.getByRole("status", { name: "Query" }).textContent;
    // (an <output> is a status)
    expect(query()).toBe("limit=50&offset=0&sort=-weight&extra=1");

    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(query()).toBe("limit=50&offset=50&sort=-weight&extra=1");
    await chooseOption(screen.getByRole("combobox", { name: "Colour" }), "red");
    expect(query()).toBe("limit=50&offset=0&sort=-weight&colour=red&extra=1");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search fruits" }), " a{Enter}");
    expect(query()).toBe("limit=50&offset=0&sort=-weight&q=a&colour=red&extra=1");
  });

  it("goes back to the last page when the list shrinks under the current one", async () => {
    const { location } = renderAt(
      "/fruits?page=9",
      <ServerFruits rows={FRUITS.slice(0, 10)} total={60} />,
    );
    await waitFor(() => expect(location.history.at(-1)).toBe("/fruits?page=2"));
  });
});

function Selectable({ onDelete }: { onDelete: (names: string[]) => void }) {
  const table = useTableView({ sort: "name", size: 25, filters: ["colour"] });
  return (
    <DataTable
      id="fruits-select"
      label="Fruits"
      mode="client"
      table={table}
      columns={COLUMNS}
      rows={FRUITS}
      getRowId={(fruit) => fruit.id}
      rowLabel={(fruit) => fruit.name}
      filters={FILTERS}
      empty={<EmptyState title="No fruit yet" />}
      selectable
      canSelect={(fruit) => fruit.id !== "f1"}
      bulkActions={(selected, clear) => (
        <button
          type="button"
          onClick={() => {
            onDelete(selected.map((fruit) => fruit.name));
            clear();
          }}
        >
          Delete
        </button>
      )}
    />
  );
}

describe("DataTable, selection (D-145)", () => {
  it("ticks rows, shows the bulk bar and hands the page its rows", async () => {
    const user = userEvent.setup();
    const deleted: string[][] = [];
    renderAt("/fruits", <Selectable onDelete={(names) => deleted.push(names)} />);
    expect(screen.queryByRole("toolbar", { name: "Bulk actions" })).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Select Fruit 00" }));
    await user.click(screen.getByRole("checkbox", { name: "Select Fruit 02" }));
    const bar = screen.getByRole("toolbar", { name: "Bulk actions" });
    expect(bar).toHaveTextContent("2 selected");
    expect(screen.getByRole("checkbox", { name: "Select all on this page" })).toHaveAttribute(
      "aria-checked",
      "mixed",
    );
    await user.click(within(bar).getByRole("button", { name: "Delete" }));
    expect(deleted).toEqual([["Fruit 00", "Fruit 02"]]);
    expect(screen.queryByRole("toolbar", { name: "Bulk actions" })).toBeNull();
  });

  it("selects every selectable row of the page, and not the others", async () => {
    const user = userEvent.setup();
    renderAt("/fruits", <Selectable onDelete={() => {}} />);
    expect(screen.getByRole("checkbox", { name: "Select Fruit 01" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.click(screen.getByRole("checkbox", { name: "Select all on this page" }));
    expect(screen.getByRole("toolbar", { name: "Bulk actions" })).toHaveTextContent("24 selected");
    await user.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(screen.queryByRole("toolbar", { name: "Bulk actions" })).toBeNull();
  });

  it("clears the choice when the page changes", async () => {
    const user = userEvent.setup();
    renderAt("/fruits", <Selectable onDelete={() => {}} />);
    await user.click(screen.getByRole("checkbox", { name: "Select Fruit 00" }));
    expect(screen.getByRole("toolbar", { name: "Bulk actions" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(screen.queryByRole("toolbar", { name: "Bulk actions" })).toBeNull());
  });

  it("has no checkboxes without `selectable`", () => {
    renderAt("/fruits", <Fruits />);
    expect(screen.queryByRole("checkbox", { name: /Select/ })).toBeNull();
  });
});
