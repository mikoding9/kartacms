/**
 * An attribute's name on screen (D-158): its label in the text font with the
 * column's name in the tooltip, or the column's name in monospace without one.
 */
import type { Layer } from "../api/types.ts";
import { fieldLabel } from "../fields/layerFields.ts";
import { cx } from "./shared.tsx";

export function FieldName({
  name,
  label,
  className,
}: {
  name: string;
  label: string;
  className?: string;
}) {
  return (
    <span className={cx(label === name && "font-mono", className)} title={name}>
      {label}
    </span>
  );
}

/** "Label (column)", where the name goes into a file or a setting. */
export function FieldOption({ layer, name }: { layer: Pick<Layer, "fields">; name: string }) {
  const label = fieldLabel(layer, name);
  const column = <span className="font-mono text-xs">{name}</span>;
  return label === name ? (
    column
  ) : (
    <>
      {label} <span className="text-neutral-500">({column})</span>
    </>
  );
}
