import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { EditorDrawer } from "./EditorDrawer.tsx";

it("shows the top of what it turns to, as of a block's settings after a long list", () => {
  const drawer = (at: string | null, text: string) => (
    <EditorDrawer id="layout" label="Layout" at={at} onClose={() => {}}>
      <p>{text}</p>
    </EditorDrawer>
  );
  const { rerender } = render(drawer(null, "All panels"));
  const scrolled = screen.getByText("All panels").closest(".overflow-y-auto") as HTMLElement;
  scrolled.scrollTop = 240;
  expect(scrolled.scrollTop).toBe(240);
  // The same thing, changed: the author stays where they are.
  rerender(drawer(null, "All panels, one more"));
  expect(scrolled.scrollTop).toBe(240);
  rerender(drawer("b1", "A chart's settings"));
  expect(scrolled.scrollTop).toBe(0);
});
