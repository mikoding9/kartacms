import type { MapDesign } from "@karta/job-types/map-page";
import { useState } from "react";
import useSWR from "swr";
import { useCurrentUser } from "../../auth/RequireSession.tsx";
import { FormDialog, SelectField } from "../../ui/index.tsx";
import { type MapList, mapsKey } from "../list.ts";
import { mapMessage } from "../messages.ts";
import { canEditMap } from "../ownership.ts";
import { copyDesign } from "./copyDesign.ts";

/** The most maps the list offers. */
const MOST = 200;

export function CopyDesignDialog({
  mapId,
  layerIds,
  onClose,
  onApply,
}: {
  mapId: string;
  layerIds: readonly string[];
  onClose: () => void;
  onApply: (design: MapDesign) => void;
}) {
  const user = useCurrentUser();
  // The maps the person may change, by title; the server chooses them (D-226).
  const { data } = useSWR<MapList>(mapsKey({ editable: true, sort: "title", limit: MOST }));
  const [from, setFrom] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const maps = (data?.maps ?? []).filter((map) => map.id !== mapId && canEditMap(map, user));
  const more = data !== undefined && data.total > data.maps.length;

  async function copy() {
    setBusy(true);
    setProblem(null);
    try {
      const design = await copyDesign(from, mapId, new Set(layerIds));
      if (design) onApply(design);
      else setProblem("This map has no design of its own.");
    } catch (error) {
      setProblem(mapMessage(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title="Copy the design of another map"
      submitLabel="Copy"
      submitDisabled={from === ""}
      busy={busy}
      onSubmit={() => void copy()}
    >
      <SelectField
        label="Map"
        description={`Its layout, look, own CSS and pictures replace those here. Saved views and limits don't come along. Undo brings yours back.${
          more ? ` The first ${MOST} maps by title are listed.` : ""
        }`}
        value={from}
        options={maps.map(({ id, title }) => ({ value: id, label: title }))}
        onValueChange={setFrom}
      />
      {problem && (
        <p role="alert" className="text-sm text-red-600">
          {problem}
        </p>
      )}
    </FormDialog>
  );
}
