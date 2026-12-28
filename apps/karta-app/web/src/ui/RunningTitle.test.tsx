import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { RunningTitle } from "./RunningTitle.tsx";

it("says its title once, and runs longer for a longer one", () => {
  const { rerender } = render(<RunningTitle>Parks</RunningTitle>);
  expect(screen.getByText("Parks").style.getPropertyValue("--run")).toBe("3.0s");
  const long =
    "Every public building in the whole city and its neighbours, by the year it was built";
  rerender(<RunningTitle>{long}</RunningTitle>);
  expect(screen.getByText(long).style.getPropertyValue("--run")).toBe("6.0s");
});
