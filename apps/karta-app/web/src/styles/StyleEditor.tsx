/**
 * The editor for one style: Visual and JSON modes, Save and Discard, a live
 * preview of the unsaved edits, and a guard against leaving with unsaved changes.
 *
 * Which draft is saved:
 * - the visual model, unless the JSON was edited since it was last written from
 *   the model (or the style has no model at all);
 * - JSON edits win otherwise, and saving them drops `karta:editor` (D-062): the
 *   style becomes JSON-only. When the stored style was visual, a dialog says so
 *   before saving.
 */
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { LuBraces, LuPalette } from "react-icons/lu";
import { ApiError, api } from "../api/client.ts";
import type { Layer, Style, StyleLayer, StyleSpec } from "../api/types.ts";
import { Alert, Button, ConfirmDialog, Spinner } from "../ui/index.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import {
  BUNDLED_FONTS,
  defaultModel,
  EDITOR_KEY,
  type EditorModel,
  type GeometryFamily,
  modelToSpec,
  readModel,
  visualState,
  withoutModel,
} from "./model.ts";
import { canonicalJson, parseSpec, prettyJson } from "./spec.ts";
import { VisualEditor } from "./VisualEditor.tsx";

const LayerMap = lazy(() =>
  import("../map/LayerMap.tsx").then((module) => ({ default: module.LayerMap })),
);

type Mode = "visual" | "json";

interface Draft {
  mode: Mode;
  /** The visual model; null while the style is JSON-only. */
  model: EditorModel | null;
  /** The model was read from the layers of a style without `karta:editor`. */
  inferred: boolean;
  jsonText: string;
  /** The JSON as last written from the model or the stored style; edits are changes from it. */
  jsonBaseline: string;
  /** Anything was changed since loading or saving. */
  edited: boolean;
}

/** The stored style's metadata, apart from the editor model. */
const otherMetadata = (spec: StyleSpec) => withoutModel(spec).metadata;

export function initialDraft(
  style: Style,
  family: GeometryFamily,
  mode?: Mode,
  sourceLayers?: string[],
): Draft {
  const state = visualState(style.spec, family, sourceLayers);
  const text = prettyJson(style.spec);
  const model = state.kind === "model" ? state.model : null;
  return {
    mode: mode ?? (model ? "visual" : "json"),
    model,
    inferred: state.kind === "model" && state.inferred,
    jsonText: text,
    jsonBaseline: text,
    edited: false,
  };
}

/** The spec a draft saves as, which source it comes from, or the JSON's problem. */
export function draftSpec(
  draft: Draft,
  style: Style,
  family: GeometryFamily,
  sourceLayers?: string[],
): { source: "visual" | "json"; spec: StyleSpec } | { source: "json"; error: string } {
  const jsonEdited = draft.jsonText !== draft.jsonBaseline;
  if (draft.model && !(draft.mode === "json" && jsonEdited)) {
    return { source: "visual", spec: modelToSpec(draft.model, family, otherMetadata(style.spec)) };
  }
  const parsed = parseSpec(draft.jsonText, { sourceLayers });
  if (!parsed.ok) return { source: "json", error: parsed.error };
  // Untouched JSON of a JSON-only style is the stored spec as it is.
  if (!jsonEdited && !draft.model) return { source: "json", spec: style.spec };
  return { source: "json", spec: withoutModel(parsed.spec) };
}

export function StyleEditor({
  layer,
  style,
  family,
  isAdmin,
  onSaved,
  onDirtyChange,
  sourceLayers,
}: {
  layer: Layer;
  style: Style;
  family: GeometryFamily;
  isAdmin: boolean;
  /** A remote vector layer's source layers (D-095); undefined for other layers. */
  sourceLayers?: string[] | undefined;
  onSaved: (style: Style) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [saved, setSaved] = useState(style);
  const [draft, setDraft] = useState<Draft>(() =>
    initialDraft(style, family, undefined, sourceLayers),
  );
  const [fonts, setFonts] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ title: string; message: string } | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [confirmJsonOnly, setConfirmJsonOnly] = useState(false);

  const result = draftSpec(draft, saved, family, sourceLayers);
  const candidate = "spec" in result ? result.spec : null;
  const dirty =
    draft.edited && (candidate === null || canonicalJson(candidate) !== canonicalJson(saved.spec));
  const { dialog: leaveDialog } = useUnsavedChangesGuard(dirty);

  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // The preview: the draft's layers, or the last ones that parsed.
  const candidateKey = candidate ? canonicalJson(candidate.layers) : null;
  const [preview, setPreview] = useState<StyleLayer[]>(saved.spec.layers);
  // biome-ignore lint/correctness/useExhaustiveDependencies: candidateKey stands for candidate's layers.
  useEffect(() => {
    if (candidate) setPreview(candidate.layers);
  }, [candidateKey]);

  const storedIsVisual = readModel(saved.spec.metadata) !== null;
  const jsonEdited = draft.jsonText !== draft.jsonBaseline;
  const parsed = useMemo(
    () => parseSpec(draft.jsonText, { sourceLayers }),
    [draft.jsonText, sourceLayers],
  );

  function update(change: Partial<Draft>) {
    setSavedNotice(false);
    setSaveError(null);
    setDraft((current) => ({ ...current, ...change, edited: true }));
  }

  function switchTo(mode: Mode) {
    setSwitchError(null);
    if (mode === draft.mode) return;
    if (mode === "json") {
      if (draft.model) {
        // Write the JSON from the model, so it shows what the visual editor makes.
        const text = prettyJson(modelToSpec(draft.model, family, otherMetadata(saved.spec)));
        setDraft((current) => ({ ...current, mode, jsonText: text, jsonBaseline: text }));
      } else {
        setDraft((current) => ({ ...current, mode }));
      }
      return;
    }
    if (!jsonEdited) {
      setDraft((current) => ({ ...current, mode }));
      return;
    }
    if (!parsed.ok) {
      setSwitchError("Fix the JSON before switching to the visual editor.");
      return;
    }
    // Edited JSON: its karta:editor no longer describes the layers.
    const state = visualState(withoutModel(parsed.spec), family, sourceLayers);
    if (state.kind === "model") {
      const text = prettyJson(modelToSpec(state.model, family, otherMetadata(parsed.spec)));
      setDraft((current) => ({
        ...current,
        mode,
        model: state.model,
        inferred: true,
        jsonText: text,
        jsonBaseline: text,
      }));
    } else {
      setDraft((current) => ({ ...current, mode, model: null, inferred: false }));
    }
  }

  function startVisual() {
    const model: EditorModel = sourceLayers
      ? { ...defaultModel(family), sourceLayer: sourceLayers[0] ?? null }
      : defaultModel(family);
    const text = prettyJson(modelToSpec(model, family, otherMetadata(saved.spec)));
    update({ model, inferred: false, mode: "visual", jsonText: text, jsonBaseline: text });
  }

  function discard() {
    setDraft(initialDraft(saved, family, draft.mode, sourceLayers));
    setSaveError(null);
    setSwitchError(null);
    setSavedNotice(false);
  }

  async function save() {
    if (!candidate) return;
    setConfirmJsonOnly(false);
    setSaving(true);
    setSaveError(null);
    try {
      const response = await api<{ style: Style }>(`/api/layers/${layer.id}/styles/${saved.id}`, {
        method: "PATCH",
        body: { spec: candidate },
      });
      setSaved(response.style);
      setDraft(initialDraft(response.style, family, draft.mode, sourceLayers));
      setSavedNotice(true);
      onSaved(response.style);
    } catch (error) {
      if (error instanceof ApiError && error.code === "invalid_style") {
        setSaveError({ title: "The style is not valid", message: error.message });
      } else {
        setSaveError({
          title: "The style could not be saved",
          message: error instanceof ApiError ? error.message : "Something went wrong. Try again.",
        });
      }
    } finally {
      setSaving(false);
    }
  }

  function requestSave() {
    if (result.source === "json" && storedIsVisual) setConfirmJsonOnly(true);
    else void save();
  }

  const fontList = fonts && fonts.length > 0 ? fonts : BUNDLED_FONTS;
  const willBeJsonOnly = result.source === "json" && (storedIsVisual || draft.model !== null);

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="order-2 min-w-0 space-y-4 xl:order-1">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <fieldset className="inline-flex rounded-md border border-neutral-300 bg-surface p-0.5">
            <legend className="sr-only">Editor mode</legend>
            <ModeOption
              mode="visual"
              current={draft.mode}
              onSelect={switchTo}
              icon={<LuPalette className="size-4" aria-hidden />}
              label="Visual"
            />
            <ModeOption
              mode="json"
              current={draft.mode}
              onSelect={switchTo}
              icon={<LuBraces className="size-4" aria-hidden />}
              label="JSON"
            />
          </fieldset>
          {isAdmin && (
            <div className="flex items-center gap-2">
              <Button onClick={discard} disabled={!draft.edited || saving}>
                Discard
              </Button>
              <Button
                variant="primary"
                onClick={requestSave}
                busy={saving}
                disabled={!dirty || candidate === null}
              >
                Save style
              </Button>
            </div>
          )}
        </div>

        {switchError && <Alert>{switchError}</Alert>}
        {saveError && (
          <Alert title={saveError.title}>
            <p className="font-mono text-xs whitespace-pre-wrap">{saveError.message}</p>
          </Alert>
        )}
        {savedNotice && !dirty && (
          <Alert tone="success">Saved. Maps using this style pick it up within a minute.</Alert>
        )}
        {dirty && (
          <p role="status" className="text-xs text-amber-800">
            Unsaved changes{willBeJsonOnly ? " — saving from JSON makes this style JSON-only" : ""}.
          </p>
        )}

        {draft.mode === "visual" ? (
          draft.model ? (
            <>
              {draft.inferred && !draft.edited && (
                <Alert tone="info">
                  This style has no visual settings yet; they were read from its layers. Saving from
                  the visual editor rewrites the layers.
                </Alert>
              )}
              <VisualEditor
                layer={layer}
                sourceLayers={sourceLayers}
                family={family}
                model={draft.model}
                fonts={fontList}
                disabled={!isAdmin}
                onChange={(change) => {
                  setSavedNotice(false);
                  setSaveError(null);
                  setDraft((current) =>
                    current.model
                      ? { ...current, model: change(current.model), edited: true }
                      : current,
                  );
                }}
              />
            </>
          ) : (
            <JsonOnlyNotice
              spec={candidate ?? saved.spec}
              isAdmin={isAdmin}
              onStart={startVisual}
            />
          )
        ) : (
          <JsonEditor
            text={draft.jsonText}
            ownSourceLayer={sourceLayers !== undefined}
            error={parsed.ok ? null : parsed.error}
            disabled={!isAdmin}
            visual={draft.model !== null || storedIsVisual}
            onChange={(jsonText) => update({ jsonText })}
          />
        )}
      </div>

      <div className="order-1 xl:order-2">
        <div className="h-80 overflow-hidden rounded-lg border border-neutral-200 bg-surface xl:sticky xl:top-0 xl:h-[32rem]">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center">
                <Spinner label="Loading map" />
              </div>
            }
          >
            <LayerMap
              slug={layer.slug}
              styleId={saved.id}
              previewLayers={preview}
              onStyleLoad={(assembled) => {
                const list = (assembled.metadata as Record<string, unknown> | undefined)?.[
                  "karta:fonts"
                ];
                if (!Array.isArray(list)) return;
                const next = list.filter((item): item is string => typeof item === "string");
                setFonts((current) =>
                  current && current.join("\n") === next.join("\n") ? current : next,
                );
              }}
            />
          </Suspense>
        </div>
        <p className="mt-2 text-xs text-neutral-500">
          The preview shows unsaved changes; other clients see the saved style.
        </p>
      </div>

      <ConfirmDialog
        open={confirmJsonOnly}
        onOpenChange={setConfirmJsonOnly}
        title="Save as a JSON-only style?"
        confirmLabel="Save from JSON"
        busy={saving}
        onConfirm={() => void save()}
      >
        <p>
          This style was made in the visual editor. Saving your JSON edits removes its visual
          settings: from then on it can only be edited as JSON, unless you start a new visual style,
          which replaces the layers.
        </p>
      </ConfirmDialog>
      {leaveDialog}
    </div>
  );
}

export function ModeOption({
  mode,
  current,
  onSelect,
  icon,
  label,
}: {
  mode: Mode;
  current: Mode;
  onSelect: (mode: Mode) => void;
  icon: React.ReactNode;
  label: string;
}) {
  const checked = mode === current;
  return (
    <label
      className={
        "flex cursor-pointer items-center gap-1.5 rounded px-3 py-1 text-sm font-medium has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary-600 " +
        (checked ? "bg-primary-600 text-on-primary" : "text-neutral-700 hover:bg-neutral-100")
      }
    >
      <input
        type="radio"
        name="style-editor-mode"
        value={mode}
        checked={checked}
        onChange={() => onSelect(mode)}
        className="sr-only"
      />
      {icon}
      {label}
    </label>
  );
}

function JsonOnlyNotice({
  spec,
  isAdmin,
  onStart,
}: {
  spec: StyleSpec;
  isAdmin: boolean;
  onStart: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="space-y-3">
      <Alert tone="info" title="This style is JSON-only">
        Its layers are more than the visual editor can show, so it is edited in the JSON mode.
        {isAdmin && " You can also start a visual style, which replaces its layers."}
      </Alert>
      {isAdmin && (
        <Button onClick={() => setConfirm(true)}>
          <LuPalette className="size-4" aria-hidden />
          Start a visual style
        </Button>
      )}
      <section aria-label="Style JSON">
        <pre className="max-h-96 overflow-auto rounded-md border border-neutral-200 bg-neutral-50 p-3 font-mono text-xs text-neutral-800">
          {prettyJson(spec)}
        </pre>
      </section>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Start a visual style?"
        confirmLabel="Replace the layers"
        tone="danger"
        onConfirm={() => {
          setConfirm(false);
          onStart();
        }}
      >
        <p>
          The style's layers are replaced by a simple visual style. Nothing is saved until you save;
          Discard brings the JSON back.
        </p>
      </ConfirmDialog>
    </div>
  );
}

export function JsonEditor({
  text,
  error,
  disabled,
  visual,
  onChange,
  ownSourceLayer = false,
  help,
}: {
  /** Remote vector layers name their own `source-layer` (D-095). */
  ownSourceLayer?: boolean;
  /** Replaces the usual help line. */
  help?: React.ReactNode;
  text: string;
  error: string | null;
  disabled: boolean;
  visual: boolean;
  onChange: (text: string) => void;
}) {
  return (
    <div className="space-y-2">
      {visual && !disabled && (
        <Alert tone="info">
          Editing the JSON makes this style JSON-only when you save: the visual settings in{" "}
          <span className="font-mono text-xs">metadata["{EDITOR_KEY}"]</span> are removed.
        </Alert>
      )}
      <label htmlFor="style-json" className="block text-sm font-medium text-neutral-800">
        Style JSON
      </label>
      <p id="style-json-help" className="text-xs text-neutral-500">
        {help ??
          (ownSourceLayer ? (
            <>
              <span className="font-mono">{"{ layers, metadata? }"}</span>: MapLibre style layers
              without <span className="font-mono">source</span>; each names its{" "}
              <span className="font-mono">source-layer</span>. The server checks them when you save.
            </>
          ) : (
            <>
              <span className="font-mono">{"{ layers, metadata? }"}</span>: MapLibre style layers
              without <span className="font-mono">source</span> or{" "}
              <span className="font-mono">source-layer</span>. The server checks them against the
              MapLibre style spec when you save.
            </>
          ))}
      </p>
      <textarea
        id="style-json"
        value={text}
        readOnly={disabled}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        rows={24}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "style-json-help style-json-error" : "style-json-help"}
        onChange={(event) => onChange(event.target.value)}
        className={
          "w-full rounded-md border bg-surface px-3 py-2 font-mono text-xs leading-5 text-neutral-900 focus:border-primary-600 focus:outline-2 focus:outline-primary-600/30 read-only:bg-neutral-50 " +
          (error ? "border-red-500" : "border-neutral-300")
        }
      />
      {error && (
        <p id="style-json-error" role="alert" className="text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
