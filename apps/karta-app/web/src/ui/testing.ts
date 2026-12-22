/**
 * Test helpers for the Base UI controls (D-140). A Select is a trigger and a
 * listbox, not a native <select>, so `userEvent.selectOptions` doesn't apply.
 */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Choose `label` in a Select or searchable Select, given its combobox element
 * (e.g. `screen.getByRole("combobox", { name: "Attribute" })`).
 */
export async function chooseOption(combobox: HTMLElement, label: string): Promise<void> {
  const user = userEvent.setup();
  if (combobox instanceof HTMLInputElement) {
    await user.clear(combobox);
    await user.type(combobox, label);
  } else {
    await user.click(combobox);
  }
  await user.click(await screen.findByRole("option", { name: label }));
}
