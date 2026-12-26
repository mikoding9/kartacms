import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const driverMock = vi.hoisted(() => {
  const state: { config: Record<string, unknown> | null; drive: ReturnType<typeof vi.fn> } = {
    config: null,
    drive: vi.fn(),
  };
  return state;
});
vi.mock("driver.js", () => ({
  driver: (config: Record<string, unknown>) => {
    driverMock.config = config;
    return { drive: driverMock.drive };
  },
}));

import { ADMIN, EDITOR, PUBLISHER, VIEWER } from "../test/utils.tsx";
import {
  autoTourAllowed,
  isTourDone,
  markTourDone,
  startTour,
  TOUR_STEPS,
  tourSteps,
} from "./tour.ts";

function target(name: string, shown = true) {
  const el = document.createElement("a");
  el.dataset.tour = name;
  document.body.append(el);
  // jsdom lays nothing out: a shown element gets a client rect.
  el.getClientRects = () => (shown ? [new DOMRect(0, 0, 10, 10)] : []) as unknown as DOMRectList;
  return el;
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
  driverMock.config = null;
  driverMock.drive.mockClear();
});
afterEach(() => {
  document.body.innerHTML = "";
});

describe("guided tour (D-145)", () => {
  it("drives over the steps on screen only, in order", async () => {
    target("nav-/layers");
    target("nav-/maps");
    target("home");
    target("nav-/jobs", false);
    target("checklist");
    expect(await startTour(ADMIN)).toBe(true);
    expect(driverMock.drive).toHaveBeenCalledOnce();
    const steps = driverMock.config?.steps as {
      element: HTMLElement;
      popover: { title: string };
    }[];
    expect(steps.map((s) => s.popover.title)).toEqual([
      "Your dashboard",
      "Maps",
      "Layers",
      "Getting started",
    ]);
    expect(driverMock.config?.popoverClass).toBe("karta-tour");
  });

  it("speaks to what each kind of person can do (D-169)", () => {
    const layers = (user: typeof ADMIN) =>
      tourSteps(user).find((step) => step.target === "nav-/layers")?.description;
    expect(tourSteps(ADMIN)).toBe(TOUR_STEPS);
    expect(layers(PUBLISHER)).toMatch(/^Upload files into one of your teams/);
    expect(layers({ ...PUBLISHER, teams: [] })).toMatch(
      /^The public layers\. Once an admin adds you/,
    );
    expect(layers(EDITOR)).toBe(layers(VIEWER));
    expect(layers(VIEWER)).not.toMatch(/PostGIS|[Uu]pload/);
  });

  it("does nothing when no step is on screen", async () => {
    expect(await startTour(ADMIN)).toBe(false);
    expect(driverMock.drive).not.toHaveBeenCalled();
  });

  it("marks the tour done for the user when it ends", async () => {
    target("nav-/maps");
    await startTour(ADMIN);
    expect(isTourDone("u1")).toBe(false);
    const onDestroyed = driverMock.config?.onDestroyed as () => void;
    onDestroyed();
    expect(isTourDone("u1")).toBe(true);
    expect(isTourDone("u2")).toBe(false);
  });

  it("keeps the done state per user", () => {
    markTourDone("u2");
    expect(isTourDone("u2")).toBe(true);
    expect(isTourDone("u1")).toBe(false);
  });

  it("never starts by itself under tests", () => {
    expect(autoTourAllowed()).toBe(false);
  });
});
