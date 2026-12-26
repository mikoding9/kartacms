import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RuleBuilder } from "./RuleBuilder.tsx";
import { type GroupDraft, newGroup, readerTimeZone } from "./ruleDraft.ts";

const ATTRS = [
  { name: "region", type: "text" },
  { name: "seen", type: "timestamp with time zone" },
  { name: "logged", type: "timestamp without time zone" },
];

const show = (value: GroupDraft) =>
  render(
    <RuleBuilder
      slug="parks"
      attributes={ATTRS}
      optionOf={(a) => a.name}
      value={value}
      errors={new Map()}
      onChange={() => undefined}
    />,
  );

describe("RuleBuilder", () => {
  it("says which time zone a time is in, by the column's type", () => {
    show(
      newGroup([
        { kind: "condition", id: "a", attr: "seen", op: "ge", value: "2026-05-01T12:00:00" },
        { kind: "condition", id: "b", attr: "logged", op: "lt", value: "2026-05-01T12:00:00" },
        { kind: "condition", id: "c", attr: "region", op: "eq", value: "West" },
        { kind: "condition", id: "d", attr: "seen", op: "is_null", value: "" },
      ]),
    );
    const [seen, logged, region] = screen.getAllByLabelText("Value");
    expect(screen.getAllByLabelText("Value")).toHaveLength(3);
    expect(seen).toHaveAccessibleDescription(
      `In your time zone (${readerTimeZone()}). The rule keeps that moment, wherever it is read.`,
    );
    expect(logged).toHaveAccessibleDescription(
      "This column has no time zone: the time is compared as it is written in the data.",
    );
    expect(region).not.toHaveAccessibleDescription();
    // Nothing to say about a condition without a value.
    expect(screen.getAllByText(/time zone/)).toHaveLength(2);
  });
});
