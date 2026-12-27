import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { ColorField } from "./index.tsx";

function Held({ start = "#112233" }: { start?: string }) {
  const [value, setValue] = useState(start);
  return <ColorField label="Fill" value={value} onChange={setValue} />;
}
const field = () => screen.getByRole("textbox", { name: "Fill" });

describe("a colour that can't be used", () => {
  it("is put back with the reason, where it is see-through", async () => {
    render(<Held />);
    await userEvent.clear(field());
    await userEvent.paste("#ff000080");
    expect(field()).toHaveAccessibleDescription(/can't be see-through/);
    await userEvent.tab();
    expect(field()).toHaveValue("#112233");
    expect(field()).toHaveAccessibleDescription(
      "The end of #ff000080 makes it see-through, which a colour here can't be. The colour is #112233.",
    );
    await userEvent.click(field());
    expect(screen.queryByText(/The end of/)).toBeNull();
  });

  it("names the colour it got on the way, when the eight digits were typed", async () => {
    render(<Held />);
    await userEvent.clear(field());
    await userEvent.type(field(), "#ff000080");
    await userEvent.tab();
    expect(field()).toHaveValue("#ff0000");
    expect(screen.getByRole("status")).toHaveTextContent("The colour is #ff0000.");
  });

  it("is named for any other text, and nothing is said about a right one", async () => {
    render(<Held />);
    await userEvent.clear(field());
    await userEvent.tab();
    expect(screen.getByRole("status")).toHaveTextContent("A colour is needed here.");
    await userEvent.clear(field());
    await userEvent.type(field(), "red");
    await userEvent.tab();
    expect(screen.getByRole("status")).toHaveTextContent("“red” is not a colour like #rrggbb.");
    await userEvent.clear(field());
    await userEvent.type(field(), "#abc");
    await userEvent.tab();
    expect(field()).toHaveValue("#aabbcc");
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });
});
