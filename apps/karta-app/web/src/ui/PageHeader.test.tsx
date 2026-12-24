import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderAt } from "../test/utils.tsx";
import { useTheme } from "../theme/theme.ts";
import { Badge, Button, PageHeader } from "./index.tsx";

describe("PageHeader (D-145)", () => {
  it("shows the title, badges, description and actions", () => {
    renderAt(
      "/",
      <PageHeader
        title="Roads"
        badges={<Badge tone="green">Public</Badge>}
        description="All the roads"
        actions={<Button>Refresh</Button>}
      />,
      { toaster: false },
    );
    expect(screen.getByRole("heading", { level: 1, name: "Roads" })).toBeInTheDocument();
    expect(screen.getByText("Public")).toBeInTheDocument();
    expect(screen.getByText("All the roads")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
  });

  it("ends with the theme menu (D-198)", async () => {
    const user = userEvent.setup();
    renderAt("/", <PageHeader title="Roads" actions={<Button>Refresh</Button>} />, {
      toaster: false,
    });
    expect(
      screen.getAllByRole("button").map((button) => button.textContent || button.title),
    ).toEqual(["Refresh", "Theme"]);
    await user.click(screen.getByRole("button", { name: "Theme" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Dark" }));
    expect(useTheme.getState().choice).toBe("dark");
    act(() => useTheme.setState({ choice: "system" }));
  });

  it("draws a breadcrumb trail with the current page last", () => {
    renderAt(
      "/layers/1/styles",
      <PageHeader
        title="Roads"
        breadcrumbs={[
          { label: "Layers", href: "/layers" },
          { label: "Roads", href: "/layers/1" },
          { label: "Styles" },
        ]}
      />,
      { toaster: false },
    );
    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    const items = within(nav).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual(["Layers", "Roads", "Styles"]);
    expect(within(nav).getByRole("link", { name: "Layers" })).toHaveAttribute("href", "/layers");
    expect(within(nav).getByText("Styles")).toHaveAttribute("aria-current", "page");
  });

  it("puts secondary and danger actions in a More actions menu", async () => {
    const user = userEvent.setup();
    const onExport = vi.fn();
    const onDelete = vi.fn();
    renderAt(
      "/",
      <PageHeader
        title="Roads"
        menu={[
          { label: "Delete", onSelect: onDelete, danger: true },
          { label: "Export", onSelect: onExport },
          { label: "Archive", onSelect: vi.fn(), disabled: true },
        ]}
      />,
      { toaster: false },
    );
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const items = await screen.findAllByRole("menuitem");
    // Danger items come last, after a separator.
    expect(items.map((item) => item.textContent)).toEqual(["Export", "Archive", "Delete"]);
    expect(screen.getByRole("separator")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Archive" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledOnce();
    expect(onExport).not.toHaveBeenCalled();
  });
});
