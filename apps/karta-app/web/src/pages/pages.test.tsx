import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderAt } from "../test/utils.tsx";
import { NotFoundPage } from "./NotFoundPage.tsx";

describe("NotFoundPage", () => {
  it("links home", () => {
    renderAt("/nope", <NotFoundPage />);
    expect(screen.getByRole("link", { name: "Go to Maps" })).toHaveAttribute("href", "/");
  });
});
