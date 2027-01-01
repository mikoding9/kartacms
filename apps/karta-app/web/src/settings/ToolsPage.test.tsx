import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installed } from "../recipes/fixtures.ts";
import { renderAt, stubFetch } from "../test/utils.tsx";
import { ToolsPage } from "./ToolsPage.tsx";

afterEach(() => vi.unstubAllGlobals());
const show = (tools: unknown[]) => {
  stubFetch({ "GET /api/tools": { body: { tools } } });
  renderAt("/settings/tools", <ToolsPage />);
};

describe("the installed tools (D-260)", () => {
  it("lists them with their state, and why one can't be used", async () => {
    show([
      installed(),
      installed({
        name: "broken",
        title: null,
        description: null,
        version: null,
        image: null,
        state: "invalid",
        message: "inputs: two have the same name",
        seenAt: null,
        manifest: null,
      }),
    ]);
    const list = await screen.findByRole("list", { name: "Installed tools" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first).toHaveTextContent("Available land for wind or solarReady");
    expect(first).toHaveTextContent("version 0.1.0");
    expect(second).toHaveTextContent("brokenCan't be used");
    expect(second).toHaveTextContent("inputs: two have the same name");
  });

  it("is a tab of Integrations, beside Webhooks (D-269)", async () => {
    show([]);
    const tabs = await screen.findByRole("navigation", { name: "Integrations sections" });
    expect(within(tabs).getByRole("link", { name: "Tools" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(tabs).getByRole("link", { name: "Webhooks" })).toHaveAttribute(
      "href",
      "/settings/webhooks",
    );
  });

  it("says in one sentence that there are none", async () => {
    show([]);
    expect(await screen.findByText(/No tools are installed\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "How to install a tool" })).toBeInTheDocument();
  });
});
