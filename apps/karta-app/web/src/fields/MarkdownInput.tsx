/** Writing Markdown (D-189, D-201): a text box and its preview, no rich editor. */
import { type ReactNode, useId, useState } from "react";
import { Input, Toggle, ToggleGroup } from "../ui/index.tsx";
import { MarkdownText } from "./MarkdownText.tsx";
import type { MarkdownOptions } from "./markdown.ts";

/**
 * A description or a longer text, with its label, help and error. Whoever can't
 * change it sees it drawn.
 */
export function MarkdownField({
  label,
  description,
  error,
  disabled = false,
  linksHere = false,
  value,
  onChange,
}: {
  label: string;
  description?: ReactNode;
  error?: string | undefined;
  disabled?: boolean;
  /** For a text of a map (`MarkdownOptions`). */
  linksHere?: boolean;
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  if (disabled) {
    return (
      <section aria-label={label} className="flex flex-col gap-1">
        <p className="text-sm font-medium text-neutral-800">{label}</p>
        {value.trim() ? (
          <MarkdownText
            text={value}
            breaks
            linksHere={linksHere}
            className="text-sm text-neutral-700"
          />
        ) : (
          <p className="text-sm text-neutral-500">None.</p>
        )}
      </section>
    );
  }
  const help = [description && `${id}-help`, error && `${id}-error`].filter(Boolean).join(" ");
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <MarkdownInput
        id={id}
        label={label}
        breaks
        linksHere={linksHere}
        value={value}
        aria-invalid={error ? true : undefined}
        aria-describedby={help || undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {description && (
        <p id={`${id}-help`} className="text-xs text-neutral-500">
          {description}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}

/** A text box for Markdown with Write and Preview; no rich editor (D-189). */
export function MarkdownInput({
  label,
  refusals = 0,
  breaks = false,
  linksHere = false,
  value,
  ...textarea
}: Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "value"> &
  MarkdownOptions & {
    label: string;
    /** How often a save was refused. */
    refusals?: number;
    value: string;
  }) {
  const [preview, setPreview] = useState(false);
  // A refused save goes to the first field with a problem, which must be there for it.
  const [seen, setSeen] = useState(refusals);
  if (seen !== refusals) {
    setSeen(refusals);
    if (textarea["aria-invalid"]) setPreview(false);
  }
  return (
    <div className="flex w-full flex-col items-start gap-1">
      <ToggleGroup
        aria-label={`${label}: write or preview`}
        value={[preview ? "preview" : "write"]}
        onValueChange={([next]) => {
          if (next) setPreview(next === "preview");
        }}
      >
        <Toggle value="write" className="py-0.5 text-xs">
          Write
        </Toggle>
        <Toggle value="preview" className="py-0.5 text-xs">
          Preview
        </Toggle>
      </ToggleGroup>
      {/* Kept while the preview shows, with its undo history. */}
      <Input
        {...(textarea as React.ComponentProps<typeof Input>)}
        render={<textarea rows={5} />}
        hidden={preview}
        className="field-sizing-content max-h-80 min-h-28 w-full resize-y"
        value={value}
      />
      {preview && (
        <section
          aria-label={`Preview of ${label}`}
          className="max-h-80 min-h-28 w-full overflow-y-auto rounded-md border border-neutral-200 p-3 text-sm text-neutral-900"
        >
          {value.trim() ? (
            <MarkdownText text={value} breaks={breaks} linksHere={linksHere} />
          ) : (
            <p className="text-neutral-500">Nothing to preview.</p>
          )}
        </section>
      )}
    </div>
  );
}
