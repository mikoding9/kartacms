import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { RuleBuilder } from "../permissions/RuleBuilder.tsx";
import { newRule } from "../permissions/ruleDraft.ts";
import { defaultModel, type EditorModel } from "../styles/model.ts";
import { VisualEditor } from "../styles/VisualEditor.tsx";
import { makeLayer } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import {
  displayAttributes,
  distinctLabel,
  fieldOption,
  fieldOptionWithType,
  showValue,
} from "./fieldText.ts";

const layer = makeLayer({
  attributes: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
    { name: "area_ha", type: "numeric" },
  ],
  fields: [{ name: "area_ha", label: "Area" }],
});

describe("naming an attribute", () => {
  it("gives the label and the column, and the type only without a label", () => {
    expect(fieldOption(layer, "area_ha")).toBe("Area (area_ha)");
    expect(fieldOption(layer, "name")).toBe("name");
    expect(fieldOptionWithType(layer, { name: "area_ha", type: "numeric" })).toBe("Area (area_ha)");
    expect(fieldOptionWithType(layer, { name: "name", type: "text" })).toBe("name (text)");
  });

  it("adds the column to a label only when another attribute shows the same", () => {
    const twins = makeLayer({
      attributes: [...layer.attributes, { name: "area_m2", type: "numeric" }],
      fields: [
        { name: "area_ha", label: "Area" },
        { name: "area_m2", label: "Area" },
        { name: "gone", label: "Key" },
        { name: "id", label: "Key" },
      ],
    });
    expect(distinctLabel(twins, "area_ha")).toBe("Area (area_ha)");
    expect(distinctLabel(twins, "area_m2")).toBe("Area (area_m2)");
    expect(distinctLabel(twins, "id")).toBe("Key");
    expect(distinctLabel(twins, "name")).toBe("name");
  });

  it("orders for display with the feature id first", () => {
    const names = (id: string | null) => displayAttributes(layer, id).map(({ name }) => name);
    expect(names("id")).toEqual(["id", "area_ha", "name"]);
    expect(names(null)).toEqual(["area_ha", "id", "name"]);
  });
});

describe("showValue", () => {
  it("shows a value as before without a format, even with a label", () => {
    const field = { name: "a", kind: "number", label: "Area" } as const;
    expect(showValue(0.992156862745098, field)).toMatchObject({
      text: "0.992157",
      stored: "0.992156862745098",
    });
    expect(showValue(null, { ...field, format: { decimals: 1 } })).toMatchObject({
      text: "null",
      isNull: true,
    });
  });

  it("rounds a formatted number as any cell while its decimals are unset", () => {
    const field = { name: "a", kind: "number", format: { suffix: " ha" } } as const;
    const shown = showValue(0.992156862745098, field);
    expect(shown.text).toMatch(/^0[.,]992157 ha$/);
    expect(shown.stored).toBe("0.992156862745098");
    expect(shown.whole).toMatch(/^0[.,]992156862745098 ha$/);
    expect(showValue(12, field)).toMatchObject({ text: "12 ha", stored: undefined });
  });

  it("cuts a long link in a cell and keeps it whole for the panel", () => {
    const address = `https://example.org/${"a".repeat(100)}`;
    const shown = showValue(address, { name: "a", kind: "text", display: "link" });
    expect(shown.text).toHaveLength(80);
    expect(shown).toMatchObject({ whole: address, stored: address, href: address });
    expect(showValue("javascript:alert(1)", { name: "a", kind: "text", display: "link" })).toEqual(
      expect.objectContaining({ text: "javascript:alert(1)", href: undefined }),
    );
  });
});

describe("showValue with an address or Markdown (D-188, D-189)", () => {
  const template = "https://example.org/{value}.jpg";

  it("links the stored value, also under a label or a rounded text", () => {
    const image = { name: "a", kind: "number", display: "image", template } as const;
    expect(showValue(12, image)).toMatchObject({
      text: "12",
      href: "https://example.org/12.jpg",
      image: "https://example.org/12.jpg",
    });
    const rules = { choices: [{ value: "x", label: "Oak" }] };
    const labelled = { name: "a", kind: "text", display: "link", rules } as const;
    expect(showValue("x", { ...labelled, template })).toMatchObject({
      text: "Oak",
      stored: "x",
      href: "https://example.org/x.jpg",
    });
    expect(showValue("x", labelled).href).toBeUndefined();
  });

  it("gives a cell one plain line, and the panel the whole text", () => {
    const field = { name: "a", kind: "text", display: "markdown" } as const;
    expect(showValue("# The *oak*\n\nMore", field)).toEqual({
      text: "The oak",
      whole: "# The *oak*\n\nMore",
      stored: undefined,
      isNull: false,
      markdown: true,
    });
    const long = showValue(`**${"a".repeat(100)}**`, field);
    expect(long.text).toHaveLength(80);
    expect(long.stored).toBe("a".repeat(100));
    expect(showValue(null, field)).toMatchObject({ text: "null", isNull: true });
  });
});

describe("attribute pickers", () => {
  it("the rule builder offers labels and stores the column", async () => {
    const onChange = vi.fn();
    render(
      <RuleBuilder
        slug={layer.slug}
        attributes={layer.attributes}
        optionOf={(attribute) => fieldOption(layer, attribute.name)}
        value={newRule(layer.attributes)}
        onChange={onChange}
        errors={new Map()}
      />,
    );
    await chooseOption(screen.getByRole("combobox", { name: "Attribute" }), "Area (area_ha)");
    expect(onChange.mock.lastCall?.[0]).toMatchObject({ items: [{ attr: "area_ha" }] });
  });

  it("the style editor offers labels and stores the column", async () => {
    let model = defaultModel("polygon");
    const editor = () => (
      <VisualEditor
        layer={layer}
        family="polygon"
        model={model}
        fonts={["Noto Sans Regular"]}
        disabled={false}
        onChange={(update: (current: EditorModel) => EditorModel) => {
          model = update(model);
        }}
      />
    );
    const { rerender } = render(editor());
    await userEvent.click(screen.getByRole("checkbox", { name: "Show labels" }));
    rerender(editor());
    await chooseOption(screen.getByRole("combobox", { name: "Label attribute" }), "Area (area_ha)");
    expect(model.drawings[0]?.label?.attribute).toBe("area_ha");
  });
});
