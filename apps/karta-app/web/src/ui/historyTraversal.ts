/**
 * Lets a page with unsaved changes ask before the browser's Back or Forward button
 * takes the person away from it.
 *
 * A browser tells a page about such a step only after it happened (`popstate`), and
 * not how far it went. So every history entry of the panel is numbered, in its
 * `history.state`: the difference between two numbers is the distance. When a step
 * leaves a page that has something to lose, the event is kept from the router, so the
 * page stays as it is, and `history.go` takes the browser back to the page's entry.
 * Then the page asks; "Leave" repeats the step.
 *
 * No entry is added for this, so there is nothing to clean up afterwards, and nothing
 * for a browser to skip (Chrome's Back button skips entries that a page added without
 * a click or a key press).
 */

const KEY = "kartaEntry";

/** An entry's number. `run` tells apart numbers that were not counted together. */
interface Stamp {
  run: string;
  index: number;
}

/** Asks the person; `leave` goes where they wanted. Undefined: nothing is unsaved. */
type Holder = () => ((leave: () => void) => void) | undefined;

/** More steps back to the page than this in a row, and the browser is not doing what was asked. */
const MAX_RETURNS = 5;

let holder: Holder = () => undefined;
let installed = false;
/** The entry that the page on the screen belongs to, and its path. */
let current: Stamp = { run: "", index: 0 };
let path = "";
/** On the way back to the page's entry, after a step away from it. */
let returning = 0;
/** How far the person wanted to go, from the page's entry. */
let wanted = 0;
/** On the way to where the person wanted, after "Leave". */
let leaving = false;

const newRun = () => Math.random().toString(36).slice(2);

function stampOf(state: unknown): Stamp | null {
  const stamp = (state as Record<string, unknown> | null)?.[KEY] as Partial<Stamp> | undefined;
  return typeof stamp?.run === "string" && typeof stamp.index === "number"
    ? { run: stamp.run, index: stamp.index }
    : null;
}

const withStamp = (state: unknown, stamp: Stamp) => ({
  ...(state !== null && typeof state === "object" ? state : {}),
  [KEY]: stamp,
});

function arrive(stamp: Stamp) {
  current = stamp;
  path = window.location.pathname;
  returning = 0;
  leaving = false;
}

function onPopState(event: PopStateEvent) {
  const stamp = stampOf(window.history.state);
  if (!stamp || stamp.run !== current.run) {
    // An entry without a number is new: a link to a place on the same page made it.
    // Anything else was not counted with this entry, so the distance is unknown.
    const next =
      stamp ??
      (window.location.pathname === path
        ? { run: current.run, index: current.index + 1 }
        : { run: newRun(), index: 0 });
    if (!stamp) nativeReplaceState(withStamp(window.history.state, next));
    arrive(next);
    return;
  }
  const delta = stamp.index - current.index;
  if (leaving) {
    arrive(stamp);
    return;
  }
  if (returning > 0 && delta === 0) {
    // Back on the page's entry: the router never saw the step, and needn't see this one.
    event.stopImmediatePropagation();
    returning = 0;
    const distance = wanted;
    const leave = () => {
      leaving = true;
      window.history.go(distance);
    };
    const hold = holder();
    if (hold) hold(leave);
    else leave();
    return;
  }
  if (delta === 0 || !holder() || window.location.pathname === path || returning >= MAX_RETURNS) {
    arrive(stamp);
    return;
  }
  event.stopImmediatePropagation();
  wanted = delta;
  returning += 1;
  window.history.go(-delta);
}

/** The router also listens to `hashchange`; it must not look while the browser is away. */
function onHashChange(event: HashChangeEvent) {
  if (returning > 0) event.stopImmediatePropagation();
}

let nativeReplaceState: (state: unknown) => void = () => {};

/**
 * Starts numbering the entries and watching Back and Forward; once, when the panel
 * loads. `ask` is called on each step to learn whether something is unsaved.
 */
export function watchHistory(ask: Holder): void {
  holder = ask;
  if (installed || typeof window === "undefined") return;
  installed = true;
  const { history } = window;
  // Whatever is there now (the router's own patch) stays underneath.
  const replaceState = history.replaceState;
  nativeReplaceState = (state) => History.prototype.replaceState.call(history, state, "");
  const stamp = stampOf(history.state) ?? { run: newRun(), index: 0 };
  nativeReplaceState(withStamp(history.state, stamp));
  arrive(stamp);

  const pushState = history.pushState;
  history.pushState = function (state, unused, url) {
    const next = { run: current.run, index: current.index + 1 };
    pushState.call(this, withStamp(state, next), unused, url);
    arrive(next);
  };
  history.replaceState = function (state, unused, url) {
    replaceState.call(this, withStamp(state, current), unused, url);
    arrive(current);
  };
  // In the capture phase: before the router's listeners, which are on the window too.
  window.addEventListener("popstate", onPopState, true);
  window.addEventListener("hashchange", onHashChange, true);
}
