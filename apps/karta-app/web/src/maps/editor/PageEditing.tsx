/**
 * Choosing and moving the parts of the page with the pointer (D-203). It listens
 * on the page and looks for the part under the pointer itself, so the panels need
 * to know nothing of it. For the keyboard, the Layout drawer does the same.
 *
 * A press on a block drags the block, on a panel's edge or its handle the panel. A
 * panel with a single block moves as a whole. After a click on the page, the arrow
 * keys move the panel too, until something else has the keyboard.
 */
import type { PageDesign } from "@karta/job-types/map-page";
import { type RefObject, useEffect, useRef, useState } from "react";
import { LuGripVertical } from "react-icons/lu";
import { DEFAULT_OFFSET } from "../../page/parts.tsx";
import { BLOCK_NAMES, findBlock, findPanel, panelName } from "./design.ts";
import { type Box, type Landing, landing, nudge } from "./dropPlace.ts";

/** Where a dragged block goes: into a panel, or onto the map as a panel of its own. */
export type BlockTarget = { panel: string; index: number } | Landing;

/** What an arrow key moves a panel by, in pixels, and with Shift. */
const STEP = 1;
const BIG_STEP = 10;
const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** The pointer has to go this far before a press is a drag. */
const SLACK = 4;

interface Frame extends Box {
  id: string;
}

interface Drag {
  kind: "panel" | "block";
  id: string;
  element: HTMLElement;
  start: { x: number; y: number };
  moving: boolean;
}

const boxOf = (element: Element): Box => {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return { left, top, right, bottom };
};
const holds = (box: Box, x: number, y: number) =>
  x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;

/** The topmost part of that kind under the pointer. */
function under(root: HTMLElement, kind: "panel" | "block", x: number, y: number) {
  const found = [...root.querySelectorAll<HTMLElement>(`[data-${kind}]`)].filter((element) =>
    holds(boxOf(element), x, y),
  );
  return found.at(-1) ?? null;
}

const sameBox = (a: Frame | null, b: Frame | null) => JSON.stringify(a) === JSON.stringify(b);

export function PageEditing({
  rootRef,
  design,
  phone,
  selected,
  onSelect,
  onMovePanel,
  onMoveBlock,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  design: PageDesign;
  /** On a phone, places are the sheet's: parts are chosen, not dragged. */
  phone: boolean;
  selected: string | null;
  onSelect: (id: string | null) => void;
  /** `nudged`: with an arrow key, one of many small steps. */
  onMovePanel: (id: string, to: Landing, nudged?: boolean) => void;
  onMoveBlock: (id: string, to: BlockTarget) => void;
}) {
  const latest = useRef({ design, phone, selected, onSelect, onMovePanel, onMoveBlock });
  latest.current = { design, phone, selected, onSelect, onMovePanel, onMoveBlock };
  const drag = useRef<Drag | null>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  const [hover, setHover] = useState<Frame | null>(null);
  /** Where it would land: a line between blocks, or a box on the map. */
  const [mark, setMark] = useState<Box | null>(null);
  const startHandle = useRef<(event: React.PointerEvent) => void>(() => {});

  // The frame follows its part, whatever moves it: text being typed, a font, the window.
  useEffect(() => {
    let request = 0;
    const follow = () => {
      request = requestAnimationFrame(follow);
      const root = rootRef.current;
      const { selected } = latest.current;
      const element =
        root && selected
          ? root.querySelector(`[data-panel="${selected}"], [data-block="${selected}"]`)
          : null;
      const next =
        root && element && selected ? { id: selected, ...within(boxOf(element), root) } : null;
      setFrame((before) => (sameBox(before, next) ? before : next));
    };
    follow();
    return () => cancelAnimationFrame(request);
  }, [rootRef]);

  // Chosen in the drawer, it may be out of sight.
  useEffect(() => {
    if (!selected) return;
    rootRef.current
      ?.querySelector(`[data-panel="${selected}"], [data-block="${selected}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [rootRef, selected]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const map = () => boxOf(root.querySelector(".karta-map") ?? root);
    /** Not the handle, which has its own listener. */
    const own = (event: Event) => overlay.current?.contains(event.target as Node) ?? false;

    /** Where a block dropped here goes. */
    const target = (id: string, x: number, y: number): { to: BlockTarget; mark: Box } | null => {
      const panel = under(root, "panel", x, y);
      const panelId = panel?.dataset.panel;
      if (!panel || !panelId) {
        const area = map();
        if (!holds(area, x, y)) return null;
        const box = { left: x - 40, right: x + 40, top: y - 15, bottom: y + 15 };
        return { to: landing(box, area, { x, y }), mark: box };
      }
      const others = [...panel.querySelectorAll<HTMLElement>("[data-block]")].filter(
        (element) => element.dataset.block !== id,
      );
      const place = findPanel(latest.current.design, panelId)?.place;
      const row = place === "dock-top" || place === "dock-bottom";
      const boxes = others.map(boxOf);
      const before = boxes.findIndex((box) =>
        row ? x < (box.left + box.right) / 2 : y < (box.top + box.bottom) / 2,
      );
      const shownIndex = before < 0 ? others.length : before;
      const next = others[shownIndex]?.dataset.block;
      // Blocks that don't show on this screen are in the list, but not on the page.
      const all = (findPanel(latest.current.design, panelId)?.blocks ?? []).filter(
        (block) => block.id !== id,
      );
      const index = next ? all.findIndex((block) => block.id === next) : all.length;
      const edge = boxes[shownIndex];
      const last = boxes.at(-1);
      const inner = boxOf(panel);
      const at = row
        ? (edge?.left ?? (last ? last.right + 4 : inner.left + 8))
        : (edge?.top ?? (last ? last.bottom + 4 : inner.top + 8));
      return {
        to: { panel: panelId, index },
        mark: row
          ? { left: at - 3, right: at, top: inner.top + 6, bottom: inner.bottom - 6 }
          : { left: inner.left + 8, right: inner.right - 8, top: at - 3, bottom: at },
      };
    };

    const down = (event: PointerEvent) => {
      if (own(event) || event.button !== 0) return;
      const panel = under(root, "panel", event.clientX, event.clientY);
      if (!panel) return;
      event.preventDefault();
      event.stopPropagation();
      // The arrow keys are the page's now, not the map's or a field's.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const block = under(panel, "block", event.clientX, event.clientY);
      const whole = !block || panel.querySelectorAll("[data-block]").length === 1;
      const element = whole ? panel : block;
      const id = whole ? panel.dataset.panel : block.dataset.block;
      if (!id) return;
      drag.current = {
        kind: whole ? "panel" : "block",
        id,
        element,
        start: { x: event.clientX, y: event.clientY },
        moving: false,
      };
      // The block is what was meant, even where the panel moves with it.
      latest.current.onSelect(block?.dataset.block ?? panel.dataset.panel ?? null);
    };

    startHandle.current = (event) => {
      const { selected, design } = latest.current;
      const found = findBlock(design, selected);
      const whole = !found || found.panel.blocks.length === 1;
      const id = whole ? (found?.panel.id ?? selected) : found.block.id;
      const kind = whole ? "panel" : "block";
      const element = root.querySelector<HTMLElement>(`[data-${kind}="${id}"]`);
      if (!id || !element) return;
      event.preventDefault();
      event.stopPropagation();
      const start = { x: event.clientX, y: event.clientY };
      drag.current = { kind, id, element, start, moving: false };
    };

    const move = (event: PointerEvent) => {
      const now = drag.current;
      if (!now) {
        const block = under(root, "block", event.clientX, event.clientY);
        const part = block ?? under(root, "panel", event.clientX, event.clientY);
        const id = part?.dataset.block ?? part?.dataset.panel;
        const over = part && id && holds(boxOf(root), event.clientX, event.clientY);
        const next = over ? { id, ...within(boxOf(part), root) } : null;
        root.style.cursor = next ? "pointer" : "";
        setHover((before) => (sameBox(before, next) ? before : next));
        return;
      }
      if (latest.current.phone) return;
      const by = { x: event.clientX - now.start.x, y: event.clientY - now.start.y };
      if (!now.moving && Math.hypot(by.x, by.y) < SLACK) return;
      now.moving = true;
      setHover(null);
      now.element.style.translate = `${by.x}px ${by.y}px`;
      now.element.style.opacity = "0.7";
      now.element.style.zIndex = "30";
      if (now.kind === "block") {
        const to = target(now.id, event.clientX, event.clientY);
        setMark(to && within(to.mark, root));
      } else {
        const area = map();
        const { place } = landing(boxOf(now.element), area, { x: event.clientX, y: event.clientY });
        setMark(within(markOf(place, area), root));
      }
    };

    const end = (event: PointerEvent) => {
      const now = drag.current;
      if (!now) return;
      drag.current = null;
      setMark(null);
      const box = boxOf(now.element);
      now.element.style.translate = "";
      now.element.style.opacity = "";
      now.element.style.zIndex = "";
      if (!now.moving || event.type === "pointercancel") return;
      const pointer = { x: event.clientX, y: event.clientY };
      if (now.kind === "block") {
        const to = target(now.id, pointer.x, pointer.y);
        if (to) latest.current.onMoveBlock(now.id, to.to);
        return;
      }
      const to = landing(box, map(), pointer);
      latest.current.onMovePanel(now.id, beside(latest.current.design, now.id, to));
    };

    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !drag.current?.moving) return;
      event.stopPropagation();
      const { element } = drag.current;
      drag.current = null;
      setMark(null);
      Object.assign(element.style, { translate: "", opacity: "", zIndex: "" });
    };

    /** Only where nothing else has the keyboard: the map, a field and a menu have their own arrows. */
    const arrow = (event: KeyboardEvent) => {
      const way = ARROWS[event.key];
      const { selected, design, phone } = latest.current;
      if (!way || !selected || phone || drag.current) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
      if (document.activeElement && document.activeElement !== document.body) return;
      const panel = findPanel(design, selected) ?? findBlock(design, selected)?.panel;
      const element = panel && root.querySelector(`[data-panel="${panel.id}"]`);
      if (!panel || !element) return;
      const step = event.shiftKey ? BIG_STEP : STEP;
      const { place, offset = DEFAULT_OFFSET } = panel;
      const by = { x: way[0] * step, y: way[1] * step };
      const to = nudge({ place, offset }, by, boxOf(element), map());
      if (!to) return;
      event.preventDefault();
      latest.current.onMovePanel(panel.id, to, true);
    };

    /** The map would take them for its own. */
    const swallow = (event: MouseEvent | TouchEvent) => {
      if (own(event)) return;
      const at = "touches" in event ? event.touches[0] : event;
      if (at && under(root, "panel", at.clientX, at.clientY)) {
        event.stopPropagation();
        if (event.type !== "touchstart") event.preventDefault();
      }
    };
    /** What is inert doesn't scroll by itself. */
    const wheel = (event: WheelEvent) => {
      const panel = under(root, "panel", event.clientX, event.clientY);
      if (!panel) return;
      event.stopPropagation();
      event.preventDefault();
      const inside = [...panel.querySelectorAll<HTMLElement>(".karta-blocks")];
      for (let at: HTMLElement | null = inside[0] ?? panel; at && at !== root; ) {
        if (at.scrollHeight > at.clientHeight && getComputedStyle(at).overflowY === "auto") {
          at.scrollTop += event.deltaY;
          return;
        }
        at = at.parentElement;
      }
    };
    root.addEventListener("wheel", wheel, { capture: true, passive: false });
    root.addEventListener("pointerdown", down, true);
    const eaten = ["mousedown", "click", "dblclick", "touchstart"] as const;
    for (const type of eaten) root.addEventListener(type, swallow, true);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("keydown", cancel, true);
    window.addEventListener("keydown", arrow);
    return () => {
      root.style.cursor = "";
      root.removeEventListener("wheel", wheel, true);
      root.removeEventListener("pointerdown", down, true);
      for (const type of eaten) root.removeEventListener(type, swallow, true);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("keydown", cancel, true);
      window.removeEventListener("keydown", arrow);
    };
  }, [rootRef]);

  const block = findBlock(design, selected);
  const panel = findPanel(design, selected) ?? block?.panel;
  const label = block ? BLOCK_NAMES[block.block.type] : panel && panelName(panel);
  const rect = (box: Box) => ({
    left: box.left,
    top: box.top,
    width: box.right - box.left,
    height: box.bottom - box.top,
  });
  return (
    <div
      ref={overlay}
      className="karta-editing pointer-events-none absolute inset-0 z-30"
      aria-hidden
    >
      {hover && hover.id !== selected && (
        <div
          className="absolute rounded outline-1 outline-map-draw outline-dashed"
          style={rect(hover)}
        />
      )}
      {frame && (
        <div className="absolute rounded outline-2 outline-map-draw" style={rect(frame)}>
          <div
            onPointerDown={(event) => startHandle.current(event)}
            className={`pointer-events-auto absolute left-0 flex max-w-48 touch-none items-center gap-0.5 rounded bg-map-draw py-0.5 pr-1.5 pl-0.5 text-xs font-medium text-white ${
              frame.top > 24 ? "-top-6" : "top-0"
            } ${phone ? "" : "cursor-grab"}`}
          >
            <LuGripVertical className="size-3.5 shrink-0" />
            <span className="truncate">{label}</span>
          </div>
        </div>
      )}
      {mark && <div className="absolute rounded bg-map-draw/60" style={rect(mark)} />}
    </div>
  );
}

/** Dropped beside others at one place, its distance down is that to its neighbour. */
function beside(design: PageDesign, id: string, to: Landing): Landing {
  const shared = design.panels.some((other) => other.id !== id && other.place === to.place);
  return shared && to.offset ? { ...to, offset: [to.offset[0], 10] } : to;
}

/** Measured from the page's corner. */
function within(box: Box, root: HTMLElement): Box {
  const { left, top } = root.getBoundingClientRect();
  return {
    left: Math.round(box.left - left),
    top: Math.round(box.top - top),
    right: Math.round(box.right - left),
    bottom: Math.round(box.bottom - top),
  };
}

/** The part of the map's edge that stands for a place. */
function markOf(place: string, map: Box): Box {
  const [width, height] = [map.right - map.left, map.bottom - map.top];
  const thick = 6;
  const { left, top, right, bottom } = map;
  if (place === "dock-left" || place === "dock-right") {
    const from = place === "dock-left" ? left : right - 4 * thick;
    return { left: from, right: from + 4 * thick, top, bottom };
  }
  if (place === "dock-top" || place === "dock-bottom") {
    const from = place === "dock-top" ? top : bottom - 4 * thick;
    return { left, right, top: from, bottom: from + 4 * thick };
  }
  const x = place.endsWith("left")
    ? left
    : place.endsWith("right")
      ? right - width / 3
      : left + width / 3;
  const y = place.startsWith("top")
    ? top
    : place.startsWith("bottom")
      ? bottom - thick
      : top + height / 2 - thick / 2;
  return { left: x, right: x + width / 3, top: y, bottom: y + thick };
}
