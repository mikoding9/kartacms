/** Saved views, the opening flight and how far visitors can go (D-206), in the View drawer. */
import type { MapDesign, SavedView } from "@karta/job-types/map-page";
import { useEffect, useRef } from "react";
import { LuArrowDown, LuArrowUp, LuCrosshair, LuNavigation, LuTrash2 } from "react-icons/lu";
import type { MapView } from "../../api/types.ts";
import {
  Button,
  Checkbox,
  Collapsible,
  IconButton,
  NumberField,
  TextField,
} from "../../ui/index.tsx";
import type { Extent } from "../draft.ts";
import { type DesignChange, idProblem, newId, renameId } from "./design.ts";
import { IdField } from "./IdField.tsx";
import { Labelled } from "./PanelSettings.tsx";

const MAX_VIEWS = 50;

export interface ViewSettingsProps {
  design: MapDesign | null;
  onChange: (change: DesignChange, what?: string) => void;
  /** Null before the map is there. */
  getView: () => MapView | null;
  getArea: () => Extent | null;
  onGo: (view: SavedView) => void;
  /** The layers that show now. */
  visible: readonly string[];
}

export function ViewSettings({
  design,
  onChange,
  getView,
  getArea,
  onGo,
  visible,
}: ViewSettingsProps) {
  const views = design?.views ?? [];
  const setViews = (next: SavedView[], what?: string) =>
    onChange({ views: next.length > 0 ? next : undefined }, what);
  const update = (id: string, change: Partial<SavedView>, what?: string) =>
    setViews(
      views.map((view) => (view.id === id ? { ...view, ...change } : view)),
      what && `view:${id}:${what}`,
    );
  /** The view that was just renamed: its id stays open, with the keyboard in it. */
  const renamed = useRef<string | null>(null);
  useEffect(() => {
    renamed.current = null;
  });
  const limits = design?.limits ?? {};
  const setLimits = (change: { [K in keyof typeof limits]?: (typeof limits)[K] | undefined }) => {
    const left = Object.entries({ ...limits, ...change }).filter(([, v]) => v !== undefined);
    onChange({ limits: left.length > 0 ? Object.fromEntries(left) : undefined }, "limits");
  };
  return (
    <>
      <section aria-labelledby="map-views-heading" className="space-y-2">
        <h3 id="map-views-heading" className="text-sm font-semibold text-neutral-900">
          Saved views
        </h3>
        <p className="text-xs text-neutral-500">
          Places visitors can go to with a button, or a block of saved views: add either in the
          Layout drawer.
        </p>
        {views.length > 0 && (
          <p className="text-xs text-neutral-500">
            Each view has an id. Your own CSS names the view's button with it, as [data-id="…"], and
            a button that goes to the view points to it. You can give it a name of your own.
          </p>
        )}
        <ul aria-label="Saved views" className="space-y-2">
          {views.map((view, at) => (
            <li key={view.id} className="space-y-2 rounded-md border border-neutral-200 p-2">
              <div className="flex items-end gap-1">
                <TextField
                  className="min-w-0 flex-1"
                  label="Name"
                  maxLength={200}
                  value={view.name}
                  onChange={(event) => update(view.id, { name: event.target.value }, "name")}
                />
                <IconButton label={`Go to ${view.name}`} onClick={() => onGo(view)}>
                  <LuNavigation className="size-4" aria-hidden />
                </IconButton>
                <IconButton
                  label={`Set ${view.name} to the current view`}
                  onClick={() => {
                    const now = getView();
                    if (now) update(view.id, now);
                  }}
                >
                  <LuCrosshair className="size-4" aria-hidden />
                </IconButton>
                <IconButton
                  label={`Move ${view.name} up`}
                  disabled={at === 0}
                  onClick={() => setViews(views.toSpliced(at, 1).toSpliced(at - 1, 0, view))}
                >
                  <LuArrowUp className="size-4" aria-hidden />
                </IconButton>
                <IconButton
                  label={`Move ${view.name} down`}
                  disabled={at === views.length - 1}
                  onClick={() => setViews(views.toSpliced(at, 1).toSpliced(at + 1, 0, view))}
                >
                  <LuArrowDown className="size-4" aria-hidden />
                </IconButton>
                <IconButton
                  label={`Delete ${view.name}`}
                  onClick={() => setViews(views.filter((item) => item !== view))}
                >
                  <LuTrash2 className="size-4" aria-hidden />
                </IconButton>
              </div>
              <Checkbox
                label="Shows the layers that are on now"
                description={
                  view.layers
                    ? `Going there shows ${view.layers.length} ${view.layers.length === 1 ? "layer" : "layers"} and hides the others.`
                    : undefined
                }
                checked={view.layers !== undefined}
                onCheckedChange={(on) => {
                  const { layers: _, ...rest } = view;
                  setViews(
                    views.map((item) =>
                      item !== view ? item : on ? { ...rest, layers: [...visible] } : rest,
                    ),
                  );
                }}
              />
              <Collapsible
                summary="Id for buttons and your own CSS"
                defaultOpen={renamed.current === view.id}
                triggerClassName="text-xs"
              >
                <IdField
                  id={view.id}
                  autoFocus={renamed.current === view.id}
                  problem={(id) => (design ? idProblem(design, id, view.id) : null)}
                  onRename={(id) => {
                    if (!design) return;
                    renamed.current = id;
                    const next = renameId(design, "view", view.id, id);
                    onChange({ views: next.views, panels: next.panels, css: next.css });
                  }}
                />
              </Collapsible>
            </li>
          ))}
        </ul>
        <Button
          disabled={views.length >= MAX_VIEWS}
          onClick={() => {
            const now = getView();
            if (now) {
              setViews([...views, { id: newId("v"), name: `View ${views.length + 1}`, ...now }]);
            }
          }}
        >
          Save the current view
        </Button>
      </section>
      <section aria-labelledby="map-limits-heading" className="space-y-3">
        <h3 id="map-limits-heading" className="text-sm font-semibold text-neutral-900">
          Moving around
        </h3>
        <Checkbox
          label="Open with a flight to the opening view"
          description="Not for visitors whose device asks for less motion, and not in the preview."
          checked={design?.flight ?? false}
          onCheckedChange={(on) => onChange({ flight: on || undefined })}
        />
        <div className="grid grid-cols-2 gap-2">
          {(["minZoom", "maxZoom"] as const).map((key) => (
            <Labelled key={key} label={key === "minZoom" ? "Zoom out to" : "Zoom in to"}>
              {(id) => (
                <NumberField
                  aria-labelledby={id}
                  value={limits[key] ?? null}
                  placeholder="No limit"
                  min={key === "maxZoom" ? (limits.minZoom ?? 0) : 0}
                  max={key === "minZoom" ? (limits.maxZoom ?? 24) : 24}
                  step={1}
                  onValueChange={(value) => setLimits({ [key]: value ?? undefined })}
                />
              )}
            </Labelled>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={() => {
              const area = getArea();
              if (area) setLimits({ area });
            }}
          >
            Keep visitors in this area
          </Button>
          {limits.area && (
            <Button onClick={() => setLimits({ area: undefined })}>Let them go anywhere</Button>
          )}
        </div>
        <p className="text-xs text-neutral-500">
          {limits.area
            ? "Visitors can't leave the area you chose. The editor has no limits."
            : "Zoom and move here to the area visitors should stay in, then keep it."}
        </p>
      </section>
    </>
  );
}
