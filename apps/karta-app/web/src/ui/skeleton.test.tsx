import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CardGridSkeleton, Saving, TableSkeleton } from "./skeleton.tsx";

describe("skeletons", () => {
  it("is one labelled status, with the bars hidden from screen readers", () => {
    render(<TableSkeleton label="Loading layers" columns={3} rows={4} />);
    const status = screen.getByRole("status", { name: "Loading layers" });
    expect(
      status.querySelectorAll('[aria-hidden="true"] .motion-safe\\:animate-pulse'),
    ).toHaveLength(3 + 3 * 4);
  });

  it("draws cards for a grid", () => {
    render(<CardGridSkeleton label="Loading maps" cards={2} />);
    expect(screen.getByRole("status", { name: "Loading maps" })).toBeInTheDocument();
  });
});

describe("Saving", () => {
  it("says Saving… only while saving, in a live status that stays mounted", () => {
    const { rerender } = render(<Saving show={false} />);
    const status = screen.getByRole("status");
    expect(status).toBeEmptyDOMElement();
    rerender(<Saving show />);
    expect(status).toHaveTextContent("Saving…");
  });
});
