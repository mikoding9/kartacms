import { fireEvent, screen } from "@testing-library/react";
import { lazy, Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Link, Route, Switch } from "wouter";
import { renderAt } from "../test/utils.tsx";
import { PageError } from "./PageError.tsx";

// React writes what a boundary caught to the console.
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const Gone = lazy(() =>
  Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
);

describe("PageError", () => {
  it("says so when a page's file is gone, keeps the frame, and lets another page be opened", async () => {
    renderAt(
      "/old",
      <>
        <Link href="/other">Other</Link>
        <PageError>
          <Suspense>
            <Switch>
              <Route path="/old">
                <Gone />
              </Route>
              <Route path="/other">
                <p>The other page</p>
              </Route>
            </Switch>
          </Suspense>
        </PageError>
      </>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("This page could not be shown");
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.getByText(/Failed to fetch dynamically imported module/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Other" }));
    expect(await screen.findByText("The other page")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
