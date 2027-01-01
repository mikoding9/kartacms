import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Layer, LayerSchedule } from "../api/types.ts";
import { resetJobEventsForTests } from "../notifications/events.ts";
import { FakeEventSource, jobEvent, stubEventSource } from "../notifications/fakeEventSource.ts";
import { findToast, makeLayer, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { clearToastsForTests } from "../ui/toast.tsx";
import { ScheduleSection } from "./ScheduleSection.tsx";

afterEach(() => {
  cleanup();
  clearToastsForTests();
  vi.unstubAllGlobals();
});

const upload = makeLayer({ sourceType: "upload", sourceSchema: "karta_data", uploadId: "up0" });
const PATH = `/api/layers/${upload.id}/schedule`;

const schedule = (overrides: Partial<LayerSchedule> = {}): LayerSchedule => ({
  url: "https://data.example.org/roads.gpkg?key=s3cret",
  headerName: "Authorization",
  hasHeader: true,
  every: "day",
  atMinute: 30,
  atHour: 3,
  onWeekday: 1,
  enabled: true,
  stopped: false,
  nextRunAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
  lastRunAt: "2026-12-23T03:30:00Z",
  endedAt: "2026-12-23T03:31:00Z",
  lastStatus: "ok",
  lastError: null,
  failures: 0,
  jobId: "job1",
  setBy: { id: "u1", name: "Ada Admin" },
  ...overrides,
});

function setup(current: LayerSchedule | null, routes: StubRoutes = {}, layer: Layer = upload) {
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { schedule: current } },
    ...routes,
  });
  return { ...stub, ...renderAt(`/layers/${layer.id}`, <ScheduleSection layer={layer} />) };
}

/** What a new or changed schedule is answered with before its first run. */
const NOT_RUN = { lastRunAt: null, lastStatus: null, jobId: null } as const;

const menuItem = async (name: string) => {
  await userEvent.click(await screen.findByRole("button", { name: "Schedule actions" }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
};

describe("Keep up to date (D-176)", () => {
  it("sets a schedule up with an address and a header", async () => {
    const { calls } = setup(null, { [`PUT ${PATH}`]: { body: { schedule: schedule(NOT_RUN) } } });
    await userEvent.click(await screen.findByRole("button", { name: "Set up…" }));
    const dialog = await screen.findByRole("dialog", { name: "Keep up to date" });
    await userEvent.type(within(dialog).getByLabelText("Address"), "https://example.org/r.gpkg");
    await userEvent.type(within(dialog).getByLabelText("Header (optional)"), "Authorization");
    const value = within(dialog).getByLabelText("Header value");
    expect(value).toHaveAttribute("type", "password");
    await userEvent.type(value, "Bearer abc");
    await chooseOption(within(dialog).getByRole("combobox", { name: "How often" }), "Every week");
    await chooseOption(within(dialog).getByRole("combobox", { name: "Day (UTC)" }), "Tuesday");
    expect(within(dialog).getByText(/^Every Tuesday at 03:00 UTC/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Every day at 03:30 UTC")).toBeInTheDocument();
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
      url: "https://example.org/r.gpkg",
      header: { name: "Authorization", value: "Bearer abc" },
      every: "week",
      atMinute: 0,
      atHour: 3,
      onWeekday: 2,
      enabled: true,
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Keep up to date" })).toBeNull(),
    );
    expect(JSON.stringify({ ...localStorage })).not.toContain("Bearer abc");
  });

  it("shows the address without its query, and that a header is stored", async () => {
    setup(schedule());
    expect(await screen.findByText("https://data.example.org/roads.gpkg?…")).toBeInTheDocument();
    expect(screen.queryByText(/s3cret/)).toBeNull();
    expect(screen.getByText("(value stored, not shown)")).toBeInTheDocument();
    expect(screen.getByText("Set by")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the job" })).toHaveAttribute(
      "href",
      "/jobs/job1",
    );
  });

  it("starts a reload, follows it, and reloads the layer when it ends", async () => {
    let current = schedule();
    const { calls } = setup(null, {
      [`GET ${PATH}`]: () => ({ body: { schedule: current } }),
      [`POST ${PATH}/run`]: () => {
        const running = schedule({ lastStatus: "running", jobId: null });
        current = schedule({ lastStatus: "unchanged", lastRunAt: "2026-12-24T09:00:00Z" });
        return { status: 202, body: { schedule: running } };
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Reload now" }));
    expect(await screen.findByText(/Running now/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload now" })).toBeDisabled();
    const before = calls.length;
    expect(
      await screen.findByText(/Nothing new at the address/, undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(calls.length).toBeGreaterThan(before);
    expect(screen.getByRole("button", { name: "Reload now" })).toBeEnabled();
  });

  it("waits for the end of the run's job instead of asking every 2 s (D-276)", async () => {
    stubEventSource();
    vi.useFakeTimers();
    try {
      let current = schedule({ lastStatus: "running", jobId: "j1" });
      const { calls } = setup(null, {
        [`GET ${PATH}`]: () => ({ body: { schedule: current } }),
      });
      const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      const asked = () => calls.filter((call) => call.path === PATH).length;
      await pass(10);
      act(() => FakeEventSource.latest().open());
      await pass(10);
      const before = asked();
      for (let n = 1; n <= 10; n++) {
        act(() =>
          FakeEventSource.latest().emit("job", jobEvent({ layerId: upload.id, progress: n / 20 })),
        );
        await pass(2_000);
      }
      // The first event is news: nothing was known of the job before.
      expect(asked()).toBe(before + 1);
      act(() =>
        FakeEventSource.latest().emit("job", jobEvent({ layerId: upload.id, status: "succeeded" })),
      );
      await pass(10);
      // The run is settled a moment after its job.
      current = schedule({ jobId: "j1", lastRunAt: "2026-12-24T09:00:00Z" });
      expect(screen.getByText(/Running now/)).toBeInTheDocument();
      await pass(2_100);
      expect(screen.queryByText(/Running now/)).toBeNull();
    } finally {
      resetJobEventsForTests();
      vi.useRealTimers();
    }
  });

  it("says why the last run failed, and turns a stopped schedule on again", async () => {
    const { calls } = setup(
      schedule({
        enabled: false,
        stopped: true,
        failures: 10,
        lastStatus: "failed",
        lastError: "The address answered 404.",
        nextRunAt: null,
      }),
      { [`PUT ${PATH}`]: { body: { schedule: schedule({ lastStatus: "ok" }) } } },
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Stopped after 10 failures in a row");
    expect(alert).toHaveTextContent("The address answered 404.");
    await userEvent.click(within(alert).getByRole("button", { name: "Turn on again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    const body = calls.find((call) => call.method === "PUT")?.body;
    expect(body).toMatchObject({ enabled: true, every: "day", atHour: 3, atMinute: 30 });
    expect(body).not.toHaveProperty("header");
  });

  it("doesn't say the old data is kept when only the build failed", async () => {
    setup(
      schedule({
        failures: 1,
        lastStatus: "failed",
        lastError: "The new data is loaded, but its tiles could not be built: No memory.",
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("tiles could not be built");
    expect(alert).not.toHaveTextContent("keeps the data it had");
  });

  it("puts a refused address on its field and keeps the dialog open", async () => {
    setup(schedule(), {
      [`PUT ${PATH}`]: {
        status: 422,
        body: { error: "url_not_allowed", message: "This address is private." },
      },
    });
    await menuItem("Edit");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Header value")).toHaveValue("");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("This address is private.")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Address")).toHaveAttribute("aria-invalid", "true");
  });

  it("shows a refused header change at the header, and keeps what was typed", async () => {
    const message = "Only an admin can change its header.";
    const { calls } = setup(schedule(), {
      [`PUT ${PATH}`]: { status: 403, body: { error: "admin_required", message } },
    });
    await menuItem("Edit");
    const dialog = await screen.findByRole("dialog");
    const value = within(dialog).getByLabelText("Header value");
    await userEvent.type(value, "Bearer new");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText(message)).toBeInTheDocument();
    expect(value).toHaveAttribute("aria-invalid", "true");
    expect(value).toHaveValue("Bearer new");

    // Without the change, the header is left out.
    await userEvent.clear(value);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "PUT")).toHaveLength(2));
    expect(calls.findLast((call) => call.method === "PUT")?.body).not.toHaveProperty("header");
  });

  it("says whether saving turns the schedule on, and why the value is asked again", async () => {
    setup(schedule({ enabled: false, nextRunAt: null }));
    await menuItem("Edit");
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/stays off when you save/)).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText("Address"), "2");
    expect(within(dialog).getByText(/The address changed, so enter the value again/)).toBeVisible();
    cleanup();

    setup(schedule({ enabled: false, stopped: true, failures: 10, nextRunAt: null }));
    await menuItem("Edit");
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Saving turns it on again/)).toBeInTheDocument();
  });

  it("says that a change drops the reload that was waiting (D-185)", async () => {
    setup(schedule({ lastStatus: "running", jobId: null }), {
      [`PUT ${PATH}`]: { body: { schedule: schedule({ enabled: false, nextRunAt: null }) } },
    });
    await menuItem("Turn off");
    expect(
      await findToast("The schedule is off. The reload that was waiting to start won't run."),
    ).toBeInTheDocument();
  });

  it("turns off, and removes after asking", async () => {
    const { calls } = setup(schedule(), {
      [`PUT ${PATH}`]: { body: { schedule: schedule({ enabled: false, nextRunAt: null }) } },
      [`DELETE ${PATH}`]: { status: 204 },
    });
    await menuItem("Turn off");
    expect(await screen.findByText("Off")).toBeInTheDocument();
    await menuItem("Remove");
    const dialog = await screen.findByRole("alertdialog", { name: "Remove the schedule?" });
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(await screen.findByRole("button", { name: "Set up…" })).toBeInTheDocument();
  });

  it("asks a registered table for no address", async () => {
    const table = makeLayer();
    const { calls } = setup(
      null,
      {
        [`PUT ${PATH}`]: {
          body: {
            schedule: schedule({ ...NOT_RUN, url: null, headerName: null, hasHeader: false }),
          },
        },
      },
      table,
    );
    expect(
      await screen.findByRole("heading", { name: "Refresh on a schedule" }),
    ).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Set up…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText("Address")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("button", { name: "Refresh now" })).toBeInTheDocument();
    expect(calls.find((call) => call.method === "PUT")?.body).not.toHaveProperty("url");
  });

  it("says when a reload can't start", async () => {
    setup(schedule(), {
      [`POST ${PATH}/run`]: {
        status: 409,
        body: { error: "replace_active", message: "The data is being replaced." },
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Reload now" }));
    expect(await findToast("The data is being replaced.")).toBeInTheDocument();
  });
});
