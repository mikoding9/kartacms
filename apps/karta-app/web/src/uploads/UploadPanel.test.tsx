import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Job, Upload, UploadSettings } from "../api/types.ts";
import { AddLayerPage } from "../layers/AddLayerPage.tsx";
import { createFakeXhr, type FakeXhrReply } from "../test/fakeXhr.ts";
import { chooseSystem, systemsList } from "../test/systems.ts";
import { renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";

vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: "admin",
    abilities: ["administer", "manage_layers", "edit_features"],
    teams: [],
  }),
}));

afterEach(() => vi.unstubAllGlobals());

const SETTINGS: UploadSettings = {
  maxBytes: 1000,
  multipartThreshold: 500,
  partSize: 100,
  extensions: [".gpkg", ".geojson", ".json", ".fgb", ".zip"],
  vectorExtensions: [".gpkg", ".geojson", ".json", ".fgb", ".zip"],
  rasterExtensions: [],
};

const UPLOAD: Upload = {
  id: "up1",
  filename: "roads.gpkg",
  size: 10,
  contentType: "application/geopackage+sqlite3",
  status: "pending",
  error: null,
  createdAt: "2026-12-21T10:00:00Z",
  updatedAt: "2026-12-21T10:00:00Z",
  uploadedBy: { id: "u1", name: "Ada" },
  team: null,
};

const JOB: Job = {
  id: "job1",
  type: "vector_ingest",
  status: "queued",
  progress: 0,
  layerId: null,
  layerIds: [],
  uploadId: "up1",
  result: null,
  error: null,
  attempts: 0,
  createdAt: "2026-12-21T10:00:00Z",
  startedAt: null,
  finishedAt: null,
  createdBy: { id: "u1", name: "Ada" },
};

function setup(reply: (url: string) => FakeXhrReply = () => ({}), routes: StubRoutes = {}) {
  const xhr = createFakeXhr((request) => reply(request.url));
  vi.stubGlobal("XMLHttpRequest", xhr.Xhr);
  const stub = stubFetch({
    "GET /api/sources/postgis": { body: { tables: [] } },
    "GET /api/layers": { body: { layers: [] } },
    "GET /api/uploads/settings": { body: SETTINGS },
    "GET /api/teams": { body: { teams: [] } },
    "POST /api/uploads": {
      status: 201,
      body: {
        upload: UPLOAD,
        method: "single",
        url: "https://s3.test/object",
        headers: { "Content-Type": "application/geopackage+sqlite3" },
      },
    },
    "POST /api/uploads/up1/complete": {
      body: { upload: { ...UPLOAD, status: "uploaded" }, job: JOB },
    },
    "POST /api/uploads/up1/abort": { body: { upload: { ...UPLOAD, status: "aborted" } } },
    "GET /api/jobs": { body: { jobs: [JOB] } },
    "GET /api/uploads": { body: { uploads: [UPLOAD] } },
    "GET /api/uploads/up1": { body: { upload: UPLOAD, jobs: [JOB], layers: [] } },
    ...routes,
  });
  const rendered = renderAt("/layers/new", <AddLayerPage />);
  return { ...stub, ...rendered, xhr };
}

const events = userEvent.setup({ applyAccept: false });

async function openUpload() {
  await events.click(screen.getByRole("button", { name: /Upload a file/ }));
  return screen.findByLabelText("Choose a file to upload");
}

const file = (size: number, name = "roads.gpkg") => new File(["x".repeat(size)], name);

describe("Add layer › Upload a file", () => {
  it("shows the accepted formats and limit, with a keyboard-reachable file input", async () => {
    setup();
    const input = await openUpload();
    expect(input).toHaveAttribute("type", "file");
    expect(input).toHaveAttribute("accept", ".gpkg,.geojson,.json,.fgb,.zip");
    expect(input).not.toHaveAttribute("tabindex", "-1");
    expect(
      screen.getByText(/\.gpkg, \.geojson, \.json, \.fgb, \.zip, up to 1000 B/),
    ).toBeInTheDocument();
  });

  it("says how much storage is used, and refuses a file that does not fit (D-196)", async () => {
    let used = 40;
    const { calls } = setup(undefined, {
      "GET /api/me/storage": () => ({ body: { used, limit: 100 } }),
    });
    const input = await openUpload();
    expect(await screen.findByText("You use 40 B of 100 B.")).toBeInTheDocument();
    await events.upload(input, file(61));
    expect(
      await screen.findByText(/“roads.gpkg” is 61 B, and you have 60 B left of your 100 B/),
    ).toBeInTheDocument();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    // Room was made elsewhere while the page stayed open: choosing asks again first.
    used = 10;
    await events.upload(input, file(61));
    expect(await screen.findByRole("button", { name: "Upload" })).toBeInTheDocument();
    expect(screen.getByText("You use 10 B of 100 B.")).toBeInTheDocument();
    expect(screen.queryByText(/ left of /)).toBeNull();
  });

  it("shows no storage without a limit, and the server's word when it refuses (D-196)", async () => {
    setup(undefined, {
      "GET /api/me/storage": { body: { used: 40, limit: null } },
      "POST /api/uploads": {
        status: 409,
        body: { error: "storage_limit", message: "There is not enough room for this." },
      },
    });
    await events.upload(await openUpload(), file(61));
    expect(screen.queryByText(/You use/)).toBeNull();
    await events.click(await screen.findByRole("button", { name: "Upload" }));
    expect(await screen.findByText("There is not enough room for this.")).toBeInTheDocument();
  });

  it("says what the installation uses, and refuses a file that does not fit in it (D-263)", async () => {
    const message =
      "This file does not fit: the installation has 10 B left of its 1000 B. Deleting files that are no longer needed makes room.";
    let used = 990;
    const { calls } = setup(undefined, {
      "GET /api/me/storage": () => ({
        body: { used: 40, limit: null, installation: { used, limit: 1000 } },
      }),
      "POST /api/uploads": {
        status: 409,
        body: { error: "installation_storage_limit", message, limit: 1000, used: 990 },
      },
    });
    const input = await openUpload();
    // The line stays short; an admin gets the way to make room beside it.
    const line = await screen.findByText(/^The installation uses 990 B of 1000 B\./);
    expect(within(line).getByRole("link", { name: "Files that no layer uses" })).toHaveAttribute(
      "href",
      "/files/uploads?unused=true",
    );
    await events.upload(input, file(61));
    expect(
      await screen.findByText(
        "“roads.gpkg” is 61 B, and the installation has 10 B left of its 1000 B. Delete files that are no longer needed.",
      ),
    ).toBeInTheDocument();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    // Room was made while the page stayed open: the check asks again, and never
    // contradicts the line above it. Someone else then took it, and the server says so.
    used = 900;
    await events.upload(input, file(61));
    await events.click(await screen.findByRole("button", { name: "Upload" }));
    expect(screen.getByText(/^The installation uses 900 B of 1000 B\./)).toBeInTheDocument();
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it("checks the file before uploading anything", async () => {
    const { calls } = setup();
    const input = await openUpload();
    await events.upload(input, file(10, "roads.shp"));
    expect(screen.getByRole("alert")).toHaveTextContent("“roads.shp” is not a supported format");
    await events.upload(input, file(2000));
    expect(screen.getByRole("alert")).toHaveTextContent("the limit is 1000 B");
    expect(screen.queryByRole("button", { name: "Upload" })).not.toBeInTheDocument();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("uploads a picked file and shows its progress", async () => {
    const { calls, xhr, location } = setup(() => ({ hang: true }));
    const input = await openUpload();
    await events.upload(input, file(10));
    expect(screen.getByText("roads.gpkg")).toBeInTheDocument();
    await events.click(screen.getByRole("button", { name: "Upload" }));

    const bar = await screen.findByRole("progressbar", { name: "Upload progress" });
    expect(bar).toHaveAttribute("aria-valuenow", "0");
    await vi.waitFor(() => expect(xhr.requests).toHaveLength(1));
    expect(xhr.requests[0]).toMatchObject({
      method: "PUT",
      url: "https://s3.test/object",
      headers: { "Content-Type": "application/geopackage+sqlite3" },
    });
    expect(calls.find((c) => c.path === "/api/uploads")?.body).toEqual({
      filename: "roads.gpkg",
      size: 10,
      contentType: "application/geopackage+sqlite3",
    });
    expect(screen.getByRole("status")).toHaveTextContent("Uploading roads.gpkg (10 B)");
    expect(screen.getByRole("button", { name: "Cancel upload" })).toBeEnabled();
    expect(location.history.at(-1)).toBe("/layers/new");
  });

  it("goes to the job's page once the upload completes", async () => {
    const { calls, current } = setup();
    const input = await openUpload();
    await events.upload(input, file(10));
    await events.click(screen.getByRole("button", { name: "Upload" }));
    await vi.waitFor(() => expect(current()).toBe("/jobs/job1"));
    expect(calls.some((c) => c.path === "/api/uploads/up1/complete")).toBe(true);
    expect(calls.some((c) => c.path.endsWith("/abort"))).toBe(false);
  });

  it("accepts a dropped file", async () => {
    setup();
    await openUpload();
    fireEvent.drop(screen.getByTestId("drop-zone"), {
      dataTransfer: { files: [file(10, "parks.geojson")] },
    });
    expect(await screen.findByText("parks.geojson")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload" })).toBeEnabled();
  });

  it("cancels: stops the request and aborts the upload", async () => {
    const { calls, xhr } = setup(() => ({ hang: true }));
    const input = await openUpload();
    await events.upload(input, file(10));
    await events.click(screen.getByRole("button", { name: "Upload" }));
    await vi.waitFor(() => expect(xhr.requests).toHaveLength(1));
    await events.click(screen.getByRole("button", { name: "Cancel upload" }));
    expect(
      await screen.findByText("The upload of “roads.gpkg” was cancelled."),
    ).toBeInTheDocument();
    expect(xhr.requests[0]?.aborted).toBe(true);
    expect(calls.some((c) => c.path === "/api/uploads/up1/abort")).toBe(true);
    expect(calls.some((c) => c.path.endsWith("/complete"))).toBe(false);
  });

  it("shows why an upload failed and aborts it", async () => {
    const { calls } = setup(() => ({ status: 403 }));
    const input = await openUpload();
    await events.upload(input, file(10));
    await events.click(screen.getByRole("button", { name: "Upload" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("“roads.gpkg” could not be uploaded");
    expect(alert).toHaveTextContent(
      "The server's file storage did not accept the file (403). Try again.",
    );
    await vi.waitFor(() =>
      expect(calls.some((c) => c.path === "/api/uploads/up1/abort")).toBe(true),
    );
  });

  it("accepts rasters, and asks what a .zip holds", async () => {
    const { calls, current } = setup(() => ({}), {
      "GET /api/uploads/settings": {
        body: {
          ...SETTINGS,
          vectorExtensions: SETTINGS.extensions,
          rasterExtensions: [".tif", ".tiff", ".jp2", ".img", ".asc"],
        },
      },
      "POST /api/uploads/up1/complete": {
        body: { upload: UPLOAD, job: { ...JOB, type: "raster_build" } },
      },
    });
    const input = await openUpload();
    expect(input).toHaveAttribute(
      "accept",
      ".gpkg,.geojson,.json,.fgb,.zip,.tif,.tiff,.jp2,.img,.asc",
    );

    // A GeoTIFF needs no question: the server knows it by its extension.
    await events.upload(input, file(10, "dem.tif"));
    expect(screen.queryByRole("group", { name: "Vector data or a raster?" })).toBeNull();

    await events.upload(input, file(10, "grid.zip"));
    const kind = screen.getByRole("group", { name: "Vector data or a raster?" });
    expect(screen.getByRole("radio", { name: /Vector data/ })).toBeChecked();
    await events.click(screen.getByRole("radio", { name: /A raster/ }));
    expect(kind).toBeInTheDocument();
    await events.click(screen.getByRole("button", { name: "Upload" }));
    await vi.waitFor(() => expect(current()).toBe("/jobs/job1"));
    expect(calls.find((c) => c.path === "/api/uploads/up1/complete")?.body).toEqual({
      kind: "raster",
    });
  });

  it("sends no kind for other files", async () => {
    const { calls, current } = setup(() => ({}), {
      "GET /api/uploads/settings": {
        body: {
          ...SETTINGS,
          extensions: [...SETTINGS.extensions, ".tif"],
          rasterExtensions: [".tif"],
        },
      },
    });
    const input = await openUpload();
    await events.upload(input, file(10, "dem.tif"));
    await events.click(screen.getByRole("button", { name: "Upload" }));
    await vi.waitFor(() => expect(current()).toBe("/jobs/job1"));
    expect(calls.find((c) => c.path === "/api/uploads/up1/complete")?.body).toEqual({});
  });

  describe("a CSV", () => {
    const csvSettings: StubRoutes = {
      "GET /api/uploads/settings": {
        body: { ...SETTINGS, extensions: [...SETTINGS.extensions, ".csv", ".kml", ".kmz"] },
      },
    };
    const hint = "A CSV needs a lat and lon column (or x and y), or a WKT column.";

    it("shows the hint for a CSV only, and reads it as longitude and latitude", async () => {
      const { calls, current } = setup(() => ({}), csvSettings);
      const input = await openUpload();
      await events.upload(input, file(10, "places.geojson"));
      expect(screen.queryByText(hint)).not.toBeInTheDocument();
      await events.upload(input, file(10, "Places.CSV"));
      expect(screen.getByText(hint)).toBeInTheDocument();
      expect(screen.getByText(/^Coordinate system: longitude and latitude/)).toBeInTheDocument();
      expect(screen.queryByRole("combobox", { name: "Coordinate system" })).toBeNull();
      await events.click(screen.getByRole("button", { name: "Upload" }));
      await vi.waitFor(() => expect(current()).toBe("/jobs/job1"));
      expect(calls.find((c) => c.path === "/api/uploads/up1/complete")?.body).toEqual({});
    });
  });

  describe("the coordinate system (D-281)", () => {
    const routes: StubRoutes = {
      "GET /api/uploads/settings": {
        body: {
          ...SETTINGS,
          extensions: [...SETTINGS.extensions, ".csv", ".kml", ".kmz"],
          rasterExtensions: [".tif"],
        },
      },
      "GET /api/coordinate-systems": systemsList,
    };
    const change = () => screen.getByRole("button", { name: "Change the coordinate system" });
    const field = () => screen.getByRole("combobox", { name: "Coordinate system" });
    const sent = (calls: { path: string; body: unknown }[]) =>
      calls.find((c) => c.path === "/api/uploads/up1/complete")?.body;

    it("is one line for a vector file, and isn't asked for KML or a raster", async () => {
      const { calls } = setup(() => ({}), routes);
      const input = await openUpload();
      for (const name of ["a.geojson", "a.gpkg", "a.zip"]) {
        await events.upload(input, file(10, name));
        expect(screen.getByText(/^Coordinate system: as the file says/)).toBeInTheDocument();
      }
      await events.click(screen.getByRole("radio", { name: /A raster/ }));
      expect(screen.queryByText(/^Coordinate system/)).toBeNull();
      for (const name of ["a.kml", "a.KMZ", "a.tif"]) {
        await events.upload(input, file(10, name));
        expect(screen.getByText(name)).toBeInTheDocument();
        expect(screen.queryByText(/^Coordinate system/)).toBeNull();
      }
      expect(calls.some((c) => c.path === "/api/coordinate-systems")).toBe(false);
    });

    it("finds a system with the keyboard, keeps it in sight and sends it", async () => {
      const { calls, current } = setup(() => ({}), routes);
      await events.upload(await openUpload(), file(10));
      change().focus();
      await events.keyboard("{Enter}");
      expect(field()).toHaveFocus();
      expect(field()).toHaveAccessibleDescription(
        "Only if the file names none, or a wrong one. This doesn't convert the data, it says how to read it.",
      );
      await events.keyboard("utm 48s");
      const option = await screen.findByRole("option", { name: /48S/ });
      expect(option).toHaveTextContent("WGS 84 / UTM zone 48S EPSG:32748");
      await vi.waitFor(() => expect(option).toHaveAttribute("data-highlighted"));
      await events.keyboard("{Enter}");
      expect(field()).toHaveValue("WGS 84 / UTM zone 48S");
      expect(field()).toHaveAccessibleDescription(/^EPSG:32748 /);
      // Asked after a pause, not at every key.
      const asked = calls.filter((c) => c.path === "/api/coordinate-systems").map((c) => c.url);
      expect(asked.length).toBeLessThan(5);
      expect(asked).toContain("/api/coordinate-systems?q=utm%2048s");
      await events.click(screen.getByRole("button", { name: "Upload" }));
      await vi.waitFor(() => expect(current()).toBe("/jobs/job1"));
      expect(sent(calls)).toEqual({ sourceSrid: 32748 });
    });

    it("doesn't take a system of the last answer at Enter", async () => {
      setup(() => ({}), routes);
      await events.upload(await openUpload(), file(10));
      await events.click(change());
      await events.click(field());
      expect(await screen.findByRole("option", { name: /^WGS 84 EPSG:4326/ })).toBeVisible();
      await events.keyboard("32748{Enter}");
      expect(field()).toHaveValue("32748");
      const option = await screen.findByRole("option", { name: /48S/ });
      await vi.waitFor(() => expect(option).toHaveAttribute("data-highlighted"));
      await events.keyboard("{Enter}");
      expect(field()).toHaveValue("WGS 84 / UTM zone 48S");
    });

    it("goes back to the file's own, and starts anew with another file", async () => {
      const { calls, current } = setup(() => ({}), routes);
      const input = await openUpload();
      await events.upload(input, file(10));
      await chooseSystem(events, change, "32748");
      await events.click(screen.getByRole("button", { name: "Use the file's own" }));
      expect(screen.getByText(/^Coordinate system: as the file says/)).toBeInTheDocument();
      expect(change()).toHaveFocus();

      await chooseSystem(events, change, "32748");
      await events.upload(input, file(10, "other.gpkg"));
      expect(await screen.findByText("other.gpkg")).toBeInTheDocument();
      expect(screen.getByText(/^Coordinate system: as the file says/)).toBeInTheDocument();
      await events.click(screen.getByRole("button", { name: "Upload" }));
      await vi.waitFor(() => expect(current()).toBe("/jobs/job1"));
      expect(sent(calls)).toEqual({});
    });

    it("says when nothing is found, and doesn't upload with a system only typed", async () => {
      const { calls } = setup(() => ({}), routes);
      await events.upload(await openUpload(), file(10));
      await events.click(change());
      await events.type(field(), "atlantis");
      expect(
        await screen.findByText("No system found. Try its name or EPSG number."),
      ).toHaveAttribute("role", "status");
      // The open list hides the rest of the page from a screen reader, not from the pointer.
      await events.click(screen.getByRole("button", { name: "Upload", hidden: true }));
      expect(screen.getByText("Choose a system from the list.")).toBeInTheDocument();
      expect(field()).toHaveValue("atlantis");
      expect(field()).toBeInvalid();
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    });

    it("says when the systems can't be loaded", async () => {
      setup(() => ({}), { ...routes, "GET /api/coordinate-systems": "network" });
      await events.upload(await openUpload(), file(10));
      await events.click(change());
      await events.type(field(), "utm");
      expect(
        await screen.findByText("The systems can't be loaded now. Try again in a moment."),
      ).toBeInTheDocument();
    });

    it("shows the server's refusal beside the field, and keeps the file", async () => {
      const message = "PostGIS does not know the coordinate system with SRID 32748.";
      const { calls } = setup(() => ({}), {
        ...routes,
        "POST /api/uploads/up1/complete": {
          status: 422,
          body: { error: "srid_not_found", message },
        },
      });
      await events.upload(await openUpload(), file(10, "places.csv"));
      await chooseSystem(events, change, "32748");
      await events.click(screen.getByRole("button", { name: "Upload" }));
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(field()).toHaveValue("WGS 84 / UTM zone 48S");
      expect(screen.getByText("places.csv")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(calls.map((call) => call.path)).toContain("/api/uploads/up1/abort");
    });
  });

  it("shows the server's refusal before any bytes are sent", async () => {
    const { xhr } = setup(() => ({}), {
      "POST /api/uploads": {
        status: 413,
        body: { error: "file_too_large", message: "The file is larger than 2 GB." },
      },
    });
    const input = await openUpload();
    await events.upload(input, file(10));
    await events.click(screen.getByRole("button", { name: "Upload" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The file is larger than 2 GB.");
    expect(xhr.requests).toHaveLength(0);
  });
});
