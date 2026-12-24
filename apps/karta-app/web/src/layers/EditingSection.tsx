/**
 * Layer detail › Overview › Editing (admins, registered tables, D-192): whether people
 * may change the table's features through Karta, and what stands in the way. Unlocking
 * shows what the server found in the table and sends its fingerprint back, so that
 * nobody agrees to something other than what they read.
 */
import { useEffect, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { Link } from "wouter";
import { formatDateTime } from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { fieldLabel } from "../fields/layerFields.ts";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Collapsible,
  ConfirmDialog,
  CopyField,
  FormDialog,
  Radio,
  RadioGroup,
  Spinner,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { FieldName } from "./FieldName.tsx";
import { layerMessage } from "./messages.ts";
import { Card, sourceName } from "./shared.tsx";
import {
  EDITING_ANCHOR,
  reasonText,
  type TableEditing,
  type TableProblem,
  tableEditingKey,
} from "./tableEditing.ts";

/** More read-only fields than this are folded. */
const FOLD_AT = 5;

export function EditingSection({ layer }: { layer: Layer }) {
  const { mutate: mutateKey } = useSWRConfig();
  const { data, error, isValidating, mutate } = useSWR<{ editing: TableEditing }, ApiError>(
    tableEditingKey(layer.id),
  );
  const editing = data?.editing;
  /** What the dialog shows: the findings as they were when it opened. */
  const [review, setReview] = useState<TableEditing | null>(null);
  const [locking, setLocking] = useState(false);
  const [busy, setBusy] = useState(false);

  const reloadLayer = () =>
    Promise.all([
      mutateKey(`/api/layers/${encodeURIComponent(layer.id)}`),
      mutateKey("/api/layers"),
    ]);

  // The table may have changed since the layer was loaded: the other tabs go by the layer.
  const state = editing?.state;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per difference, not until it is gone.
  useEffect(() => {
    if (!state || layer.editBlock === undefined || layer.editBlock === "no_feature_id") return;
    if (layer.editBlock !== (state === "unlocked" ? null : state)) void reloadLayer();
  }, [state, layer.editBlock]);

  // Refresh, or another feature id, can change what is found.
  const version = `${layer.revision}:${layer.updatedAt}`;
  const checkedVersion = useRef(version);
  useEffect(() => {
    if (checkedVersion.current === version) return;
    checkedVersion.current = version;
    void mutate();
  }, [version, mutate]);

  // From a link in another tab (#editing).
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (window.location.hash !== `#${EDITING_ANCHOR}`) return;
    ref.current?.scrollIntoView?.({ block: "start" });
    ref.current?.focus({ preventScroll: true });
  }, []);

  const store = async (answer: { editing: TableEditing }) => {
    await mutate(answer, { revalidate: false });
    await reloadLayer();
  };

  async function lock() {
    setBusy(true);
    try {
      const answer = await api<{ editing: TableEditing }>(tableEditingKey(layer.id), {
        method: "PUT",
        body: { unlocked: false },
      });
      setLocking(false);
      toast.success("Locked. The table's features can't be changed here any more.");
      await store(answer);
    } catch (caught) {
      setLocking(false);
      toast.error(layerMessage(caught), "The layer could not be locked");
    } finally {
      setBusy(false);
    }
  }

  const locked = editing?.state === "locked";
  const blocked = editing !== undefined && editing.problems.length > 0;
  return (
    <div
      ref={ref}
      id={EDITING_ANCHOR}
      tabIndex={-1}
      className="scroll-mt-4 rounded-lg outline-none focus-visible:outline-2 focus-visible:outline-primary-600"
    >
      <Card
        title="Editing"
        description="Whether people may change features of this table."
        actions={
          editing && (
            <>
              {blocked && (
                <Button variant="ghost" onClick={() => void mutate()} disabled={isValidating}>
                  Check again
                </Button>
              )}
              {/* One button for both, so the focus has a place to return to. */}
              <Button
                disabled={locked && blocked}
                onClick={() => (locked ? setReview(editing) : setLocking(true))}
              >
                {locked ? "Allow changes…" : "Lock"}
              </Button>
            </>
          )
        }
      >
        {editing ? (
          <State layer={layer} editing={editing} onReview={() => setReview(editing)} />
        ) : error ? (
          <Alert title="This could not be loaded">{error.message}</Alert>
        ) : (
          <Spinner label="Checking the table" />
        )}
      </Card>

      {review && (
        <UnlockDialog
          layer={layer}
          editing={review}
          onClose={() => setReview(null)}
          onChanged={async () => {
            const fresh = await mutate();
            if (fresh) setReview(fresh.editing);
          }}
          onUnlocked={async (answer) => {
            setReview(null);
            toast.success("People who may edit this layer can now change its features.");
            await store(answer);
          }}
        />
      )}
      <ConfirmDialog
        open={locking}
        onOpenChange={(open) => !busy && setLocking(open)}
        title="Lock this layer?"
        confirmLabel="Lock"
        busy={busy}
        onConfirm={() => void lock()}
      >
        Nobody can change its features through {APP_NAME} until an admin allows it again. Teams keep
        their right to edit for then, and the edit history stays.
      </ConfirmDialog>
    </div>
  );
}

function State({
  layer,
  editing,
  onReview,
}: {
  layer: Layer;
  editing: TableEditing;
  onReview: () => void;
}) {
  const { state, problems } = editing;
  const newTriggers = editing.triggers.filter((trigger) => trigger.isNew);
  const needsGrant = problems.some(({ code }) => code === "no_grant");
  return (
    <div className="space-y-4 text-sm text-neutral-700">
      {editing.tableReplaced && (
        <Alert tone="warning" title="This is not the table that was unlocked">
          The table was dropped and made again since, so the layer is locked until you allow changes
          again.
        </Alert>
      )}
      {state === "locked" ? (
        <p>Locked: people can see the table's features here, but not change them.</p>
      ) : (
        <p>
          Changes allowed
          {editing.unlockedAt && (
            <>
              {" "}
              since <time dateTime={editing.unlockedAt}>{formatDateTime(editing.unlockedAt)}</time>
            </>
          )}
          {editing.unlockedBy && ` by ${editing.unlockedBy.name}`}. People can change existing
          features, not add or delete any.
        </p>
      )}
      {state === "paused" ? (
        <Alert tone="warning" title="Editing is paused">
          <ProblemList problems={problems} />
          <p className="mt-1">It goes on by itself once this is solved.</p>
        </Alert>
      ) : (
        problems.length > 0 && (
          <div>
            <p className="font-medium text-neutral-900">Changes can't be allowed yet:</p>
            <ProblemList problems={problems} />
          </div>
        )
      )}
      {needsGrant && <Grants grants={editing.grants} />}
      {state !== "locked" && newTriggers.length > 0 && (
        <Alert tone="warning" title="New triggers on the table">
          <p>
            Added since changes were allowed, and they run at each change:{" "}
            <span className="font-mono text-xs break-all">
              {newTriggers.map(({ name }) => name).join(", ")}
            </span>
            .
          </p>
          <Button className="mt-2" onClick={onReview} disabled={problems.length > 0}>
            Review
          </Button>
        </Alert>
      )}
      {state === "unlocked" && (
        <>
          <ReadOnlyParts layer={layer} editing={editing} />
          <Teams layerId={layer.id} teams={editing.teams} />
        </>
      )}
    </div>
  );
}

function ProblemList({ problems }: { problems: TableProblem[] }) {
  return (
    <ul className="mt-1 list-disc space-y-1 pl-5">
      {problems.map(({ code, message }) => (
        <li key={code}>{message}</li>
      ))}
    </ul>
  );
}

/** What the table's owner runs: Karta never grants itself anything. */
function Grants({ grants }: { grants: TableEditing["grants"] }) {
  const [scope, setScope] = useState<"table" | "columns">("table");
  return (
    <div className="space-y-2">
      <p>The database owner can allow it by running this. {APP_NAME} can't do it itself.</p>
      <RadioGroup
        aria-label="What the owner allows"
        value={scope}
        onValueChange={setScope}
        className="flex flex-wrap gap-x-4 gap-y-1"
      >
        <Radio value="table" label="The whole table" />
        <Radio value="columns" label="Only the fields shown here" />
      </RadioGroup>
      <CopyField label="SQL for the database owner" value={grants[scope]} multiline />
    </div>
  );
}

/** What stays as it is, and why; a long list is folded. */
function ReadOnlyParts({ layer, editing }: { layer: Layer; editing: TableEditing }) {
  const fields = editing.fields.filter((field) => !field.editable);
  const count = fields.length + (editing.shape.editable ? 0 : 1);
  if (count === 0) return <p>All fields and the shape can be changed.</p>;
  const title = `Read-only: ${[
    fields.length > 0 &&
      `${fields.length} of ${editing.fields.length} ${editing.fields.length === 1 ? "field" : "fields"}`,
    !editing.shape.editable && "the shape",
  ]
    .filter(Boolean)
    .join(" and ")}`;
  const list = (
    <ul className="list-disc space-y-0.5 pl-5">
      {!editing.shape.editable && <li>Shape: {reasonText(editing.shape.reason)}</li>}
      {fields.map((field) => (
        <li key={field.name} className="break-words">
          <FieldName name={field.name} label={fieldLabel(layer, field.name)} />:{" "}
          {reasonText(field.reason)}
        </li>
      ))}
    </ul>
  );
  if (count > FOLD_AT) return <Collapsible summary={title}>{list}</Collapsible>;
  return (
    <div>
      <p className="font-medium text-neutral-900">{title}</p>
      {list}
    </div>
  );
}

function Teams({ layerId, teams }: { layerId: string; teams: TableEditing["teams"] }) {
  const link = (
    <Link href={`/layers/${layerId}/permissions`} className="link-inline">
      Permissions
    </Link>
  );
  if (teams.length === 0) {
    return <p>No team can edit this layer yet, only admins. Choose teams under {link}.</p>;
  }
  return (
    <p>
      Admins can edit, and the editors and publishers of{" "}
      <span className="font-medium text-neutral-900">
        {teams.map((team) => (team.rows ? `${team.name} (only some rows)` : team.name)).join(", ")}
      </span>
      . Change this under {link}.
    </p>
  );
}

function UnlockDialog({
  layer,
  editing,
  onClose,
  onChanged,
  onUnlocked,
}: {
  layer: Layer;
  editing: TableEditing;
  onClose: () => void;
  /** The server found something else: load it, so that this shows it. */
  onChanged: () => Promise<void>;
  onUnlocked: (answer: { editing: TableEditing }) => Promise<void>;
}) {
  const reviewing = editing.state !== "locked";
  // Tied to what was read: other findings must be read again.
  const [readFor, setReadFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ tone: "error" | "warning"; text: string } | null>(null);
  const { triggers, problems } = editing;
  const read = readFor === editing.fingerprint;

  async function unlock() {
    setBusy(true);
    setError(null);
    try {
      const answer = await api<{ editing: TableEditing }>(tableEditingKey(layer.id), {
        method: "PUT",
        body: { unlocked: true, fingerprint: editing.fingerprint },
      });
      await onUnlocked(answer);
    } catch (caught) {
      const code = caught instanceof ApiError ? caught.code : null;
      if (code === "findings_changed" || code === "cannot_unlock") {
        setReadFor(null);
        await onChanged().catch(() => undefined);
        setError(
          code === "findings_changed"
            ? {
                tone: "warning",
                text: "The table changed since you opened this. Here is how it is now: read it again.",
              }
            : { tone: "error", text: layerMessage(caught) },
        );
      } else setError({ tone: "error", text: layerMessage(caught) });
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={reviewing ? "Review the table's triggers" : "Allow changes to this table?"}
      description={
        <>
          People who may edit this layer can change existing features of{" "}
          <span className="font-mono text-xs break-all">{sourceName(layer)}</span>. They can't add
          or delete any, and the table's structure stays as it is.
        </>
      }
      submitLabel={reviewing ? "Keep allowing changes" : "Allow changes"}
      busy={busy}
      submitDisabled={problems.length > 0 || (triggers.length > 0 && !read)}
      onSubmit={() => void unlock()}
    >
      <div className="space-y-4 text-sm text-neutral-700">
        {error && <Alert tone={error.tone}>{error.text}</Alert>}
        {problems.length > 0 && (
          <Alert title="Changes can't be allowed now">
            <ProblemList problems={problems} />
          </Alert>
        )}
        {editing.sharedLogin && (
          <Alert tone="warning">
            {APP_NAME}'s database login owns this table, so only this lock protects it.
          </Alert>
        )}
        <ReadOnlyParts layer={layer} editing={editing} />
        <Teams layerId={layer.id} teams={editing.teams} />
        <p>
          {APP_NAME} keeps the old and new state of each changed feature in the edit history, also
          after the feature is deleted from the table.
        </p>
        {triggers.length > 0 && (
          <div className="space-y-2">
            <p>
              <span className="font-medium text-neutral-900">
                The table has {triggers.length === 1 ? "a trigger" : `${triggers.length} triggers`}.
              </span>{" "}
              {triggers.length === 1 ? "It runs" : "They run"} at each change and may alter other
              data, which {APP_NAME} can't see or undo.
            </p>
            <ul aria-label="Triggers" className="space-y-1">
              {triggers.map((trigger) => (
                <li key={`${trigger.table} ${trigger.name}`}>
                  <Collapsible
                    triggerClassName="break-all"
                    summary={
                      <span>
                        <span className="font-mono text-xs">{trigger.name}</span>
                        {trigger.isNew && (
                          <>
                            {" "}
                            <Badge tone="amber">New</Badge>
                          </>
                        )}
                      </span>
                    }
                  >
                    <div className="space-y-1 pl-5 text-xs text-neutral-600">
                      <p className="break-words">
                        On <span className="font-mono">{trigger.table}</span>, runs{" "}
                        <span className="font-mono">{trigger.function}</span>
                      </p>
                      <pre className="rounded bg-neutral-50 p-2 font-mono break-words whitespace-pre-wrap">
                        {trigger.definition}
                      </pre>
                    </div>
                  </Collapsible>
                </li>
              ))}
            </ul>
            <Checkbox
              label={`I have read what ${triggers.length === 1 ? "this trigger does" : "these triggers do"}`}
              checked={read}
              onCheckedChange={(checked) => setReadFor(checked ? editing.fingerprint : null)}
            />
          </div>
        )}
      </div>
    </FormDialog>
  );
}
