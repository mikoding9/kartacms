/**
 * The guided tour (D-145), with driver.js: the sidebar, the command palette,
 * the notifications and the getting-started checklist. It starts once, on a
 * user's first signed-in visit to the dashboard, and the dashboard's "Take the
 * tour" (or the palette) replays it. Whether it ran is kept in localStorage per
 * user. A step whose element is not on screen (hidden, or not for this user) is left out.
 */
import { useEffect, useRef } from "react";
import type { CurrentUser } from "../api/types.ts";
import { can, canAddData } from "../auth/can.ts";
import "driver.js/dist/driver.css";
import "./tour.css";

export interface TourStep {
  /** The `data-tour` value of the element the step points at. */
  target: string;
  title: string;
  description: string;
}

/** The steps in order; those whose element is missing or hidden are skipped. */
export const TOUR_STEPS: TourStep[] = [
  {
    target: "home",
    title: "Your dashboard",
    description:
      "What needs attention, what is running and what changed recently. Click the logo to come back here.",
  },
  {
    target: "nav-/maps",
    title: "Maps",
    description: "Arrange layers into maps, then share them by link, key or team.",
  },
  {
    target: "nav-/layers",
    title: "Layers",
    description: "Register PostGIS tables, upload files or add remote sources, then style them.",
  },
  {
    target: "nav-/files",
    title: "Files",
    description: "Your uploads and the exports you asked for.",
  },
  {
    target: "nav-/jobs",
    title: "Jobs",
    description: "Ingests, builds and exports run here. Failed ones can be retried.",
  },
  {
    target: "palette",
    title: "Search and commands",
    description: "Press Ctrl K (⌘K on a Mac) to jump to anything or run an action.",
  },
  {
    target: "notifications",
    title: "Notifications",
    description: "Jobs that finish or fail while you work elsewhere show up here.",
  },
  {
    target: "checklist",
    title: "Getting started",
    description:
      "Follow these steps to publish your first map. Replay this tour from the dashboard.",
  },
];

type TourUser = Pick<CurrentUser, "id" | "abilities" | "teams">;

/** What a step says to someone who isn't an admin, where that differs. */
const FOR_OTHERS: Record<string, string> = {
  "nav-/maps": "Arrange layers into maps, then share them with your teams.",
  "nav-/files": "The exports you asked for.",
  "nav-/layers": "The layers your teams can read, and the public ones.",
};
const FOR_PUBLISHERS: Record<string, string> = {
  "nav-/layers": "Upload files into one of your teams, then style and publish the layers.",
  "nav-/files": "Your teams' uploads and the exports you asked for.",
  "nav-/jobs": "Your uploads, builds and exports run here. Failed ones can be retried.",
};

const WITHOUT_TEAM: Record<string, string> = {
  "nav-/layers": "The public layers. Once an admin adds you to a team, you can upload files too.",
};

/** The steps in this user's words. */
export function tourSteps(user: TourUser): TourStep[] {
  if (can(user, "administer")) return TOUR_STEPS;
  const own = can(user, "manage_layers")
    ? { ...FOR_OTHERS, ...FOR_PUBLISHERS, ...(canAddData(user) ? {} : WITHOUT_TEAM) }
    : FOR_OTHERS;
  return TOUR_STEPS.map((step) => ({
    ...step,
    description: own[step.target] ?? step.description,
  }));
}

const doneKey = (userId: string) => `karta.tour.done.${userId}`;

export function isTourDone(userId: string): boolean {
  try {
    return localStorage.getItem(doneKey(userId)) !== null;
  } catch {
    return true;
  }
}

export function markTourDone(userId: string): void {
  try {
    localStorage.setItem(doneKey(userId), new Date().toISOString());
  } catch {
    // Private mode or full storage: the tour may show again; nothing else breaks.
  }
}

/** Whether the tour may start by itself: not under automation (tests, browser checks). */
export function autoTourAllowed(): boolean {
  if (typeof window === "undefined") return false;
  if (navigator.webdriver) return false;
  if (import.meta.env.MODE === "test") return false;
  return !new URLSearchParams(window.location.search).has("notour");
}

function visible(element: Element | null): element is HTMLElement {
  return element instanceof HTMLElement && element.getClientRects().length > 0;
}

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Starts the tour over the steps on screen; resolves false when none is.
 * It is marked done for `user` when it ends, however it ends.
 */
export async function startTour(user: TourUser): Promise<boolean> {
  const steps = tourSteps(user).flatMap((step) => {
    // The palette and the bell are drawn twice (sidebar and mobile top bar): take the one on screen.
    const element =
      [...document.querySelectorAll(`[data-tour="${step.target}"]`)].find(visible) ?? null;
    return visible(element)
      ? [{ element, popover: { title: step.title, description: step.description } }]
      : [];
  });
  if (steps.length === 0) return false;
  const { driver } = await import("driver.js");
  const tour = driver({
    steps,
    animate: !reducedMotion(),
    smoothScroll: !reducedMotion(),
    showProgress: true,
    progressText: "{{current}} of {{total}}",
    nextBtnText: "Next",
    prevBtnText: "Back",
    doneBtnText: "Done",
    popoverClass: "karta-tour",
    overlayOpacity: 0.45,
    stagePadding: 4,
    onDestroyed: () => {
      markTourDone(user.id);
    },
  });
  tour.drive();
  return true;
}

/** Starts the tour once for this user, after the page has drawn. Mounted by the dashboard. */
export function useFirstVisitTour(user: TourUser, ready: boolean): void {
  // The user object changes with every session refresh; the tour starts once per id.
  const latest = useRef(user);
  latest.current = user;
  const userId = user.id;
  useEffect(() => {
    if (!ready || isTourDone(userId) || !autoTourAllowed()) return;
    const timer = setTimeout(() => {
      void startTour(latest.current);
    }, 600);
    return () => clearTimeout(timer);
  }, [userId, ready]);
}
