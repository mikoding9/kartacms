/**
 * The row-rule builder (D-084): groups (all or any, optionally negated) of
 * conditions on the layer's attributes and of areas. The operators an attribute
 * offers come from `operatorsFor`, and the value input follows its kind. The
 * model is in ruleDraft.ts; this file only draws it.
 */
import type { RuleAttribute } from "@karta/job-types/row-rule";
import { operatorsFor } from "@karta/job-types/row-rule";
import { lazy, type ReactNode, Suspense, useId, useMemo } from "react";
import { LuMapPinned, LuPlus, LuSquarePlus, LuTrash2 } from "react-icons/lu";
import { cx } from "../layers/shared.tsx";
import {
  Button,
  Checkbox,
  CONTROL,
  Field,
  Fieldset,
  Input,
  Select,
  Spinner,
  Tooltip,
} from "../ui/index.tsx";
import {
  type AreaDraft,
  type ConditionDraft,
  type GroupDraft,
  kindOf,
  type NodeDraft,
  newArea,
  newCondition,
  newGroup,
  OP_LABEL,
  readerTimeZone,
  removeNode,
  takesList,
  takesNoValue,
  unwrapGeoJson,
  updateNode,
  withAttribute,
} from "./ruleDraft.ts";

// MapLibre is most of the bundle: load it only where an area is shown.
const AreaMap = lazy(() => import("./AreaMap.tsx").then((module) => ({ default: module.AreaMap })));

export interface RuleBuilderProps {
  /** The layer's slug, for the area map. */
  slug: string;
  attributes: readonly RuleAttribute[];
  /** How the attribute list names one, e.g. "Area (area_ha)". */
  optionOf: (attribute: RuleAttribute) => string;
  value: GroupDraft;
  onChange: (value: GroupDraft) => void;
  /** Error sentences by node id. */
  errors: Map<string, string[]>;
  disabled?: boolean;
}

export function RuleBuilder(props: RuleBuilderProps) {
  return <GroupEditor {...props} group={props.value} depth={0} />;
}

function NodeErrors({ id, errors }: { id: string; errors: Map<string, string[]> }) {
  const list = errors.get(id);
  if (!list?.length) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-xs text-red-600">
      {list.map((message) => (
        <li key={message}>{message}</li>
      ))}
    </ul>
  );
}

function GroupEditor({
  group,
  depth,
  ...props
}: RuleBuilderProps & { group: GroupDraft; depth: number }) {
  const { value, onChange, attributes, disabled } = props;
  const edit = (id: string, update: (node: NodeDraft) => NodeDraft) =>
    onChange(updateNode(value, id, update));
  const add = (node: NodeDraft) =>
    edit(group.id, (current) =>
      current.kind === "group" ? { ...current, items: [...current.items, node] } : current,
    );
  const label = depth === 0 ? "Rule" : "Group";

  return (
    <Fieldset
      aria-label={label}
      className={cx(
        "space-y-3 rounded-md border p-3",
        depth === 0 ? "border-neutral-200" : "border-dashed border-neutral-300 bg-neutral-50/60",
      )}
    >
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <div className="flex items-center gap-2">
          <span className="text-neutral-700" aria-hidden>
            Rows match
          </span>
          <Select
            aria-label="Rows match"
            className="w-40"
            value={group.mode}
            disabled={disabled === true}
            options={[
              { value: "all", label: "all of these" },
              { value: "any", label: "any of these" },
            ]}
            onValueChange={(mode) =>
              edit(group.id, (node) => (node.kind === "group" ? { ...node, mode } : node))
            }
          />
        </div>
        <Checkbox
          label="Not (rows that do not match)"
          checked={group.not}
          disabled={disabled === true}
          onCheckedChange={(not) =>
            edit(group.id, (node) => (node.kind === "group" ? { ...node, not } : node))
          }
        />
        {depth > 0 && (
          <Tooltip label="Remove group">
            <Button
              variant="ghost"
              className="ml-auto"
              aria-label="Remove group"
              disabled={disabled === true}
              onClick={() => onChange(removeNode(value, group.id))}
            >
              <LuTrash2 className="size-4" aria-hidden />
            </Button>
          </Tooltip>
        )}
      </div>
      <NodeErrors id={group.id} errors={props.errors} />
      <ul className="space-y-2">
        {group.items.map((item) => (
          <li key={item.id}>
            {item.kind === "group" ? (
              <GroupEditor {...props} group={item} depth={depth + 1} />
            ) : item.kind === "area" ? (
              <AreaEditor
                node={item}
                slug={props.slug}
                errors={props.errors}
                disabled={disabled === true}
                onChange={(next) => edit(item.id, () => next)}
                onRemove={() => onChange(removeNode(value, item.id))}
              />
            ) : (
              <ConditionEditor
                node={item}
                attributes={attributes}
                optionOf={props.optionOf}
                errors={props.errors}
                disabled={disabled === true}
                onChange={(next) => edit(item.id, () => next)}
                onRemove={() => onChange(removeNode(value, item.id))}
              />
            )}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button disabled={disabled === true} onClick={() => add(newCondition(attributes))}>
          <LuPlus className="size-4" aria-hidden />
          Add condition
        </Button>
        <Button disabled={disabled === true} onClick={() => add(newArea())}>
          <LuMapPinned className="size-4" aria-hidden />
          Add area
        </Button>
        {depth < 3 && (
          <Button
            disabled={disabled === true}
            onClick={() => add(newGroup([newCondition(attributes)]))}
          >
            <LuSquarePlus className="size-4" aria-hidden />
            Add group
          </Button>
        )}
      </div>
    </Fieldset>
  );
}

function Row({
  children,
  onRemove,
  disabled,
  label,
}: {
  children: ReactNode;
  onRemove: () => void;
  disabled: boolean | undefined;
  label: string;
}) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-neutral-200 bg-surface p-2">
      <div className="min-w-0 flex-1">{children}</div>
      <Tooltip label={label}>
        <Button variant="ghost" aria-label={label} disabled={disabled === true} onClick={onRemove}>
          <LuTrash2 className="size-4" aria-hidden />
        </Button>
      </Tooltip>
    </div>
  );
}

function ConditionEditor({
  node,
  attributes,
  optionOf,
  errors,
  disabled,
  onChange,
  onRemove,
}: {
  node: ConditionDraft;
  attributes: readonly RuleAttribute[];
  optionOf: (attribute: RuleAttribute) => string;
  errors: Map<string, string[]>;
  disabled: boolean | undefined;
  onChange: (node: ConditionDraft) => void;
  onRemove: () => void;
}) {
  const kind = kindOf(attributes, node.attr);
  const ops = operatorsFor(kind);
  const known = attributes.some((a) => a.name === node.attr);
  const helpId = useId();
  // What the server compares with: an instant for a time with a zone, which the
  // builder stores from the reader's own time; else the column's own clock.
  const help = takesNoValue(node.op)
    ? null
    : kind === "timestamptz"
      ? `In your time zone (${readerTimeZone()}). The rule keeps that moment, wherever it is read.`
      : kind === "timestamp"
        ? "This column has no time zone: the time is compared as it is written in the data."
        : null;
  return (
    <Row onRemove={onRemove} disabled={disabled === true} label="Remove condition">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="Attribute"
          className="w-48"
          value={node.attr}
          disabled={disabled === true}
          placeholder={node.attr || "Choose an attribute"}
          options={[
            ...(!known && node.attr ? [{ value: node.attr, label: node.attr }] : []),
            ...attributes.map((attribute) => ({
              value: attribute.name,
              label: optionOf(attribute),
            })),
          ]}
          onValueChange={(attr) => onChange(withAttribute(node, attr, attributes))}
        />
        <Select<ConditionDraft["op"]>
          aria-label="Operator"
          className="w-44"
          value={node.op}
          disabled={disabled === true}
          options={(ops.includes(node.op) ? ops : [node.op, ...ops]).map((op) => ({
            value: op,
            label: OP_LABEL[op],
          }))}
          onValueChange={(op) => onChange({ ...node, op })}
        />
        <ValueInput
          node={node}
          kind={kind}
          disabled={disabled === true}
          describedBy={help ? helpId : undefined}
          onChange={onChange}
        />
      </div>
      {help && (
        <p id={helpId} className="mt-1 text-xs text-neutral-500">
          {help}
        </p>
      )}
      <NodeErrors id={node.id} errors={errors} />
    </Row>
  );
}

function ValueInput({
  node,
  kind,
  disabled,
  describedBy,
  onChange,
}: {
  node: ConditionDraft;
  kind: ReturnType<typeof kindOf>;
  disabled: boolean | undefined;
  /** The line that says which time zone a time is in. */
  describedBy: string | undefined;
  onChange: (node: ConditionDraft) => void;
}) {
  if (takesNoValue(node.op)) return null;
  const set = (value: string) => onChange({ ...node, value });
  const common = {
    "aria-label": "Value",
    "aria-describedby": describedBy,
    className: "min-w-40 flex-1 w-auto",
    value: node.value,
    disabled: disabled === true,
    onValueChange: set,
  };
  if (takesList(node.op)) {
    return <Input {...common} type="text" placeholder="Values, separated by commas" />;
  }
  switch (kind) {
    case "boolean":
      return (
        <Select
          aria-label="Value"
          className="w-28"
          value={node.value}
          disabled={disabled === true}
          options={[
            { value: "true", label: "true" },
            { value: "false", label: "false" },
          ]}
          onValueChange={set}
        />
      );
    case "number":
      // Text, not a NumberField: a rule value is kept as typed (big integers, decimals).
      return <Input {...common} type="text" inputMode="decimal" />;
    case "date":
      return <Input {...common} type="date" />;
    case "timestamp":
    case "timestamptz":
      return <Input {...common} type="datetime-local" step={1} />;
    default:
      return <Input {...common} type="text" />;
  }
}

function AreaEditor({
  node,
  slug,
  errors,
  disabled,
  onChange,
  onRemove,
}: {
  node: AreaDraft;
  slug: string;
  errors: Map<string, string[]>;
  disabled: boolean | undefined;
  onChange: (node: AreaDraft) => void;
  onRemove: () => void;
}) {
  const parsed = useMemo(() => unwrapGeoJson(node.text), [node.text]);
  const geometry =
    "geometry" in parsed
      ? (parsed.geometry as { type: "Polygon" | "MultiPolygon"; coordinates: unknown })
      : null;
  return (
    <Row onRemove={onRemove} disabled={disabled === true} label="Remove area">
      <div className="space-y-2">
        <Field.Root disabled={disabled === true}>
          <Field.Label className="block text-sm text-neutral-700">
            The geometry intersects this area
          </Field.Label>
          <Field.Control
            render={
              <textarea
                rows={4}
                spellCheck={false}
                value={node.text}
                placeholder='{"type": "Polygon", "coordinates": [[[lon, lat], …]]}'
                onChange={(event) => onChange({ ...node, text: event.target.value })}
              />
            }
            className={cx(CONTROL, "mt-1 block font-mono text-xs")}
          />
          <Field.Description className="mt-1 text-xs text-neutral-500">
            Paste GeoJSON in WGS84 longitude and latitude: a Polygon or MultiPolygon, or a feature
            holding one.
          </Field.Description>
        </Field.Root>
        <NodeErrors id={node.id} errors={errors} />
        {geometry && (
          <Suspense
            fallback={
              <div className="flex h-48 items-center justify-center">
                <Spinner label="Loading map" />
              </div>
            }
          >
            <AreaMap slug={slug} geometry={geometry} />
          </Suspense>
        )}
      </div>
    </Row>
  );
}
