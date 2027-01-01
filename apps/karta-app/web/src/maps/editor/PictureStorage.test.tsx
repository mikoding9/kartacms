/** A picture for a map's page counts for storage (D-252, D-263): the line, and the check before sending. */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAt, stubFetch } from "../../test/utils.tsx";
import { BlockSettings, type BlockSettingsProps } from "./BlockSettings.tsx";

vi.mock("../../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "p@example.org",
    name: "P",
    role: "publisher",
    abilities: ["manage_layers", "edit_features"],
    teams: [],
  }),
}));

vi.mock("../../settings/catalogueImages.ts", async (original) => ({
  ...(await original<typeof import("../../settings/catalogueImages.ts")>()),
  // What is sent: 60 bytes, whatever was chosen.
  shrink: async () => new Blob(["x".repeat(60)], { type: "image/webp" }),
}));

afterEach(() => vi.unstubAllGlobals());

const block = { id: "b1", type: "picture" } as BlockSettingsProps["block"];

function setup(installation: { used: number; limit: number } | undefined) {
  const state = { installation };
  const onChange = vi.fn();
  const stub = stubFetch({
    "GET /api/me/storage": () => ({
      body: { used: 0, unused: 0, unusedDays: null, limit: null, ...state },
    }),
    "POST /api/maps/m1/images": { status: 201, body: { image: "img-1" } },
  });
  const props = {
    mapId: "m1",
    block,
    panels: [],
    look: {},
    views: [],
    layers: [],
    dataLayers: [],
    basemaps: [],
    onChange,
    onMoveTo: vi.fn(),
  } as unknown as BlockSettingsProps;
  renderAt("/maps/m1/edit", <BlockSettings {...props} />);
  const choose = async () => {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("no file input");
    await userEvent.upload(input, new File(["y".repeat(500)], "view.png", { type: "image/png" }));
  };
  const sent = () => stub.calls.some((call) => call.method === "POST");
  return { state, onChange, choose, sent };
}

describe("a picture block and the installation's storage (D-263)", () => {
  it("shows what the installation uses, and does not send a picture that does not fit", async () => {
    const { state, onChange, choose, sent } = setup({ used: 950, limit: 1000 });
    expect(await screen.findByText("The installation uses 950 B of 1000 B.")).toBeInTheDocument();
    await choose();
    // The smaller picture is what must fit, not the file as chosen.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "“view.png” takes 60 B once made smaller, and the installation has 50 B left of its 1000 B. Ask an admin to make room.",
    );
    expect(sent()).toBe(false);
    // Room was made meanwhile: it asks again, and sends.
    state.installation = { used: 900, limit: 1000 };
    await choose();
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ image: "img-1" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("has no line where nothing limits storage", async () => {
    const { onChange, choose } = setup(undefined);
    await choose();
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ image: "img-1" }));
    expect(screen.queryByText(/The installation uses/)).toBeNull();
  });
});
