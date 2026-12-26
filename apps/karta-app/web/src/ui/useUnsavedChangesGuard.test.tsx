import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Link, Route, Switch } from "wouter";
import { navigate } from "wouter/use-browser-location";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard.tsx";

/** A page that has something to lose once its field is filled in. */
function Editor() {
  const [value, setValue] = useState("");
  const { dialog } = useUnsavedChangesGuard(value !== "", "The note is lost.");
  return (
    <>
      <input aria-label="Note" value={value} onChange={(e) => setValue(e.target.value)} />
      <button type="button" onClick={() => setValue("")}>
        Save
      </button>
      <Link href="/list">To the list</Link>
      {dialog}
    </>
  );
}

const app = (
  <Switch>
    <Route path="/edit" component={Editor} />
    <Route>{() => <p>Page {window.location.pathname}</p>}</Route>
  </Switch>
);

const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

/** Visits the pages one after another, as links would, and renders the last. */
function visit(...pages: string[]) {
  for (const page of pages) navigate(page);
  render(app);
}

/**
 * The browser's Back or Forward button, `steps` entries away. Resolves once the
 * browser is at `lands`: the page's own address when the page asks.
 */
async function step(steps: number, lands: string) {
  window.history.go(steps);
  // jsdom moves in a later task, as browsers do; a step back to the page takes two.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await waitFor(() => expect(address()).toBe(lands));
}

const type = (text: string) =>
  fireEvent.change(screen.getByLabelText("Note"), { target: { value: text } });

afterEach(cleanup);

describe("useUnsavedChangesGuard and the browser's Back and Forward", () => {
  it("asks on Back, and Stay keeps the page, what is unsaved and its address", async () => {
    visit("/list", "/edit");
    type("draft");
    const entries = window.history.length;

    await step(-1, "/edit");
    const dialog = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    expect(dialog).toHaveTextContent("The note is lost.");
    expect(address()).toBe("/edit");
    expect(screen.getByLabelText("Note")).toHaveValue("draft");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(address()).toBe("/edit");
    expect(screen.getByLabelText("Note")).toHaveValue("draft");
    expect(window.history.length).toBe(entries);
  });

  it("goes where Back led after Leave, and doesn't ask again there", async () => {
    visit("/list", "/edit");
    type("draft");
    await step(-1, "/edit");
    fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Page /list")).toBeInTheDocument();
    expect(address()).toBe("/list");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    // Forward leads to a new, clean editor, without a question.
    await step(1, "/edit");
    expect(await screen.findByLabelText("Note")).toHaveValue("");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("goes as far as the person wanted: several entries back, and forward", async () => {
    visit("/first", "/second", "/edit", "/after", "/last");
    await step(-2, "/edit");
    type("draft");

    await step(-2, "/edit");
    fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Page /first")).toBeInTheDocument();

    await step(2, "/edit");
    type("again");
    await step(2, "/edit");
    expect(screen.getByLabelText("Note")).toHaveValue("again");
    fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Page /last")).toBeInTheDocument();
  });

  it("asks for the latest step when the person presses Back again", async () => {
    visit("/first", "/second", "/edit");
    type("draft");
    await step(-1, "/edit");
    await screen.findByRole("alertdialog");
    window.history.go(-2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(address()).toBe("/edit");
    fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Page /first")).toBeInTheDocument();
  });

  it("doesn't ask on a clean page, nor once the changes are saved", async () => {
    visit("/list", "/edit");
    await step(-1, "/list");
    expect(await screen.findByText("Page /list")).toBeInTheDocument();

    await step(1, "/edit");
    type("draft");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const entries = window.history.length;
    await step(-1, "/list");
    expect(await screen.findByText("Page /list")).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(window.history.length).toBe(entries);
  });

  it("doesn't ask when only the query string or the fragment changes", async () => {
    visit("/list", "/edit", "/edit?tab=two", "/edit?tab=two#part");
    type("draft");
    await step(-1, "/edit?tab=two");
    await step(-1, "/edit");
    expect(screen.getByLabelText("Note")).toHaveValue("draft");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    // The distance is still right after those steps.
    await step(-1, "/edit");
    fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Page /list")).toBeInTheDocument();
  });

  it("still asks on a link, and leaves by it", async () => {
    visit("/edit");
    type("draft");
    fireEvent.click(screen.getByRole("link", { name: "To the list" }));
    expect(address()).toBe("/edit");
    fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Page /list")).toBeInTheDocument();
  });
});
