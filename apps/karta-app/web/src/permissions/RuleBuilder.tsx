/**
 * The row-rule builder (D-084): groups (all or any, optionally negated) of
 * conditions on the layer's attributes and of areas. The operators an attribute
 * offers come from `operatorsFor`, and the value input follows its kind. The
 * model is in ruleDraft.ts; this file only draws it.
 */
import type { RuleAttribute } from "@karta/job-types/row-rule";
import { attributeKind, operatorsFor } from "@karta/job-types/row-rule";
import { lazy, type ReactNode, Suspense, useMemo } from "react";
import { LuMapPinned, LuPlus, LuSquarePlus, LuTrash2 } from "react-icons/lu";
import { cx } from "../layers/shared.tsx";
import { Button, Spinner } from "../ui/index.tsx";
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
  removeNode,
  takesList,
  takesNoValue,
  unwrapGeoJson,
  updateNode,
  withAttribute,
} from "./ruleDraft.ts";

// MapLibre is most of the bundle: load it only where an area is shown.
const AreaMap = lazy(() => import("./AreaMap.tsx").then((module) => ({ default: module.AreaMap })));

const CONTROL =
  "rounded-md border border-neutral-300 bg-surface px-2 py-1 text-sm text-neutral-900 " +
  "focus:border-primary-600 focus:outline-2 focus:outline-primary-600/30 disabled:bg-neutral-50";

export interface RuleBuilderProps {
  /** The layer's slug, for the area map. */
  slug: string;
  attributes: readonly RuleAttribute[];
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
    <fieldset
      aria-label={label}
      className={cx(
        "space-y-3 rounded-md border p-3",
        depth === 0 ? "border-neutral-200" : "border-dashed border-neutral-300 bg-neutral-50/60",
      )}
    >
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-2">
          <span className="text-neutral-700">Rows match</span>
          <select
            className={CONTROL}
            value={group.mode}
            disabled={disabled}
            aria-label="Rows match"
            onChange={(event) =>
              edit(group.id, (node) =>
                node.kind === "group"
                  ? { ...node, mode: event.target.value as "all" | "any" }
                  : node,
              )
            }
          >
            <option value="all">all of these</option>
            <option value="any">any of these</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-neutral-700">
          <input
            type="checkbox"
            className="accent-primary-600"
            checked={group.not}
            disabled={disabled}
            onChange={(event) =>
              edit(group.id, (node) =>
                node.kind === "group" ? { ...node, not: event.target.checked } : node,
              )
            }
          />
          Not (rows that do not match)
        </label>
        {depth > 0 && (
          <Button
            variant="ghost"
            className="ml-auto"
            aria-label="Remove group"
            disabled={disabled}
            onClick={() => onChange(removeNode(value, group.id))}
          >
            <LuTrash2 className="size-4" aria-hidden />
          </Button>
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
                disabled={disabled}
                onChange={(next) => edit(item.id, () => next)}
                onRemove={() => onChange(removeNode(value, item.id))}
              />
            ) : (
              <ConditionEditor
                node={item}
                attributes={attributes}
                errors={props.errors}
                disabled={disabled}
                onChange={(next) => edit(item.id, () => next)}
                onRemove={() => onChange(removeNode(value, item.id))}
              />
            )}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button disabled={disabled} onClick={() => add(newCondition(attributes))}>
          <LuPlus className="size-4" aria-hidden />
          Add condition
        </Button>
        <Button disabled={disabled} onClick={() => add(newArea())}>
          <LuMapPinned className="size-4" aria-hidden />
          Add area
        </Button>
        {depth < 3 && (
          <Button disabled={disabled} onClick={() => add(newGroup([newCondition(attributes)]))}>
            <LuSquarePlus className="size-4" aria-hidden />
            Add group
          </Button>
        )}
      </div>
    </fieldset>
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
      <Button variant="ghost" aria-label={label} disabled={disabled} onClick={onRemove}>
        <LuTrash2 className="size-4" aria-hidden />
      </Button>
    </div>
  );
}

function ConditionEditor({
  node,
  attributes,
  errors,
  disabled,
  onChange,
  onRemove,
}: {
  node: ConditionDraft;
  attributes: readonly RuleAttribute[];
  errors: Map<string, string[]>;
  disabled: boolean | undefined;
  onChange: (node: ConditionDraft) => void;
  onRemove: () => void;
}) {
  const kind = kindOf(attributes, node.attr);
  const ops = operatorsFor(kind);
  const known = attributes.some((a) => a.name === node.attr);
  return (
    <Row onRemove={onRemove} disabled={disabled} label="Remove condition">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Attribute"
          className={CONTROL}
          value={node.attr}
          disabled={disabled}
          onChange={(event) => onChange(withAttribute(node, event.target.value, attributes))}
        >
          {!known && <option value={node.attr}>{node.attr || "Choose an attribute"}</option>}
          {attributes.map((attribute) => (
            <option key={attribute.name} value={attribute.name}>
              {attribute.name}
              {attributeKind(attribute.type) === "other" ? ` (${attribute.type})` : ""}
            </option>
          ))}
        </select>
        <select
          aria-label="Operator"
          className={CONTROL}
          value={node.op}
          disabled={disabled}
          onChange={(event) =>
            onChange({ ...node, op: event.target.value as ConditionDraft["op"] })
          }
        >
          {!ops.includes(node.op) && <option value={node.op}>{OP_LABEL[node.op]}</option>}
          {ops.map((op) => (
            <option key={op} value={op}>
              {OP_LABEL[op]}
            </option>
          ))}
        </select>
        <ValueInput node={node} kind={kind} disabled={disabled} onChange={onChange} />
      </div>
      <NodeErrors id={node.id} errors={errors} />
    </Row>
  );
}

function ValueInput({
  node,
  kind,
  disabled,
  onChange,
}: {
  node: ConditionDraft;
  kind: ReturnType<typeof kindOf>;
  disabled: boolean | undefined;
  onChange: (node: ConditionDraft) => void;
}) {
  if (takesNoValue(node.op)) return null;
  const set = (value: string) => onChange({ ...node, value });
  const common = {
    "aria-label": "Value",
    className: cx(CONTROL, "min-w-40 flex-1"),
    value: node.value,
    disabled,
  };
  if (takesList(node.op)) {
    return (
      <input
        {...common}
        type="text"
        placeholder="Values, separated by commas"
        onChange={(event) => set(event.target.value)}
      />
    );
  }
  switch (kind) {
    case "boolean":
      return (
        <select {...common} onChange={(event) => set(event.target.value)}>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    case "number":
      return (
        <input
          {...common}
          type="text"
          inputMode="decimal"
          onChange={(event) => set(event.target.value)}
        />
      );
    case "date":
      return <input {...common} type="date" onChange={(event) => set(event.target.value)} />;
    case "timestamp":
    case "timestamptz":
      return (
        <input
          {...common}
          type="datetime-local"
          step={1}
          onChange={(event) => set(event.target.value)}
        />
      );
    default:
      return <input {...common} type="text" onChange={(event) => set(event.target.value)} />;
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
    <Row onRemove={onRemove} disabled={disabled} label="Remove area">
      <div className="space-y-2">
        <label className="block text-sm text-neutral-700">
          The geometry intersects this area
          <textarea
            className={cx(CONTROL, "mt-1 block w-full font-mono text-xs")}
            rows={4}
            spellCheck={false}
            value={node.text}
            disabled={disabled}
            placeholder='{"type": "Polygon", "coordinates": [[[lon, lat], …]]}'
            onChange={(event) => onChange({ ...node, text: event.target.value })}
          />
        </label>
        <p className="text-xs text-neutral-500">
          Paste GeoJSON in WGS84 longitude and latitude: a Polygon or MultiPolygon, or a feature
          holding one.
        </p>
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
