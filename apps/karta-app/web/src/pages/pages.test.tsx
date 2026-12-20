import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RequireSession } from "../auth/RequireSession.tsx";
import { ADMIN, EDITOR, renderAt, stubFetch } from "../test/utils.tsx";
import { MapsHomePage } from "./MapsHomePage.tsx";
import { NotFoundPage } from "./NotFoundPage.tsx";

afterEach(() => vi.unstubAllGlobals());

describe("MapsHomePage", () => {
  it("offers admins to add a layer", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt(
      "/",
      <RequireSession>
        <MapsHomePage />
      </RequireSession>,
    );
    expect(await screen.findByText("No maps yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add a layer" })).toHaveAttribute(
      "href",
      "/layers/new",
    );
  });

  it("tells other users an administrator adds layers", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: EDITOR } } });
    renderAt(
      "/",
      <RequireSession>
        <MapsHomePage />
      </RequireSession>,
    );
    expect(await screen.findByText(/needs an administrator/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Add a layer" })).not.toBeInTheDocument();
  });
});

describe("NotFoundPage", () => {
  it("links home", () => {
    renderAt("/nope", <NotFoundPage />);
    expect(screen.getByRole("link", { name: "Go to Maps" })).toHaveAttribute("href", "/");
  });
});
