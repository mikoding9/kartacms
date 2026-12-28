/**
 * The editor for one style: Visual and JSON modes, Save and Discard, a live
 * preview of the unsaved edits, and a guard against leaving with unsaved changes.
 *
 * Which draft is saved:
 * - the visual model, unless the JSON was edited since it was last written from
 *   the model (or the style has no model at all);
 * - JSON edits win otherwise. Those of a style made in the form are read back
 *   into a model and saved with it (D-229). Where the form can't read them, saving
 *   drops `karta:editor` (D-062): the style becomes JSON-only, which a dialog says
 *   before saving. JSON that differs from the model's only in its legend (D-161)
 *   keeps the model as it is.
 *
 * The metadata beside the model, the legend settings among it, is part of the
 * draft: in the JSON's text while that is edited, else in `metadata`.
 */
import type { MapFilterLayer } from "@karta/job-types/map-filter";
import type { Map as MapLibreMap } from "maplibre-gl";
import { lazy, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { LuBraces, LuPalette } from "react-icons/lu";
import { ApiError } from "../api/client.ts";
import type { Layer, Style, StyleLayer, StyleSpec } from "../api/types.ts";
import type { FieldView } from "../fields/format.ts";
import { fieldViews } from "../fields/layerFields.ts";
import { readLegendSettings } from "../legend/derive.ts";
import type { GetImage } from "../legend/icon.ts";
import type { LegendSettings } from "../legend/types.ts";
import { useMapImages } from "../map/useMapImages.ts";
import { MapReadout } from "../maps/editor/MapReadout.tsx";
import { Alert, Button, ConfirmDialog, Field, Radio, RadioGroup, SEGMENTS } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { EditorFrame } from "./EditorFrame.tsx";
import { jsonOnlyReasons } from "./jsonOnly.ts";
import { LegendSection } from "./LegendSection.tsx";
import { LEGEND_KEY, legendMetadata, withLegend } from "./legendSettings.ts";
import {
  BUNDLED_FONTS,
  defaultModel,
  EDITOR_KEY,
  type EditorModel,
  type GeometryFamily,
  modelToLayers,
  modelToSpec,
  readModel,
  visualState,
  withoutModel,
} from "./model.ts";
import { PreviewMap } from "./previewTilt.tsx";
import { useSavedStyle } from "./savedStyle.tsx";
import { canonicalJson, parseSpec, prettyJson } from "./spec.ts";
import { showUnfinished, Unfinished } from "./unfinished.ts";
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
  /** The stored layers an inferred model was read from, kept until the model changes. */
  storedLayers: StyleLayer[] | null;
  /** The style's metadata apart from the model, for the visual editor. */
  metadata: StyleSpec["metadata"];
  jsonText: string;
  /** The JSON as last written from the model or the stored style; edits are changes from it. */
  jsonBaseline: string;
  /** Anything was changed since loading or saving. */
  edited: boolean;
}

/** A style's metadata, apart from the editor model. */
const otherMetadata = (spec: StyleSpec) => withoutModel(spec).metadata;

export function initialDraft(
  style: Pick<Style, "spec">,
  family: GeometryFamily,
  mode?: Mode,
  sourceLayers?: string[],
  /** The layer the style draws: a drawing's filter is read back for its fields (D-229). */
  layer?: MapFilterLayer | null,
): Draft {
  const state = visualState(style.spec, family, sourceLayers, layer);
  const text = prettyJson(style.spec);
  const model = state.kind === "model" ? state.model : null;
  return {
    mode: mode ?? (model ? "visual" : "json"),
    model,
    inferred: state.kind === "model" && state.inferred,
    storedLayers: state.kind === "model" && state.inferred ? style.spec.layers : null,
    metadata: otherMetadata(style.spec),
    jsonText: text,
    jsonBaseline: text,
    edited: false,
  };
}

/** The spec a model saves as; an inferred model nobody changed leaves the layers as stored. */
function visualSpec(
  model: EditorModel,
  draft: Pick<Draft, "storedLayers">,
  family: GeometryFamily,
  metadata: StyleSpec["metadata"],
  layer?: MapFilterLayer | null,
): StyleSpec {
  if (!draft.storedLayers) return modelToSpec(model, family, metadata, layer);
  return { layers: draft.storedLayers, ...(metadata && { metadata }) };
}

/** Whether edited JSON says the same as the JSON it started from, the legend aside. */
function onlyLegendEdited(draft: Draft, edited: StyleSpec): boolean {
  const baseline = JSON.parse(draft.jsonBaseline) as StyleSpec;
  return canonicalJson(withLegend(edited, null)) === canonicalJson(withLegend(baseline, null));
}

/** The spec a draft saves as, which source it comes from, or the JSON's problem. */
export function draftSpec(
  draft: Draft,
  style: Pick<Style, "spec">,
  family: GeometryFamily,
  sourceLayers?: string[],
  /** What a drawing's filter needs to know of the layer (D-229). */
  layer?: MapFilterLayer | null,
): { source: "visual" | "json"; spec: StyleSpec } | { source: "json"; error: string } {
  const jsonEdited = draft.jsonText !== draft.jsonBaseline;
  if (draft.model && !(draft.mode === "json" && jsonEdited)) {
    return {
      source: "visual",
      spec: visualSpec(draft.model, draft, family, draft.metadata, layer),
    };
  }
  const parsed = parseSpec(draft.jsonText, { sourceLayers });
  if (!parsed.ok) return { source: "json", error: parsed.error };
  // Untouched JSON of a JSON-only style is the stored spec as it is.
  if (!jsonEdited) return { source: "json", spec: style.spec };
  if (draft.model && onlyLegendEdited(draft, parsed.spec)) {
    return {
      source: "visual",
      spec: visualSpec(draft.model, draft, family, otherMetadata(parsed.spec), layer),
    };
  }
  const spec = withoutModel(parsed.spec);
  // A style made in the form stays one while the form can read the edited JSON, as
  // it does when the Visual tab is opened. One it only read keeps its layers as typed.
  const visual = readModel(style.spec.metadata) !== null || (draft.model && !draft.storedLayers);
  const state = visual ? visualState(spec, family, sourceLayers, layer) : null;
  if (state?.kind === "model") {
    return { source: "visual", spec: modelToSpec(state.model, family, spec.metadata, layer) };
  }
  return { source: "json", spec };
}

/**
 * Whether the JSON's `karta:editor` was edited by hand to say something else
 * than its layers: it is written from the layers, so that edit would be dropped.
 */
export function editorEditIgnored(
  draft: Draft,
  family: GeometryFamily,
  sourceLayers?: string[],
  layer?: MapFilterLayer | null,
): boolean {
  if (draft.jsonText === draft.jsonBaseline) return false;
  const parsed = parseSpec(draft.jsonText, { sourceLayers });
  const edited = parsed.ok ? parsed.spec.metadata?.[EDITOR_KEY] : undefined;
  if (!parsed.ok || edited === undefined) return false;
  const text = canonicalJson(edited);
  const before = (JSON.parse(draft.jsonBaseline) as StyleSpec).metadata?.[EDITOR_KEY];
  if (before !== undefined && canonicalJson(before) === text) return false;
  const state = visualState(withoutModel(parsed.spec), family, sourceLayers, layer);
  return state.kind !== "model" || canonicalJson(state.model) !== text;
}

/** The draft with other legend settings; unchanged while its JSON does not parse. */
export function withDraftLegend(
  draft: Draft,
  settings: LegendSettings | null,
  sourceLayers?: string[],
): Draft {
  if (draft.mode === "visual" && draft.model) {
    return { ...draft, metadata: legendMetadata(draft.metadata, settings), edited: true };
  }
  const parsed = parseSpec(draft.jsonText, { sourceLayers });
  if (!parsed.ok) return draft;
  return { ...draft, jsonText: prettyJson(withLegend(parsed.spec, settings)), edited: true };
}

/** The draft of a style while it is edited, visually or as JSON. */
export function useStyleDraft({
  style,
  family,
  sourceLayers,
  layer,
  onEdit,
}: {
  /** The style as it is stored. */
  style: Pick<Style, "spec">;
  family: GeometryFamily;
  sourceLayers?: string[] | undefined;
  /** The layer the style draws: a drawing's filter is written for its attributes (D-229). */
  layer?: MapFilterLayer | undefined;
  onEdit?: (() => void) | undefined;
}) {
  const [draft, setDraft] = useState<Draft>(() =>
    initialDraft(style, family, undefined, sourceLayers, layer),
  );
  const [switchError, setSwitchError] = useState<string | null>(null);
  // The drawings hidden while working: for the preview only, never saved.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  // Numbers that are typed and aren't in the draft yet; a loaded style takes them away.
  const [typing, setTyping] = useState(false);
  const [loads, setLoads] = useState(0);
  const unfinished = useMemo(() => ({ loads, onTyping: setTyping }), [loads]);
  const result = useMemo(
    () => draftSpec(draft, style, family, sourceLayers, layer),
    [draft, style, family, sourceLayers, layer],
  );
  const candidate = "spec" in result ? result.spec : null;

  // The preview: the draft's layers, or the last ones that parsed.
  const candidateKey = candidate ? canonicalJson(candidate.layers) : null;
  const [preview, setPreview] = useState<StyleLayer[]>(style.spec.layers);
  // biome-ignore lint/correctness/useExhaustiveDependencies: candidateKey stands for candidate's layers.
  useEffect(() => {
    if (candidate) setPreview(candidate.layers);
  }, [candidateKey]);

  // The legend reads the draft's metadata at once, or the last that parsed.
  const lastSpec = useRef(style.spec);
  if (candidate) lastSpec.current = candidate;
  const legendSettings = readLegendSettings(lastSpec.current.metadata?.[LEGEND_KEY]);

  const jsonEdited = draft.jsonText !== draft.jsonBaseline;
  const parsed = useMemo(
    () => parseSpec(draft.jsonText, { sourceLayers }),
    [draft.jsonText, sourceLayers],
  );

  function update(change: Partial<Draft>) {
    onEdit?.();
    // "Fix the JSON" has been done.
    if (change.jsonText !== undefined && parseSpec(change.jsonText, { sourceLayers }).ok) {
      setSwitchError(null);
    }
    setDraft((current) => ({ ...current, ...change, edited: true }));
  }

  function switchTo(mode: Mode) {
    setSwitchError(null);
    if (mode === draft.mode) return;
    if (mode === "json") {
      if (draft.model) {
        // Write the JSON from the model, so it shows what the visual editor makes.
        const text = prettyJson(visualSpec(draft.model, draft, family, draft.metadata, layer));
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
    const metadata = otherMetadata(parsed.spec);
    if (draft.model && onlyLegendEdited(draft, parsed.spec)) {
      setDraft((current) => ({ ...current, mode, metadata }));
      return;
    }
    // Edited JSON: its karta:editor no longer describes the layers.
    const state = visualState(withoutModel(parsed.spec), family, sourceLayers, layer);
    if (state.kind === "model") {
      const text = prettyJson(modelToSpec(state.model, family, metadata, layer));
      setDraft((current) => ({
        ...current,
        mode,
        model: state.model,
        inferred: true,
        storedLayers: null,
        metadata,
        jsonText: text,
        jsonBaseline: text,
      }));
    } else {
      setDraft((current) => ({
        ...current,
        mode,
        model: null,
        inferred: false,
        storedLayers: null,
      }));
    }
  }

  function startVisual() {
    const model: EditorModel = sourceLayers
      ? { ...defaultModel(family), sourceLayer: sourceLayers[0] ?? null }
      : defaultModel(family);
    setHidden(new Set());
    // The JSON's metadata, edited or not: starting over replaces the layers only.
    const metadata = otherMetadata(parsed.ok ? parsed.spec : style.spec);
    const text = prettyJson(modelToSpec(model, family, metadata, layer));
    update({
      model,
      inferred: false,
      storedLayers: null,
      metadata,
      mode: "visual",
      jsonText: text,
      jsonBaseline: text,
    });
  }

  // What the map shows: the preview, without the drawings hidden in the form.
  const visual = draft.mode === "visual" ? draft.model : null;
  const shownKey = visual && hidden.size > 0 ? [...hidden].sort().join(" ") : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the keys stand for the model's layers and the hidden drawings.
  const mapLayers = useMemo(
    () =>
      visual && shownKey !== null ? modelToLayers(visual, family, { layer, hidden }) : preview,
    [preview, shownKey, candidateKey],
  );

  return {
    draft,
    result,
    candidate,
    preview,
    /** The preview as the map draws it: without the drawings hidden while working. */
    mapLayers,
    hidden,
    /** Hides a drawing on the preview, or shows it again. Nothing of it is saved. */
    setDrawingHidden(id: string, hide: boolean) {
      setHidden((current) => {
        const next = new Set(current);
        if (hide) next.add(id);
        else next.delete(id);
        return next;
      });
    },
    parsed,
    legendSettings,
    /** A number is typed that isn't in the draft yet. */
    typing,
    unfinished,
    switchError,
    switchTo,
    startVisual,
    update,
    /** Starts over from a stored style, in the same mode. */
    load(next: Pick<Style, "spec">) {
      setDraft(initialDraft(next, family, draft.mode, sourceLayers, layer));
      setSwitchError(null);
      setLoads((count) => count + 1);
    },
    changeModel(change: (model: EditorModel) => EditorModel) {
      onEdit?.();
      setDraft((current) =>
        current.model
          ? { ...current, model: change(current.model), storedLayers: null, edited: true }
          : current,
      );
    },
    changeLegend(settings: LegendSettings | null) {
      onEdit?.();
      setDraft((current) => withDraftLegend(current, settings, sourceLayers));
    },
  };
}

/** The controls of a style, in either mode, and its legend. */
export function StyleControls({
  editing,
  layer,
  family,
  sourceLayers,
  fonts,
  fields,
  getImage,
  disabled,
  visual,
  canHide = true,
}: {
  /** Whether the preview beside the form shows `editing.mapLayers`, so that a drawing can be hidden. */
  canHide?: boolean;
  editing: ReturnType<typeof useStyleDraft>;
  layer: Layer;
  family: GeometryFamily;
  sourceLayers?: string[] | undefined;
  fonts: string[];
  fields: FieldView[];
  getImage: GetImage;
  disabled: boolean;
  /** The stored style has visual settings, which JSON edits would remove. */
  visual: boolean;
}) {
  const { draft, candidate, parsed } = editing;
  return (
    <>
      {editing.switchError && <Alert>{editing.switchError}</Alert>}
      {draft.mode === "visual" ? (
        draft.model ? (
          <>
            {draft.inferred && draft.storedLayers && (
              <Alert tone="info">
                This style has no visual settings yet; they were read from its layers. Saving from
                the visual editor rewrites the layers.
              </Alert>
            )}
            <Unfinished value={editing.unfinished}>
              <VisualEditor
                layer={layer}
                sourceLayers={sourceLayers}
                family={family}
                model={draft.model}
                fonts={fonts}
                disabled={disabled}
                hidden={editing.hidden}
                onHide={canHide ? editing.setDrawingHidden : undefined}
                onChange={editing.changeModel}
              />
            </Unfinished>
          </>
        ) : (
          <JsonOnlyNotice
            spec={candidate ?? { layers: editing.preview }}
            reasons={jsonOnlyReasons(candidate ?? { layers: editing.preview }, family, layer)}
            canManage={!disabled}
            onStart={editing.startVisual}
          />
        )
      ) : (
        <JsonEditor
          text={draft.jsonText}
          ownSourceLayer={sourceLayers !== undefined}
          error={parsed.ok ? null : parsed.error}
          disabled={disabled}
          visual={draft.model !== null || visual}
          ignored={editorEditIgnored(draft, family, sourceLayers, layer)}
          onChange={(jsonText) => editing.update({ jsonText })}
        />
      )}
      {draft.mode === "visual" && draft.model && draft.model.drawings.length > 1 && (
        // Below here nothing is one drawing's.
        <h3 className="border-t border-neutral-200 pt-4 text-sm font-semibold text-neutral-900">
          The whole style
        </h3>
      )}
      <LegendSection
        layers={editing.preview}
        settings={editing.legendSettings}
        fields={fields}
        getImage={getImage}
        disabled={disabled || candidate === null}
        note={!disabled && candidate === null ? "Fix the JSON to change the legend." : undefined}
        onChange={editing.changeLegend}
      />
    </>
  );
}

export function StyleEditor({
  layer,
  style,
  family,
  canManage,
  onSaved,
  onDirtyChange,
  sourceLayers,
  menu,
}: {
  layer: Layer;
  style: Style;
  family: GeometryFamily;
  canManage: boolean;
  /** The style's "⋯" menu, shown in the toolbar. */
  menu?: ReactNode;
  /** A remote vector layer's source layers (D-095); undefined for other layers. */
  sourceLayers?: string[] | undefined;
  onSaved: (style: Style) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [saved, setSaved] = useState(style);
  const [fonts, setFonts] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ title: string; message: string } | null>(null);
  const [confirmJsonOnly, setConfirmJsonOnly] = useState(false);

  const editing = useStyleDraft({
    style: saved,
    family,
    sourceLayers,
    layer,
    onEdit: () => setSaveError(null),
  });
  const { draft, result, candidate } = editing;
  const dirty =
    draft.edited && (candidate === null || canonicalJson(candidate) !== canonicalJson(saved.spec));
  const { dialog: leaveDialog } = useUnsavedChangesGuard(dirty || editing.typing);

  const stored = useSavedStyle({
    style,
    saved,
    dirty,
    setSaved,
    show: (next) => {
      setSaved(next);
      editing.load(next);
      setSaveError(null);
    },
    onSaved,
  });

  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  const [map, setMap] = useState<MapLibreMap | null>(null);
  const getImage = useMapImages(map);

  const storedIsVisual = readModel(saved.spec.metadata) !== null;
  function discard() {
    editing.load(saved);
    setSaveError(null);
  }

  async function save() {
    if (!candidate) return;
    setConfirmJsonOnly(false);
    setSaving(true);
    setSaveError(null);
    try {
      const response = await stored.save(candidate);
      setSaved(response.style);
      editing.load(response.style);
      toast.success("Saved. Maps using this style pick it up within a minute.");
      // A mistyped field in the JSON draws nothing by it, and says nothing (D-237).
      for (const warning of response.warnings ?? []) toast.warning(warning);
      onSaved(response.style);
    } catch (error) {
      if (stored.refuse(error)) return;
      if (error instanceof ApiError && error.code === "invalid_style") {
        setSaveError({ title: "The style is not valid", message: error.message });
      } else {
        // An invalid style is shown beside the editor, to be fixed; any other failure is a toast.
        toast.error(
          error instanceof ApiError ? error.message : "Something went wrong. Try again.",
          "The style could not be saved",
        );
      }
    } finally {
      setSaving(false);
    }
  }

  function requestSave() {
    // Leaving a field puts a right number into the draft; a wrong one is not saved as something else.
    if (showUnfinished("The style is not saved")) return;
    if (result.source === "json" && storedIsVisual) setConfirmJsonOnly(true);
    else void save();
  }

  const fields = useMemo(() => fieldViews(layer), [layer]);
  const fontList = fonts && fonts.length > 0 ? fonts : BUNDLED_FONTS;
  const willBeJsonOnly =
    result.source === "json" &&
    "spec" in result &&
    (storedIsVisual || draft.model !== null) &&
    visualState(withoutModel(result.spec), family, sourceLayers, layer).kind === "json-only";

  return (
    <>
      <EditorFrame
        modeSwitch={
          <ModeSwitch
            current={draft.mode}
            onSelect={editing.switchTo}
            visualIcon={<LuPalette className="size-4" aria-hidden />}
          />
        }
        status={
          dirty || editing.typing
            ? `Unsaved changes${willBeJsonOnly ? " — saving from JSON makes this style JSON-only" : ""}.`
            : undefined
        }
        save={
          canManage
            ? {
                // What the edits started from is not the saved style any more.
                onDiscard: stored.changed ? stored.load : discard,
                canDiscard: draft.edited || editing.typing,
                onSave: requestSave,
                canSave: (dirty || editing.typing) && candidate !== null && !stored.changed,
                saving: saving || stored.loading,
              }
            : undefined
        }
        menu={menu}
        map={
          <div className="relative h-full">
            <LayerMap
              slug={layer.slug}
              styleId={saved.id}
              previewLayers={editing.mapLayers}
              fields={fields}
              popupTitle={layer.popupTitle ?? null}
              onMapReady={setMap}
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
            {/* The zoom a drawing is drawn from is typed beside this map (D-229). */}
            <MapReadout map={map} small />
          </div>
        }
        mapNote="The preview shows unsaved changes; other clients see the saved style."
      >
        {stored.notice}
        {saveError && (
          <Alert title={saveError.title}>
            <p className="font-mono text-xs whitespace-pre-wrap">{saveError.message}</p>
          </Alert>
        )}
        <PreviewMap value={map}>
          <StyleControls
            editing={editing}
            layer={layer}
            family={family}
            sourceLayers={sourceLayers}
            fonts={fontList}
            fields={fields}
            getImage={getImage}
            disabled={!canManage}
            visual={storedIsVisual}
          />
        </PreviewMap>
      </EditorFrame>

      <ConfirmDialog
        open={confirmJsonOnly}
        onOpenChange={setConfirmJsonOnly}
        title="Save as a JSON-only style?"
        confirmLabel="Save from JSON"
        busy={saving}
        onConfirm={() => void save()}
      >
        <p>
          This style was made in the visual editor, which can't read your JSON edits.
          {candidate && jsonOnlyReasons(candidate, family, layer).map((reason) => ` ${reason}`)}{" "}
          Saving them removes its visual settings: from then on it can only be edited as JSON,
          unless you start a new visual style, which replaces the layers.
        </p>
      </ConfirmDialog>
      {leaveDialog}
    </>
  );
}

/** Visual or JSON: the editor's segmented mode switch (Base UI RadioGroup). */
export function ModeSwitch({
  current,
  onSelect,
  visualIcon,
}: {
  current: Mode;
  onSelect: (mode: Mode) => void;
  visualIcon: React.ReactNode;
}) {
  return (
    <RadioGroup
      aria-label="Editor mode"
      value={current}
      onValueChange={onSelect}
      className={SEGMENTS}
    >
      <Radio variant="segment" value="visual" icon={visualIcon} label="Visual" />
      <Radio
        variant="segment"
        value="json"
        icon={<LuBraces className="size-4" aria-hidden />}
        label="JSON"
      />
    </RadioGroup>
  );
}

function JsonOnlyNotice({
  spec,
  reasons,
  canManage,
  onStart,
}: {
  spec: StyleSpec;
  /** Why the form can't read it, a sentence each; empty where that isn't known. */
  reasons: string[];
  canManage: boolean;
  onStart: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="space-y-3">
      <Alert tone="info" title="This style is JSON-only">
        {reasons.length > 0
          ? `${reasons.join(" ")} So it is edited in the JSON mode.`
          : "Its layers are more than the visual editor can show, so it is edited in the JSON mode."}
        {canManage && " You can also start a visual style, which replaces its layers."}
      </Alert>
      {canManage && (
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
  ignored = false,
  help,
}: {
  /** The JSON's `karta:editor` was edited, which is not read. */
  ignored?: boolean;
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
          The visual editor keeps what it can read. If it can't read your change, the style becomes
          JSON-only when you save.
        </Alert>
      )}
      {ignored && !disabled && (
        <Alert tone="warning">
          The settings under <span className="font-mono text-xs">{EDITOR_KEY}</span> are written
          from the layers. Change the layers instead.
        </Alert>
      )}
      <Field.Root invalid={Boolean(error)} className="space-y-2">
        <Field.Label className="block text-sm font-medium text-neutral-800">Style JSON</Field.Label>
        <Field.Description className="text-xs text-neutral-500">
          {help ??
            (ownSourceLayer ? (
              <>
                <span className="font-mono">{"{ layers, metadata? }"}</span>: MapLibre style layers
                without <span className="font-mono">source</span>; each names its{" "}
                <span className="font-mono">source-layer</span>. The server checks them when you
                save.
              </>
            ) : (
              <>
                <span className="font-mono">{"{ layers, metadata? }"}</span>: MapLibre style layers
                without <span className="font-mono">source</span> or{" "}
                <span className="font-mono">source-layer</span>. The server checks them against the
                MapLibre style spec when you save.
              </>
            ))}
        </Field.Description>
        <Field.Control
          render={
            <textarea
              value={text}
              readOnly={disabled}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              rows={24}
              onChange={(event) => onChange(event.target.value)}
            />
          }
          className={
            "w-full rounded-md border bg-surface px-3 py-2 font-mono text-xs leading-5 text-neutral-900 focus:border-primary-600 focus:outline-2 focus:outline-primary-600/30 read-only:bg-neutral-50 " +
            (error ? "border-red-500" : "border-neutral-300")
          }
        />
        <Field.Error match={Boolean(error)} role="alert" className="text-xs text-red-600">
          {error}
        </Field.Error>
      </Field.Root>
    </div>
  );
}
