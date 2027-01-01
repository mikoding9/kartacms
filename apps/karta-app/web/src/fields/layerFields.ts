/** A layer's field settings (D-158) beside its attributes, for the admin's screens. */
import { fittingDisplay } from "@karta/job-types/field-display";
import { fittingRules } from "@karta/job-types/form-rules";
import { attributeKind } from "@karta/job-types/row-rule";
import type { FieldFormat, Layer, LayerField } from "../api/types.ts";
import { type FieldKind, type FieldView, orderFields } from "./format.ts";

/**
 * One view per attribute except the geometry, in display order. Settings of an
 * attribute that is gone are left out, and so are a format, a display and rules that do
 * not suit the attribute's type now, as in the server's `fieldViews`.
 */
export function fieldViews(
  layer: Pick<Layer, "attributes" | "geometryColumn"> & Partial<Pick<Layer, "fields">>,
): FieldView[] {
  const settings = new Map(layer.fields?.map((field) => [field.name, field]));
  const views = new Map<string, FieldView>();
  for (const { name, type } of layer.attributes) {
    if (name === layer.geometryColumn) continue;
    views.set(name, fieldView(name, type, settings.get(name)));
  }
  // Settings order, then table order.
  const configured = [...settings.keys()].flatMap((name) => views.get(name) ?? []);
  return orderFields([...views.keys()], configured).flatMap((name) => views.get(name) ?? []);
}

function fieldView(name: string, type: string, settings: LayerField | undefined): FieldView {
  const { format, display, template, rules, ...rest } = settings ?? {};
  const kind: FieldKind = attributeKind(type);
  const fitting = fittingRules(type, rules);
  const isDate = kind === "date" || kind === "timestamp" || kind === "timestamptz";
  const fits = Object.entries(format ?? {}).filter(([key]) =>
    key === "date" ? isDate : kind === "number",
  );
  return {
    ...rest,
    name,
    kind,
    ...(fits.length > 0 && { format: Object.fromEntries(fits) as FieldFormat }),
    ...fittingDisplay(type, { display, template }),
    ...(fitting && { rules: fitting }),
  };
}

/** The attribute's label, or its name. */
export function fieldLabel(layer: Pick<Layer, "fields">, name: string): string {
  return layer.fields.find((field) => field.name === name)?.label || name;
}
