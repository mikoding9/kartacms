import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type { Layer } from "../api/types.ts";
import { AttachmentsSection } from "../layers/AttachmentsSection.tsx";
import { createFakeXhr, type FakeXhrReply } from "../test/fakeXhr.ts";
import { findToast, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { ImportsOfLayer } from "./ImportList.tsx";
import { PhotoImportPage } from "./PhotoImportPage.tsx";
import { IMPORTS, LAYER, makeImport, makePreview, PAGE } from "./testing.ts";
import type { PhotoImport } from "./types.ts";

vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "p@example.org",
    name: "P",
    role: "publisher",
    abilities: ["manage_layers", "edit_features"],
    teams: [],
  }),
}));

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ONE = `${IMPORTS}/i1`;
const UNKNOWN = { status: 404, body: { error: "import_not_found", message: "No import." } };

/** The page over a fake server whose one import is `server.item`; null: none, or gone. */
function setup(
  item: PhotoImport | null,
  { routes = {}, layer = LAYER, path }: { routes?: StubRoutes; layer?: Layer; path?: string } = {},
) {
  const server = { item };
  const stub = stubFetch({
    [`GET /api/layers/${layer.id}`]: { body: { layer } },
    [`GET /api/layers/${layer.id}/items`]: { body: { items: [{}], data: "token-1" } },
    "GET /api/uploads/settings": { body: { maxBytes: 1000 } },
    "GET /api/attachments/settings": {
      body: { maxBytes: 2048, perFeature: 20, importMaxFiles: 5000 },
    },
    [`GET ${IMPORTS}`]: () => ({ body: { imports: server.item ? [server.item] : [] } }),
    [`GET ${ONE}`]: () => (server.item ? { body: { import: server.item } } : UNKNOWN),
    ...routes,
  });
  const view = renderAt(
    path ?? (item ? `${PAGE}/i1` : PAGE),
    <>
      <Route path="/layers/:id/photos/:importId?">
        {(params) => <PhotoImportPage layerId={params.id} importId={params.importId} />}
      </Route>
      <a href="/elsewhere">Elsewhere</a>
    </>,
  );
  const sent = (method: string, path: string) =>
    stub.calls.filter((call) => call.method === method && call.path === path);
  return { ...view, server, sent };
}

const button = (name: string | RegExp) => screen.findByRole("button", { name });
const answer = async (name: string) =>
  userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name }));

describe("choosing a zip", () => {
  const zip = (size = 10, name = "trees.zip") => new File(["x".repeat(size)], name);

  function sending(reply: FakeXhrReply = {}, more: StubRoutes = {}) {
    const xhr = createFakeXhr(() => reply);
    vi.stubGlobal("XMLHttpRequest", xhr.Xhr);
    const view = setup(null, {
      routes: {
        [`POST ${IMPORTS}`]: () => {
          view.server.item = makeImport({ status: "uploading" });
          return {
            status: 201,
            body: {
              import: view.server.item,
              upload: { id: "up1" },
              method: "single",
              url: "https://s3.test/zip",
              headers: {},
            },
          };
        },
        [`POST ${ONE}/complete`]: () => {
          view.server.item = makeImport({ status: "reading", progress: 0.25 });
          return { body: { import: view.server.item } };
        },
        "POST /api/uploads/up1/abort": {},
        [`POST ${ONE}/stop`]: () => {
          view.server.item = null;
          return { body: { import: null } };
        },
        ...more,
      },
    });
    return { ...view, xhr };
  }
  const choose = async (file = zip()) => {
    await userEvent
      .setup({ applyAccept: false })
      .upload(await screen.findByLabelText("Choose a zip"), file);
  };

  it("says what fits, who will see it and what removes it", async () => {
    setup(null);
    expect(await screen.findByText(/The photo, or its folder, is named/)).toBeInTheDocument();
    expect(screen.getByRole("row", { name: "A-12/1.jpg A-12" })).toBeInTheDocument();
    expect(screen.getByText("The feature lists its photos")).toBeInTheDocument();
    expect(await screen.findByText(/at most 20 for a feature/)).toBeInTheDocument();
    expect(screen.getByText(/and 5,000 files/)).toBeInTheDocument();
    expect(screen.getByText(/Whoever sees the layer sees them/)).toBeInTheDocument();
    expect(screen.getByText(/Replacing the layer's file later/)).toBeInTheDocument();
  });

  it("sends it, and goes on to the import's own address", async () => {
    const { sent, current } = sending();
    await choose();
    await userEvent.click(await button("Send and check"));
    expect(
      await screen.findByRole("heading", { name: "Looking into the zip" }),
    ).toBeInTheDocument();
    expect(current()).toBe(`${PAGE}/i1`);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Looking into the zip" })).toHaveFocus(),
    );
    expect(sent("POST", IMPORTS)[0]?.body).toEqual({
      data: "token-1",
      filename: "trees.zip",
      size: 10,
      contentType: "application/zip",
    });
    expect(sent("POST", `${ONE}/stop`)).toHaveLength(0);
  });

  it("goes on when only the answer to the completion was lost", async () => {
    const view = sending(
      {},
      {
        [`POST ${ONE}/complete`]: () => {
          view.server.item = makeImport({ status: "reading" });
          return "network";
        },
      },
    );
    await choose();
    await userEvent.click(await button("Send and check"));
    await screen.findByRole("heading", { name: "Looking into the zip" });
    expect(view.sent("POST", `${ONE}/stop`)).toHaveLength(0);
  });

  it("asks before leaving, and Cancel takes the import back", async () => {
    const { sent, xhr } = sending({ hang: true });
    await choose();
    await userEvent.click(await button("Send and check"));
    await screen.findByRole("progressbar", { name: "Sending the zip" });
    await waitFor(() => expect(xhr.requests).toHaveLength(1));
    expect(screen.getByRole("heading", { name: "Sending the zip" })).toHaveFocus();
    expect(screen.getByText(/the browser's Back button, ends it/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Stop sending the zip?");
    await answer("Keep sending");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await userEvent.click(await button("Cancel"));
    expect(await screen.findByText("Cancelled. Nothing was added.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Choose a zip/ })).toHaveFocus();
    expect(xhr.requests[0]?.aborted).toBe(true);
    expect(sent("POST", `${ONE}/stop`)).toHaveLength(1);
  });

  it("says why a photo alone won't do", async () => {
    setup(null);
    await choose(zip(5, "oak.jpg"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Put the photos in one zip first/);
    expect(screen.queryByRole("button", { name: "Send and check" })).not.toBeInTheDocument();
  });

  it("refuses a zip that does not fit in the person's storage (D-196)", async () => {
    setup(null, { routes: { "GET /api/me/storage": { body: { used: 95, limit: 100 } } } });
    expect(await screen.findByText("You use 95 B of 100 B.")).toBeInTheDocument();
    await choose(zip(6));
    expect(await screen.findByText(/you have 5 B left of your 100 B/)).toBeInTheDocument();
    // It is a zip: the title is the one other refusals of a file have.
    expect(screen.getByText("This file cannot be used")).toBeInTheDocument();
    expect(screen.queryByText("Choose a zip")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send and check" })).toBeNull();
    await choose(zip(5));
    expect(await button("Send and check")).toBeInTheDocument();
  });

  it("leads to the import that isn't over yet", async () => {
    setup(makeImport(), { path: PAGE });
    expect(await screen.findByRole("link", { name: "Open it" })).toHaveAttribute(
      "href",
      `${PAGE}/i1`,
    );
    expect(screen.queryByLabelText("Choose a zip")).not.toBeInTheDocument();
  });

  it("has a way out of a zip that never arrived", async () => {
    const view = setup(makeImport({ status: "uploading" }), {
      routes: {
        [`POST ${ONE}/stop`]: () => {
          view.server.item = null;
          return { body: { import: null } };
        },
      },
    });
    await userEvent.click(await button("Start again"));
    expect(await screen.findByLabelText("Choose a zip")).toBeInTheDocument();
  });

  it.each([
    ["Start again", "uploading"],
    ["Cancel the import", "preview"],
  ] as const)(
    "%s on a page that is behind doesn't stop an import that runs",
    async (name, status) => {
      const view = setup(makeImport({ status }), {
        routes: { [`GET ${ONE}/preview`]: { body: { preview: makePreview() } } },
      });
      const start = await button(name);
      view.server.item = makeImport({ status: "importing", counts: { toAdd: 9, waiting: 9 } });
      await userEvent.click(start);
      if (status === "preview") await answer("Cancel the import");
      expect(await screen.findByRole("heading", { name: "Adding the photos" })).toBeInTheDocument();
      expect(view.sent("POST", `${ONE}/stop`)).toHaveLength(0);
    },
  );

  it("offers the form again once the other import is over", async () => {
    const view = sending(
      {},
      {
        [`POST ${IMPORTS}`]: () => {
          view.server.item = makeImport();
          return {
            status: 409,
            body: { error: "import_active", message: "Busy.", importId: "i1" },
          };
        },
      },
    );
    await choose();
    await userEvent.click(await button("Send and check"));
    expect(await screen.findByText(/isn't over yet/)).toBeInTheDocument();
    view.server.item = makeImport({ status: "done" });
    await userEvent.click(screen.getByRole("link", { name: "Open it" }));
    await screen.findByRole("heading", { name: "The import is done" });
    await userEvent.click(screen.getByRole("link", { name: "Add another zip" }));
    expect(await screen.findByLabelText("Choose a zip")).toBeInTheDocument();
    expect(screen.queryByText(/isn't over yet/)).not.toBeInTheDocument();
  });
});

describe("the preview", () => {
  const files = { files: [], total: 0 };
  const query = (url: string) => new URL(url, "http://x").searchParams;

  it("suggests a field, says what will happen, and shows examples and what is left out", async () => {
    const { sent } = setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: { body: { preview: makePreview() } },
        [`GET ${ONE}/files`]: ({ url }) => {
          const offset = Number(query(url).get("offset"));
          return {
            body: {
              files: [
                {
                  path: `lost-${offset}.jpg`,
                  size: 5,
                  outcome: "unmatched",
                  problem: "x",
                  value: null,
                  featureId: null,
                },
              ],
              total: 60,
            },
          };
        },
      },
    });
    expect(await screen.findByText("912 of 940 files match 805 features.")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: /Which field/ })).toHaveTextContent("Code (code)");
    expect(screen.getByText(/this one fits best/)).toBeInTheDocument();
    const row = screen.getByRole("row", { name: /Old oak/ });
    expect(
      within(row)
        .getAllByText("A-12")
        .some((el) => el.tagName === "MARK"),
    ).toBe(true);
    expect(screen.getByRole("row", { name: /Feature 9/ })).toBeInTheDocument();
    // The other way matches nothing: no second question.
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();

    expect(sent("GET", `${ONE}/files`)).toHaveLength(0);
    await userEvent.click(await button("No feature found (28)"));
    expect(await screen.findByText("lost-0.jpg")).toBeInTheDocument();
    const [first] = sent("GET", `${ONE}/files`);
    expect(Object.fromEntries(query(first?.url ?? ""))).toMatchObject({
      field: "code",
      way: "name_has_value",
      status: "unmatched",
    });
  });

  it.each([
    [
      5,
      /^5 files have only a number as their name, such as 101\/1\.jpg, .* takes 1 .* don't add them\.$/,
    ],
    [1, /^1 file has only a number as its name, 101\/1\.jpg, .* don't add it\.$/],
  ])("asks to look closely at %i matched by a bare number, and lets one add", async (n, text) => {
    const numbered = { files: n, example: { path: "101/1.jpg", value: "1" } };
    setup(makeImport(), {
      routes: { [`GET ${ONE}/preview`]: { body: { preview: makePreview({ numbered }) } } },
    });
    const notice = await screen.findByText(text);
    // Announced as one with the result, and before the examples.
    const region = notice.closest('[role="status"]');
    expect(region).toHaveTextContent(/912 of 940 files match.*Look closely/);
    expect(
      notice.compareDocumentPosition(screen.getByRole("table")) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(await button("Add 912 photos and files")).toBeEnabled();
  });

  it("says nothing of numbers when there is no doubt", async () => {
    setup(makeImport(), {
      routes: { [`GET ${ONE}/preview`]: { body: { preview: makePreview() } } },
    });
    await screen.findByText(/912 of 940/);
    expect(screen.queryByText("Look closely")).not.toBeInTheDocument();
  });

  it("pages through a long group", async () => {
    setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: { body: { preview: makePreview({ counts: { unmatched: 60 } }) } },
        [`GET ${ONE}/files`]: ({ url }) => ({
          body: {
            files: [
              {
                path: `lost-${query(url).get("offset")}.jpg`,
                size: 5,
                outcome: "unmatched",
                problem: null,
                value: null,
                featureId: null,
              },
            ],
            total: 60,
          },
        }),
      },
    });
    await userEvent.click(await button("No feature found (60)"));
    expect(await screen.findByText("1–50 of 60")).toBeInTheDocument();
    await userEvent.click(await button(/^Next files/));
    expect(await screen.findByText("lost-50.jpg")).toBeInTheDocument();
    expect(screen.getByText("51–60 of 60")).toBeInTheDocument();
  });

  it("asks again with another field, and offers the other way when that matches too", async () => {
    const { sent } = setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: ({ url }) => ({
          body: {
            preview:
              query(url).get("field") === "plot"
                ? makePreview({
                    field: "plot",
                    suggested: false,
                    others: [
                      { way: "folder_has_value", matched: 1 },
                      { way: "field_has_name", matched: 3 },
                    ],
                    counts: { matched: 5, features: 5 },
                  })
                : makePreview(),
          },
        }),
      },
    });
    await screen.findByText(/912 of 940/);
    await chooseOption(screen.getByRole("combobox", { name: /Which field/ }), "plot");
    expect(await screen.findByText("5 of 940 files match 5 features.")).toBeInTheDocument();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.getByText("This way 1 file matches.")).toBeInTheDocument();
    expect(screen.getByText("This way 3 files match.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "The field holds the file's name" }));
    await waitFor(() =>
      expect(Object.fromEntries(query(sent("GET", `${ONE}/preview`).at(-1)?.url ?? ""))).toEqual({
        field: "plot",
        way: "field_has_name",
      }),
    );
  });

  it("adds exactly what was seen", async () => {
    const view = setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: { body: { preview: makePreview() } },
        [`POST ${ONE}/start`]: () => {
          view.server.item = makeImport({
            status: "importing",
            progress: 0.5,
            counts: { files: 940, toAdd: 912, added: 456, waiting: 456, unmatched: 28 },
          });
          return { body: { import: view.server.item } };
        },
      },
    });
    await userEvent.click(await button("Add 912 photos and files"));
    expect(await screen.findByRole("heading", { name: "Adding the photos" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuetext", "456 of 912");
    expect(view.sent("POST", `${ONE}/start`)[0]?.body).toEqual({
      field: "code",
      way: "name_has_value",
      fingerprint: "print-1",
    });
  });

  it("shows the new result when something changed meanwhile, and adds nothing", async () => {
    let changed = false;
    const { sent } = setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: () => ({
          body: {
            preview: changed
              ? makePreview({ fingerprint: "print-2", counts: { matched: 900, features: 800 } })
              : makePreview(),
          },
        }),
        [`POST ${ONE}/start`]: () => {
          changed = true;
          return { status: 409, body: { error: "preview_changed", message: "Changed." } };
        },
      },
    });
    await userEvent.click(await button("Add 912 photos and files"));
    expect(await screen.findByText("Something changed in the meantime")).toBeInTheDocument();
    expect(screen.getByText("900 of 940 files match 800 features.")).toBeInTheDocument();
    await userEvent.click(await button("Add 900 photos and files"));
    await waitFor(() => expect(sent("POST", `${ONE}/start`)).toHaveLength(2));
    expect(sent("POST", `${ONE}/start`)[1]?.body).toMatchObject({ fingerprint: "print-2" });
  });

  it("is not asked for again by itself after it failed", async () => {
    let ok = false;
    const { sent } = setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: () =>
          ok
            ? { body: { preview: makePreview() } }
            : { status: 503, body: { error: "query_timed_out", message: "Slow." } },
      },
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await screen.findByText(/took too long/);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
    } finally {
      vi.useRealTimers();
    }
    expect(sent("GET", `${ONE}/preview`)).toHaveLength(1);
    ok = true;
    await userEvent.click(await button("Try again"));
    expect(await screen.findByText(/912 of 940/)).toBeInTheDocument();
  });

  it("lists a file twice when the zip has it twice", async () => {
    const twice = {
      path: "a.jpg",
      size: 5,
      outcome: "unmatched",
      problem: null,
      value: null,
      featureId: null,
    };
    const complain = vi.spyOn(console, "error").mockImplementation(() => {});
    setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: { body: { preview: makePreview() } },
        [`GET ${ONE}/files`]: { body: { files: [twice, twice], total: 2 } },
      },
    });
    await userEvent.click(await button("No feature found (28)"));
    expect(await screen.findAllByText("a.jpg")).toHaveLength(2);
    expect(complain).not.toHaveBeenCalled();
  });

  it("offers another field when the chosen one is gone", async () => {
    sessionStorage.setItem("karta.photoImport.i1", JSON.stringify({ field: "old" }));
    setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: ({ url }) =>
          query(url).get("field") === "old"
            ? { status: 404, body: { error: "field_not_found", message: "No field." } }
            : { body: { preview: makePreview() } },
      },
    });
    expect(await screen.findByText(/That field is not there any more/)).toBeInTheDocument();
    await chooseOption(screen.getByRole("combobox", { name: /Which field/ }), "Code (code)");
    expect(await screen.findByText(/912 of 940/)).toBeInTheDocument();
  });

  it("follows an import that was started elsewhere", async () => {
    const view = setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: () => {
          view.server.item = makeImport({ status: "importing", counts: { waiting: 3 } });
          return { status: 409, body: { error: "import_not_ready", message: "Started." } };
        },
      },
    });
    expect(await screen.findByRole("heading", { name: "Adding the photos" })).toBeInTheDocument();
  });

  it("the second time, says that everything is already there", async () => {
    setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: {
          body: {
            preview: makePreview({
              examples: [],
              counts: { matched: 0, features: 0, existing: 940, unmatched: 0 },
            }),
          },
        },
        [`GET ${ONE}/files`]: { body: files },
      },
    });
    expect(
      await screen.findByText("Nothing new: all 940 files are already there."),
    ).toBeInTheDocument();
    const add = await button("Add");
    expect(add).toHaveAttribute("aria-disabled", "true");
    expect(add).toHaveAccessibleDescription("There is nothing new to add.");
  });

  it("cancels after asking, and leaves nothing behind", async () => {
    const view = setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: { body: { preview: makePreview() } },
        [`POST ${ONE}/stop`]: () => {
          view.server.item = null;
          return { body: { import: null } };
        },
      },
    });
    await userEvent.click(await button("Cancel the import"));
    expect(view.sent("POST", `${ONE}/stop`)).toHaveLength(0);
    await answer("Cancel the import");
    await findToast("The import was cancelled. Nothing was added.");
    expect(view.current()).toBe(PAGE);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: /Choose a zip/ })).toHaveFocus(),
    );
  });

  it("downloads every file left out", async () => {
    let blob: Blob | undefined;
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: (made: Blob) => {
          blob = made;
          return "blob:list";
        },
        revokeObjectURL: () => {},
      }),
    );
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    setup(makeImport(), {
      routes: {
        [`GET ${ONE}/preview`]: { body: { preview: makePreview({ counts: { unmatched: 2 } }) } },
        [`GET ${ONE}/files`]: ({ url }) => ({
          body: {
            files: [
              {
                path: `=lost-${query(url).get("offset")}.jpg`,
                size: 5,
                outcome: "unmatched",
                problem: null,
                value: null,
                featureId: null,
              },
            ],
            total: 2,
          },
        }),
      },
    });
    await userEvent.click(await button("Download the list"));
    await waitFor(() => expect(blob).toBeDefined());
    const text = await blob?.text();
    expect(text).toContain("'=lost-0.jpg,No feature found");
    expect(text).toContain("'=lost-1.jpg,No feature found");
  });
});

describe("while it adds, and afterwards", () => {
  it("stops after asking, and says that what was added stays", async () => {
    const view = setup(
      makeImport({
        status: "importing",
        progress: 0.3,
        counts: { toAdd: 912, added: 300, waiting: 612 },
      }),
      {
        routes: {
          [`POST ${ONE}/stop`]: () => {
            view.server.item = makeImport({
              status: "stopped",
              counts: { added: 301, waiting: 611 },
              canUndo: true,
            });
            return { body: { import: view.server.item } };
          },
        },
      },
    );
    await userEvent.click(await button("Stop"));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(/added so far stays/);
    await answer("Stop");
    expect(await screen.findByText("301 photos and files were added.")).toBeInTheDocument();
    expect(screen.getByText(/send the same zip again/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Not added yet (611)" })).toBeInTheDocument();
  });

  it("reports, and undoes after saying how many and until when", async () => {
    const counts = { files: 940, added: 912, unmatched: 25, refused: 3 };
    const view = setup(
      makeImport({
        status: "done",
        size: null,
        counts,
        canUndo: true,
        undoUntil: "2027-01-23T10:00:00Z",
      }),
      {
        routes: {
          [`GET ${ONE}/files`]: ({ url }) => ({
            body: {
              total:
                { over_limit: 24, unmatched: 1 }[
                  new URL(url, "http://x").searchParams.get("status") ?? ""
                ] ?? 0,
              files: [
                {
                  path: "A-12.jpg",
                  size: 5,
                  outcome: "added",
                  problem: null,
                  value: "Code A-12",
                  featureId: "12",
                },
              ],
            },
          }),
          [`POST ${ONE}/undo`]: () => {
            view.server.item = makeImport({ status: "undone", counts });
            return { body: { removed: 910 } };
          },
        },
      },
    );
    expect(await screen.findByText("912 photos and files were added.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Could not be added (3)" })).toBeInTheDocument();
    expect(await button("Too many for one feature (24)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "No feature found (1)" })).toBeInTheDocument();
    await userEvent.click(await button("Added (912)"));
    expect(await screen.findByText("Code A-12")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the data" })).toHaveAttribute(
      "href",
      `/layers/${LAYER.id}/data`,
    );
    await userEvent.click(await button(/^Undo this import/));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/added 912 photos and files/);
    expect(dialog).toHaveTextContent(/2027/);
    await answer("Undo the import");
    await findToast("The import was undone: 910 photos and files removed.");
    const heading = await screen.findByRole("heading", { name: "The import was undone" });
    await waitFor(() => expect(heading).toHaveFocus());
    // Some may have been restored or deleted since.
    expect(screen.getByText("What it had added was removed.")).toBeInTheDocument();
  });

  it("says why an import failed", async () => {
    setup(makeImport({ status: "failed", error: "This is not a zip file." }));
    expect(await screen.findByText("This is not a zip file.")).toBeInTheDocument();
    expect(screen.getByText("Nothing was added.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add another zip" })).toBeInTheDocument();
  });

  it("explains a report that is gone", async () => {
    setup(null, { path: `${PAGE}/i1` });
    expect(await screen.findByText("This import is gone")).toBeInTheDocument();
  });

  it("is only for whoever manages the layer", async () => {
    setup(null, { layer: { ...LAYER, canManage: false } });
    expect(await screen.findByText(/Only whoever manages this layer/)).toBeInTheDocument();
  });
});

describe("in the layer's section", () => {
  const section = (imports: PhotoImport[], canAdd = true) => {
    stubFetch({ [`GET ${IMPORTS}`]: { body: { imports } } });
    renderAt("/", <ImportsOfLayer layerId={LAYER.id} canAdd={canAdd} />);
  };

  it("offers a new import, with what the last ones did", async () => {
    section([makeImport({ status: "done", counts: { added: 5 }, canUndo: true })]);
    expect(await screen.findByText("5 photos and files were added.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add many photos…" })).toHaveAttribute("href", PAGE);
    expect(screen.getByRole("link", { name: "See the report: trees.zip" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo: trees.zip" })).toBeInTheDocument();
  });

  it("leads back to the one under way", async () => {
    section([makeImport()]);
    expect(await screen.findByRole("link", { name: "Go on with the import" })).toHaveAttribute(
      "href",
      `${PAGE}/i1`,
    );
    expect(screen.getByText(/Nothing is added yet/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Add many photos…" })).not.toBeInTheDocument();
  });

  it("counts the photos again once the import is over", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const summary = `/api/layers/${LAYER.id}/attachments/summary`;
      let item = makeImport({ status: "importing", counts: { toAdd: 3, waiting: 3 } });
      stubFetch({
        [`GET ${IMPORTS}`]: () => ({ body: { imports: [item] } }),
        [`GET ${summary}`]: () => ({ body: { count: item.counts.added, bytes: 1024 } }),
        [`GET /api/layers/${LAYER.id}/schedule`]: { body: { schedule: null } },
      });
      renderAt("/", <AttachmentsSection layer={LAYER} />);
      expect(await screen.findByText("No photos or files yet.")).toBeInTheDocument();
      await screen.findByText("Adding: 0 of 3");
      item = makeImport({ status: "done", counts: { toAdd: 3, added: 3 } });
      await act(() => vi.advanceTimersByTimeAsync(2500));
      expect(await screen.findByText("3 photos and files were added.")).toBeInTheDocument();
      expect(await screen.findByText("3 photos and files, 1 KB.")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still lists them when photos and files are off", async () => {
    section([makeImport({ status: "done", counts: { added: 5 } })], false);
    expect(await screen.findByText("5 photos and files were added.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Add many photos…" })).not.toBeInTheDocument();
  });
});
