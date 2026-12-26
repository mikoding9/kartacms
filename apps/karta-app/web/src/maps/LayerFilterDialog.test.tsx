import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { makeLayer } from "../test/utils.tsx";
import { LayerFilterDialog } from "./LayerFilterDialog.tsx";

describe("the filter of a layer on a map (D-175)", () => {
  it("lists fields by their label and a plain word for their kind", async () => {
    const layer = makeLayer({
      title: "Quakes",
      attributes: [
        { name: "id", type: "integer" },
        { name: "mag", type: "double precision" },
        { name: "place", type: "character varying" },
        { name: "felt_at", type: "timestamp with time zone" },
        { name: "geom", type: "geometry" },
      ],
      fields: [{ name: "mag", label: "Magnitude" }],
    });
    render(<LayerFilterDialog layer={layer} rule={null} onClose={() => {}} onApply={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Add filter" }));
    const menu = await screen.findByRole("menu");
    const lines = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
    expect(lines).toEqual(["idNumber", "MagnitudeNumber", "placeText", "felt_atDate and time"]);
    expect(menu).not.toHaveTextContent(/double precision|character varying|time zone/);
    // The column's own type is still there for whoever wants it.
    expect(
      within(menu).getByText("Number", { selector: "[title='double precision']" }),
    ).toBeVisible();
  });
});
