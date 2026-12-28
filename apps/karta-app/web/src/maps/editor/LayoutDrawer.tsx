/**
 * The Layout drawer of the map editor (D-203): the panels and blocks of the map's
 * page as a list, and one level deeper the settings of the chosen one. All that
 * dragging on the page can do is here too, for the keyboard.
 */
import {
  type BlockType,
  hasPage,
  type MapDesign,
  type PageBlock,
  type PageDesign,
  type PanelPlace,
} from "@karta/job-types/map-page";
import { useEffect, useRef, useState } from "react";
import type { IconType } from "react-icons";
import {
  LuArrowDown,
  LuArrowLeft,
  LuArrowUp,
  LuBookmark,
  LuBraces,
  LuChartColumn,
  LuCopy,
  LuFilter,
  LuGlobe,
  LuGripVertical,
  LuHash,
  LuHeading,
  LuImage,
  LuLayers,
  LuList,
  LuMinus,
  LuMousePointerClick,
  LuPlus,
  LuRotateCcw,
  LuRuler,
  LuSearch,
  LuText,
  LuTrash2,
  LuWrench,
} from "react-icons/lu";
import type { Basemap } from "../../api/types.ts";
import { cx } from "../../layers/shared.tsx";
import { PageContext, type PageData } from "../../page/context.ts";
import { insideLook } from "../../page/look.ts";
import {
  ActionsMenu,
  Alert,
  Button,
  Collapsible,
  ConfirmDialog,
  IconButton,
  MenuButton,
} from "../../ui/index.tsx";
import { useReorderRows } from "../../ui/useReorder.ts";
import { BlockSettings } from "./BlockSettings.tsx";
import { CopyDesignDialog } from "./CopyDesignDialog.tsx";
import { DesignJsonDialog } from "./DesignJsonDialog.tsx";
import type { DataSource } from "./dataSource.ts";
import {
  addPanel,
  BLOCK_NAMES,
  blockHint,
  changeDesign,
  copyPanel,
  findBlock,
  findPanel,
  idProblem,
  MAX_BLOCKS,
  MAX_PANELS,
  newBlock,
  PLACE_NAMES,
  panelName,
  placeBlock,
  removeBlock,
  removePanel,
  renameId,
  stepBlock,
  stepPanel,
  updateBlock,
  updatePanel,
  usualDesign,
} from "./design.ts";
import { LAYOUTS, type ReadyLayout } from "./layouts.ts";
import { PanelSettings } from "./PanelSettings.tsx";

export interface LayoutDrawerProps {
  /** What the page is drawn from: a chart's settings ask it for the values (D-233). */
  page?: PageData | null;
  mapId: string;
  design: MapDesign | null;
  /** The id of the chosen panel or block; null for the list. */
  selected: string | null;
  onSelect: (id: string | null) => void;
  /** `what` joins quick changes of one thing into one undo step. */
  onChange: (design: MapDesign | null, what?: string) => void;
  /** The map's layers, top first. */
  layers: readonly { id: string; title: string }[];
  /** Those with rows for numbers, charts and filters. */
  sources: readonly DataSource[];
  basemaps: readonly Basemap[];
  /** By block id. */
  errors: Record<string, string> | undefined;
}

export function LayoutDrawer(props: LayoutDrawerProps) {
  const { design: whole, selected, onSelect, onChange, errors } = props;
  const design = hasPage(whole) ? whole : null;
  const [json, setJson] = useState(false);
  const [copying, setCopying] = useState(false);
  const [removing, setRemoving] = useState(false);
  /** The id a part was just given: its field takes the keyboard when it is drawn anew. */
  const renamed = useRef<string | null>(null);
  /** Old and new ids, so that the part stays chosen when a rename is undone or redone. */
  const renames = useRef<[string, string][]>([]);
  const rename = (kind: "panel" | "block", from: string, to: string) => {
    if (!hasPage(whole)) return;
    renames.current.push([from, to]);
    renamed.current = to;
    onChange(renameId(whole, kind, from, to));
    onSelect(to);
  };
  const lost =
    hasPage(whole) && selected && !findBlock(whole, selected) && !findPanel(whole, selected)
      ? selected
      : null;
  useEffect(() => {
    renamed.current = null;
    if (!lost || !hasPage(whole)) return;
    const has = (id: string) => Boolean(findBlock(whole, id) ?? findPanel(whole, id));
    const other = renames.current
      .flatMap(([from, to]) => (from === lost ? [to] : to === lost ? [from] : []))
      .findLast(has);
    if (other) onSelect(other);
  });
  const jsonDialog = json && (
    <DesignJsonDialog
      design={whole ?? usualDesign()}
      onClose={() => setJson(false)}
      onApply={(next) => {
        onSelect(null);
        onChange(next);
        setJson(false);
      }}
    />
  );
  const copyDialog = copying && (
    <CopyDesignDialog
      mapId={props.mapId}
      layerIds={props.layers.map((layer) => layer.id)}
      onClose={() => setCopying(false)}
      onApply={(next) => {
        onSelect(null);
        const { views, limits, flight } = whole ?? {};
        onChange(changeDesign(next, { views, limits, flight }));
        setCopying(false);
      }}
    />
  );
  /** Its look comes with a layout; without one, the page keeps what it has. */
  const start = ({ panels, look }: ReadyLayout) => {
    onSelect(null);
    onChange(changeDesign(whole, look ? { panels, look } : { panels }));
  };
  if (!design) {
    return (
      <div className="space-y-6">
        <p className="text-sm text-neutral-700">
          Visitors see this map on Karta's standard page. Make one of its own: choose where to
          start, then move, add and take away whatever you like. They see it once you save.
        </p>
        <ReadyLayouts sources={props.sources} onChoose={start} first />
        <section aria-labelledby="bring-layout" className="space-y-2">
          <h3 id="bring-layout" className="text-sm font-semibold text-neutral-900">
            Or bring one
          </h3>
          <div className="grid grid-cols-2 gap-2">
            <StartCard
              name="From another map"
              hint="Copy its design and pictures"
              onClick={() => setCopying(true)}
            />
            <StartCard
              name="From JSON"
              hint="Paste a design you have as text"
              onClick={() => setJson(true)}
            />
          </div>
        </section>
        {jsonDialog}
        {copyDialog}
      </div>
    );
  }

  const found = findBlock(design, selected);
  if (found) {
    const { panel, block } = found;
    return (
      <Deeper
        label={BLOCK_NAMES[block.type]}
        back={panelName(panel)}
        onBack={() => onSelect(panel.id)}
        onDelete={() => {
          onSelect(panel.id);
          onChange(removeBlock(design, block.id));
        }}
      >
        <PageContext value={props.page ?? null}>
          <BlockSettings
            key={block.id}
            mapId={props.mapId}
            block={block}
            panels={design.panels}
            look={insideLook(design.look ?? {}, panel.look ?? {})}
            views={design.views ?? []}
            layers={props.layers}
            sources={props.sources}
            basemaps={props.basemaps}
            error={errors?.[block.id]}
            onChange={(change) =>
              onChange(updateBlock(design, block.id, change), `${block.id}:${Object.keys(change)}`)
            }
            onMoveTo={(id) => {
              const target = findPanel(design, id);
              if (target) onChange(placeBlock(design, block, id, target.blocks.length));
            }}
            idProblem={(id) => idProblem(design, id, block.id)}
            onRename={(id) => rename("block", block.id, id)}
            focusId={renamed.current === block.id}
          />
        </PageContext>
      </Deeper>
    );
  }

  const panel = findPanel(design, selected);
  if (panel) {
    return (
      <Deeper
        label={panelName(panel)}
        back="All panels"
        onBack={() => onSelect(null)}
        onDelete={() => {
          onSelect(null);
          onChange(removePanel(design, panel.id));
        }}
        onCopy={
          design.panels.length < MAX_PANELS
            ? () => {
                const copy = copyPanel(design, panel.id);
                onChange(copy.design);
                onSelect(copy.id);
              }
            : undefined
        }
      >
        <BlockList {...props} design={design} panelIds={[panel.id]} />
        <AddBlock
          full={panel.blocks.length >= MAX_BLOCKS}
          offers={(type) => newBlock(type, props.sources) !== null}
          onAdd={(type) => {
            const block = newBlock(type, props.sources);
            if (!block) return;
            onChange(placeBlock(design, block, panel.id, panel.blocks.length));
            onSelect(block.id);
          }}
        />
        <PanelSettings
          key={panel.id}
          panel={panel}
          pageLook={design.look}
          onChange={(change) =>
            onChange(updatePanel(design, panel.id, change), `${panel.id}:${Object.keys(change)}`)
          }
          idProblem={(id) => idProblem(design, id, panel.id)}
          onRename={(id) => rename("panel", panel.id, id)}
          focusId={renamed.current === panel.id}
        />
      </Deeper>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-neutral-500">
        Click a part of the page to change it, or drag it elsewhere. In this list, Alt+Up and
        Alt+Down move a row.
      </p>
      {errors && <Alert tone="error">A block leads to an address that can't be used.</Alert>}
      <BlockList {...props} design={design} panelIds={design.panels.map((item) => item.id)} heads />
      <div className="flex gap-2">
        <Button
          className="flex-1"
          disabled={design.panels.length >= MAX_PANELS}
          onClick={() => {
            const next = addPanel(design, freePlace(design));
            onChange(next.design);
            onSelect(next.id);
          }}
        >
          <LuPlus className="size-4" aria-hidden />
          Add panel
        </Button>
        <ActionsMenu
          label="More for this layout"
          items={[
            {
              label: "Copy from another map",
              icon: <LuCopy className="size-4" aria-hidden />,
              onSelect: () => setCopying(true),
            },
            {
              label: "Edit as JSON",
              icon: <LuBraces className="size-4" aria-hidden />,
              onSelect: () => setJson(true),
            },
            {
              label: "Back to the standard page",
              icon: <LuRotateCcw className="size-4" aria-hidden />,
              danger: true,
              onSelect: () => setRemoving(true),
            },
          ]}
        />
      </div>
      <ReadyLayouts sources={props.sources} onChoose={start} />
      {jsonDialog}
      {copyDialog}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Back to the standard page?"
        confirmLabel="Remove my panels"
        tone="danger"
        onConfirm={() => {
          setRemoving(false);
          onSelect(null);
          onChange(changeDesign(design, { panels: undefined }));
        }}
      >
        <p>
          Visitors see the map on Karta's standard page again, in the look you gave it, once you
          save. This removes your panels; Undo brings them back.
        </p>
      </ConfirmDialog>
    </div>
  );
}

/** One way to start a page. */
function StartCard({ name, hint, onClick }: { name: string; hint: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-full w-full flex-col rounded-md border border-neutral-300 bg-surface px-2.5 py-1.5 text-left hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-primary-600"
    >
      <span className="text-sm font-medium text-neutral-900">{name}</span>
      <span className="text-xs text-neutral-500">{hint}</span>
    </button>
  );
}

/** Undo brings back what a layout replaces, so it asks nothing. */
function ReadyLayouts({
  sources,
  first = false,
  onChoose,
}: {
  sources: readonly DataSource[];
  /** The map has no page of its own yet. */
  first?: boolean;
  onChoose: (layout: ReadyLayout) => void;
}) {
  const cards = (
    <ul className="grid grid-cols-2 gap-2">
      {LAYOUTS.map(({ name, hint, hintAtFirst = hint, make }) => (
        // The last, Empty, stands alone in its row.
        <li key={name} className="odd:last:col-span-2">
          <StartCard
            name={name}
            hint={first ? hintAtFirst : hint}
            onClick={() => onChoose(make(sources))}
          />
        </li>
      ))}
    </ul>
  );
  if (!first) {
    return (
      <Collapsible
        summary="Start again from another page"
        className="border-t border-neutral-200 pt-3"
        triggerClassName="text-sm font-semibold text-neutral-900"
      >
        <p className="mb-2 text-xs text-neutral-500">
          It takes the place of the panels you have. Undo brings them back.
        </p>
        {cards}
      </Collapsible>
    );
  }
  return (
    <section aria-labelledby="ready-layouts" className="space-y-1.5">
      <h3 id="ready-layouts" className="text-sm font-semibold text-neutral-900">
        Start with a page
      </h3>
      {cards}
    </section>
  );
}

/** A place where nothing stands yet. */
const freePlace = (design: PageDesign): PanelPlace =>
  (["bottom-left", "bottom-right", "top", "bottom", "left", "right"] as const).find(
    (place) => !design.panels.some((panel) => panel.place === place),
  ) ?? "center";

function Deeper({
  label,
  back,
  onBack,
  onDelete,
  onCopy,
  children,
}: {
  label: string;
  back: string;
  onBack: () => void;
  onDelete: () => void;
  onCopy?: (() => void) | undefined;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-4">
      <div>
        <button
          type="button"
          onClick={onBack}
          className="flex max-w-full items-center gap-1 rounded text-xs text-neutral-600 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
        >
          <LuArrowLeft className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{back}</span>
        </button>
        <div className="mt-1 flex items-center gap-1">
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-neutral-900">
            {label}
          </h3>
          {onCopy && (
            <IconButton label="Copy this panel" onClick={onCopy}>
              <LuCopy className="size-4" aria-hidden />
            </IconButton>
          )}
          <IconButton label="Delete" onClick={onDelete}>
            <LuTrash2 className="size-4" aria-hidden />
          </IconButton>
        </div>
      </div>
      {children}
    </div>
  );
}

/** All but the hidden one, which only the server makes. */
type Offered = Exclude<BlockType, "closed">;
const BLOCK_ICONS: Record<Offered, IconType> = {
  title: LuHeading,
  text: LuText,
  picture: LuImage,
  button: LuMousePointerClick,
  layers: LuLayers,
  legend: LuList,
  search: LuSearch,
  basemaps: LuGlobe,
  views: LuBookmark,
  number: LuHash,
  chart: LuChartColumn,
  filter: LuFilter,
  tools: LuWrench,
  scale: LuRuler,
  divider: LuMinus,
};

/** The blocks as the menu offers them, in two columns; a test sees that none is missing. */
export const BLOCK_GROUPS: { label: string; types: Offered[] }[][] = [
  [
    { label: "Words and pictures", types: ["title", "text", "picture", "button", "divider"] },
    { label: "Data", types: ["number", "chart", "filter"] },
  ],
  [
    {
      label: "Map",
      types: ["layers", "legend", "search", "basemaps", "views", "tools", "scale"],
    },
  ],
];

function AddBlock({
  full,
  offers,
  onAdd,
}: {
  full: boolean;
  /** Not a chart where no layer has a field for one. */
  offers: (type: BlockType) => boolean;
  onAdd: (type: BlockType) => void;
}) {
  if (full) return <p className="text-xs text-neutral-500">This panel is full.</p>;
  return (
    <div className="space-y-1.5">
      <MenuButton
        columns={BLOCK_GROUPS.map((groups) =>
          groups
            .map(({ label, types }) => ({
              label,
              items: types.filter(offers).map((type) => {
                const Icon = BLOCK_ICONS[type];
                return {
                  label: BLOCK_NAMES[type],
                  icon: <Icon className="size-4 shrink-0 text-neutral-500" aria-hidden />,
                  onSelect: () => onAdd(type),
                };
              }),
            }))
            .filter((group) => group.items.length > 0),
        )}
      >
        <LuPlus className="size-4" aria-hidden />
        Add a block
      </MenuButton>
      {!offers("number") && (
        <p className="text-xs text-neutral-500">
          Numbers, charts and filters need a layer with rows, not a picture or a remote one.
        </p>
      )}
    </div>
  );
}

/** Panels with their blocks, or the blocks of one panel; moved by dragging or the keyboard. */
function BlockList({
  design,
  panelIds,
  heads = false,
  selected,
  errors,
  onSelect,
  onChange,
}: Pick<LayoutDrawerProps, "selected" | "errors" | "onSelect" | "onChange"> & {
  design: PageDesign;
  panelIds: readonly string[];
  /** With the panels' own rows. */
  heads?: boolean;
}) {
  const nameOf = (id: string) => {
    const panel = findPanel(design, id);
    const block = findBlock(design, id)?.block;
    return panel ? panelName(panel) : block ? BLOCK_NAMES[block.type] : "";
  };
  const rows = useReorderRows<HTMLUListElement>({
    step: (id, by) => {
      const next = findPanel(design, id) ? stepPanel(design, id, by) : stepBlock(design, id, by);
      if (!next) return null;
      onChange(next);
      return `${nameOf(id)} moved ${by < 0 ? "up" : "down"}.`;
    },
    drop: (id, targetId) => {
      const next = dropRow(design, id, targetId);
      if (!next) return null;
      onChange(next);
      return `${nameOf(id)} moved.`;
    },
  });
  const row = (id: string, name: string, hint: string | null, isPanel: boolean) => (
    <div
      className={cx(
        "flex items-center gap-1 rounded-md py-1 pr-1",
        rows.isDropTarget(id) && "outline-2 outline-primary-600",
        selected === id && "bg-primary-50",
      )}
    >
      <button
        type="button"
        aria-label={`Move ${name}`}
        className="cursor-grab rounded p-1 text-neutral-400 hover:text-neutral-700 focus-visible:outline-2 focus-visible:outline-primary-600"
        {...rows.handleProps(id)}
      >
        <LuGripVertical className="size-4" aria-hidden />
      </button>
      <button
        type="button"
        onClick={() => onSelect(id)}
        className="min-w-0 flex-1 rounded text-left focus-visible:outline-2 focus-visible:outline-primary-600"
      >
        <span className={cx("block truncate text-sm text-neutral-900", isPanel && "font-medium")}>
          {name}
        </span>
        {hint && <span className="block truncate text-xs text-neutral-500">{hint}</span>}
        {errors?.[id] && <span className="block text-xs text-red-600">Has something to fix</span>}
      </button>
      <IconButton label={`Move ${name} up`} onClick={() => rows.step(id, -1)}>
        <LuArrowUp className="size-3.5" aria-hidden />
      </IconButton>
      <IconButton label={`Move ${name} down`} onClick={() => rows.step(id, 1)}>
        <LuArrowDown className="size-3.5" aria-hidden />
      </IconButton>
    </div>
  );
  const blockRow = (block: PageBlock) => (
    <li key={block.id} {...rows.rowProps(block.id)}>
      {row(block.id, BLOCK_NAMES[block.type], blockHint(block), false)}
    </li>
  );
  const shown = design.panels.filter((panel) => panelIds.includes(panel.id));
  return (
    <>
      <ul ref={rows.listRef} aria-label={heads ? "Panels" : "Blocks"} className="space-y-1">
        {shown.map((panel) =>
          heads ? (
            <li key={panel.id} className="rounded-md border border-neutral-200 bg-surface/60">
              <div {...rows.rowProps(panel.id)}>
                {row(panel.id, panelName(panel), PLACE_NAMES[panel.place], true)}
              </div>
              {panel.blocks.length > 0 && (
                <ul aria-label={`Blocks of ${panelName(panel)}`} className="pb-1 pl-5">
                  {panel.blocks.map(blockRow)}
                </ul>
              )}
            </li>
          ) : (
            panel.blocks.map(blockRow)
          ),
        )}
      </ul>
      {heads && shown.length === 0 && (
        <p className="text-sm text-neutral-600">The page is empty: only the map shows.</p>
      )}
      <p aria-live="polite" className="sr-only">
        {rows.announcement}
      </p>
    </>
  );
}

/** A row dropped on another: before it, or after it when it came from above. */
export function dropRow(design: PageDesign, id: string, targetId: string): PageDesign | null {
  const dragged = findPanel(design, id);
  if (dragged) {
    const onto = findPanel(design, targetId) ?? findBlock(design, targetId)?.panel;
    if (!onto || onto === dragged) return null;
    const to = design.panels.indexOf(onto);
    const rest = design.panels.filter((panel) => panel !== dragged);
    return { ...design, panels: rest.toSpliced(to, 0, dragged) };
  }
  const from = findBlock(design, id);
  if (!from) return null;
  const panel = findPanel(design, targetId);
  if (panel) {
    return panel !== from.panel && panel.blocks.length >= MAX_BLOCKS
      ? null
      : placeBlock(design, from.block, panel.id, 0);
  }
  const target = findBlock(design, targetId);
  if (!target || (target.panel !== from.panel && target.panel.blocks.length >= MAX_BLOCKS)) {
    return null;
  }
  return placeBlock(design, from.block, target.panel.id, target.panel.blocks.indexOf(target.block));
}
