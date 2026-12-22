/**
 * What on a layer no longer fits its table's columns, when Refresh captures
 * them again (D-132). The same checks as a vector re-ingest (D-117, in the
 * worker's vector_ingest.py), so both refuse and warn about the same things.
 */
import { type RuleAttribute, validateRowRule } from "@karta/job-types/row-rule";

export interface ColumnAttribute {
  name: string;
  type: string;
}

export interface RuleRow {
  id: string;
  roleId: string;
  roleName: string;
  action: string;
  rowFilter: unknown;
}

export interface Misfit {
  /** Permissions whose row rule no longer validates. */
  permissions: { id: string; roleId: string; roleName: string; action: string }[];
  /** Columns the layer still uses that the table lacks, sorted. */
  missing: string[];
  /** The feature-id column, when it is gone. */
  featureIdColumn: string | null;
  /** The time attribute, when it is gone. */
  timeAttribute: string | null;
}

export function hasMisfit(m: Misfit): boolean {
  return m.permissions.length > 0 || m.featureIdColumn !== null || m.timeAttribute !== null;
}

/** The settings a misfit resets, as named in the job result of a re-ingest. */
export function misfitReset(m: Misfit): string[] {
  return [
    ...(m.featureIdColumn ? ["feature_id_column"] : []),
    ...(m.timeAttribute ? ["time_attribute"] : []),
  ];
}

/** Every `attr` a rule names. */
export function ruleAttributes(rule: unknown): Set<string> {
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
    } else if (typeof node === "object" && node !== null) {
      for (const [key, value] of Object.entries(node)) {
        if (key === "attr" && typeof value === "string") found.add(value);
        else walk(value);
      }
    }
  };
  walk(rule);
  return found;
}

export function checkFit(
  layer: { featureIdColumn: string | null; timeAttribute: string | null },
  rules: readonly RuleRow[],
  attributes: readonly RuleAttribute[],
): Misfit {
  const names = new Set(attributes.map((a) => a.name));
  const missing = new Set<string>();
  const misfit: Misfit = {
    permissions: [],
    missing: [],
    featureIdColumn: null,
    timeAttribute: null,
  };
  for (const rule of rules) {
    if (rule.rowFilter === null || rule.rowFilter === undefined) continue;
    if (validateRowRule(rule.rowFilter, attributes).ok) continue;
    misfit.permissions.push({
      id: rule.id,
      roleId: rule.roleId,
      roleName: rule.roleName,
      action: rule.action,
    });
    for (const name of ruleAttributes(rule.rowFilter)) if (!names.has(name)) missing.add(name);
  }
  // karta_fid is the upload's own key, never an attribute (D-089).
  const fid = layer.featureIdColumn;
  if (fid && fid !== "karta_fid" && !names.has(fid)) {
    misfit.featureIdColumn = fid;
    missing.add(fid);
  }
  const time = layer.timeAttribute;
  if (time && !names.has(time)) {
    misfit.timeAttribute = time;
    missing.add(time);
  }
  misfit.missing = [...missing].sort();
  return misfit;
}

/** One message for a refused refresh: what is missing and what it affects. */
export function misfitMessage(m: Misfit): string {
  const parts: string[] = [];
  if (m.missing.length > 0) {
    const listed = m.missing.map((n) => `"${n}"`).join(", ");
    parts.push(
      `The table no longer has the ${m.missing.length === 1 ? "column" : "columns"} ${listed}, which this layer uses.`,
    );
  }
  const count = m.permissions.length;
  if (count > 0)
    parts.push(count === 1 ? "1 row rule no longer fits." : `${count} row rules no longer fit.`);
  if (m.featureIdColumn) parts.push(`The feature-id column "${m.featureIdColumn}" is gone.`);
  if (m.timeAttribute) parts.push(`The time attribute "${m.timeAttribute}" is gone.`);
  parts.push("To go ahead, refresh again and allow removing what no longer fits.");
  return parts.join(" ");
}

const EDITOR_KEY = "karta:editor";
// Keys in the visual editor's model (web/src/styles/model.ts) whose string
// value names an attribute: categorized, graduated and label settings.
const EDITOR_ATTRIBUTE_KEYS = new Set(["attribute"]);
// Expressions that read a feature property: ["get", name] and ["has", name].
const PROPERTY_EXPRESSIONS = new Set(["get", "has"]);

/** Attributes a style reads: `["get", name]`/`["has", name]` anywhere, and the editor's settings. */
export function styleColumns(spec: unknown): Set<string> {
  const found = new Set<string>();
  const expressions = (node: unknown): void => {
    if (Array.isArray(node)) {
      if (
        node.length === 2 &&
        typeof node[0] === "string" &&
        PROPERTY_EXPRESSIONS.has(node[0]) &&
        typeof node[1] === "string"
      ) {
        found.add(node[1]);
      }
      for (const item of node) expressions(item);
    } else if (typeof node === "object" && node !== null) {
      for (const value of Object.values(node)) expressions(value);
    }
  };
  const editor = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) editor(item);
    } else if (typeof node === "object" && node !== null) {
      for (const [key, value] of Object.entries(node)) {
        if (EDITOR_ATTRIBUTE_KEYS.has(key) && typeof value === "string" && value) found.add(value);
        else editor(value);
      }
    }
  };
  expressions(spec);
  if (typeof spec === "object" && spec !== null && !Array.isArray(spec)) {
    const metadata = (spec as Record<string, unknown>).metadata;
    if (typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)) {
      editor((metadata as Record<string, unknown>)[EDITOR_KEY]);
    }
  }
  return found;
}

export interface StyleWarning {
  styleId: string;
  styleName: string;
  columns: string[];
}

/** Styles that read columns the table lacks. Warned about, never refused (D-117). */
export function styleWarnings(
  styles: readonly { id: string; name: string; spec: unknown }[],
  attributes: readonly ColumnAttribute[],
): StyleWarning[] {
  const names = new Set(attributes.map((a) => a.name));
  return styles.flatMap((style) => {
    const gone = [...styleColumns(style.spec)].filter((n) => !names.has(n)).sort();
    return gone.length > 0 ? [{ styleId: style.id, styleName: style.name, columns: gone }] : [];
  });
}

/** Column names added and removed, each in its table's order. */
export function columnChanges(
  before: readonly ColumnAttribute[],
  after: readonly ColumnAttribute[],
): { added: string[]; removed: string[]; retyped: string[] } {
  const old = new Map(before.map((a) => [a.name, a.type]));
  const now = new Map(after.map((a) => [a.name, a.type]));
  return {
    added: after.filter((a) => !old.has(a.name)).map((a) => a.name),
    removed: before.filter((a) => !now.has(a.name)).map((a) => a.name),
    retyped: after.filter((a) => old.has(a.name) && old.get(a.name) !== a.type).map((a) => a.name),
  };
}
