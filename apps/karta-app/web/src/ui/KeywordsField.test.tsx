import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import {
  addKeywords,
  KeywordsField,
  MAX_KEYWORDS,
  normalizeKeywords,
  sameKeywords,
} from "./KeywordsField.tsx";

function Harness({ initial = [] as string[], disabled = false }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <KeywordsField value={value} onChange={setValue} disabled={disabled} />
      <output data-testid="value">{JSON.stringify(value)}</output>
    </>
  );
}

const value = () => JSON.parse(screen.getByTestId("value").textContent ?? "[]") as string[];
const input = () => screen.getByLabelText("Keywords");

describe("keyword helpers", () => {
  it("normalizes: trimmed, empty dropped, duplicates dropped without case", () => {
    expect(normalizeKeywords([" Parks ", "", "parks", "Trees", "  "])).toEqual(["Parks", "Trees"]);
  });

  it("adds comma-separated keywords within the limits", () => {
    expect(addKeywords(["a"], " b , A, c ")).toEqual({ keywords: ["a", "b", "c"], error: null });
    expect(addKeywords([], "x".repeat(51)).error).toBe("A keyword has at most 50 characters.");
    const full = Array.from({ length: MAX_KEYWORDS }, (_, index) => `k${index}`);
    expect(addKeywords(full, "more")).toEqual({ keywords: full, error: "At most 20 keywords." });
  });

  it("compares lists in order", () => {
    expect(sameKeywords(["a", "b"], ["a", "b"])).toBe(true);
    expect(sameKeywords(["a", "b"], ["b", "a"])).toBe(false);
  });
});

describe("KeywordsField", () => {
  it("adds a chip on Enter and on a comma", async () => {
    render(<Harness />);
    await userEvent.type(input(), "parks{Enter}trees,");
    expect(value()).toEqual(["parks", "trees"]);
    expect(input()).toHaveValue("");
    const chips = within(screen.getByRole("list", { name: "Keywords added" }));
    expect(chips.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "parks",
      "trees",
    ]);
  });

  it("ignores a duplicate in another case", async () => {
    render(<Harness initial={["Parks"]} />);
    await userEvent.type(input(), "parks{Enter}");
    expect(value()).toEqual(["Parks"]);
  });

  it("removes a chip with ×, and the last one with Backspace", async () => {
    render(<Harness initial={["a", "b", "c"]} />);
    await userEvent.click(screen.getByRole("button", { name: "Remove b" }));
    expect(value()).toEqual(["a", "c"]);
    await userEvent.click(input());
    await userEvent.keyboard("{Backspace}");
    expect(value()).toEqual(["a"]);
  });

  it("adds what was typed when the box is left", async () => {
    render(<Harness />);
    await userEvent.type(input(), "rivers");
    await userEvent.tab();
    expect(value()).toEqual(["rivers"]);
  });

  it("adds a pasted list", async () => {
    render(<Harness />);
    await userEvent.click(input());
    await userEvent.paste("a, b, c");
    expect(value()).toEqual(["a", "b"]);
    expect(input()).toHaveValue("c");
  });

  it("refuses a keyword over 50 characters and keeps it to shorten", async () => {
    render(<Harness />);
    const long = "x".repeat(51);
    await userEvent.type(input(), `${long}{Enter}`);
    expect(value()).toEqual([]);
    expect(screen.getByText("A keyword has at most 50 characters.")).toBeInTheDocument();
    expect(input()).toHaveValue(long);
  });

  it("stops at 20 keywords", async () => {
    const full = Array.from({ length: MAX_KEYWORDS }, (_, index) => `k${index}`);
    render(<Harness initial={full} />);
    expect(input()).toBeDisabled();
    expect(input()).toHaveAttribute("placeholder", "20 keywords");
  });

  it("shows the chips without controls when disabled", () => {
    render(<Harness initial={["a"]} disabled />);
    expect(screen.queryByRole("button", { name: "Remove a" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText("a")).toBeInTheDocument();
  });
});
