/**
 * The id of a panel, a block or a saved view (D-230): shown, copied, and named by
 * the author. Own CSS names it as `[data-id="…"]`, and a link filters the map by
 * the id of a filter or a chart with `#filter=`.
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { LuCheck, LuCopy } from "react-icons/lu";
import { Button, Fieldset, TextField } from "../../ui/index.tsx";

/** As typed, towards what an id may be: capitals, spaces and underscores are meant kindly. */
export const tidyId = (text: string): string => text.toLowerCase().replace(/[\s_]+/g, "-");

/** What follows a rename and what doesn't, for the form. */
export const RENAME_NOTE =
  "This map's own CSS, buttons and texts that name the old id follow. Popup texts, the map's description and links on other pages do not.";

export function IdField({
  id,
  hint,
  problem,
  onRename,
  autoFocus = false,
  disabled,
}: {
  id: string;
  /** What the id is for; left out where it is said once for several. */
  hint?: ReactNode;
  /** Why it can't be named so, in words for the author; null when it can. */
  problem: (next: string) => string | null;
  onRename: (next: string) => void;
  /** After a rename the field is drawn anew: the keyboard stays in it. */
  autoFocus?: boolean | undefined;
  disabled?: boolean | undefined;
}) {
  const [text, setText] = useState(id);
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    setText(id);
    setCopied("no");
  }, [id]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it is first drawn.
  useEffect(() => {
    if (autoFocus) box.current?.querySelector("input")?.focus();
  }, []);
  const pending = text !== id;
  const refused = pending ? problem(text) : null;

  const apply = () => {
    if (pending && !refused) onRename(text);
  };

  async function copy() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("No clipboard");
      await navigator.clipboard.writeText(id);
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  }

  /** Tidies what was typed or pasted, with the caret still behind it. */
  function type(input: HTMLInputElement) {
    const next = tidyId(input.value);
    if (next !== input.value) {
      const caret = tidyId(input.value.slice(0, input.selectionStart ?? undefined)).length;
      // Here and not only in the state: a value that React sets puts the caret at the end.
      input.value = next;
      input.setSelectionRange(caret, caret);
    }
    setText(next);
  }

  return (
    // Left without a rename, the field shows the id that is in use again.
    <Fieldset
      ref={box}
      className="min-w-0 space-y-1"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setText(id);
      }}
      onKeyDown={() => setCopied("no")}
    >
      <TextField
        className="[&_input]:font-mono [&_input]:text-xs"
        label="Id"
        value={text}
        spellCheck={false}
        autoCapitalize="none"
        autoComplete="off"
        disabled={disabled}
        error={refused ?? undefined}
        description={pending && !refused ? `Press Enter or Rename to use it. ${RENAME_NOTE}` : hint}
        onChange={(event) => type(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            apply();
          } else if (event.key === "Escape" && pending) {
            event.stopPropagation();
            setText(id);
          }
        }}
        beside={
          <>
            {pending && (
              <Button
                variant="primary"
                className="shrink-0"
                disabled={refused !== null}
                // The field keeps the keyboard, so that leaving it doesn't put the old id back first.
                onMouseDown={(event) => event.preventDefault()}
                onClick={apply}
              >
                Rename
              </Button>
            )}
            {/* Always the id that is in use, whatever is typed. */}
            <Button className="shrink-0" aria-label="Copy the id" onClick={copy}>
              {copied === "yes" ? (
                <LuCheck className="size-4" aria-hidden />
              ) : (
                <LuCopy className="size-4" aria-hidden />
              )}
              {copied === "yes" ? "Copied" : "Copy"}
            </Button>
          </>
        }
      />
      <p role="status" className="text-xs text-neutral-600 empty:hidden">
        {copied === "yes"
          ? `Copied “${id}”.`
          : copied === "failed"
            ? "It could not be copied. Select the id and copy it by hand."
            : ""}
      </p>
    </Fieldset>
  );
}
