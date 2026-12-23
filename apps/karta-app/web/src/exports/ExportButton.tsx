/** The "Export" button and its dialog (D-097), on the layer page and the Data tab. */
import { useState } from "react";
import { LuDownload } from "react-icons/lu";
import type { Layer } from "../api/types.ts";
import type { Filters } from "../layers/filters.ts";
import { Button } from "../ui/index.tsx";
import { ExportDialog } from "./ExportDialog.tsx";

export function ExportButton({
  layer,
  filters,
  label = "Export",
}: {
  layer: Layer;
  /** The Data tab's filters, carried into the dialog. */
  filters?: Filters;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <LuDownload className="size-4" aria-hidden />
        {label}
      </Button>
      <ExportDialog
        layer={layer}
        open={open}
        onOpenChange={setOpen}
        {...(filters ? { initialFilters: filters } : {})}
      />
    </>
  );
}
