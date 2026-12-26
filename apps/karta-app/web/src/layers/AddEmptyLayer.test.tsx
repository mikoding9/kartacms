import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrentUser, Job } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { ADMIN, PUBLISHER, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { AddLayerPage } from "./AddLayerPage.tsx";

const JOB: Job = {
  id: "job1",
  type: "layer_create",
  status: "queued",
  progress: 0,
  layerId: null,
  layerIds: [],
  uploadId: null,
  result: null,
  error: null,
  attempts: 0,
  createdAt: "2026-12-24T10:00:00Z",
  startedAt: null,
  finishedAt: null,
  createdBy: { id: "u1", name: "Ada" },
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(user: CurrentUser, routes: StubRoutes = {}) {
  const server = { job: JOB };
  const stub = stubFetch({
    "GET /api/teams": { body: { teams: [{ id: "t-field", name: "Field" }] } },
    "POST /api/layers/empty": () => ({ status: 202, body: { job: server.job } }),
    "GET /api/jobs/job1": () => ({ body: { job: server.job } }),
    ...routes,
  });
  const view = renderAt(
    "/layers/new?source=empty",
    <CurrentUserProvider user={user}>
      <AddLayerPage />
    </CurrentUserProvider>,
  );
  const sent = () => stub.calls.filter((call) => call.method === "POST").map((call) => call.body);
  return { ...view, ...stub, server, sent };
}
const create = () => userEvent.click(screen.getByRole("button", { name: "Create layer" }));

describe("Start empty", () => {
  it("makes a layer and opens it ready to draw", async () => {
    const { server, sent, location } = setup(PUBLISHER);
    expect(screen.getByRole("button", { name: /Start empty/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Registering tables and remote sources is for admins.
    expect(screen.queryByRole("button", { name: /PostGIS table|Remote source/ })).toBeNull();
    await create();
    expect(screen.getByText("Enter a title.")).toBeInTheDocument();
    expect(sent()).toEqual([]);

    await userEvent.type(screen.getByRole("textbox", { name: "Title" }), "Test sites");
    await userEvent.click(screen.getByRole("radio", { name: /Areas/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Name of field 1" }), "name");
    await userEvent.click(screen.getByRole("button", { name: "Add field" }));
    const second = screen.getByRole("textbox", { name: "Name of field 2" });
    expect(second).toHaveFocus();
    await userEvent.type(second, "Name");
    await userEvent.click(screen.getByRole("button", { name: "Add field" }));
    await create();
    expect(screen.getByText(/already a column called “name”/)).toBeInTheDocument();
    expect(sent()).toEqual([]);
    await userEvent.type(second, " of owner");
    await chooseOption(
      screen.getByRole("combobox", { name: "Type of Name of owner" }),
      "Yes or no",
    );
    await create();
    await waitFor(() =>
      expect(sent()).toEqual([
        {
          title: "Test sites",
          teamId: "t-field",
          geometryType: "polygon",
          fields: [
            { name: "name", type: "text" },
            { name: "Name of owner", type: "boolean" },
          ],
        },
      ]),
    );
    expect(await screen.findByText(/Making the layer/)).toBeInTheDocument();
    server.job = { ...JOB, status: "succeeded", layerId: "l1", layerIds: ["l1"] };
    await act(() => vi.advanceTimersByTimeAsync(2100));
    await waitFor(() => expect(location.history.at(-1)).toBe("/layers/l1/data?draw=1"));
  });

  it("offers an admin no team too, and keeps the form when the job fails", async () => {
    const { server, sent } = setup(ADMIN);
    await userEvent.type(await screen.findByRole("textbox", { name: "Title" }), "Sites");
    expect(screen.getByRole("combobox", { name: "Team" })).toHaveTextContent("No team");
    server.job = { ...JOB, status: "failed", error: "No room." };
    await create();
    expect(sent()).toEqual([{ title: "Sites", geometryType: "point", fields: [] }]);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The layer could not be made");
    expect(alert).toHaveTextContent("No room.");
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Sites");
  });

  it("says beside the team when it was refused", async () => {
    setup(PUBLISHER, {
      "POST /api/layers/empty": { status: 403, body: { error: "not_in_team", message: "No." } },
    });
    await userEvent.type(screen.getByRole("textbox", { name: "Title" }), "Sites");
    await create();
    expect(await screen.findByText(/You aren't in that team any more/)).toBeInTheDocument();
  });

  it("tells someone without a team to ask, and offers nothing", async () => {
    setup({ ...PUBLISHER, teams: [] });
    expect(screen.getByText("You need a team to upload")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Source" })).toBeNull();
    expect(within(document.body).queryByRole("button", { name: "Create layer" })).toBeNull();
  });
});
