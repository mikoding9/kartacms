import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findToast, renderAt, type StubRoutes, stubFetch, UNMANAGED } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { EditRecipePage } from "./EditRecipePage.tsx";
import { checkRoute, LAYERS, layerRecipe, MADE, RECIPE } from "./fixtures.ts";

afterEach(() => vi.unstubAllGlobals());

const PATH = `/api/layers/${MADE.id}`;

function setup(routes: StubRoutes = {}) {
  const stub = stubFetch({
    "GET /api/layers": { body: { layers: [...LAYERS, MADE] } },
    [`GET ${PATH}`]: { body: { layer: MADE } },
    [`GET ${PATH}/recipe`]: { body: layerRecipe() },
    [`PUT ${PATH}/recipe`]: { body: layerRecipe() },
    "POST /api/recipes/check": checkRoute,
    ...routes,
  });
  return { ...stub, ...renderAt(`/layers/${MADE.id}/recipe`, <EditRecipePage id={MADE.id} />) };
}
const sent = (calls: ReturnType<typeof setup>["calls"]) =>
  calls.find((call) => call.method === "PUT")?.body;

describe("Edit recipe (D-253)", () => {
  it("shows the recipe, and makes the layer again with the changed one", async () => {
    const { calls, current } = setup();
    const distance = await screen.findByRole("textbox", { name: "Distance" });
    expect(distance).toHaveValue("2");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.clear(distance);
    await userEvent.type(distance, "5");
    await userEvent.click(screen.getByRole("button", { name: "Save and make again" }));
    expect(await findToast(/being made again/)).toBeInTheDocument();
    const [near, join] = RECIPE.steps;
    expect(sent(calls)).toEqual({
      recipe: { ...RECIPE, steps: [{ ...near, distance: 5000 }, join] },
      run: true,
    });
    expect(current()).toBe(`/layers/${MADE.id}`);
    // The server judges it as this layer's recipe.
    expect(calls.find((call) => call.path === "/api/recipes/check")?.body).toMatchObject({
      layerId: MADE.id,
    });
  });

  it("changes only whether it follows, without making it again", async () => {
    const { calls } = setup();
    await userEvent.click(await screen.findByRole("checkbox", { name: /source changes/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent(calls)).toEqual({ follow: false }));
  });

  it("says in place, beside Save, that it was made too often just now", async () => {
    const message = "This layer was made again several times. Wait some minutes, then try again.";
    const { current } = setup({
      [`PUT ${PATH}/recipe`]: { status: 409, body: { error: "made_too_often", message } },
    });
    const distance = await screen.findByRole("textbox", { name: "Distance" });
    await userEvent.type(distance, "0");
    await userEvent.click(screen.getByRole("button", { name: "Save and make again" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(distance).toHaveValue("20");
    expect(current()).toBe(`/layers/${MADE.id}/recipe`);
  });

  it("doesn't offer the made layer as its own source", async () => {
    setup();
    await userEvent.click(await screen.findByRole("combobox", { name: "Layer" }));
    await screen.findByRole("option", { name: "Schools" });
    expect(screen.queryByRole("option", { name: MADE.title })).toBeNull();
  });

  it("says what the server finds, such as another kind of shape, and doesn't save", async () => {
    const message = "This recipe gives areas, and this layer has points.";
    const { calls } = setup({
      "POST /api/recipes/check": (request) => {
        const reply = checkRoute(request);
        if (reply === "network") return reply;
        const body = reply.body as { problems: unknown[] };
        return { body: { ...body, problems: [{ step: null, path: "", message }] } };
      },
    });
    const distance = await screen.findByRole("textbox", { name: "Distance" });
    await userEvent.type(distance, "0");
    expect(await screen.findByText(message)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save and make again" }));
    expect(sent(calls)).toBeUndefined();
  });

  it("lets a layer that can't be opened be replaced, and never names it", async () => {
    const hidden = "00000000-0000-4000-8000-000000000001";
    const [near, join] = RECIPE.steps;
    if (!near || join?.tool !== "join") throw new Error("two steps");
    setup({
      [`GET ${PATH}/recipe`]: {
        body: layerRecipe({
          recipe: { ...RECIPE, steps: [near, { ...join, layer: hidden }] },
          sources: [
            ...layerRecipe().sources.slice(0, 2),
            { id: hidden, title: null, readable: false, current: true },
          ],
        }),
      },
    });
    expect(await screen.findByText("It uses a layer you can't open")).toBeInTheDocument();
    const other = screen.getByRole("combobox", { name: "From the layer" });
    expect(other).toHaveTextContent("A layer you can't open");
    await chooseOption(other, "Districts");
    expect(other).toHaveTextContent("Districts");
  });

  it("is only for who manages the layer, and for a layer with a recipe", async () => {
    setup({ [`GET ${PATH}`]: { body: { layer: { ...MADE, ...UNMANAGED } } } });
    expect(await screen.findByText(/Only whoever manages this layer/)).toBeInTheDocument();
  });

  it("says when there is no recipe any more", async () => {
    setup({
      [`GET ${PATH}/recipe`]: { status: 404, body: { error: "recipe_not_found", message: "No." } },
    });
    expect(await screen.findByText("Recipe not found")).toBeInTheDocument();
  });
});
