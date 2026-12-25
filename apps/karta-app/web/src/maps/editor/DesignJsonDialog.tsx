/** "Edit as JSON" for a map's design (D-202): checked while typing, as the server will. */
import type { DesignCheck, MapDesign } from "@karta/job-types/map-page";
import { useEffect, useId, useState } from "react";
import { FormDialog } from "../../ui/index.tsx";

/** The validator is only needed here: loaded with the dialog. */
const checker = () => import("@karta/job-types/map-design").then((module) => module.checkDesign);

export function DesignJsonDialog({
  design,
  onClose,
  onApply,
}: {
  design: MapDesign;
  onClose: () => void;
  onApply: (design: MapDesign) => void;
}) {
  const id = useId();
  const [text, setText] = useState(() => JSON.stringify(design, null, 2));
  const [check, setCheck] = useState<DesignCheck | null>(null);
  useEffect(() => {
    let old = false;
    void checker().then((checkDesign) => {
      if (old) return;
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        setCheck({ ok: false, problem: `This is not JSON yet. ${reason}` });
        return;
      }
      setCheck(checkDesign(value));
    });
    return () => {
      old = true;
    };
  }, [text]);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="The design as JSON"
      submitLabel="Use it"
      submitDisabled={!check?.ok}
      onSubmit={() => check?.ok && onApply(check.design)}
    >
      <label htmlFor={id} className="text-sm text-neutral-700">
        Copy it to another map or another Karta, or change it here. Pictures are only on this Karta.
      </label>
      <textarea
        id={id}
        value={text}
        spellCheck={false}
        aria-describedby={`${id}-check`}
        onChange={(event) => setText(event.target.value)}
        className="mt-2 h-[50vh] w-full rounded-md border border-neutral-300 bg-surface p-2 font-mono text-xs text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
      />
      <p
        id={`${id}-check`}
        role="status"
        className={check && !check.ok ? "text-sm text-red-600" : "text-sm text-neutral-600"}
      >
        {check === null ? "Checking…" : check.ok ? "This is a valid design." : check.problem}
      </p>
    </FormDialog>
  );
}
