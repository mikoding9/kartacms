/**
 * Webhooks of an admin who is one no longer (D-224), over PostgreSQL and the
 * whole API: they go on, unless the request that changes or deletes the person
 * asks to turn them off, and then both happen or neither.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import type { UserRole } from "../auth/roles.js";
import { TEST_APP_URL } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson } from "../testing/people.js";
import {
  addMap,
  type Bench,
  call,
  deleteWithData,
  lookAt,
  openBench,
} from "../testing/person-worlds.js";
import { adminUrl } from "../testing/pg.js";

describe.skipIf(!adminUrl)("webhooks of former admins (integration, D-224)", () => {
  let bench: Bench;

  beforeAll(async () => {
    bench = await openBench();
  });
  afterEach(async () => {
    bench.statements.reset();
    await bench.sql("delete from karta.webhooks");
  });
  afterAll(() => bench?.close());

  const person = (role: UserRole = "admin") =>
    addPerson(bench.testDb, `P${randomUUID().slice(0, 8)}`, role);
  async function hook(by: CurrentUser, name: string, enabled = true): Promise<string> {
    const [row] = await bench.sql(
      `insert into karta.webhooks (name, url, secret_ciphertext, events, enabled, created_by)
       values ($1, 'https://hooks.example/a?key=hidden', 'x', '{layer.created}', $2, $3) returning id`,
      [name, enabled, by.id],
    );
    return row.id;
  }
  const isOn = async (id: string) =>
    (await bench.sql("select enabled from karta.webhooks where id = $1", [id]))[0].enabled;
  const entries = (id: string) =>
    bench.sql("select * from karta.audit_events where entity_type = 'webhook' and entity_id = $1", [
      id,
    ]);
  const stored = async (user: CurrentUser) =>
    (await bench.sql("select role, status from karta.users where id = $1", [user.id]))[0];
  const listed = async (id: string) => {
    const { status, json } = await call(bench, "GET", "/webhooks");
    expect(status).toBe(200);
    expectDocumented("listWebhooks", 200, json);
    return json.webhooks.find((w: { id: string }) => w.id === id);
  };

  it.each([
    ["loses the role", { role: "editor" }],
    ["is disabled", { status: "disabled" }],
  ])("turns them off when the person %s, only if asked", async (_, change) => {
    const [vi, bob] = [await person(), await person()];
    const [on, off, others] = [
      await hook(vi, "On"),
      await hook(vi, "Off", false),
      await hook(bob, "Bob's"),
    ];
    expect((await call(bench, "PATCH", `/users/${vi.id}`, change)).status).toBe(200);
    expect(await isOn(on)).toBe(true);
    expect(await entries(on)).toEqual([]);

    // Also later: the person is no active admin already.
    const asked = await call(bench, "PATCH", `/users/${vi.id}`, {
      ...change,
      turnOffWebhooks: true,
    });
    expect(asked.status).toBe(200);
    expectDocumented("updateUser", 200, asked.json);
    expect([await isOn(on), await isOn(off), await isOn(others)]).toEqual([false, false, true]);
    expect(await entries(off)).toEqual([]);
    expect(await entries(on)).toMatchObject([
      {
        actor_id: bench.admin.id,
        actor_label: bench.admin.email,
        action: "update",
        title: "On",
        method: "PATCH",
        route: "/api/users/:id",
        details: { changed: ["enabled"], setUpBy: { id: vi.id, email: vi.email } },
      },
    ]);
    expect(JSON.stringify(await entries(on))).not.toContain("hooks.example");
  });

  it("goes on after a deletion, or is turned off with it", async () => {
    const [vi, bob] = [await person(), await person()];
    const [stays, goes] = [await hook(vi, "Stays"), await hook(bob, "Goes")];
    const plain = await call(bench, "DELETE", `/users/${vi.id}`);
    expect(plain.status).toBe(200);
    expect(await isOn(stays)).toBe(true);

    const asked = await call(bench, "DELETE", `/users/${bob.id}?turnOffWebhooks=true`);
    expect(asked.status).toBe(200);
    expect(asked.json).toEqual(plain.json);
    expect(await isOn(goes)).toBe(false);
    expect(await entries(goes)).toMatchObject([{ method: "DELETE", title: "Goes" }]);
    expect(await stored(bob)).toBeUndefined();
  });

  it("is turned off with a deletion of the data too, as the account is disabled", async () => {
    const [vi, bob] = [await person(), await person()];
    const [goes, stays] = [await hook(vi, "Goes"), await hook(bob, "Stays")];
    await addMap(bench, vi.id, []);
    await addMap(bench, bob.id, []);
    const { fingerprint } = await lookAt(bench, vi.id);
    const path = `/users/${vi.id}?data=true&turnOffWebhooks=true&fingerprint=`;
    // Refused as a whole: nothing is turned off either.
    expect((await call(bench, "DELETE", `${path}other`)).status).toBe(409);
    expect(await isOn(goes)).toBe(true);
    expect((await call(bench, "DELETE", `${path}${fingerprint}`)).status).toBe(200);
    expect(await isOn(goes)).toBe(false);
    expect(await entries(goes)).toHaveLength(1);

    const { fingerprint: bobs } = await lookAt(bench, bob.id);
    expect((await deleteWithData(bench, bob.id, bobs)).status).toBe(200);
    expect(await isOn(stays)).toBe(true);
  });

  it.each([
    ["PATCH", "", { status: "disabled", turnOffWebhooks: true }],
    ["DELETE", "?turnOffWebhooks=true", undefined],
  ])("does both or neither (%s)", async (method, query, body) => {
    const vi = await person();
    const id = await hook(vi, "Hook");
    // The audit entry fails, after the webhook was turned off.
    let turnedOff = false;
    bench.statements.before = (text) => {
      if (/update "karta"."webhooks"/.test(text)) turnedOff = true;
      else if (turnedOff && /insert into "karta"."audit_events"/.test(text)) {
        throw new Error("no more");
      }
    };
    expect((await call(bench, method, `/users/${vi.id}${query}`, body)).status).toBe(500);
    bench.statements.reset();
    expect(turnedOff).toBe(true);
    expect(await isOn(id)).toBe(true);
    expect(await entries(id)).toEqual([]);
    expect(await stored(vi)).toEqual({ role: "admin", status: "active" });
  });

  it("changes nothing for someone who stays an active admin", async () => {
    const vi = await person();
    const id = await hook(vi, "Hook");
    const answer = await call(bench, "PATCH", `/users/${vi.id}`, {
      name: "New name",
      turnOffWebhooks: true,
    });
    expect([answer.status, answer.json.error]).toEqual([409, "still_admin"]);
    expect(await isOn(id)).toBe(true);
    const [{ name }] = await bench.sql("select name from karta.users where id = $1", [vi.id]);
    expect(name).toBe(vi.name);
    // `false` is as if it weren't there.
    const no = { name: "New name", turnOffWebhooks: false };
    expect((await call(bench, "PATCH", `/users/${vi.id}`, no)).status).toBe(200);
  });

  it("does nothing more for a person with none", async () => {
    const before = await bench.sql(
      "select 1 from karta.audit_events where entity_type = 'webhook'",
    );
    const [vi, bob] = [await person("viewer"), await person()];
    const body = { status: "disabled", turnOffWebhooks: true };
    expect((await call(bench, "PATCH", `/users/${vi.id}`, body)).status).toBe(200);
    expect((await call(bench, "DELETE", `/users/${bob.id}?turnOffWebhooks=true`)).status).toBe(200);
    const after = await bench.sql("select 1 from karta.audit_events where entity_type = 'webhook'");
    expect(after).toHaveLength(before.length);
  });

  it("is for admins only", async () => {
    const [vi, eve] = [await person(), await person("publisher")];
    const id = await hook(vi, "Hook");
    const as = (method: string, path: string, body?: unknown) =>
      bench.api.app.request(`/api${path}`, {
        method,
        headers: {
          "x-test-user": eve.id,
          origin: TEST_APP_URL,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const body = { status: "disabled", turnOffWebhooks: true };
    expect((await as("PATCH", `/users/${vi.id}`, body)).status).toBe(403);
    expect((await as("DELETE", `/users/${vi.id}?turnOffWebhooks=true`)).status).toBe(403);
    expect((await as("GET", "/webhooks")).status).toBe(403);
    expect(await isOn(id)).toBe(true);
    // Nor one's own, as an admin who disables themselves.
    const own = await hook(bench.admin, "Own");
    expect((await call(bench, "PATCH", `/users/${bench.admin.id}`, body)).status).toBe(409);
    expect(await isOn(own)).toBe(true);
  });

  it("lists who set each up, and whether they are an active admin, however that changed", async () => {
    const vi = await person();
    const id = await hook(vi, "Hook");
    const createdBy = { id: vi.id, name: vi.name };
    expect(await listed(id)).toMatchObject({ createdBy, createdByActiveAdmin: true });
    // Not through the API, as single sign-on or the command line do.
    const set = (what: string) =>
      bench.sql(`update karta.users set ${what} where id = $1`, [vi.id]);
    await set("role = 'publisher'");
    expect(await listed(id)).toMatchObject({ createdBy, createdByActiveAdmin: false });
    await set("role = 'admin', status = 'disabled'");
    expect(await listed(id)).toMatchObject({ createdBy, createdByActiveAdmin: false });
    await bench.sql("delete from karta.users where id = $1", [vi.id]);
    expect(await listed(id)).toMatchObject({
      createdBy: null,
      createdByActiveAdmin: false,
      enabled: true,
    });
  });
});
