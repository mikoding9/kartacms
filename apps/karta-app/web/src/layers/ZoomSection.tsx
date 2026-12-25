/**
 * Layer detail › Publishing › Zoom range (whoever manages the layer): the zoom levels
 * its tiles are served at. A remote layer's are part of its source, a raster's come
 * from its build.
 */
import { type FormEvent, useState } from "react";
import type { Layer, LayerUpdate } from "../api/types.ts";
import { Alert, Button } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { layerMessage } from "./messages.ts";
import { Card, NumberTextField, usePatchLayer } from "./shared.tsx";

export function ZoomSection({ layer }: { layer: Layer }) {
  const patch = usePatchLayer(layer);
  const [min, setMin] = useState(String(layer.minZoom));
  const [max, setMax] = useState(String(layer.maxZoom));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const minZoom = Number(min);
  const maxZoom = Number(max);
  const dirty = minZoom !== layer.minZoom || maxZoom !== layer.maxZoom;

  function validate(): string | null {
    if (min.trim() === "" || max.trim() === "") return "Enter both zoom levels.";
    if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom))
      return "Zoom levels are whole numbers.";
    if (minZoom < 0 || maxZoom > 24 || minZoom > maxZoom)
      return "The zoom range must satisfy 0 ≤ minimum ≤ maximum ≤ 24.";
    return null;
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    const update: LayerUpdate = {};
    if (minZoom !== layer.minZoom) update.minZoom = minZoom;
    if (maxZoom !== layer.maxZoom) update.maxZoom = maxZoom;
    setBusy(true);
    setError(null);
    try {
      await patch(update);
      toast.success("Saved.");
    } catch (caught) {
      toast.error(layerMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Zoom range"
      description="Tiles are served between these zoom levels. Changing the range bumps the layer's revision, so clients fetch fresh tiles."
    >
      <form className="space-y-4" onSubmit={save} noValidate>
        <div className="grid grid-cols-2 gap-4">
          <NumberTextField
            label="Minimum zoom"
            min={0}
            max={24}
            value={min}
            onChange={(next) => {
              setMin(next);
            }}
          />
          <NumberTextField
            label="Maximum zoom"
            min={0}
            max={24}
            value={max}
            onChange={(next) => {
              setMax(next);
            }}
          />
        </div>
        {error && <Alert>{error}</Alert>}
        <div className="flex justify-end">
          <Button type="submit" variant="primary" busy={busy} disabled={!dirty}>
            Save zoom range
          </Button>
        </div>
      </form>
    </Card>
  );
}
