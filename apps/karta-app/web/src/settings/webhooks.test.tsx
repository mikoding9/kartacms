import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Webhook, WebhookDelivery } from "../api/types.ts";
import { findToast, makeLayer, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { clearToastsForTests } from "../ui/toast.tsx";
import { WebhookPage } from "./WebhookPage.tsx";
import { WebhooksPage } from "./WebhooksPage.tsx";
import { eventsText, formForWebhook, subjectHref, webhookInput, webhookState } from "./webhooks.ts";

afterEach(() => {
  cleanup();
  clearToastsForTests();
  vi.unstubAllGlobals();
});

const SECRET = "whsec_c2VjcmV0";

const webhook = (overrides: Partial<Webhook> = {}): Webhook => ({
  id: "w1",
  name: "City portal",
  url: "https://hooks.example.org/T0/s3cret?token=abc",
  events: ["layer.data_changed", "map.updated"],
  layerIds: null,
  enabled: true,
  stopped: false,
  failingSince: null,
  stoppedAt: null,
  lastDelivery: { status: "delivered", at: "2026-12-24T01:00:00Z" },
  createdAt: "2026-12-20T10:00:00Z",
  createdBy: { id: "u1", name: "Ada" },
  createdByActiveAdmin: true,
  ...overrides,
});

const delivery = (overrides: Partial<WebhookDelivery> = {}): WebhookDelivery => ({
  id: "d1",
  event: "layer.data_changed",
  subjectId: "l1",
  title: "Roads",
  status: "delivered",
  attempts: 1,
  responseStatus: 204,
  error: null,
  createdAt: "2026-12-24T01:00:00Z",
  lastAttemptAt: "2026-12-24T01:00:01Z",
  nextAttemptAt: null,
  ...overrides,
});

const DELIVERIES = "GET /api/webhooks/w1/deliveries";

function renderList(webhooks: Webhook[], routes: StubRoutes = {}, path = "/settings/webhooks") {
  const stub = stubFetch({ "GET /api/webhooks": { body: { webhooks } }, ...routes });
  return { ...stub, ...renderAt(path, <WebhooksPage />) };
}

function renderOne(current: Webhook, routes: StubRoutes = {}) {
  const stub = stubFetch({
    "GET /api/webhooks": { body: { webhooks: [current] } },
    [DELIVERIES]: { body: { deliveries: [delivery()], next: null } },
    ...routes,
  });
  return { ...stub, ...renderAt("/settings/webhooks/w1", <WebhookPage id="w1" />) };
}

describe("webhook helpers (D-177)", () => {
  it("names the state, a stop before off", () => {
    expect(webhookState(webhook()).label).toBe("On");
    expect(webhookState(webhook({ failingSince: "2026-12-23T00:00:00Z" })).label).toBe("Failing");
    expect(webhookState(webhook({ enabled: false })).label).toBe("Off");
    expect(webhookState(webhook({ enabled: false, stopped: true })).label).toBe("Stopped");
  });

  it("names few events and counts many", () => {
    expect(eventsText(["map.created", "job.failed"])).toBe("Map added, Job failed");
    expect(eventsText(["map.created", "map.updated", "map.deleted"])).toBe("3 events");
  });

  it("links what a delivery is about, unless it is gone", () => {
    expect(subjectHref(delivery())).toBe("/layers/l1");
    expect(subjectHref(delivery({ event: "map.updated", subjectId: "m1" }))).toBe("/maps/m1");
    expect(subjectHref(delivery({ event: "job.failed", subjectId: "j1" }))).toBe("/jobs/j1");
    expect(subjectHref(delivery({ event: "layer.deleted" }))).toBeNull();
    expect(subjectHref(delivery({ event: "test", subjectId: null }))).toBeNull();
  });

  it("leaves deleted layers out, and layers altogether without a layer event", () => {
    const form = formForWebhook(webhook({ layerIds: ["l1", "gone"] }));
    const checked = webhookInput(form, new Set(["l1"]));
    expect(checked.ok && checked.input.layerIds).toEqual(["l1"]);
    const none = webhookInput(form, new Set());
    expect(!none.ok && none.errors.layerIds).toBe("Choose at least one layer.");
    const maps = webhookInput({ ...form, events: ["map.created"] }, null);
    expect(maps.ok && maps.input.layerIds).toBeNull();
  });
});

describe("Settings › Webhooks", () => {
  it("lists each webhook by host, never its whole address", async () => {
    renderList([webhook(), webhook({ id: "w2", name: "Old", enabled: false, stopped: true })]);
    const row = await screen.findByRole("row", { name: /City portal/ });
    expect(row).toHaveTextContent("hooks.example.org");
    expect(row).toHaveTextContent("All layers");
    expect(row).toHaveTextContent("Delivered");
    expect(document.body.innerHTML).not.toContain("s3cret");
    expect(within(row).getByRole("link", { name: "City portal" })).toHaveAttribute(
      "href",
      "/settings/webhooks/w1",
    );
    expect(
      screen.getByText(/Turned off because messages could not be delivered/),
    ).toHaveTextContent("“Old”");
  });

  it("shows who set each up, and marks those who are no active admin any more (D-224)", async () => {
    renderList([
      webhook(),
      webhook({ id: "w2", name: "Chat", createdByActiveAdmin: false }),
      webhook({ id: "w3", name: "Old", createdBy: null, createdByActiveAdmin: false }),
    ]);
    const own = await screen.findByRole("row", { name: /City portal/ });
    expect(own).toHaveTextContent("Ada");
    expect(own).not.toHaveTextContent("No longer an active admin");
    expect(screen.getByRole("row", { name: /Chat/ })).toHaveTextContent(
      /Ada\s*No longer an active admin/,
    );
    expect(screen.getByRole("row", { name: /Old/ })).toHaveTextContent("Deleted person");
  });

  it("says what to set when the server can't store secrets, and offers no form (D-198)", async () => {
    renderList(
      [],
      { "GET /api/webhooks": { body: { webhooks: [], canAdd: false } } },
      "/settings/webhooks?add=1",
    );
    expect(await screen.findByText("One setting is missing on the server")).toBeVisible();
    expect(screen.getByLabelText("Make a key")).toHaveValue("openssl rand -base64 32");
    expect(screen.getByRole("link", { name: /Settings in the documentation/ })).toHaveAttribute(
      "href",
      "https://kartacms.com/docs/operate/settings/",
    );
    expect(screen.getByRole("button", { name: "New webhook" })).toBeDisabled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("adds a webhook for chosen layers and shows its secret once", async () => {
    const layer = makeLayer({ id: "l1", title: "Roads", slug: "roads" });
    const { calls, current } = renderList(
      [],
      {
        "GET /api/layers": { body: { layers: [layer] } },
        "POST /api/webhooks": { status: 201, body: { webhook: webhook(), secret: SECRET } },
      },
      "/settings/webhooks?add=1",
    );
    const dialog = await screen.findByRole("dialog", { name: "New webhook" });
    expect(current()).toBe("/settings/webhooks");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add webhook" }));
    expect(within(dialog).getByText("Enter a name.")).toBeInTheDocument();
    expect(within(dialog).getByText("Choose at least one event.")).toBeInTheDocument();

    await userEvent.type(within(dialog).getByLabelText("Name"), "City portal");
    await userEvent.type(within(dialog).getByLabelText("Address"), "https://example.org/hook");
    expect(within(dialog).queryByRole("radio", { name: "Chosen layers" })).toBeNull();
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Map added" }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Layer data changed" }));
    await userEvent.click(within(dialog).getByRole("radio", { name: "Chosen layers" }));
    const layers = await within(dialog).findByRole("combobox", { name: "Layers" });
    await waitFor(() => expect(layers).toBeEnabled());
    await userEvent.type(layers, "Roads");
    await userEvent.click(await screen.findByRole("option", { name: "Roads (roads)" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Add webhook" }));

    const shown = await screen.findByRole("dialog", { name: "Webhook added" });
    expect(within(shown).getByLabelText("Signing secret")).toHaveValue(SECRET);
    expect(within(shown).getByRole("button", { name: /Copy/ })).toBeInTheDocument();
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "City portal",
      url: "https://example.org/hook",
      events: ["layer.data_changed", "map.created"],
      layerIds: ["l1"],
    });
    expect(JSON.stringify({ ...localStorage })).not.toContain("whsec_");
    await userEvent.click(within(shown).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(document.body.innerHTML).not.toContain(SECRET));
  });
});

describe("a webhook's page", () => {
  it("shows its deliveries, a page at a time, and sends one again", async () => {
    const failed = delivery({
      id: "d2",
      event: "map.deleted",
      subjectId: "m1",
      title: "Old map",
      status: "failed",
      attempts: 7,
      responseStatus: 500,
      error: "The address answered 500.",
    });
    const { calls } = renderOne(webhook(), {
      [DELIVERIES]: ({ url }) =>
        url.includes("cursor=c1")
          ? { body: { deliveries: [failed], next: null } }
          : { body: { deliveries: [delivery()], next: "c1" } },
      "POST /api/webhooks/w1/deliveries/d2/resend": { status: 202, body: {} },
    });
    const table = await screen.findByRole("table", { name: "Deliveries" });
    expect(within(table).getByRole("link", { name: "Roads" })).toHaveAttribute(
      "href",
      "/layers/l1",
    );
    expect(document.body.innerHTML).not.toContain("token=abc");
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await within(table).findByText("HTTP 500")).toBeInTheDocument();
    expect(within(table).getByText("7 tries")).toBeInTheDocument();
    expect(within(table).queryByRole("link", { name: "Old map" })).toBeNull();
    await userEvent.click(
      within(table).getByRole("button", { name: /^Send again: Map deleted, Old map/ }),
    );
    expect(await findToast("The message is being sent again.")).toBeInTheDocument();
    expect(calls.some((call) => call.path.endsWith("/d2/resend"))).toBe(true);
  });

  it("sends a test and says how it went", async () => {
    let answer = delivery({ event: "test", subjectId: null, title: null });
    renderOne(webhook(), {
      "POST /api/webhooks/w1/test": () => ({ body: { delivery: answer } }),
    });
    const button = await screen.findByRole("button", { name: "Send a test" });
    await userEvent.click(button);
    expect(await findToast("The test was delivered.")).toBeInTheDocument();
    answer = { ...answer, status: "failed", responseStatus: 404, error: "It answered 404." };
    await userEvent.click(button);
    expect(await findToast("The test was not delivered")).toBeInTheDocument();
    expect(await findToast("It answered 404.")).toBeInTheDocument();
  });

  it("follows a message that is about to be sent", async () => {
    let status: WebhookDelivery["status"] = "pending";
    renderOne(webhook(), {
      [DELIVERIES]: () => ({
        body: {
          deliveries: [delivery({ status, nextAttemptAt: new Date().toISOString() })],
          next: null,
        },
      }),
    });
    const table = await screen.findByRole("table", { name: "Deliveries" });
    expect(within(table).getByText("Waiting")).toBeInTheDocument();
    expect(within(table).queryByRole("button", { name: /^Send again/ })).toBeNull();
    status = "delivered";
    expect(
      await within(table).findByText("Delivered", undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
  });

  it("sends nothing again while the webhook is off", async () => {
    renderOne(webhook({ enabled: false }));
    expect(await screen.findByRole("button", { name: /^Send again/ })).toBeDisabled();
    expect(screen.getByText("Turn the webhook on to send a message again.")).toBeInTheDocument();
  });

  it("turns a stopped webhook on again", async () => {
    let current = webhook({ enabled: false, stopped: true });
    const { calls } = renderOne(current, {
      "GET /api/webhooks": () => ({ body: { webhooks: [current] } }),
      "PATCH /api/webhooks/w1": () => {
        current = webhook();
        return { body: { webhook: current } };
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Turn on again" }));
    expect(await screen.findByText("On")).toBeInTheDocument();
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ enabled: true });
  });

  it("asks before a new secret, then shows it once", async () => {
    renderOne(webhook(), {
      "POST /api/webhooks/w1/rotate-secret": { body: { webhook: webhook(), secret: SECRET } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "New secret" }));
    const ask = await screen.findByRole("alertdialog", { name: "Make a new secret?" });
    await userEvent.click(within(ask).getByRole("button", { name: "Make a new secret" }));
    const shown = await screen.findByRole("dialog", { name: "New signing secret" });
    expect(within(shown).getByLabelText("Signing secret")).toHaveValue(SECRET);
  });

  it("deletes after asking, and goes back to the list", async () => {
    const { current } = renderOne(webhook(), { "DELETE /api/webhooks/w1": { status: 204 } });
    await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete webhook" }));
    const ask = await screen.findByRole("alertdialog", { name: "Delete “City portal”?" });
    await userEvent.click(within(ask).getByRole("button", { name: "Delete webhook" }));
    await waitFor(() => expect(current()).toBe("/settings/webhooks"));
  });

  it("says when there is no such webhook", async () => {
    renderOne(webhook({ id: "other" }));
    expect(await screen.findByText("Webhook not found")).toBeInTheDocument();
  });
});
