import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeatureSettings } from "../api/types.ts";
import { findToast, makeLayer, renderAt, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { FeatureSettingsSection } from "./FeatureSettingsSection.tsx";

const layer = makeLayer({
  attributes: [
    { name: "id", type: "integer" },
    { name: "code", type: "text" },
    { name: "observed", type: "timestamp with time zone" },
  ],
});
const PATH = `/api/layers/${layer.id}`;

const settings = (overrides: Partial<FeatureSettings> = {}): FeatureSettings => ({
  featureIdColumn: null,
  timeAttribute: null,
  effectiveFeatureId: "id",
  idCandidates: ["id", "code"],
  timeCandidates: ["observed"],
  searchAttributes: [],
  searchCandidates: [],
  ...overrides,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSection(routes: Parameters<typeof stubFetch>[0]) {
  const stub = stubFetch(routes);
  renderAt(`/layers/${layer.id}`, <FeatureSettingsSection layer={layer} />);
  return stub;
}

/** The labels a Select offers, read by opening it. */
async function optionLabels(combobox: HTMLElement): Promise<(string | null)[]> {
  await userEvent.click(combobox);
  const labels = (await screen.findAllByRole("option")).map((option) => option.textContent);
  await userEvent.keyboard("{Escape}");
  return labels;
}

describe("FeatureSettingsSection", () => {
  it("offers the candidates and saves only what changed", async () => {
    const { calls } = renderSection({
      [`GET ${PATH}/feature-settings`]: { body: settings() },
      [`PATCH ${PATH}`]: ({ body }) => ({ body: { layer: { ...layer, ...(body as object) } } }),
    });
    const id = await screen.findByLabelText("Feature id");
    expect(await optionLabels(id)).toEqual(["Primary key (id)", "code"]);
    const time = screen.getByLabelText("Time attribute");
    expect(await optionLabels(time)).toEqual(["None", "observed"]);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await chooseOption(time, "observed");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
      { timeAttribute: "observed" },
    ]);
  });

  it("saves the searchable attributes in the candidates' order (D-134)", async () => {
    const { calls } = renderSection({
      [`GET ${PATH}/feature-settings`]: {
        body: settings({ searchAttributes: [], searchCandidates: ["code", "name"] }),
      },
      [`PATCH ${PATH}`]: ({ body }) => ({ body: { layer: { ...layer, ...(body as object) } } }),
    });
    const group = await screen.findByRole("group", { name: "Searchable in the map viewer" });
    await userEvent.click(within(group).getByRole("checkbox", { name: "name" }));
    await userEvent.click(within(group).getByRole("checkbox", { name: "code" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
      { searchAttributes: ["code", "name"] },
    ]);
  });

  it("shows the server's refusal beside the field", async () => {
    renderSection({
      [`GET ${PATH}/feature-settings`]: { body: settings() },
      [`PATCH ${PATH}`]: {
        status: 400,
        body: {
          error: "invalid_feature_id_column",
          message: "code is not unique: it has no single-column unique index.",
        },
      },
    });
    await chooseOption(await screen.findByLabelText("Feature id"), "code");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/code is not unique/)).toBeInTheDocument();
    expect(screen.getByLabelText("Feature id")).toHaveAttribute("aria-invalid", "true");
  });

  it("explains when nothing can be chosen", async () => {
    renderSection({
      [`GET ${PATH}/feature-settings`]: {
        body: settings({ idCandidates: [], timeCandidates: [], effectiveFeatureId: null }),
      },
    });
    const loaded = await screen.findByLabelText("Time attribute");
    expect(loaded).toBeDisabled();
    expect(screen.getByLabelText("Feature id")).toBeDisabled();
    expect(screen.getByText(/None available: no column is unique/)).toBeInTheDocument();
    expect(screen.getByText(/no date or timestamp attribute/)).toBeInTheDocument();
  });
});

describe("FeatureSettingsSection with field settings (D-158)", () => {
  it("names attributes by label and column", async () => {
    stubFetch({
      [`GET ${PATH}/feature-settings`]: { body: settings({ searchCandidates: ["code"] }) },
    });
    const fields = [
      { name: "code", label: "Code" },
      { name: "observed", label: "Seen on" },
    ];
    renderAt("/", <FeatureSettingsSection layer={{ ...layer, fields }} />);
    expect(await screen.findByRole("checkbox", { name: "Code (code)" })).toBeInTheDocument();
    expect(await optionLabels(screen.getByRole("combobox", { name: "Time attribute" }))).toEqual([
      "None",
      "Seen on (observed)",
    ]);
  });
});
