/** A value of an edit as text (D-128): what is stored, not how the field shows it. */
export function EditValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) {
    return <span className="text-neutral-500 italic">empty</span>;
  }
  return <span>{typeof value === "string" ? value : JSON.stringify(value)}</span>;
}
