import { act, cleanup, screen, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StorageUse } from "../api/types.ts";
import { renderAt, stubFetch } from "../test/utils.tsx";
import { StorageCard } from "./StorageCard.tsx";

const MB = 1024 ** 2;
const USE: StorageUse = {
  limit: 100 * MB,
  used: 40 * MB,
  counted: { uploads: 25 * MB, attachments: 10 * MB, mapPictures: 1 * MB, madeLayers: 4 * MB },
  database: 300 * MB,
  objects: {
    uploads: 26 * MB,
    builds: 50 * MB,
    replacedBuilds: 5 * MB,
    exports: 3 * MB,
    attachments: 10 * MB,
    attachmentVersions: 2 * MB,
    mapPictures: 1 * MB,
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

async function card(use: StorageUse | undefined) {
  stubFetch({ "GET /api/storage": use ? { body: use } : { status: 500, body: {} } });
  renderAt("/", <StorageCard />);
  return screen.findByRole("region", { name: "Storage" });
}

describe("the dashboard's Storage card (D-263)", () => {
  it("shows what is used of the limit, by kind, and says what each number is", async () => {
    const region = await card(USE);
    const bar = await within(region).findByRole("progressbar", {
      name: "Storage used of the installation's limit",
    });
    expect(bar).toHaveAttribute("aria-valuenow", "40");
    expect(bar).toHaveAttribute("aria-valuetext", "40 MB of 100 MB");
    expect(within(region).getByText("Used of the installation's limit")).toBeInTheDocument();
    const value = (label: string) => within(region).getByText(label).nextElementSibling;
    expect(value("Uploaded files")).toHaveTextContent("25 MB");
    expect(value("Photos and PDFs")).toHaveTextContent("10 MB");
    expect(value("Pictures on maps' pages")).toHaveTextContent("1 MB");
    expect(value("Layers made from other layers")).toHaveTextContent("4 MB");
    expect(value("Database")).toHaveTextContent("300 MB");
    // Every kind the records know, as one sum, and said to be an estimate.
    expect(value("Object storage")).toHaveTextContent("about 97 MB");
    // One number counts against the limit: the rest is smaller, and says why it differs.
    const note = within(region).getByText(
      /^This number is exact\. It counts what people sent, admins too/,
    );
    expect(note).toHaveTextContent(
      "An upload under way counts, and so do files that no layer uses and earlier files of replaced data, until they are deleted. Tables, tiles and exports that Karta makes from them don't count.",
    );
    expect(note).not.toHaveTextContent(/3 to 5 times/);
    expect(within(note).getByRole("link", { name: "files that no layer uses" })).toHaveClass(
      "link-inline",
    );
    expect(within(region).getByText("Also on the server, outside the limit")).toBeInTheDocument();
    expect(within(region).getByText(/^Exact, as PostgreSQL measures it/)).toBeInTheDocument();
    expect(within(region).getByText(/^An estimate from Karta's records/)).toHaveTextContent(
      "another sum than the one above: it has what Karta makes too (tile files, exports, smaller versions of photos), and leaves out thumbnails, sprites and fonts. The bucket itself is not measured.",
    );
    // Far from full: the usual colour, and no word of it.
    expect(bar.querySelector("[data-tone]")).toHaveAttribute("data-tone", "primary");
    expect(within(region).queryByText("Nearly full")).toBeNull();
    // The way to make room.
    expect(
      within(region).getByRole("link", { name: "Files that no layer uses: Storage" }),
    ).toHaveAttribute("href", "/files/uploads?unused=true");
    expect(within(region).queryByText(/Nobody can add files/)).toBeNull();
  });

  it("says in words that it is nearly full, from nine tenths, and colours the bar", async () => {
    const below = await card({ ...USE, used: 89 * MB });
    expect(await within(below).findByText("Used of the installation's limit")).toBeInTheDocument();
    cleanup();
    const region = await card({ ...USE, used: 90 * MB });
    expect(await within(region).findByText("Nearly full")).toBeInTheDocument();
    const bar = within(region).getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuetext", "90 MB of 100 MB");
    expect(bar.querySelector("[data-tone]")).toHaveAttribute("data-tone", "warning");
    expect(bar.querySelector("[data-tone]")).toHaveClass("bg-amber-600", "dark:bg-amber-500");
    expect(within(region).queryByText(/Nobody can add files/)).toBeNull();
  });

  it("says so when the installation is full, and where to make room", async () => {
    const region = await card({ ...USE, used: 100 * MB });
    expect(await within(region).findByText("The installation is full")).toBeInTheDocument();
    const bar = within(region).getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "100");
    expect(bar).toHaveAttribute("aria-valuetext", "100 MB of 100 MB");
    expect(bar.querySelector("[data-tone]")).toHaveClass("bg-red-600");
    // One clean note: no stray word after the first sentence.
    expect(
      within(region).getByText(
        /^Nobody can add files until some are deleted\. This number is exact\. It counts/,
      ),
    ).toBeInTheDocument();
    expect(within(region).getByRole("link", { name: "files that no layer uses" })).toHaveAttribute(
      "href",
      "/files/uploads?unused=true",
    );
  });

  it("shows the figures without a bar where there is no limit", async () => {
    const region = await card({ ...USE, limit: null });
    expect(
      await within(region).findByText(/counts as stored\. This installation has no limit\./),
    ).toHaveTextContent("40 MB counts as stored.");
    expect(within(region).queryByRole("progressbar")).toBeNull();
    expect(within(region).getByText("Database")).toBeInTheDocument();
    // Nothing is outside a limit that is not there.
    expect(within(region).getByText("Also on the server")).toBeInTheDocument();
  });

  it("reads again when the window has the focus back", async () => {
    let used = 40 * MB;
    stubFetch({ "GET /api/storage": () => ({ body: { ...USE, used } }) });
    renderAt(
      "/",
      <SWRConfig value={{ focusThrottleInterval: 0, revalidateOnFocus: false }}>
        <StorageCard />
      </SWRConfig>,
    );
    const bar = await screen.findByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuetext", "40 MB of 100 MB");
    used = 95 * MB;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(await screen.findByText("Nearly full")).toBeInTheDocument();
  });

  it("says that it could not be loaded", async () => {
    const region = await card(undefined);
    expect(await within(region).findByText(/Could not load this/)).toBeInTheDocument();
  });
});
