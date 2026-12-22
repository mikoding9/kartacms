/**
 * Reprocess a raster with other settings (D-103): kind, the data band and
 * elevation, the multiband bands and stretch, and a nodata override. The
 * worker's proposal is shown. Starts a raster_build job; the layer is served
 * as before until it is done.
 */
import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useState } from "react";
import { ApiError, api } from "../api/client.ts";
import type { Job, Layer } from "../api/types.ts";
import { SelectField } from "../layers/shared.tsx";
import { Alert, Button, TextField } from "../ui/index.tsx";
import {
  describeSettings,
  draftFrom,
  KIND_LABEL,
  type RasterKind,
  type ReprocessDraft,
  type ReprocessErrors,
  reprocessSettings,
} from "./raster.ts";

const KIND_HELP: Record<RasterKind, string> = {
  imagery: "A picture: RGB(A) bands, or one band with a colour table.",
  data: "One band of numbers, coloured by the style.",
  multiband: "Three chosen bands, stretched into a picture.",
};

const toMessage = (error: unknown) => {
  if (error instanceof ApiError && error.status === 409) {
    return "This raster is already being processed. Wait for it to finish.";
  }
  return error instanceof ApiError ? error.message : "Something went wrong. Try again.";
};

export function ReprocessDialog({
  layer,
  open,
  onOpenChange,
  onStarted,
}: {
  layer: Layer;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStarted: (job: Job) => void;
}) {
  const raster = layer.raster;
  const [draft, setDraft] = useState<ReprocessDraft>(() => draftFrom(raster?.settings));
  const [errors, setErrors] = useState<ReprocessErrors>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Each opening starts from the current settings.
  useEffect(() => {
    if (!open) return;
    setDraft(draftFrom(raster?.settings));
    setErrors({});
    setError(null);
  }, [open, raster?.settings]);

  const bands = raster?.inspection.bands ?? [];
  const bandOptions = bands.map((band) => ({
    value: String(band.index),
    label: `${band.index}${band.colorInterpretation && band.colorInterpretation !== "Undefined" ? ` ${band.colorInterpretation}` : ""} (${band.type})`,
  }));
  const update = (change: Partial<ReprocessDraft>) => {
    setErrors({});
    setDraft((current) => ({ ...current, ...change }));
  };

  async function submit() {
    const result = reprocessSettings(draft, raster?.inspection);
    if ("errors" in result) {
      setErrors(result.errors);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await api<{ job: Job }>(`/api/layers/${layer.id}/reprocess`, {
        method: "POST",
        body: { settings: result.settings },
      });
      onStarted(response.job);
      onOpenChange(false);
    } catch (caught) {
      setError(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 max-h-[calc(100vh-2rem)] w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">
            Reprocess “{layer.title}”
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-neutral-600">
            Makes new files from the uploaded raster. The layer is served as before until they are
            ready.
          </Dialog.Description>
          <form
            className="mt-4 space-y-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy) void submit();
            }}
          >
            {raster?.proposed && (
              <p className="rounded-md bg-neutral-50 p-2 text-sm text-neutral-700">
                Proposed: {describeSettings(raster.proposed)}
              </p>
            )}
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-neutral-800">Kind</legend>
              {(Object.keys(KIND_LABEL) as RasterKind[]).map((kind) => (
                <label key={kind} className="flex items-start gap-2 text-sm">
                  <input
                    type="radio"
                    name="raster-kind"
                    className="mt-0.5 accent-primary-600"
                    checked={draft.kind === kind}
                    onChange={() => update({ kind })}
                  />
                  <span>
                    <span className="block font-medium text-neutral-900">{KIND_LABEL[kind]}</span>
                    <span className="block text-xs text-neutral-600">{KIND_HELP[kind]}</span>
                  </span>
                </label>
              ))}
              {errors.kind && <p className="text-xs text-red-600">{errors.kind}</p>}
            </fieldset>

            {draft.kind === "data" && (
              <div className="space-y-3">
                <SelectField
                  label="Band"
                  value={draft.band}
                  options={bandOptions}
                  error={errors.band}
                  onChange={(event) => update({ band: event.target.value })}
                />
                <label className="flex items-center gap-2 text-sm text-neutral-800">
                  <input
                    type="checkbox"
                    className="accent-primary-600"
                    checked={draft.elevation}
                    onChange={(event) =>
                      update({
                        elevation: event.target.checked,
                        ...(event.target.checked ? { categorical: false } : {}),
                      })
                    }
                  />
                  Elevation (adds a hillshade to new styles)
                </label>
                <label className="flex items-start gap-2 text-sm text-neutral-800">
                  <input
                    type="checkbox"
                    className="mt-0.5 accent-primary-600"
                    checked={draft.categorical}
                    onChange={(event) =>
                      update({
                        categorical: event.target.checked,
                        ...(event.target.checked ? { elevation: false } : {}),
                      })
                    }
                  />
                  <span>
                    Categories (class codes, such as land cover)
                    <span className="block text-xs text-neutral-500">
                      Values are never blended, so no in-between codes appear at class edges.
                    </span>
                  </span>
                </label>
              </div>
            )}

            {draft.kind === "multiband" && (
              <div className="space-y-3">
                <div className="grid grid-cols-3 gap-3">
                  {(["Red", "Green", "Blue"] as const).map((colour, index) => (
                    <SelectField
                      key={colour}
                      label={colour}
                      value={draft.bands[index]}
                      options={bandOptions}
                      onChange={(event) => {
                        const next = [...draft.bands] as ReprocessDraft["bands"];
                        next[index] = event.target.value;
                        update({ bands: next });
                      }}
                    />
                  ))}
                </div>
                {errors.bands && <p className="text-xs text-red-600">{errors.bands}</p>}
                <SelectField
                  label="Stretch"
                  value={draft.stretch}
                  options={[
                    { value: "percent", label: "2–98 %" },
                    { value: "minmax", label: "Min to max" },
                  ]}
                  onChange={(event) =>
                    update({ stretch: event.target.value as ReprocessDraft["stretch"] })
                  }
                />
              </div>
            )}

            <TextField
              label="Nodata value"
              description="Leave empty to use the file's."
              inputMode="decimal"
              value={draft.nodata}
              error={errors.nodata}
              onChange={(event) => update({ nodata: event.target.value })}
            />

            {error && <Alert>{error}</Alert>}
            <div className="flex justify-end gap-2">
              <Dialog.Close render={<Button variant="secondary" />}>Cancel</Dialog.Close>
              <Button type="submit" variant="primary" busy={busy}>
                Reprocess
              </Button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
