import { describe, expect, it } from "vitest";
import {
  draftOf,
  insertStep,
  moveStep,
  newAdded,
  newStep,
  type RecipeDraft,
  readDraft,
  type StepDraft,
} from "./draft.ts";
import { BY_ID, DISTRICTS, FLOODS, RECIPE, SCHOOLS } from "./fixtures.ts";

const points = {
  kind: "vector" as const,
  geometryFamily: "point" as const,
  fields: SCHOOLS.attributes,
};
const draft = (...steps: StepDraft[]): RecipeDraft => ({ source: SCHOOLS.id, steps });
const step = (tool: StepDraft["tool"], update: Partial<StepDraft> = {}): StepDraft => ({
  ...newStep(tool, points),
  ...update,
});

describe("a recipe's draft (D-253)", () => {
  it("gives back the recipe it was read from", () => {
    const read = readDraft(draftOf(RECIPE, BY_ID), BY_ID);
    expect(read.recipe).toEqual(RECIPE);
    expect(read.result.fields.map((field) => field.name)).toContain("district");
  });

  it("keeps a filter and the times in it", () => {
    const recipe = {
      ...RECIPE,
      steps: [
        { tool: "filter" as const, where: { attr: "level", op: "eq" as const, value: "primary" } },
      ],
    };
    const again = readDraft(draftOf(recipe, BY_ID), BY_ID).recipe;
    expect(JSON.stringify(again)).toContain('"value":"primary"');
  });

  it("sends metres, whichever unit was chosen", () => {
    const near = (distance: number, unit: "m" | "km") =>
      readDraft(draft(step("select", { layer: FLOODS.id, distance, unit })), BY_ID).recipe
        ?.steps[0];
    expect(near(0.1, "km")).toMatchObject({ distance: 100 });
    expect(near(250, "m")).toMatchObject({ distance: 250 });
  });

  it("tells what is missing apart from what is wrong", () => {
    const read = readDraft(
      draft(step("select"), step("buffer", { distance: 0 }), step("filter")),
      BY_ID,
    );
    expect(read.recipe).toBeNull();
    expect(read.steps[0]?.missing).toMatchObject({ distance: "Enter a distance." });
    expect(read.steps[0]?.missing.layer).toBeDefined();
    expect(read.steps[0]?.wrong).toEqual({});
    expect(read.steps[1]?.wrong).toEqual({ distance: "Enter more than 0." });
    expect(read.steps[2]?.unfilled.size).toBe(1);
  });

  it("suggests a free name for a field that is taken", () => {
    const added = { ...newAdded("take"), field: "name" };
    const read = readDraft(draft(step("join", { layer: DISTRICTS.id, added: [added] })), BY_ID);
    expect(read.steps[0]?.names[added.id]).toBe("districts_name");
    const typed = { ...added, as: "name" };
    const wrong = readDraft(draft(step("join", { layer: DISTRICTS.id, added: [typed] })), BY_ID);
    expect(wrong.steps[0]?.wrong.added?.[typed.id]).toMatch(/already a field called “name”/);
  });

  it("suggests no name that differs from another only in its letters' case", () => {
    const layers = new Map(BY_ID);
    layers.set(DISTRICTS.id, {
      ...DISTRICTS,
      attributes: [
        { name: "NAME", type: "text" },
        { name: "Zone", type: "text" },
        { name: "zone", type: "text" },
      ],
    });
    const added = ["NAME", "Zone", "zone"].map((field) => ({ ...newAdded("take"), field }));
    const read = readDraft(draft(step("join", { layer: DISTRICTS.id, added })), layers);
    expect(added.map((item) => read.steps[0]?.names[item.id])).toEqual([
      "districts_NAME",
      "Zone",
      "districts_zone",
    ]);
    expect(read.recipe).not.toBeNull();
  });

  it("puts what the server says beside its step", () => {
    const read = readDraft(draftOf(RECIPE, BY_ID), BY_ID, [
      { step: 0, path: "source", message: "No export." },
      { step: 1, path: "layer", message: "It has a row rule." },
      { step: null, path: "", message: "Too long a chain." },
    ]);
    expect(read.problems).toEqual({ source: ["No export."], whole: ["Too long a chain."] });
    expect(read.steps[0]?.wrong.layer).toBe("It has a row rule.");
  });

  it("moves and inserts steps without changing them", () => {
    const [a, b, c] = [step("filter"), step("buffer"), step("dissolve")];
    expect(moveStep(draft(a, b, c), c.id, 0).steps).toEqual([c, a, b]);
    expect(insertStep(draft(a, b), 1, c).steps).toEqual([a, c, b]);
  });
});
