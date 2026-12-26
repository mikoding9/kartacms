import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Font, Job, SpriteSet } from "../api/types.ts";
import { findToast, renderAt, stubFetch } from "../test/utils.tsx";
import { checkFontFile, FontsPage, fontsRefreshInterval } from "./FontsPage.tsx";
import { checkIconFiles, IconsPage, spriteSetsRefreshInterval } from "./IconsPage.tsx";

const user = vi.hoisted(() => ({ canAdminister: true }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: user.canAdminister ? "admin" : "viewer",
    abilities: user.canAdminister ? ["administer", "manage_layers", "edit_features"] : [],
    teams: user.canAdminister ? [] : [{ id: "t-field", name: "Field" }],
  }),
}));

beforeEach(() => {
  user.canAdminister = true;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job1",
    type: "sprite_build",
    status: "succeeded",
    progress: 1,
    layerId: null,
    layerIds: [],
    uploadId: null,
    result: null,
    error: null,
    attempts: 1,
    createdAt: "2026-12-21T10:00:00Z",
    startedAt: null,
    finishedAt: null,
    createdBy: { id: "u1", name: "Ada" },
    ...overrides,
  };
}

const SPRITE_URL = "http://localhost:3000/pub/sprites/pois/4/sprite";

function makeSet(overrides: Partial<SpriteSet> = {}): SpriteSet {
  return {
    id: "set1",
    name: "Points of interest",
    slug: "pois",
    revision: 4,
    sdf: true,
    built: true,
    spriteUrl: SPRITE_URL,
    icons: [
      { id: "i1", name: "cafe", createdAt: "2026-12-21T10:00:00Z" },
      { id: "i2", name: "museum", createdAt: "2026-12-21T10:00:00Z" },
    ],
    job: makeJob(),
    ...overrides,
  };
}

const DEFAULT_SET = makeSet({
  id: "set0",
  name: "Default",
  slug: "default",
  revision: 0,
  built: false,
  spriteUrl: null,
  icons: [],
  job: null,
});

const SHEET = {
  cafe: { x: 0, y: 0, width: 24, height: 24, pixelRatio: 1 },
  museum: { x: 24, y: 8, width: 20, height: 16, pixelRatio: 1 },
};

describe("Icons page", () => {
  it("draws each icon from its uploaded SVG", async () => {
    stubFetch({
      "GET /api/sprite-sets": { body: { spriteSets: [DEFAULT_SET, makeSet()] } },
      "GET /pub/sprites/pois/4/sprite.json": { body: SHEET },
    });
    renderAt("/assets/icons/pois", <IconsPage slug="pois" />);
    // Not a distance field in the built sheet: its own colours.
    await waitFor(() =>
      expect(screen.getByTestId("sprite-icon-museum")).toHaveAttribute(
        "src",
        "/api/sprite-sets/set1/icons/i2/svg",
      ),
    );
    expect(screen.getByText("karta-pois")).toBeInTheDocument();
    // The default set cannot be deleted; others can.
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Points of interest" }),
    );
    expect(await screen.findByRole("menuitem", { name: "Delete set" })).toBeInTheDocument();
    cleanup();
    renderAt("/assets/icons", <IconsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "More actions for Default" }));
    expect(await screen.findByRole("menuitem", { name: "Edit set" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Delete set" })).toBeNull();
  });

  it("shows the sets as tabs, one open, with a search over all of them (D-198)", async () => {
    const transport = makeSet({
      id: "set2",
      name: "Transport",
      slug: "transport",
      icons: [{ id: "i3", name: "bus", createdAt: "2026-12-21T10:00:00Z" }],
      job: makeJob({ status: "failed", error: "No room." }),
    });
    stubFetch({
      "GET /api/sprite-sets": { body: { spriteSets: [makeSet(), transport] } },
      "GET /pub/sprites/pois/4/sprite.json": { body: SHEET },
    });
    // An unknown set opens the first.
    renderAt("/assets/icons/gone", <IconsPage slug="gone" />);
    const tabs = within(await screen.findByRole("navigation", { name: "Sprite sets" }));
    const [first, second] = tabs.getAllByRole("link") as [HTMLElement, HTMLElement];
    expect(first).toHaveAttribute("aria-current", "page");
    expect(first).toHaveTextContent("Points of interest2");
    expect(second).toHaveAttribute("href", "/assets/icons/transport");
    expect(second).not.toHaveAttribute("aria-current");
    expect(within(second).getByRole("img", { name: "The last build failed" })).toBeInTheDocument();
    expect(screen.queryByText("bus")).toBeNull();

    await userEvent.type(screen.getByRole("searchbox", { name: "Search icons" }), "BUS{Enter}");
    expect(await screen.findByText(/No icon here matches/)).toBeInTheDocument();
    expect(first).toHaveTextContent("Points of interest0");
    expect(second).toHaveTextContent("Transport1");
  });

  it("uploads several SVGs as multipart form data", async () => {
    let sets = [makeSet({ icons: [] })];
    const { calls } = stubFetch({
      "GET /api/sprite-sets": () => ({ body: { spriteSets: sets } }),
      "GET /pub/sprites/pois/4/sprite.json": { body: {} },
      "POST /api/sprite-sets/set1/icons": () => {
        const job = makeJob({ id: "job2", status: "queued" });
        sets = [makeSet({ job })];
        return { status: 201, body: { icons: sets[0]?.icons, job } };
      },
    });
    renderAt("/assets/icons", <IconsPage />);
    const input = await screen.findByLabelText("SVG files for Points of interest");
    const files = [
      new File(["<svg/>"], "cafe.svg", { type: "image/svg+xml" }),
      new File(["<svg/>"], "museum.svg", { type: "image/svg+xml" }),
    ];
    await userEvent.upload(input, files);
    expect(await screen.findByText(/Added 2 icons/)).toBeInTheDocument();
    const post = calls.find((call) => call.method === "POST");
    expect(post?.body).toBeInstanceOf(FormData);
    const form = (post ?? { body: new FormData() }).body as FormData;
    expect(form.getAll("file").map((file) => (file as File).name)).toEqual([
      "cafe.svg",
      "museum.svg",
    ]);
    // Not in the sheet yet while the build is queued.
    expect(
      await screen.findByRole("img", { name: /cafe \(not in the built sheet yet\)/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("Queued")).toBeInTheDocument();
  });

  it("refuses files that are not SVG before sending", async () => {
    const { calls } = stubFetch({
      "GET /api/sprite-sets": { body: { spriteSets: [makeSet()] } },
      "GET /pub/sprites/pois/4/sprite.json": { body: SHEET },
    });
    renderAt("/assets/icons", <IconsPage />);
    const input = await screen.findByLabelText("SVG files for Points of interest");
    await userEvent.upload(input, [new File(["x"], "photo.png", { type: "image/png" })], {
      applyAccept: false,
    });
    expect(await findToast(/Only SVG files can be icons: photo.png/)).toBeInTheDocument();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("deletes an icon after a confirmation", async () => {
    const { calls } = stubFetch({
      "GET /api/sprite-sets": { body: { spriteSets: [makeSet()] } },
      "GET /pub/sprites/pois/4/sprite.json": { body: SHEET },
      "DELETE /api/sprite-sets/set1/icons/i1": { body: { job: makeJob({ status: "queued" }) } },
    });
    renderAt("/assets/icons", <IconsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Actions for cafe" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete the icon “cafe”?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(
        calls.some((call) => call.method === "DELETE" && call.path.endsWith("/icons/i1")),
      ).toBe(true),
    );
  });

  it("creates a sprite set", async () => {
    const { calls } = stubFetch({
      "GET /api/sprite-sets": { body: { spriteSets: [DEFAULT_SET] } },
      "POST /api/sprite-sets": { status: 201, body: { spriteSet: makeSet() } },
    });
    const { location } = renderAt("/assets/icons", <IconsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "New sprite set" }));
    await userEvent.type(await screen.findByLabelText("Name"), "Points of interest");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "POST")?.body).toEqual({
        name: "Points of interest",
        sdf: true,
      }),
    );
    await waitFor(() => expect(location.history?.at(-1)).toBe("/assets/icons/pois"));
  });

  it("points admins to Temaki with its credit and the upload limit", async () => {
    stubFetch({ "GET /api/sprite-sets": { body: { spriteSets: [DEFAULT_SET] } } });
    renderAt("/assets/icons", <IconsPage />);
    expect(await screen.findByRole("link", { name: "Temaki" })).toHaveAttribute(
      "href",
      "https://rapideditor.github.io/temaki/docs/",
    );
    expect(screen.getByText(/Temaki icons by Bryan Housel/)).toBeInTheDocument();
    expect(screen.getByText(/No icons yet. Upload up to 100 SVG files/)).toBeInTheDocument();
    const many = Array.from({ length: 101 }, (_, i) => new File(["<svg/>"], `${i}.svg`));
    expect(checkIconFiles(many)).toMatch(/at most 100 icons at a time: you chose 101/);
  });

  it("draws a recolourable icon as a mask, and turns recolouring off", async () => {
    const { calls } = stubFetch({
      "GET /api/sprite-sets": { body: { spriteSets: [makeSet()] } },
      "GET /pub/sprites/pois/4/sprite.json": {
        body: { cafe: { x: 27, y: 0, width: 27, height: 27, pixelRatio: 1, sdf: true } },
      },
      "PATCH /api/sprite-sets/set1": { body: { spriteSet: makeSet({ sdf: false }) } },
    });
    renderAt("/assets/icons", <IconsPage />);
    const cafe = await screen.findByTestId("sprite-icon-cafe");
    expect(cafe.tagName).toBe("SPAN");
    expect(cafe.getAttribute("style")).toContain("/api/sprite-sets/set1/icons/i1/svg");
    // The sheet lacks this one: shown already, but marked.
    expect(
      await screen.findByRole("img", { name: "museum (not in the built sheet yet)" }),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Points of interest" }),
    );
    await userEvent.click(await screen.findByRole("menuitem", { name: "Edit set" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: /Recolourable icons/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({
        name: "Points of interest",
        sdf: false,
      }),
    );
  });

  it("hides the changes from non-admins", async () => {
    user.canAdminister = false;
    stubFetch({
      "GET /api/sprite-sets": { body: { spriteSets: [makeSet()] } },
      "GET /pub/sprites/pois/4/sprite.json": { body: SHEET },
    });
    renderAt("/assets/icons", <IconsPage />);
    await screen.findByTestId("sprite-icon-cafe");
    expect(screen.queryByRole("button", { name: /Upload icons/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions for cafe" })).not.toBeInTheDocument();
  });

  it("polls only while a build is queued or running, and checks files", () => {
    expect(spriteSetsRefreshInterval({ spriteSets: [makeSet()] })).toBe(0);
    expect(
      spriteSetsRefreshInterval({ spriteSets: [makeSet({ job: makeJob({ status: "running" }) })] }),
    ).toBe(2000);
    const big = new File([new Uint8Array(300 * 1024)], "big.svg");
    expect(checkIconFiles([big])).toMatch(/at most 256 KB/);
    expect(checkIconFiles([new File(["<svg/>"], "ok.SVG")])).toBeNull();
  });
});

function makeFont(overrides: Partial<Font> = {}): Font {
  return {
    id: null,
    name: "Noto Sans Regular",
    builtIn: true,
    status: "ready",
    error: null,
    filename: null,
    job: null,
    ...overrides,
  };
}

describe("Fonts page", () => {
  const uploaded = makeFont({
    id: "f1",
    name: "Open Sans Bold",
    builtIn: false,
    filename: "OpenSans-Bold.ttf",
    job: makeJob({ id: "jf1", type: "glyph_build" }),
  });
  const failed = makeFont({
    id: "f2",
    name: null,
    builtIn: false,
    status: "failed",
    error: 'A font named "Noto Sans Regular" already exists.',
    filename: "Noto.ttf",
    job: makeJob({ id: "jf2", type: "glyph_build", status: "failed" }),
  });

  it("lists bundled and uploaded fonts with their status", async () => {
    stubFetch({ "GET /api/fonts": { body: { fonts: [makeFont(), uploaded, failed] } } });
    renderAt("/assets/fonts", <FontsPage />);
    const rows = await screen.findAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(within(rows[0] as HTMLElement).queryByRole("button")).not.toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).getByText("OpenSans-Bold.ttf")).toBeInTheDocument();
    expect(within(rows[2] as HTMLElement).getByText(/already exists/)).toBeInTheDocument();
    expect(
      within(rows[2] as HTMLElement).getByRole("link", { name: "Build job of Noto.ttf" }),
    ).toHaveTextContent("Failed");
    expect(screen.getByRole("button", { name: "Delete Open Sans Bold" })).toBeInTheDocument();
  });

  it("says what a font lacks and what no font changes, for the text typed (D-198)", async () => {
    // Glyph files with an A alone, and no others.
    const file = new Uint8Array([10, 6, 26, 4, 8, 65, 56, 12]);
    const { calls } = stubFetch({
      "GET /api/fonts": { body: { fonts: [makeFont()] } },
      "GET /api/basemaps": {
        body: { basemaps: [{ id: "b", name: "Liberty", type: "vector_style", isDefault: true }] },
      },
    });
    const stubbed = globalThis.fetch;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) =>
      String(args[0]).startsWith("/pub/fonts/") ? new Response(file) : stubbed(...args),
    );
    renderAt("/assets/fonts", <FontsPage />);
    expect(
      await screen.findByText(/Your default basemap, Liberty, is a vector/),
    ).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Try your own text"), "Aß東");
    expect(await screen.findByText("Not in this font, so labels leave it out: ß")).toBeVisible();
    expect(screen.getByText(/reader's own font, whichever font you choose: 東$/)).toBeVisible();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("uploads several fonts, and says which one it refused", async () => {
    const { calls } = stubFetch({
      "GET /api/fonts": { body: { fonts: [makeFont()] } },
      "POST /api/fonts": { status: 201, body: { font: makeFont(), job: makeJob() } },
    });
    renderAt("/assets/fonts", <FontsPage />);
    const files = ["Inter.otf", "Inter.woff2", "Inter-Bold.ttf"].map((n) => new File(["OTTO"], n));
    await userEvent
      .setup({ applyAccept: false })
      .upload(await screen.findByLabelText("Font files"), files);
    expect(await screen.findByText(/2 fonts were uploaded/)).toBeInTheDocument();
    expect(screen.getAllByText("Inter.woff2").length).toBeGreaterThan(0);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });

  it("uploads a font and polls while it builds", async () => {
    let fonts = [makeFont()];
    const { calls } = stubFetch({
      "GET /api/fonts": () => ({ body: { fonts } }),
      "POST /api/fonts": () => {
        const font = makeFont({
          id: "f3",
          name: null,
          builtIn: false,
          status: "pending",
          filename: "Inter.otf",
          job: makeJob({ type: "glyph_build", status: "queued" }),
        });
        fonts = [makeFont(), font];
        return { status: 201, body: { font, job: font.job } };
      },
    });
    renderAt("/assets/fonts", <FontsPage />);
    const input = await screen.findByLabelText("Font files");
    await userEvent.upload(input, new File(["OTTO"], "Inter.otf", { type: "font/otf" }));
    expect(await screen.findByText(/Inter.otf was uploaded/)).toBeInTheDocument();
    expect(
      (
        (calls.find((call) => call.method === "POST") ?? { body: new FormData() }).body as FormData
      ).get("file"),
    ).toBeInstanceOf(File);
    expect(await screen.findByText("Building")).toBeInTheDocument();
    expect(fontsRefreshInterval({ fonts })).toBe(2000);
    expect(fontsRefreshInterval({ fonts: [makeFont()] })).toBe(0);
  });

  it("refuses other files before sending", () => {
    expect(checkFontFile(new File(["x"], "font.woff2"))).toMatch(/\.ttf/);
    expect(checkFontFile(new File(["x"], "font.TTF"))).toBeNull();
  });

  it("deletes an uploaded font", async () => {
    const { calls } = stubFetch({
      "GET /api/fonts": { body: { fonts: [makeFont(), uploaded] } },
      "DELETE /api/fonts/f1": { status: 204 },
    });
    renderAt("/assets/fonts", <FontsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete Open Sans Bold" }));
    await userEvent.click(await screen.findByRole("button", { name: "Delete font" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
  });
});
