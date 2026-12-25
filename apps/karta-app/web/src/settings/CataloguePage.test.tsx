import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogueSettings, CatalogueSettingsUpdate } from "../api/types.ts";
import { findToast, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { CataloguePage, countsText } from "./CataloguePage.tsx";
import type { CataloguePreviewProps } from "./CataloguePreview.tsx";

const shown = vi.hoisted(() => ({ current: null as CataloguePreviewProps | null }));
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

vi.mock("./CataloguePreview.tsx", () => ({
  default: (props: CataloguePreviewProps) => {
    shown.current = props;
    return null;
  },
}));
vi.mock("./catalogueImages.ts", async (original) => ({
  ...(await original<typeof import("./catalogueImages.ts")>()),
  shrink: async (file: File) => {
    if (file.name === "bad.txt") throw new Error("This file can't be read as a picture.");
    return new Blob(["small"], { type: "image/png" });
  },
}));

const LOOK = {
  name: null,
  logo: null,
  logoDark: null,
  hero: "painting" as const,
  heroImage: null,
  heroShade: 60,
  accent: null,
  about: null,
  featured: [] as CatalogueSettings["catalogue"]["featured"],
  headerLinks: [],
  footerLinks: [],
  signIn: true,
};

const OFF: CatalogueSettings = {
  catalogue: { ...LOOK, enabled: false, listAll: false, title: null, intro: null },
  publicCounts: { maps: 3, layers: 1 },
  featured: [],
};

/** A PATCH that applies the update to `state` and answers it. */
function patchRoute(state: { current: CatalogueSettings }) {
  return ({ body }: { body: unknown }) => {
    const update = body as CatalogueSettingsUpdate;
    state.current = {
      ...state.current,
      catalogue: { ...state.current.catalogue, ...update },
    };
    return { body: state.current };
  };
}

function renderPage(routes: StubRoutes = {}, initial: CatalogueSettings = OFF) {
  const state = { current: initial };
  const stub = stubFetch({
    "GET /api/settings/catalogue": () => ({ body: state.current }),
    "PATCH /api/settings/catalogue": patchRoute(state),
    ...routes,
  });
  return { ...stub, state, ...renderAt("/settings/catalogue", <CataloguePage />) };
}

const patches = (calls: { method: string; body: unknown }[]) =>
  calls.filter((call) => call.method === "PATCH").map((call) => call.body);

describe("CataloguePage", () => {
  it("words the counts", () => {
    expect(countsText({ maps: 3, layers: 1 }, false)).toBe(
      "3 public maps and 1 public layer would be listed.",
    );
    expect(countsText({ maps: 1, layers: 0 }, true)).toBe(
      "1 public map and 0 public layers are listed.",
    );
  });

  it("shows the setting off, with what would be listed and no link", async () => {
    renderPage();
    const toggle = await screen.findByRole("switch", {
      name: "List public maps and layers at /explore",
    });
    expect(toggle).not.toBeChecked();
    expect(
      screen.getByText(/3 public maps and 1 public layer would be listed\./),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open the catalogue/ })).not.toBeInTheDocument();
  });

  it("turns the catalogue on at once and links to /explore", async () => {
    const { calls } = renderPage();
    const toggle = await screen.findByRole("switch", {
      name: "List public maps and layers at /explore",
    });
    await userEvent.click(toggle);
    expect(await screen.findByRole("link", { name: /Open the catalogue/ })).toHaveAttribute(
      "href",
      "/explore",
    );
    expect(toggle).toBeChecked();
    expect(patches(calls)).toEqual([{ enabled: true }]);
    expect(screen.getByText(/3 public maps and 1 public layer are listed\./)).toBeInTheDocument();
  });

  it("lists what publishers make public, at once (D-208)", async () => {
    const state = { current: OFF };
    const { calls } = stubFetch({
      "GET /api/settings/catalogue": () => ({ body: state.current }),
      "PATCH /api/settings/catalogue": patchRoute(state),
    });
    renderAt("/settings/catalogue", <CataloguePage />);
    const all = await screen.findByRole("switch", {
      name: "Also list what publishers make public",
    });
    expect(all).not.toBeChecked();
    await userEvent.click(all);
    await waitFor(() => expect(all).toBeChecked());
    expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
      { listAll: true },
    ]);
    expect(screen.getByText(/Everything public is listed at once/)).toBeInTheDocument();
  });

  it("saves the title and intro, with empty meaning none", async () => {
    const { calls } = renderPage(
      {},
      {
        ...OFF,
        catalogue: { ...LOOK, enabled: true, listAll: false, title: "Open data", intro: null },
      },
    );
    const title = await screen.findByLabelText("Title");
    expect(title).toHaveValue("Open data");
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    await userEvent.clear(title);
    await userEvent.type(screen.getByLabelText("Intro"), "  Maps of the city.  ");
    await userEvent.click(save);
    expect(await findToast("Saved. Visitors see it within seconds.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ title: null, intro: "Maps of the city." }]);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("shows the look before it is saved, and sends pictures with Save (D-199)", async () => {
    let sent = 0;
    const { calls } = renderPage({
      "POST /api/settings/catalogue/images/logo": () => {
        sent++;
        return { status: 201, body: { image: "6f1c2c1e-6b8a-4c55-9d2e-1f8a3b5c7d90.png" } };
      },
    });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:logo");
    await userEvent.type(await screen.findByLabelText("Name"), "City");
    expect(screen.queryByLabelText("File for: Logo for the dark theme")).toBeNull();
    const logo = screen.getByLabelText("File for: Logo");
    await userEvent.upload(logo, new File(["x"], "logo.png", { type: "image/png" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Use your own colour" }));
    await waitFor(() =>
      expect(shown.current?.look).toMatchObject({
        name: "City",
        logoUrl: "blob:logo",
        accent: "#3f4a2a",
      }),
    );
    expect(sent).toBe(0);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([
      { name: "City", logo: "6f1c2c1e-6b8a-4c55-9d2e-1f8a3b5c7d90.png", accent: "#3f4a2a" },
    ]);
    expect(screen.getByRole("img", { name: "Logo, as chosen" })).toHaveAttribute(
      "src",
      "/api/settings/catalogue/images/6f1c2c1e-6b8a-4c55-9d2e-1f8a3b5c7d90.png",
    );
  });

  it("needs a picture for the picture heading, and says when a file is none", async () => {
    renderPage();
    await userEvent.type(await screen.findByLabelText("Name"), "City");
    await userEvent.click(screen.getByRole("radio", { name: "Your own picture" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    // Until then the preview keeps the painting.
    expect(shown.current?.look.hero).toBe("painting");
    const file = new File(["x"], "bad.txt", { type: "image/png" });
    await userEvent.upload(screen.getByLabelText("File for: Picture"), file);
    expect(await screen.findByRole("alert")).toHaveTextContent("can't be read as a picture");
    await userEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(screen.getByLabelText("Name")).toHaveValue("");
  });

  it("takes links, with a full address (D-200)", async () => {
    const { calls } = renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Add a link: At the top" }));
    const address = screen.getByLabelText("At the top, link 1: address");
    await userEvent.type(screen.getByLabelText("At the top, link 1: text"), "City");
    await userEvent.type(address, "javascript:alert(1)");
    expect(screen.queryByText(/Use a full address/)).toBeNull();
    await userEvent.tab();
    await userEvent.tab();
    expect(await screen.findByText(/Use a full address/)).toBeInTheDocument();
    expect(address).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    // Not in the preview either.
    await userEvent.clear(address);
    await userEvent.type(address, "https://city.example");
    // An empty row is no link.
    await userEvent.click(screen.getByRole("button", { name: "Add a link: At the bottom" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Show “Sign in” at the top" }));
    const link = { label: "City", url: "https://city.example" };
    await waitFor(() =>
      expect(shown.current?.look).toMatchObject({
        headerLinks: [link],
        footerLinks: [],
        signIn: false,
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ headerLinks: [link], signIn: false }]);
  });

  it("features public maps and layers in an order (D-200)", async () => {
    const item = (id: string, title: string, type: "map" | "layer") => ({
      id,
      type,
      slug: id,
      title,
      description: null,
      keywords: [],
      updatedAt: "2026-12-20T10:00:00Z",
      thumbnailUrl: null,
      url: `/m/${id}`,
    });
    const parks = item("a", "Parks", "map");
    const rivers = item("b", "Rivers", "layer");
    const { calls } = renderPage(
      { "GET /api/settings/catalogue/items": { body: { items: [parks, rivers] } } },
      {
        ...OFF,
        catalogue: {
          ...OFF.catalogue,
          featured: [
            { type: "map", id: "a" },
            { type: "map", id: "gone" },
          ],
        },
        featured: [parks],
      },
    );
    const list = await screen.findByRole("list", { name: "Featured" });
    expect(list).toHaveTextContent("A map that isn't public");
    await userEvent.click(screen.getByRole("combobox", { name: "Add a public map or layer" }));
    // Parks is in already.
    const option = await screen.findByRole("option", { name: /Rivers/ });
    expect(screen.queryByRole("option", { name: /Parks/ })).toBeNull();
    await userEvent.click(option);
    await userEvent.click(screen.getByRole("button", { name: "Remove A map that isn't public" }));
    await userEvent.click(screen.getByRole("button", { name: "Move Rivers up" }));
    await waitFor(() => expect(shown.current?.featured).toEqual([rivers, parks]));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(patches(calls)).toEqual([
        {
          featured: [
            { type: "layer", id: "b" },
            { type: "map", id: "a" },
          ],
        },
      ]),
    );
  });

  it("takes an About text, which it can preview", async () => {
    const { calls } = renderPage();
    await userEvent.type(await screen.findByLabelText("Text"), "**Us**");
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));
    const preview = screen.getByRole("region", { name: "Preview of Text" });
    await waitFor(() => expect(preview.querySelector("strong")).toHaveTextContent("Us"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patches(calls)).toEqual([{ about: "**Us**" }]));
    expect(shown.current?.about).toBe("**Us**");
  });

  it("refuses a title over 100 characters before sending", async () => {
    const { calls } = renderPage();
    const title = await screen.findByLabelText("Title");
    await userEvent.click(title);
    await userEvent.paste("x".repeat(101));
    expect(screen.getByText("At most 100 characters.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(patches(calls)).toEqual([]);
  });

  it("shows a refused switch", async () => {
    renderPage({
      "PATCH /api/settings/catalogue": {
        status: 500,
        body: { error: "internal", message: "Try again later." },
      },
    });
    await userEvent.click(
      await screen.findByRole("switch", { name: "List public maps and layers at /explore" }),
    );
    expect(await findToast("Try again later.")).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "List public maps and layers at /explore" }),
    ).not.toBeChecked();
  });

  it("is for admins only", () => {
    user.canAdminister = false;
    const { calls } = renderPage();
    expect(screen.getByText("Only administrators manage the catalogue.")).toBeInTheDocument();
    expect(calls).toEqual([]);
  });
});
