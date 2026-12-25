import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findToast, makeLayer, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { clearToastsForTests } from "../ui/toast.tsx";
import { EditingSection } from "./EditingSection.tsx";
import type { TableEditing } from "./tableEditing.ts";

afterEach(() => {
  clearToastsForTests();
  vi.unstubAllGlobals();
});

const LAYER = "/api/layers/11111111-1111-4111-8111-111111111111";
const PATH = `${LAYER}/editing`;

const findings = (overrides: Partial<TableEditing> = {}): TableEditing => ({
  state: "locked",
  problems: [],
  tableReplaced: false,
  fields: [
    { name: "id", type: "integer", editable: false, reason: "feature_id" },
    { name: "name", type: "text", editable: true, reason: null },
  ],
  shape: { editable: true, reason: null },
  triggers: [],
  sharedLogin: false,
  grants: {
    table: "GRANT UPDATE ON public.country_borders TO karta_app;",
    columns: "GRANT UPDATE (name) ON public.country_borders TO karta_app;",
  },
  teams: [],
  unlockedAt: null,
  unlockedBy: null,
  fingerprint: "f1",
  ...overrides,
});

const trigger = (name: string, isNew = false) => ({
  name,
  table: "public.country_borders",
  function: `${name}_fn`,
  definition: `CREATE TRIGGER ${name} BEFORE UPDATE`,
  isNew,
});

const UNLOCKED = {
  state: "unlocked",
  unlockedAt: "2026-12-24T10:00:00Z",
  unlockedBy: { id: "u1", name: "Ada Admin" },
} as const;

function setup(first: TableEditing, routes: StubRoutes = {}) {
  const editBlock = first.state === "unlocked" ? null : first.state;
  const layer = makeLayer({ editBlock });
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { editing: first } },
    [`GET ${LAYER}`]: { body: { layer } },
    ...routes,
  });
  renderAt("/", <EditingSection layer={layer} />);
  const sent = () => stub.calls.filter((call) => call.method === "PUT").map((call) => call.body);
  return { ...stub, sent };
}

const openDialog = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Allow changes…" }));
  return within(await screen.findByRole("dialog"));
};

describe("Editing in the Data tab (D-192)", () => {
  it("unlocks a table without triggers, with what was shown", async () => {
    const { sent } = setup(findings(), {
      [`PUT ${PATH}`]: { body: { editing: findings(UNLOCKED) } },
    });
    expect(await screen.findByText(/^Locked: people can see/)).toBeInTheDocument();
    const dialog = await openDialog();
    expect(dialog.getByText(/They can't add or/)).toBeInTheDocument();
    expect(dialog.getByText("Read-only: 1 of 2 fields")).toBeInTheDocument();
    expect(dialog.getByText(/identifies the feature/)).toBeInTheDocument();
    expect(dialog.getByText(/No team can edit this layer yet/)).toBeInTheDocument();
    expect(dialog.getByRole("link", { name: "Permissions" })).toBeInTheDocument();
    expect(dialog.getByText(/keeps the old and new state/)).toBeInTheDocument();
    expect(dialog.queryByRole("checkbox")).toBeNull();
    expect(dialog.queryByText(/only this lock protects it/)).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "Allow changes" }));
    await findToast(/can now change its features/);
    expect(sent()).toEqual([{ unlocked: true, fingerprint: "f1" }]);
    expect(screen.queryByRole("dialog", { name: /^Allow changes/ })).toBeNull();
    expect(screen.getByRole("region", { name: "Editing" })).toHaveTextContent("by Ada Admin");
    expect(screen.getByRole("button", { name: "Lock" })).toBeInTheDocument();
  });

  it("asks to read the triggers first, and names the teams and the shared login", async () => {
    setup(
      findings({
        triggers: [trigger("stamp"), trigger("audit")],
        sharedLogin: true,
        teams: [
          { id: "t1", name: "Field", rows: false },
          { id: "t2", name: "West", rows: true },
        ],
      }),
    );
    const dialog = await openDialog();
    const submit = dialog.getByRole("button", { name: "Allow changes" });
    expect(submit).toBeDisabled();
    expect(dialog.getByRole("button", { name: "stamp" })).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "audit" }));
    expect(dialog.getByText("CREATE TRIGGER audit BEFORE UPDATE")).toBeInTheDocument();
    expect(dialog.getByText("Field, West (only some rows)")).toBeInTheDocument();
    expect(dialog.getByText(/only this lock protects it/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("checkbox", { name: /I have read/ }));
    expect(submit).toBeEnabled();
  });

  it("shows the new findings and asks again when they changed", async () => {
    let changed = false;
    const { sent } = setup(findings({ triggers: [trigger("stamp")] }), {
      [`GET ${PATH}`]: () => ({
        body: {
          editing: changed
            ? findings({ triggers: [trigger("stamp"), trigger("later")], fingerprint: "f2" })
            : findings({ triggers: [trigger("stamp")] }),
        },
      }),
      [`PUT ${PATH}`]: ({ body }) => {
        if ((body as { fingerprint: string }).fingerprint === "f2") {
          return { body: { editing: findings({ ...UNLOCKED, fingerprint: "f2" }) } };
        }
        changed = true;
        return { status: 409, body: { error: "findings_changed", message: "Changed." } };
      },
    });
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("checkbox", { name: /I have read/ }));
    await userEvent.click(dialog.getByRole("button", { name: "Allow changes" }));
    expect(await dialog.findByText(/changed since you opened this/)).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "later" })).toBeInTheDocument();
    expect(dialog.getByRole("checkbox", { name: /I have read/ })).not.toBeChecked();
    expect(dialog.getByRole("button", { name: "Allow changes" })).toBeDisabled();
    await userEvent.click(dialog.getByRole("checkbox", { name: /I have read/ }));
    await userEvent.click(dialog.getByRole("button", { name: "Allow changes" }));
    await findToast(/can now change its features/);
    expect(sent()).toEqual([
      { unlocked: true, fingerprint: "f1" },
      { unlocked: true, fingerprint: "f2" },
    ]);
  });

  it("says in the dialog what stands in the way since it opened", async () => {
    let refused = false;
    const problems = [{ code: "row_security", message: "The table has row-level security." }];
    setup(findings(), {
      [`GET ${PATH}`]: () => ({ body: { editing: findings(refused ? { problems } : {}) } }),
      [`PUT ${PATH}`]: () => {
        refused = true;
        return { status: 409, body: { error: "cannot_unlock", message: "Not now.", problems } };
      },
    });
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("button", { name: "Allow changes" }));
    expect(await dialog.findByText("Not now.")).toBeInTheDocument();
    expect(dialog.getByText("The table has row-level security.")).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Allow changes" })).toBeDisabled();
  });

  it("gives the owner's SQL without a grant, for the table or its fields", async () => {
    const editing = findings({ problems: [{ code: "no_grant", message: "Not allowed yet." }] });
    const { calls } = setup(editing);
    expect(await screen.findByText("Not allowed yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow changes…" })).toBeDisabled();
    const sql = screen.getByLabelText("SQL for the database owner");
    expect(sql).toHaveValue(editing.grants.table);
    await userEvent.click(screen.getByRole("radio", { name: "Only the fields shown here" }));
    expect(sql).toHaveValue(editing.grants.columns);
    expect(
      screen.getByRole("button", { name: "Copy sql for the database owner" }),
    ).toBeInTheDocument();
    const before = calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(calls.length).toBeGreaterThan(before));
  });

  it("locks after asking, saying that teams keep their right", async () => {
    const { sent } = setup(findings(UNLOCKED), {
      [`PUT ${PATH}`]: { body: { editing: findings() } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Lock" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText(/Teams keep their right/)).toBeInTheDocument();
    expect(sent()).toEqual([]);
    await userEvent.click(dialog.getByRole("button", { name: "Lock" }));
    await findToast(/^Locked/);
    expect(sent()).toEqual([{ unlocked: false }]);
    expect(screen.getByRole("button", { name: "Allow changes…" })).toBeInTheDocument();
  });

  it("says why editing is paused, and can still be locked", async () => {
    setup(
      findings({
        ...UNLOCKED,
        state: "paused",
        problems: [{ code: "has_rules", message: "The table has rewrite rules." }],
      }),
    );
    expect(await screen.findByText("Editing is paused")).toBeInTheDocument();
    expect(screen.getByText("The table has rewrite rules.")).toBeInTheDocument();
    expect(screen.queryByLabelText("SQL for the database owner")).toBeNull();
    expect(screen.getByRole("button", { name: "Lock" })).toBeEnabled();
  });

  it("points at a trigger that came later, and accepts it after a review", async () => {
    const { sent } = setup(
      findings({ ...UNLOCKED, triggers: [trigger("stamp"), trigger("later", true)] }),
      {
        [`PUT ${PATH}`]: {
          body: { editing: findings({ ...UNLOCKED, triggers: [trigger("later")] }) },
        },
      },
    );
    const notice = (await screen.findByText("New triggers on the table")).parentElement;
    expect(notice).toHaveTextContent("later");
    expect(notice).not.toHaveTextContent("stamp");
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("button", { name: "later New" })).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("checkbox", { name: /I have read/ }));
    await userEvent.click(dialog.getByRole("button", { name: "Keep allowing changes" }));
    await waitFor(() => expect(screen.queryByText("New triggers on the table")).toBeNull());
    expect(sent()).toEqual([{ unlocked: true, fingerprint: "f1" }]);
  });

  it("says when the table was made again", async () => {
    setup(findings({ tableReplaced: true }));
    expect(await screen.findByText(/not the table that was unlocked/)).toBeInTheDocument();
  });

  it("folds a long list of read-only fields", async () => {
    const fields = Array.from({ length: 7 }, (_, index) => ({
      name: `f${index}`,
      type: "text",
      editable: false,
      reason: "no_grant",
    }));
    setup(findings({ ...UNLOCKED, fields, shape: { editable: false, reason: "has_z" } }));
    const fold = await screen.findByRole("button", {
      name: "Read-only: 7 of 7 fields and the shape",
    });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(fold);
    expect(screen.getByText(/have heights/)).toBeInTheDocument();
  });
});
