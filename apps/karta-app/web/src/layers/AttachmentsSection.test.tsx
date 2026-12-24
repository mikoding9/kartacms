import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Layer } from "../api/types.ts";
import { findToast, makeLayer, renderAt, stubFetch } from "../test/utils.tsx";
import { AttachmentsSection } from "./AttachmentsSection.tsx";
import { canHaveAttachments } from "./attachmentSummary.ts";
import { ScheduleSection } from "./ScheduleSection.tsx";

afterEach(() => vi.unstubAllGlobals());

const upload = (enabled: boolean, isPrivate = false, overrides: Partial<Layer> = {}) =>
  makeLayer({
    sourceType: "upload",
    effectiveFeatureId: "karta_fid",
    attachments: { enabled, private: isPrivate },
    ...overrides,
  });

function setup(
  layer: Layer,
  {
    count = 0,
    url = null as string | null,
    schedules = false,
    patch = { body: { layer } } as { status?: number; body: unknown },
  } = {},
) {
  const path = `/api/layers/${layer.id}`;
  const stub = stubFetch({
    [`GET ${path}/attachments/summary`]: { body: { count, bytes: count * 1024 } },
    [`GET ${path}/schedule`]: { body: { schedule: url ? { url } : null } },
    [`GET ${path}/attachment-imports`]: { body: { imports: [] } },
    [`PATCH ${path}`]: patch,
  });
  renderAt(
    "/",
    schedules ? <ScheduleSection layer={layer} /> : <AttachmentsSection layer={layer} />,
  );
  return () => stub.calls.filter((call) => call.method === "PATCH").map((call) => call.body);
}

const ON = "Features can have photos and files";
const PRIVATE = "Keep photos and files private";
const confirm = async (name: string) =>
  userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name }));

describe("Photos and files on the overview (D-186)", () => {
  it("is for uploaded vector layers with a feature id", () => {
    expect(canHaveAttachments(upload(false))).toBe(true);
    expect(canHaveAttachments(upload(false, false, { effectiveFeatureId: null }))).toBe(false);
    expect(canHaveAttachments(upload(false, false, { kind: "raster" }))).toBe(false);
    expect(canHaveAttachments(makeLayer({ effectiveFeatureId: "id" }))).toBe(false);
    // Nor a registered table that can be edited (D-192).
    expect(
      canHaveAttachments(makeLayer({ effectiveFeatureId: "id", editBlock: null, canEdit: true })),
    ).toBe(false);
  });

  it("turns on after saying that a replace removes them", async () => {
    const sent = setup(upload(false));
    await userEvent.click(await screen.findByRole("switch", { name: ON }));
    expect(await screen.findByText(/later removes all its photos and files/)).toBeInTheDocument();
    expect(sent()).toEqual([]);
    await confirm("Turn on");
    await findToast("Features can have photos and files now.");
    expect(sent()).toEqual([{ attachments: { enabled: true } }]);
  });

  it("turns off at once, with what there is kept", async () => {
    const sent = setup(upload(true), { count: 2 });
    expect(await screen.findByText("2 photos and files, 2 KB.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("switch", { name: ON }));
    await findToast(/Nothing was deleted/);
    expect(sent()).toEqual([{ attachments: { enabled: false } }]);
  });

  it("can't be turned off while photos are being added, and says what to do (D-190)", async () => {
    const layer = upload(true);
    setup(layer, {
      patch: { status: 409, body: { error: "import_active", message: "Busy.", importId: "i1" } },
    });
    await userEvent.click(await screen.findByRole("switch", { name: ON }));
    expect(await findToast(/Wait until that is done, or stop it/)).toBeInTheDocument();
  });

  it("asks before others see what was private", async () => {
    const sent = setup(upload(true, true, { visibility: "public" }), { count: 1 });
    await userEvent.click(await screen.findByRole("switch", { name: PRIVATE }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/Anyone can see them, without signing in/);
    await confirm("Stop keeping them private");
    await waitFor(() => expect(sent()).toEqual([{ attachments: { private: false } }]));
  });

  it("can't be turned on beside a schedule that loads a file, and says the way out", async () => {
    setup(upload(false), { url: "https://example.org/a.gpkg" });
    expect(
      await screen.findByText(/remove the schedule under Keep up to date/),
    ).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: ON })).toHaveAttribute("aria-disabled", "true");
  });

  it("the schedule says the reverse", async () => {
    setup(upload(true), { schedules: true });
    expect(await screen.findByText(/turn them off under Photos and files/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set up…" })).toBeDisabled();
  });

  it("the schedule is blocked by files that are only hidden too", async () => {
    setup(upload(false), { schedules: true, count: 3 });
    expect(await screen.findByText(/turn Photos and files on, delete them/)).toBeInTheDocument();
  });
});
