import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrentUser } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { useSampleDialog } from "../sample/sample.ts";
import { ADMIN, EDITOR, makeLayer, PUBLISHER, renderAt, stubFetch } from "../test/utils.tsx";
import { useTheme } from "../theme/theme.ts";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { CommandPalette, PaletteTrigger, usePalette } from "./CommandPalette.tsx";
import { fuzzyScore, rankItems, readRecent } from "./commands.ts";

const startTour = vi.hoisted(() => vi.fn());
vi.mock("../onboarding/tour.ts", () => ({ startTour }));

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  localStorage.clear();
  startTour.mockReset();
  act(() => usePalette.setState({ open: false }));
  act(() => useTheme.setState({ choice: "system" }));
});

function renderPalette(user: CurrentUser = ADMIN, path = "/layers") {
  return renderAt(
    path,
    <CurrentUserProvider user={user}>
      <PaletteTrigger collapsed={false} />
      <input aria-label="Some field" />
      <CommandPalette />
    </CurrentUserProvider>,
  );
}

const pressCtrlK = (target: Element | Window = window) =>
  fireEvent.keyDown(target, { key: "k", ctrlKey: true });

/** Waits until the dialog is open and its search box has focus, which Base UI gives it a frame later. */
async function waitForPalette() {
  await screen.findByRole("dialog");
  const input = screen.getByRole("combobox", { name: /Search pages/ });
  await waitFor(() => expect(input).toHaveFocus());
  return input;
}

const optionNames = () => screen.getAllByRole("option").map((option) => option.textContent);

/** A page with something to lose. */
function Unsaved() {
  return useUnsavedChangesGuard(true, "Files are lost.").dialog;
}

describe("CommandPalette", () => {
  it("opens with Ctrl+K, also from a text field, and closes with Escape", async () => {
    stubFetch({});
    renderPalette();
    expect(screen.queryByRole("dialog")).toBeNull();
    pressCtrlK(screen.getByRole("textbox", { name: "Some field" }));
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox", { name: /Search pages/ });
    await waitFor(() => expect(input).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("opens with / outside a text field, and from the trigger", async () => {
    stubFetch({});
    renderPalette();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Some field" }), { key: "/" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(document.body, { key: "/" });
    expect(await screen.findByRole("dialog", { name: "Command palette" })).toBeInTheDocument();
    act(() => usePalette.setState({ open: false }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: /Search…/ }));
    expect(await screen.findByRole("dialog", { name: "Command palette" })).toBeInTheDocument();
  });

  it("asks a page with unsaved changes before it leaves or signs out", async () => {
    const { calls } = stubFetch({
      "POST /api/auth/sign-out": { body: { success: true } },
    });
    const { current } = renderAt(
      "/layers/l1/data",
      <CurrentUserProvider user={ADMIN}>
        <CommandPalette />
        <Unsaved />
      </CurrentUserProvider>,
    );
    const choose = async (name: string) => {
      pressCtrlK();
      await waitForPalette();
      await userEvent.click(screen.getByRole("option", { name }));
      return within(await screen.findByRole("alertdialog", { name: "Leave without saving?" }));
    };
    const signedOut = () => calls.some((call) => call.path === "/api/auth/sign-out");
    let ask = await choose("Sign out");
    expect(ask.getByText("Files are lost.")).toBeInTheDocument();
    await userEvent.click(ask.getByRole("button", { name: "Cancel" }));
    expect(signedOut()).toBe(false);
    ask = await choose("Maps");
    expect(current()).toBe("/layers/l1/data");
    await userEvent.click(ask.getByRole("button", { name: "Leave" }));
    expect(current()).not.toBe("/layers/l1/data");
    ask = await choose("Sign out");
    await userEvent.click(ask.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(signedOut()).toBe(true));
  });

  it("filters pages as the user types", async () => {
    stubFetch({
      "GET /api/layers": { body: { layers: [], total: 0 } },
      "GET /api/maps": { body: { maps: [] } },
      "GET /api/users": { body: { users: [] } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    renderPalette();
    pressCtrlK();
    await waitForPalette();
    await userEvent.keyboard("basem");
    await waitFor(() => expect(optionNames()).toContain("Assets › Basemaps"));
    expect(optionNames()).not.toContain("Layers");
  });

  it("offers the sample data, or to remove it, as it is now", async () => {
    let state: string | null = null;
    stubFetch({
      "GET /api/sample": () => ({
        body: { sample: state && { state, progress: 1, map: null, layers: [], kept: true } },
      }),
    });
    const { unmount } = renderPalette(PUBLISHER);
    pressCtrlK();
    await waitForPalette();
    expect(optionNames()).toContain("Try it with sample data");
    expect(optionNames()).not.toContain("Remove the sample data");
    unmount();
    act(() => usePalette.setState({ open: false }));
    // Also when the dashboard is quiet about what other maps still use.
    state = "removing";
    renderPalette(PUBLISHER);
    pressCtrlK();
    await waitForPalette();
    await waitFor(() => expect(optionNames()).toContain("Remove the sample data"));
    expect(optionNames()).not.toContain("Try it with sample data");
    await userEvent.click(screen.getByRole("option", { name: "Remove the sample data" }));
    expect(useSampleDialog.getState().open).toBe("remove");
    useSampleDialog.setState({ open: null });
  });

  it("hides admin-only pages and actions from other users", async () => {
    stubFetch({});
    renderPalette(EDITOR);
    pressCtrlK();
    await screen.findByRole("dialog");
    const names = optionNames();
    expect(names).toContain("Layers");
    expect(names).toContain("Settings › Account");
    expect(names).not.toContain("Jobs");
    expect(names).not.toContain("People › Users");
    expect(names).not.toContain("Audit log");
    expect(names).not.toContain("New layer");
    expect(names).not.toContain("Integrations › Webhooks");
    expect(names).not.toContain("New webhook");
    expect(names).toContain("Take the tour");
  });

  it("gives publishers uploads and jobs, and searches jobs (D-169)", async () => {
    const { calls } = stubFetch({
      "GET /api/layers": { body: { layers: [], total: 0 } },
      "GET /api/maps": { body: { maps: [] } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    renderPalette(PUBLISHER);
    pressCtrlK();
    await screen.findByRole("dialog");
    const names = optionNames();
    expect(names).toEqual(expect.arrayContaining(["Files › Uploads", "Jobs", "Upload data"]));
    for (const name of ["New layer", "New team", "Assets › Icons", "People › Users"]) {
      expect(names).not.toContain(name);
    }
    await userEvent.keyboard("ingest");
    await waitFor(() => expect(calls.some((call) => call.path === "/api/jobs")).toBe(true));
    expect(calls.some((call) => call.path === "/api/users")).toBe(false);
  });

  it("lets the server search the maps, a few at a time (D-226)", async () => {
    const { calls } = stubFetch({
      "GET /api/layers": { body: { layers: [], total: 0 } },
      "GET /api/maps": ({ url }) => ({
        body: url.includes("q=flood")
          ? // Found by a keyword: the title need not have the word.
            { maps: [{ id: "m7", title: "Rivers in spring" }], total: 1 }
          : { maps: [], total: 0 },
      }),
      "GET /api/users": { body: { users: [] } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    renderPalette();
    pressCtrlK();
    await waitForPalette();
    expect(calls.some((call) => call.path === "/api/maps")).toBe(false);
    await userEvent.keyboard("flood");
    await waitFor(() => expect(optionNames()).toContain("Rivers in spring"));
    const asked = calls.filter((call) => call.path === "/api/maps").map((call) => call.url);
    expect(asked.at(-1)).toMatch(/^\/api\/maps\?q=flood&limit=\d+$/);
    expect(asked.every((url) => url.includes("limit="))).toBe(true);
  });

  it("goes to the highlighted page on Enter and remembers it", async () => {
    stubFetch({
      "GET /api/layers": { body: { layers: [], total: 0 } },
      "GET /api/maps": { body: { maps: [] } },
      "GET /api/users": { body: { users: [] } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    const { current } = renderPalette();
    pressCtrlK();
    await waitForPalette();
    await userEvent.keyboard("jobs");
    await waitFor(() => expect(optionNames()[0]).toBe("Jobs"));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(current()).toBe("/jobs"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(readRecent().map((item) => item.label)).toEqual(["Jobs"]);
  });

  it("searches layers on the server and opens one", async () => {
    const { calls } = stubFetch({
      "GET /api/layers": {
        body: { layers: [makeLayer({ id: "l9", title: "Rivers", slug: "rivers" })], total: 1 },
      },
      "GET /api/maps": { body: { maps: [] } },
      "GET /api/users": { body: { users: [] } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    const { current } = renderPalette();
    pressCtrlK();
    await waitForPalette();
    await userEvent.keyboard("rivers");
    const option = await screen.findByRole("option", { name: /Rivers/ });
    const queries = calls
      .filter((call) => call.path === "/api/layers")
      .map((call) => new URL(call.url, "http://localhost").searchParams.get("q"));
    expect(queries).toContain("rivers");
    await userEvent.click(option);
    await waitFor(() => expect(current()).toBe("/layers/l9"));
  });

  it("finds teams for admins (D-165)", async () => {
    const team = { id: "t9", name: "Harbour crew", description: null };
    stubFetch({
      "GET /api/layers": { body: { layers: [], total: 0 } },
      "GET /api/maps": { body: { maps: [] } },
      "GET /api/users": { body: { users: [] } },
      "GET /api/teams": { body: { teams: [team] } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    const { current } = renderPalette();
    pressCtrlK();
    await waitForPalette();
    await userEvent.keyboard("harbour");
    await userEvent.click(await screen.findByRole("option", { name: /Harbour crew/ }));
    await waitFor(() => expect(current()).toBe("/access/teams/t9"));
  });

  it("runs actions: theme and the tour", async () => {
    stubFetch({
      "GET /api/layers": { body: { layers: [], total: 0 } },
      "GET /api/maps": { body: { maps: [] } },
      "GET /api/users": { body: { users: [] } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    renderPalette();
    pressCtrlK();
    await waitForPalette();
    await userEvent.keyboard("dark theme");
    await waitFor(() => expect(optionNames()[0]).toBe("Switch to dark theme"));
    await userEvent.keyboard("{Enter}");
    expect(useTheme.getState().choice).toBe("dark");

    pressCtrlK();
    await screen.findByRole("dialog");
    await userEvent.click(await screen.findByRole("option", { name: "Take the tour" }));
    expect(startTour).toHaveBeenCalledOnce();
  });
});

describe("fuzzy matching", () => {
  it("matches subsequences and prefers word starts", () => {
    expect(fuzzyScore("ppl", "People › Users")).not.toBeNull();
    expect(fuzzyScore("xyz", "People › Users")).toBeNull();
    const ranked = rankItems(
      [
        { id: "a", group: "Pages", label: "Settings › Account" },
        { id: "b", group: "Pages", label: "API keys" },
      ],
      "api",
    );
    expect(ranked.map((item) => item.id)).toEqual(["b"]);
  });
});
