import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import {
  Checkbox,
  Collapsible,
  NumberField,
  Radio,
  RadioGroup,
  Select,
  SelectField,
  type SelectOption,
  Switch,
} from "./controls.tsx";
import { chooseOption } from "./testing.ts";

const FEW: SelectOption[] = [
  { value: "", label: "Any" },
  { value: "true", label: "true" },
  { value: "false", label: "false" },
];
const MANY: SelectOption[] = Array.from({ length: 20 }, (_, i) => ({
  value: `col${i}`,
  label: `Column ${i}`,
}));

function Controlled({ options, initial }: { options: SelectOption[]; initial: string }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <Select aria-label="Pick" value={value} onValueChange={setValue} options={options} />
      <output>{value === "" ? "(empty)" : value}</output>
    </>
  );
}

function CheckboxDemo() {
  const [on, setOn] = useState(false);
  return <Checkbox label="Searchable" checked={on} onCheckedChange={setOn} />;
}

function SwitchDemo() {
  const [on, setOn] = useState(false);
  return <Switch label="Proxy" checked={on} onCheckedChange={setOn} />;
}

function RadioDemo() {
  const [value, setValue] = useState("live");
  return (
    <RadioGroup aria-label="Mode" value={value} onValueChange={setValue}>
      <Radio value="live" label="Live" />
      <Radio value="cached" label="Cached" description="Tiles are kept." variant="card" />
    </RadioGroup>
  );
}

function NumberDemo() {
  const [value, setValue] = useState<number | null>(4);
  return (
    <>
      <NumberField aria-label="Zoom" value={value} onValueChange={setValue} min={0} max={24} />
      <output>{String(value)}</output>
    </>
  );
}

describe("Select", () => {
  it("is a plain select for a short list, and an empty value is a choice", async () => {
    render(<Controlled options={FEW} initial="" />);
    const trigger = screen.getByRole("combobox", { name: "Pick" });
    expect(trigger).toHaveTextContent("Any");
    await chooseOption(trigger, "false");
    expect(screen.getByRole("status")).toHaveTextContent("false");
    await chooseOption(trigger, "Any");
    expect(screen.getByRole("status")).toHaveTextContent("(empty)");
  });

  it.each([
    ["short", FEW],
    ["long", MANY],
  ])("keeps the list of a %s one within the window", async (_what, options) => {
    render(<Controlled options={options} initial="" />);
    await userEvent.click(screen.getByRole("combobox", { name: "Pick" }));
    const popup = (await screen.findByRole("listbox")).closest(".shadow-lg");
    expect(popup).toHaveClass("max-w-[var(--available-width)]");
  });

  it("is searchable past 15 options", async () => {
    render(<Controlled options={MANY} initial="col1" />);
    const input = screen.getByRole("combobox", { name: "Pick" });
    expect(input).toHaveValue("Column 1");
    await chooseOption(input, "Column 17");
    expect(screen.getByRole("status")).toHaveTextContent("col17");
  });

  it("finds what is typed over the name already there", async () => {
    render(<Controlled options={MANY} initial="col1" />);
    const input = screen.getByRole("combobox", { name: "Pick" });
    await userEvent.click(input);
    await userEvent.keyboard("Column 17");
    await userEvent.click(await screen.findByRole("option", { name: "Column 17" }));
    expect(screen.getByRole("status")).toHaveTextContent("col17");
  });

  it("keeps the name of its choice at a second Escape", async () => {
    render(<Controlled options={MANY} initial="col1" />);
    const input = screen.getByRole("combobox", { name: "Pick" });
    await userEvent.click(input);
    await userEvent.keyboard("xyz{Escape}");
    expect(input).toHaveValue("Column 1");
    await userEvent.keyboard("{Escape}");
    expect(input).toHaveValue("Column 1");
    expect(screen.getByRole("status")).toHaveTextContent("col1");
  });

  it("puts a caret where a press in the focused box asks for one", async () => {
    render(<Controlled options={MANY} initial="col1" />);
    const input = screen.getByRole<HTMLInputElement>("combobox", { name: "Pick" });
    await userEvent.click(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 8]);
    await userEvent.pointer({ keys: "[MouseLeft]", target: input, offset: 3 });
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3]);
  });

  it("labels a SelectField", () => {
    render(
      <SelectField
        label="Resampling"
        value="a"
        onValueChange={() => {}}
        options={[{ value: "a", label: "A" }]}
      />,
    );
    expect(screen.getByRole("combobox", { name: "Resampling" })).toHaveTextContent("A");
  });
});

describe("Checkbox, Switch, Radio", () => {
  it("toggles a checkbox from its label", async () => {
    render(<CheckboxDemo />);
    const box = screen.getByRole("checkbox", { name: "Searchable" });
    expect(box).not.toBeChecked();
    await userEvent.click(screen.getByText("Searchable"));
    expect(box).toBeChecked();
  });

  it("toggles a switch", async () => {
    render(<SwitchDemo />);
    await userEvent.click(screen.getByRole("switch", { name: "Proxy" }));
    expect(screen.getByRole("switch", { name: "Proxy" })).toBeChecked();
  });

  it("chooses a radio", async () => {
    render(<RadioDemo />);
    await userEvent.click(screen.getByRole("radio", { name: "Cached" }));
    expect(screen.getByRole("radio", { name: "Cached" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Live" })).not.toBeChecked();
  });
});

describe("NumberField, Collapsible", () => {
  it("types and steps a number", async () => {
    render(<NumberDemo />);
    await userEvent.click(screen.getByRole("button", { name: "Increase" }));
    expect(screen.getByRole("status")).toHaveTextContent("5");
    const input = screen.getByRole("textbox", { name: "Zoom" });
    await userEvent.clear(input);
    await userEvent.type(input, "12");
    expect(screen.getByRole("status")).toHaveTextContent("12");
  });

  it("opens a collapsible", async () => {
    render(<Collapsible summary="Need help?">Some help</Collapsible>);
    expect(screen.queryByText("Some help")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Need help?" }));
    expect(screen.getByText("Some help")).toBeInTheDocument();
  });
});
