/**
 * The id of a panel, a block or a saved view (D-230): shown, copied, and named by
 * the author. Own CSS names it as `[data-id="…"]`, and a link filters the map by a
 * block's id with `#filter=`.
 */
import { useEffect, useState } from "react";
import { LuCheck, LuCopy } from "react-icons/lu";
import { Button, TextField } from "../../ui/index.tsx";

export function IdField({
  id,
  problem,
  onRename,
  disabled,
}: {
  id: string;
  /** Why it can't be named so, in words for the author; null when it can. */
  problem: (next: string) => string | null;
  onRename: (next: string) => void;
  disabled?: boolean | undefined;
}) {
  const [text, setText] = useState(id);
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  useEffect(() => {
    setText(id);
    setCopied("no");
  }, [id]);
  const refused = text === id ? null : problem(text);

  const apply = () => {
    if (text !== id && !refused) onRename(text);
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

  return (
    <div className="space-y-1">
      <div className="flex items-start gap-2">
        <TextField
          className="min-w-0 flex-1 [&_input]:font-mono [&_input]:text-xs"
          label="Id"
          value={text}
          maxLength={40}
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          disabled={disabled}
          error={refused ?? undefined}
          description={
            text !== id && !refused
              ? "Press Enter to rename. This map's own CSS, buttons and texts that name the old id follow; popup texts, the map's description and links on other pages do not."
              : 'For own CSS, as [data-id="…"], and for links that filter the map. Give it a name of your own if you like.'
          }
          onChange={(event) => setText(event.target.value.trim())}
          onBlur={apply}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              apply();
            } else if (event.key === "Escape" && text !== id) {
              event.stopPropagation();
              setText(id);
            }
          }}
        />
        {/* Beside the input, below its label. */}
        <Button className="mt-6 shrink-0" aria-label="Copy the id" onClick={copy}>
          {copied === "yes" ? (
            <LuCheck className="size-4" aria-hidden />
          ) : (
            <LuCopy className="size-4" aria-hidden />
          )}
          {copied === "yes" ? "Copied" : "Copy"}
        </Button>
      </div>
      <p role="status" className="text-xs text-neutral-600 empty:hidden">
        {copied === "yes"
          ? "Copied to the clipboard."
          : copied === "failed"
            ? "It could not be copied. Select the id and copy it by hand."
            : ""}
      </p>
    </div>
  );
}
