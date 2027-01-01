import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import rasterStyle from "../../../../../packages/schemas/styles/raster.json";
import type { Style, StyleLayer, StyleSpec } from "../api/types.ts";
import { LayerDetailPage } from "../layers/LayerDetailPage.tsx";
import { makeLayer, renderAt, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { rasterPaint, setRasterPaint } from "./RasterEditor.tsx";

vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: "admin",
    abilities: ["administer", "manage_layers", "edit_features"],
    teams: [],
  }),
}));

const mapProps = vi.hoisted(() => ({ preview: null as StyleLayer[] | null }));
vi.mock("../map/LayerMap.tsx", () => ({
  LayerMap: ({ slug, previewLayers }: { slug: string; previewLayers?: StyleLayer[] | null }) => {
    mapProps.preview = previewLayers ?? null;
    return <div data-testid="layer-map">map {slug}</div>;
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  mapProps.preview = null;
});

const layer = makeLayer({
  slug: "ortho",
  title: "Orthophoto",
  kind: "raster",
  sourceType: "remote",
  sourceSchema: null,
  sourceTable: null,
  geometryType: null,
  attributes: [],
  remote: { protocol: "wms", proxy: false },
});
const STYLES = `/api/layers/${layer.id}/styles`;
const STYLE: Style = {
  id: "s-raster",
  layerId: layer.id,
  name: "Default",
  spec: rasterStyle as StyleSpec,
  isDefault: true,
  usedBy: 0,
  createdAt: "",
  updatedAt: "",
};

describe("setRasterPaint", () => {
  it("sets one paint property of the raster layer without changing the input", () => {
    const spec = rasterStyle as StyleSpec;
    const next = setRasterPaint(spec, "raster-contrast", 0.5);
    expect(rasterPaint(next)).toEqual({ "raster-opacity": 1, "raster-contrast": 0.5 });
    expect(rasterPaint(spec)).toEqual({ "raster-opacity": 1 });
  });
});

describe("Raster style editor", () => {
  it("edits the raster paint with controls, previews it and saves it", async () => {
    const { calls } = (() => {
      const stub = stubFetch({
        [`GET /api/layers/${layer.id}`]: { body: { layer } },
        [`GET ${STYLES}`]: { body: { styles: [STYLE] } },
        [`PATCH ${STYLES}/s-raster`]: ({ body }) => ({
          body: { style: { ...STYLE, spec: (body as { spec: StyleSpec }).spec } },
        }),
      });
      renderAt(
        `/layers/${layer.id}/styles`,
        <Route path="/layers/:id/styles/:styleId?">
          {(params) => <LayerDetailPage id={params.id} tab="styles" styleId={params.styleId} />}
        </Route>,
      );
      return stub;
    })();

    const opacity = await screen.findByRole("slider", { name: "Opacity" });
    expect(opacity).toHaveValue("1");
    for (const name of [
      "Brightness min",
      "Brightness max",
      "Contrast",
      "Saturation",
      "Hue rotation",
    ]) {
      expect(screen.getByRole("slider", { name })).toBeEnabled();
    }
    expect(screen.getByRole("button", { name: "Save style" })).toBeDisabled();

    fireEvent.change(opacity, { target: { value: "0.6" } });
    fireEvent.change(screen.getByRole("slider", { name: "Hue rotation" }), {
      target: { value: "90" },
    });
    await chooseOption(
      screen.getByRole("combobox", { name: "Resampling" }),
      "Sharp pixels (nearest)",
    );
    expect(screen.getByText("Unsaved changes.")).toBeInTheDocument();
    const paint = {
      "raster-opacity": 0.6,
      "raster-hue-rotate": 90,
      "raster-resampling": "nearest",
    };
    await waitFor(() => expect(mapProps.preview?.[0]?.paint).toEqual(paint));

    // The JSON view shows the same layer.
    await userEvent.click(screen.getByRole("radio", { name: "JSON" }));
    expect(
      JSON.parse((screen.getByLabelText("Style JSON") as HTMLTextAreaElement).value).layers[0]
        .paint,
    ).toEqual(paint);

    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const sent = calls.find((c) => c.method === "PATCH")?.body as { spec: StyleSpec };
    expect(sent.spec.layers).toEqual([{ id: "raster", type: "raster", paint }]);
    expect(await screen.findByText(/Saved\./)).toBeInTheDocument();
  });

  it("keeps the edits when the style changed meanwhile", async () => {
    stubFetch({
      [`GET /api/layers/${layer.id}`]: { body: { layer } },
      [`GET ${STYLES}`]: { body: { styles: [STYLE] } },
      [`PATCH ${STYLES}/s-raster`]: {
        status: 409,
        body: { error: "style_changed", message: "Changed." },
      },
    });
    renderAt(`/layers/${layer.id}/styles`, <LayerDetailPage id={layer.id} tab="styles" />);
    const opacity = await screen.findByRole("slider", { name: "Opacity" });
    fireEvent.change(opacity, { target: { value: "0.6" } });
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    expect(await screen.findByText(/This style changed since you opened it/)).toBeInTheDocument();
    expect(opacity).toHaveValue("0.6");
    await userEvent.click(screen.getByRole("button", { name: "Load the saved style" }));
    await waitFor(() => expect(opacity).toHaveValue("1"));
  });

  it("marks a property set by an expression and leaves it to the JSON", async () => {
    const spec: StyleSpec = {
      layers: [
        {
          id: "raster",
          type: "raster",
          paint: { "raster-opacity": ["interpolate", ["linear"], ["zoom"], 5, 0, 10, 1] },
        },
      ],
    };
    stubFetch({
      [`GET /api/layers/${layer.id}`]: { body: { layer } },
      [`GET ${STYLES}`]: { body: { styles: [{ ...STYLE, spec }] } },
    });
    renderAt(`/layers/${layer.id}/styles`, <LayerDetailPage id={layer.id} tab="styles" />);
    expect(await screen.findByRole("slider", { name: "Opacity" })).toBeDisabled();
    expect(screen.getByText("Set by an expression; edit it as JSON.")).toBeInTheDocument();
  });

  it("titles the legend of a colour relief, and says when there is none", async () => {
    const relief: StyleSpec = {
      layers: [
        {
          id: "relief",
          type: "color-relief",
          paint: {
            "color-relief-color": [
              "interpolate",
              ["linear"],
              ["elevation"],
              0,
              "#0000ff",
              100,
              "#ff0000",
            ],
          },
        },
      ],
    };
    const { calls } = stubFetch({
      [`GET /api/layers/${layer.id}`]: { body: { layer } },
      [`GET ${STYLES}`]: { body: { styles: [{ ...STYLE, spec: relief }] } },
      [`PATCH ${STYLES}/s-raster`]: ({ body }) => ({
        body: { style: { ...STYLE, spec: (body as { spec: StyleSpec }).spec } },
      }),
    });
    const { unmount } = renderAt(
      `/layers/${layer.id}/styles`,
      <LayerDetailPage id={layer.id} tab="styles" />,
    );
    const section = within(await screen.findByRole("region", { name: "Legend" }));
    await userEvent.type(section.getByLabelText("Title"), "Height in m");
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({
        spec: { ...relief, metadata: { "karta:legend": { title: "Height in m" } } },
        updatedAt: STYLE.updatedAt,
      }),
    );
    unmount();

    stubFetch({
      [`GET /api/layers/${layer.id}`]: { body: { layer } },
      [`GET ${STYLES}`]: { body: { styles: [STYLE] } },
    });
    renderAt(`/layers/${layer.id}/styles`, <LayerDetailPage id={layer.id} tab="styles" />);
    expect(await screen.findByText("Nothing in this style needs a legend.")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });
});
