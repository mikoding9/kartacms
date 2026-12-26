import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN,
  EDITOR,
  findToast,
  mapsList,
  PUBLISHER,
  renderAt,
  type StubRoutes,
  stubFetch,
} from "../test/utils.tsx";
import { SampleDialogs } from "./SampleDialogs.tsx";
import { SampleCard, WithSample } from "./SampleOffer.tsx";
import { type Sample, type SampleRemoval, useSampleDialog } from "./sample.ts";

const current = vi.hoisted(() => ({ user: null as unknown }));
vi.mock("../auth/RequireSession.tsx", () => ({ useCurrentUser: () => current.user }));

const CITIES = { id: "l-cities", title: "Cities" };
const QUAKES = { id: "l-quakes", title: "Earthquakes" };
const MAP = { id: "m-sample", title: "Earthquakes of the last ten years" };

const sample = (overrides: Partial<Sample> = {}): Sample => ({
  state: "ready",
  error: null,
  progress: 1,
  map: MAP,
  layers: [CITIES, QUAKES],
  kept: false,
  ...overrides,
});
const LOADING = sample({ state: "loading", progress: 0.4, map: null, layers: [] });

const layer = (
  ref: typeof CITIES,
  overrides: Partial<SampleRemoval["layers"][number]> = {},
): SampleRemoval["layers"][number] => ({
  ...ref,
  public: false,
  stays: false,
  usedBy: [],
  usedByOthers: 0,
  ...overrides,
});
const removal = (overrides: Partial<SampleRemoval> = {}): SampleRemoval => ({
  map: { ...MAP, public: false, shared: false },
  layers: [layer(CITIES), layer(QUAKES)],
  changed: false,
  unsaved: false,
  refused: null,
  ...overrides,
});

/** The panel's pieces together, as the shell and a page have them. */
function renderSample(routes: StubRoutes, path = "/") {
  const stub = stubFetch({ "GET /api/maps": { body: { maps: [] } }, ...routes });
  const view = renderAt(
    path,
    <>
      <SampleCard />
      <SampleDialogs />
    </>,
  );
  return { ...stub, ...view };
}

const posts = (calls: { method: string; path: string }[]) =>
  calls.filter((c) => c.method === "POST" && c.path === "/api/sample");

beforeEach(() => {
  current.user = ADMIN;
});
afterEach(() => {
  useSampleDialog.setState({ open: null });
  vi.unstubAllGlobals();
});

describe("the offer", () => {
  const offer = () => screen.queryByRole("button", { name: "Try it with sample data" });

  it("is on the dashboard while the person has no map of their own", async () => {
    renderSample({
      "GET /api/sample": { body: { sample: null } },
      "GET /api/maps": mapsList(
        [{ id: "m1", owner: { id: "someone", name: "S" } }] as never,
        ADMIN.id,
      ),
    });
    await waitFor(() => expect(offer()).toBeInTheDocument());
  });

  it("is gone once they have one", async () => {
    const { calls } = renderSample({
      "GET /api/sample": { body: { sample: null } },
      "GET /api/maps": mapsList(
        [{ id: "m1", owner: { id: ADMIN.id, name: "A" } }] as never,
        ADMIN.id,
      ),
    });
    await waitFor(() => expect(calls.map((c) => c.path)).toContain("/api/maps"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(offer()).toBeNull();
  });

  it.each([
    ["someone who publishes nothing", EDITOR],
    ["a publisher in no team", { ...PUBLISHER, teams: [] }],
  ])("is not made to %s", async (_, user) => {
    current.user = user;
    renderSample({ "GET /api/sample": { body: { sample: null } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(offer()).toBeNull();
  });

  it("stands beside what an empty page asks for, until the data is there", async () => {
    stubFetch({ "GET /api/sample": { body: { sample: null } } });
    const { unmount } = renderAt("/", <WithSample>Add a layer</WithSample>);
    expect(await screen.findByRole("button", { name: "Try it with sample data" })).toBeVisible();
    unmount();
    const { calls } = stubFetch({ "GET /api/sample": { body: { sample: sample() } } });
    renderAt("/", <WithSample>Add a layer</WithSample>);
    await waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(offer()).toBeNull();
    expect(screen.getByText("Add a layer")).toBeVisible();
  });
});

describe("loading it", () => {
  it("starts with one click, shows how far it is, and opens the map", async () => {
    let state: Sample | null = null;
    const { calls, current: at } = renderSample({
      "GET /api/sample": () => ({ body: { sample: state } }),
      "GET /api/teams": { body: { teams: [] } },
      "POST /api/sample": () => {
        state = LOADING;
        return { status: 201, body: { sample: state } };
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Try it with sample data" }));
    const dialog = await screen.findByRole("dialog", { name: "Try it with sample data" });
    expect(await within(dialog).findByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");
    expect(posts(calls)).toEqual([expect.objectContaining({ body: { teamId: null } })]);
    state = sample();
    await waitFor(() => expect(at()).toBe(`/maps/${MAP.id}?page`), { timeout: 4000 });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the map of a load that was over before the answer came", async () => {
    let state: Sample | null = null;
    const { current: at } = renderSample({
      "GET /api/sample": () => ({ body: { sample: state } }),
      "GET /api/teams": { body: { teams: [] } },
      "POST /api/sample": () => {
        state = sample();
        return { status: 201, body: { sample: state } };
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Try it with sample data" }));
    await waitFor(() => expect(at()).toBe(`/maps/${MAP.id}?page`));
  });

  it("doesn't take the person along who closed the dialog", async () => {
    let state: Sample = LOADING;
    const { current: at } = renderSample({
      "GET /api/sample": () => ({ body: { sample: state } }),
    });
    useSampleDialog.getState().show("load");
    await userEvent.click(await screen.findByRole("button", { name: "Go on in the background" }));
    state = sample();
    expect(
      await screen.findByRole("link", { name: "Open the map" }, { timeout: 4000 }),
    ).toHaveAttribute("href", `/maps/${MAP.id}?page`);
    expect(at()).toBe("/");
  });

  it("goes to a publisher's only team without a question", async () => {
    current.user = PUBLISHER;
    const { calls } = renderSample({
      "GET /api/sample": { body: { sample: null } },
      "POST /api/sample": { status: 201, body: { sample: LOADING } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Try it with sample data" }));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]).toMatchObject({ body: { teamId: "t-field" } });
  });

  it("isn't loaded again by itself when it is removed elsewhere meanwhile", async () => {
    const { calls } = renderSample({
      "GET /api/sample": { body: { sample: null } },
      "GET /api/teams": { body: { teams: [] } },
      "POST /api/sample": { status: 201, body: { sample: LOADING } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Try it with sample data" }));
    // The next look finds nothing.
    expect(
      await screen.findByRole("button", { name: "Load the sample data" }, { timeout: 4000 }),
    ).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(posts(calls)).toHaveLength(1);
  });

  it("asks which team when there are several", async () => {
    current.user = { ...PUBLISHER, teams: [...PUBLISHER.teams, { id: "t-lab", name: "Lab" }] };
    const { calls } = renderSample({
      "GET /api/sample": { body: { sample: null } },
      "POST /api/sample": { status: 201, body: { sample: LOADING } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Try it with sample data" }));
    const go = await screen.findByRole("button", { name: "Load the sample data" });
    await userEvent.click(go);
    expect(await screen.findByText("Choose a team.")).toBeVisible();
    expect(posts(calls)).toHaveLength(0);
  });

  it("says why it was refused, and can be tried again", async () => {
    let full = true;
    let state: Sample | null = null;
    const { calls } = renderSample({
      "GET /api/sample": () => ({ body: { sample: state } }),
      "GET /api/teams": { body: { teams: [] } },
      "POST /api/sample": () => {
        if (full) {
          const message = "You have no space left.";
          return { status: 409, body: { error: "storage_limit", message } };
        }
        state = LOADING;
        return { status: 201, body: { sample: state } };
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Try it with sample data" }));
    expect(await screen.findByText("You have no space left.")).toBeVisible();
    full = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/The map opens when it is ready/)).toBeVisible();
    expect(posts(calls)).toHaveLength(2);
  });

  it("says why the load failed", async () => {
    renderSample({
      "GET /api/sample": {
        body: { sample: sample({ state: "failed", error: "The disk is full.", map: null }) },
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "See why" }));
    expect(await screen.findByText("The disk is full.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });
});

describe("removing it", () => {
  async function open(plan: SampleRemoval, routes: StubRoutes = {}, path = "/") {
    const view = renderSample(
      {
        "GET /api/sample": { body: { sample: sample() } },
        "GET /api/sample/removal": { body: { removal: plan } },
        ...routes,
      },
      path,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Remove the sample data" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove the sample data?" });
    await waitFor(() =>
      expect(within(dialog).queryByLabelText("Looking at what would go")).toBeNull(),
    );
    return { ...view, dialog, confirm: within(dialog).getByRole("button", { name: "Remove" }) };
  }
  const items = (dialog: HTMLElement, name: string) =>
    within(within(dialog).getByRole("list", { name }))
      .getAllByRole("listitem")
      .map((item) => item.textContent);

  it("lists what goes, and says so when it is gone", async () => {
    let gone = false;
    const { dialog, confirm } = await open(removal(), {
      "GET /api/sample": () => ({ body: { sample: gone ? null : sample() } }),
      "DELETE /api/sample": () => {
        gone = true;
        return { body: { removed: { map: true, layers: 2, file: true }, sample: null } };
      },
    });
    expect(items(dialog, "Goes")).toEqual([
      `The map “${MAP.title}”`,
      "The layer “Cities” with its data",
      "The layer “Earthquakes” with its data",
      "The file they came from",
    ]);
    expect(within(dialog).queryByText(/You changed/)).toBeNull();
    await userEvent.click(confirm);
    expect(await findToast("The sample data is removed.")).toBeVisible();
    expect(await screen.findByRole("button", { name: "Try it with sample data" })).toBeVisible();
  });

  it("leaves a page that is no more", async () => {
    const { confirm, current: at } = await open(
      removal(),
      {
        "DELETE /api/sample": {
          body: { removed: { map: true, layers: 2, file: true }, sample: null },
        },
      },
      `/layers/${CITIES.id}/styles`,
    );
    await userEvent.click(confirm);
    await waitFor(() => expect(at()).toBe("/"));
  });

  it("names what stays and which maps use it, and is quiet afterwards", async () => {
    const left = sample({ state: "removing", map: null, layers: [CITIES], kept: true });
    let done = false;
    const { dialog, confirm } = await open(
      removal({
        layers: [
          layer(CITIES, { stays: true, usedBy: [{ id: "m2", title: "My map" }], usedByOthers: 2 }),
          layer(QUAKES),
        ],
      }),
      {
        "GET /api/sample": () => ({ body: { sample: done ? left : sample() } }),
        "DELETE /api/sample": () => {
          done = true;
          return { body: { removed: { map: true, layers: 1, file: false }, sample: left } };
        },
      },
    );
    expect(items(dialog, "Goes")).toEqual([
      `The map “${MAP.title}”`,
      "The layer “Earthquakes” with its data",
    ]);
    expect(items(dialog, "Stays")).toEqual([
      "The layer “Cities”, on “My map” and 2 maps of other people",
      "The file it came from",
    ]);
    await userEvent.click(confirm);
    expect(await findToast("The sample data is removed, but for “Cities”.")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("region", { name: "Sample data" })).toBeNull());
  });

  it("offers a copy when the person changed the map", async () => {
    let copied = false;
    const { dialog, calls } = await open(removal(), {
      "GET /api/sample/removal": () => ({
        body: {
          removal: removal({
            changed: true,
            unsaved: true,
            layers: copied
              ? [CITIES, QUAKES].map((l) =>
                  layer(l, { stays: true, usedBy: [{ id: "m3", title: "Copy" }] }),
                )
              : [layer(CITIES), layer(QUAKES)],
          }),
        },
      }),
      [`POST /api/maps/${MAP.id}/duplicate`]: () => {
        copied = true;
        return { status: 201, body: { map: { id: "m3", title: "Copy" } } };
      },
    });
    expect(within(dialog).getByText("You changed this map or its data")).toBeVisible();
    expect(within(dialog).getByText(/changes that aren't saved/)).toBeVisible();
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep a copy" }));
    await waitFor(() => expect(items(dialog, "Goes")).toEqual([`The map “${MAP.title}”`]));
    expect(items(dialog, "Stays")).toContain("The layer “Cities”, on “Copy”");
    // A second copy is nobody's wish.
    expect(within(dialog).queryByRole("button", { name: "Keep a copy" })).toBeNull();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("says who loses a public or shared map", async () => {
    const { dialog } = await open(
      removal({
        map: { ...MAP, public: true, shared: true },
        layers: [layer(CITIES, { public: true }), layer(QUAKES)],
      }),
    );
    expect(within(dialog).getByText(/address stops working for everyone/)).toBeVisible();
    expect(within(dialog).getByText(/“Cities” can be read by everyone/)).toBeVisible();
  });

  it("shows why it is refused, and can't be confirmed", async () => {
    const message = "An admin shared this map. Ask an admin to delete it.";
    const { dialog, confirm } = await open(
      removal({ refused: { code: "admin_required", message } }),
    );
    expect(within(dialog).getByText(message)).toBeVisible();
    expect(confirm).toBeDisabled();
  });

  it("can't be confirmed when there is nothing to remove now", async () => {
    const { dialog, confirm } = await open(
      removal({ map: null, layers: [layer(CITIES, { stays: true, usedByOthers: 1 })] }),
    );
    expect(within(dialog).getByText("There is nothing to remove now.")).toBeVisible();
    expect(items(dialog, "Stays")[0]).toBe("The layer “Cities”, on someone else's map");
    expect(confirm).toBeDisabled();
  });

  it("stays open after a failure, to go on from there", async () => {
    let fails = true;
    const { dialog, confirm } = await open(removal(), {
      "DELETE /api/sample": () =>
        fails
          ? { status: 503, body: { error: "sample_removal_stopped", message: "Try again." } }
          : { body: { removed: { map: true, layers: 2, file: true }, sample: null } },
    });
    await userEvent.click(confirm);
    expect(await within(dialog).findByText("Try again.")).toBeVisible();
    fails = false;
    await waitFor(() => expect(confirm).toBeEnabled());
    await userEvent.click(confirm);
    expect(await findToast("The sample data is removed.")).toBeVisible();
  });

  it("offers the rest after a removal that stopped", async () => {
    renderSample({
      "GET /api/sample": { body: { sample: sample({ state: "removing", map: null }) } },
    });
    expect(await screen.findByRole("button", { name: "Remove the rest" })).toBeVisible();
  });
});
