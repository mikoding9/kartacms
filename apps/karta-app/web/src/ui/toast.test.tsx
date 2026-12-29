import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { clearToastsForTests, Toaster, toast } from "./toast.tsx";

afterEach(() => {
  act(() => clearToastsForTests());
});

const region = () => screen.getByRole("region", { name: "Notifications" });

describe("toasts and screen readers", () => {
  it("never hides an error, its link or Dismiss, which the keyboard reaches", async () => {
    render(<Toaster />);
    act(() => {
      toast.error(<a href="/jobs/1">Open the job</a>, "Making a layer from other layers failed");
    });
    // Found by role: what `aria-hidden` covers has none.
    const error = await within(region()).findByRole("alertdialog", {
      name: "Making a layer from other layers failed",
    });
    expect(error).toHaveAttribute("tabindex", "0");
    expect(error.closest('[aria-hidden="true"]')).toBeNull();
    expect(within(error).getByRole("link", { name: "Open the job" })).toBeInTheDocument();
    const dismiss = within(error).getByRole("button", { name: "Dismiss" });
    expect(dismiss.closest('[aria-hidden="true"]')).toBeNull();
  });

  it("reads an error out once: at once from the copy, and not again from the stack", async () => {
    render(<Toaster />);
    act(() => {
      toast.error("The basemap could not be deleted");
    });
    const error = await within(region()).findByRole("alertdialog");
    expect(region()).toHaveAttribute("aria-live", "polite");
    expect(error).toHaveAttribute("aria-live", "off");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The basemap could not be deleted");
    expect(region()).not.toContainElement(alert);
  });

  it("leaves the others to the stack's own reading, with Dismiss in reach", async () => {
    render(<Toaster />);
    act(() => {
      toast.success("Saved.");
    });
    const saved = await within(region()).findByRole("dialog");
    expect(saved).not.toHaveAttribute("aria-live");
    expect(screen.queryByRole("alert")).toBeNull();
    await userEvent.click(within(saved).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(within(region()).queryByRole("dialog")).toBeNull());
  });
});
