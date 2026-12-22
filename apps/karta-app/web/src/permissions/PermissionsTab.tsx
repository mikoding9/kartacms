/**
 * Layer detail › Permissions (/layers/:id/permissions, admins): what each
 * non-admin role reads of the layer, none, the whole layer, or the rows a rule
 * matches (D-083, D-084), with the rule builder, and a preview of the layer
 * as a role. Row rules are offered only while the server allows them (live,
 * private, vector, no build running: D-086). Export (D-099) and edit (D-125)
 * are saved per role beside read.
 */
import { describeRowRule, type RowRule } from "@karta/job-types/row-rule";
import { lazy, Suspense, useMemo, useState } from "react";
import { LuPencil } from "react-icons/lu";
import { useSWRConfig } from "swr";
import {
  accessMessage,
  layerPermissionsKey,
  ROLES_KEY,
  rolePermissionsKey,
  useLayerPermissions,
  useRoles,
} from "../api/access.ts";
import { ApiError, api } from "../api/client.ts";
import type { Layer, PermissionJson, RoleJson, RowRulesReason } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { Card, cx, SelectField } from "../layers/shared.tsx";
import { createTileTokenSource } from "../map/tileToken.ts";
import { Alert, Badge, Button, Spinner } from "../ui/index.tsx";
import { RuleBuilder } from "./RuleBuilder.tsx";
import {
  checkDraft,
  draftToRule,
  errorsByNode,
  type GroupDraft,
  newRule,
  ruleToDraft,
} from "./ruleDraft.ts";

// MapLibre is most of the bundle: load it only where a map is shown.
const LayerMap = lazy(() =>
  import("../map/LayerMap.tsx").then((module) => ({ default: module.LayerMap })),
);

/** Why row rules cannot be added now, in words (D-086). */
export const ROW_RULES_REASON: Record<RowRulesReason, string> = {
  not_live: "Row rules apply in live mode only.",
  public: "Public layers are read whole by everyone; make the layer private first.",
  build_active: "A build is running.",
  not_vector: "Row rules are for vector layers only.",
  remote: "Row rules do not apply to remote layers.",
};

/** `write` on a permission (D-125); absent from older servers. */
const writeOf = (permission: PermissionJson | undefined): boolean => permission?.write === true;

export const NOT_EDITABLE_NOTE = "Only layers loaded from an upload can be edited.";

/** True when the layer can never be edited as it is (not only while a replace runs). */
export function editStructurallyBlocked(layer: Pick<Layer, "editBlock">): boolean {
  return layer.editBlock === "not_upload" || layer.editBlock === "no_feature_id";
}

/** D-096: without the proxy, kartaCMS only decides where the layer is listed. */
export const UNPROXIED_NOTE = `This layer is not proxied. ${APP_NAME} only decides which styles and maps list it; anyone with the remote address can still read the remote server.`;

type Choice = "none" | "whole" | "rule";

export function PermissionsTab({ layer }: { layer: Layer }) {
  const roles = useRoles();
  const permissions = useLayerPermissions(layer.id);
  const [editing, setEditing] = useState<string | null>(null);

  if ((roles.isLoading && !roles.data) || (permissions.isLoading && !permissions.data)) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading permissions" />
      </div>
    );
  }
  if (!roles.data || !permissions.data) {
    return (
      <Alert title="The permissions could not be loaded">
        {(roles.error ?? permissions.error)?.message ?? "No data received."}
      </Alert>
    );
  }

  const others = roles.data.roles.filter((role) => !role.isAdmin);
  const byRole = new Map(permissions.data.permissions.map((p) => [p.roleId, p]));
  const { allowed, reason } = permissions.data.rowRules;
  const remote = layer.sourceType === "remote";
  const reasonText = remote
    ? ROW_RULES_REASON.remote
    : allowed
      ? null
      : reason
        ? (ROW_RULES_REASON[reason] ?? "Row rules are off.")
        : "Row rules are off.";
  const editingRole = others.find((role) => role.id === editing) ?? null;

  return (
    <div className="space-y-6">
      <Card
        title="Roles"
        description={
          layer.visibility === "public"
            ? "The layer is public: everyone reads it whole, signed in or not. Permissions matter again if it becomes private."
            : "What each role reads of this layer. Admin roles read every layer. Role changes reach map tiles within about 5 minutes."
        }
      >
        {remote && layer.remote?.proxy !== true && (
          <div className="mb-4">
            <Alert tone="warning">{UNPROXIED_NOTE}</Alert>
          </div>
        )}
        {reasonText && (
          <div className="mb-4">
            <Alert tone="info">
              {reasonText}
              {!remote && " Row rules cannot be added now."}
            </Alert>
          </div>
        )}
        {others.length === 0 ? (
          <p className="text-sm text-neutral-600">
            There are no roles besides admin roles. Create one under Access › Roles.
          </p>
        ) : (
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Access by role</caption>
            <thead className="text-xs text-neutral-500 uppercase">
              <tr>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Role
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Access
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Can export
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Can edit
                </th>
                <th scope="col" className="py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {others.map((role) => (
                <tr key={role.id} aria-label={role.name}>
                  <td className="py-2 pr-3 font-medium text-neutral-900">{role.name}</td>
                  <td className="py-2 pr-3 text-neutral-700">
                    <AccessText permission={byRole.get(role.id)} />
                  </td>
                  <td className="py-2 pr-3">
                    <PermissionToggle
                      kind="export"
                      layer={layer}
                      role={role}
                      permission={byRole.get(role.id)}
                    />
                  </td>
                  <td className="py-2 pr-3">
                    <PermissionToggle
                      kind="write"
                      layer={layer}
                      role={role}
                      permission={byRole.get(role.id)}
                    />
                  </td>
                  <td className="py-2 text-right">
                    <Button
                      variant="ghost"
                      aria-label={`Edit access of ${role.name}`}
                      onClick={() => setEditing(role.id)}
                    >
                      <LuPencil className="size-4" aria-hidden />
                      Edit
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {others.length > 0 && (
          <p className="mt-3 text-xs text-neutral-500">
            Export needs read. Exports use the role's row rule.
            {layer.visibility === "public" && " Any signed-in user may export a public layer."} Edit
            needs read. Edits are limited to the rows this role reads.
            {editStructurallyBlocked(layer) && ` ${NOT_EDITABLE_NOTE}`}
          </p>
        )}
      </Card>
      {editingRole && (
        <AccessEditor
          key={editingRole.id}
          layer={layer}
          role={editingRole}
          permission={byRole.get(editingRole.id)}
          rulesReason={reasonText}
          onClose={() => setEditing(null)}
        />
      )}
      {others.length > 0 && <ViewAs layer={layer} roles={others} />}
    </div>
  );
}

/**
 * The role's export (D-099) or edit (D-125) permission: only with read, saved
 * at once, the other one kept as it is. Edit is off for layers that cannot be
 * edited (not from an upload, or without a feature id).
 */
function PermissionToggle({
  kind,
  layer,
  role,
  permission,
}: {
  kind: "export" | "write";
  layer: Layer;
  role: RoleJson;
  permission: PermissionJson | undefined;
}) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = { export: permission?.export === true, write: writeOf(permission) };
  const checked = current[kind];
  // A role that already has write keeps the box enabled, so it can be taken away.
  const blocked = kind === "write" && editStructurallyBlocked(layer) && !checked;

  async function toggle(next: boolean) {
    if (!permission) return;
    setBusy(true);
    setError(null);
    try {
      await api<{ permission: PermissionJson }>(
        `/api/layers/${encodeURIComponent(layer.id)}/permissions/${encodeURIComponent(role.id)}`,
        {
          method: "PUT",
          body: { rowFilter: permission.rowFilter, ...current, [kind]: next },
        },
      );
      await Promise.all([
        mutate(layerPermissionsKey(layer.id)),
        mutate(rolePermissionsKey(role.id)),
      ]);
    } catch (caught) {
      setError(accessMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <input
        type="checkbox"
        aria-label={`${role.name} may ${kind === "export" ? "export" : "edit"}`}
        title={
          blocked ? NOT_EDITABLE_NOTE : permission ? undefined : "Give the role read access first."
        }
        checked={checked}
        disabled={!permission || busy || blocked}
        onChange={(event) => void toggle(event.target.checked)}
        className="size-4 accent-primary-600"
      />
      {error && (
        <span role="alert" className="text-xs text-red-700">
          {error}
        </span>
      )}
    </div>
  );
}

/** A rule that uses a column the table no longer has (D-132): the tile path denies it. */
export function RuleMisfitBadge() {
  return (
    <span title="A column this rule uses is gone from the table, so the role can't read the layer. Change the rule, or refresh the layer to remove it.">
      <Badge tone="red">No longer fits</Badge>
    </span>
  );
}

function AccessText({ permission }: { permission: PermissionJson | undefined }) {
  if (!permission) return <span className="text-neutral-500">No access</span>;
  if (!permission.rowFilter) return <Badge tone="green">Whole layer</Badge>;
  return (
    <span>
      <Badge tone="amber">Rows</Badge>{" "}
      <span>where {permission.rowFilterText ?? describeRowRule(permission.rowFilter)}</span>
      {permission.ruleFits === false && (
        <>
          {" "}
          <RuleMisfitBadge />
        </>
      )}
    </span>
  );
}

function AccessEditor({
  layer,
  role,
  permission,
  rulesReason,
  onClose,
}: {
  layer: Layer;
  role: RoleJson;
  permission: PermissionJson | undefined;
  rulesReason: string | null;
  onClose: () => void;
}) {
  const { mutate } = useSWRConfig();
  const attributes = layer.attributes;
  const initialChoice: Choice = !permission ? "none" : permission.rowFilter ? "rule" : "whole";
  const [choice, setChoice] = useState<Choice>(initialChoice);
  const [draft, setDraft] = useState<GroupDraft>(() =>
    permission?.rowFilter ? ruleToDraft(permission.rowFilter) : newRule(attributes),
  );
  const [serverErrors, setServerErrors] = useState<Map<string, string[]> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checked = useMemo(() => checkDraft(draft, attributes), [draft, attributes]);
  const errors = serverErrors ?? checked.errors;
  const ruleDisabled = rulesReason !== null && initialChoice !== "rule";

  async function save() {
    setBusy(true);
    setError(null);
    setServerErrors(null);
    const url = `/api/layers/${encodeURIComponent(layer.id)}/permissions/${encodeURIComponent(role.id)}`;
    // The paths of what is sent, to put the server's errors on their nodes.
    const sent = choice === "rule" ? draftToRule(draft, attributes) : null;
    try {
      if (choice === "none") {
        if (permission) await api<void>(url, { method: "DELETE" });
      } else {
        await api<{ permission: PermissionJson }>(url, {
          method: "PUT",
          // Export and edit are kept as they were; they need read, so "none"
          // removes them too (D-099, D-125).
          body: {
            rowFilter: sent ? (sent.rule as RowRule) : null,
            export: permission?.export === true,
            write: writeOf(permission),
          },
        });
      }
      await Promise.all([
        mutate(layerPermissionsKey(layer.id)),
        mutate(ROLES_KEY),
        mutate(rolePermissionsKey(role.id)),
      ]);
      onClose();
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "invalid_row_rule" && sent) {
        const list = Array.isArray(caught.details.errors) ? caught.details.errors : [];
        setServerErrors(
          errorsByNode(
            list.filter(
              (e): e is { path: string; message: string } =>
                typeof e === "object" &&
                e !== null &&
                typeof (e as { path?: unknown }).path === "string" &&
                typeof (e as { message?: unknown }).message === "string",
            ),
            sent.paths,
          ),
        );
        setError("The server refused the rule. See the problems below.");
      } else if (caught instanceof ApiError && caught.code === "row_rule_not_allowed") {
        const reason = caught.details.reason as RowRulesReason | undefined;
        setError(
          `${reason && ROW_RULES_REASON[reason] ? ROW_RULES_REASON[reason] : "Row rules cannot be added now."} Reload to see the layer as it is now.`,
        );
        void mutate(layerPermissionsKey(layer.id));
      } else {
        setError(accessMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  const options: { value: Choice; label: string; help: string; disabled?: string | null }[] = [
    { value: "none", label: "No access", help: "The role cannot read the layer." },
    { value: "whole", label: "Whole layer", help: "The role reads every row." },
    {
      value: "rule",
      label: "Rows matching a rule",
      help: "The role reads only the rows the rule matches, in live mode.",
      disabled: ruleDisabled ? rulesReason : null,
    },
  ];

  const canSave = choice !== "rule" || checked.ok;

  return (
    <Card title={`Access of ${role.name}`}>
      <div className="space-y-4">
        <fieldset disabled={busy}>
          <legend className="sr-only">Access</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {options.map((option) => {
              const disabled = Boolean(option.disabled);
              return (
                <label
                  key={option.value}
                  className={cx(
                    "flex items-start gap-3 rounded-md border p-3",
                    choice === option.value
                      ? "border-primary-600 bg-primary-50/50"
                      : "border-neutral-200",
                    disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                  )}
                >
                  <input
                    type="radio"
                    name={`access-${role.id}`}
                    value={option.value}
                    checked={choice === option.value}
                    disabled={disabled}
                    onChange={() => {
                      setChoice(option.value);
                      setError(null);
                    }}
                    className="mt-0.5 accent-primary-600"
                  />
                  <span>
                    <span className="block text-sm font-medium text-neutral-900">
                      {option.label}
                    </span>
                    <span className="block text-xs text-neutral-600">
                      {option.disabled ?? option.help}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        {choice === "rule" && (
          <>
            {rulesReason && (
              <Alert tone="info">
                {rulesReason} You can remove the rule or give whole-layer read, but not change it.
              </Alert>
            )}
            <RuleBuilder
              slug={layer.slug}
              attributes={attributes}
              value={draft}
              errors={errors}
              disabled={busy || rulesReason !== null}
              onChange={(next) => {
                setServerErrors(null);
                setError(null);
                setDraft(next);
              }}
            />
            <div className="rounded-md bg-neutral-50 p-3 text-sm" aria-live="polite">
              <p className="text-xs font-medium tracking-wide text-neutral-500 uppercase">
                In words
              </p>
              <p className="mt-1 text-neutral-900" data-testid="rule-words">
                {checked.valid
                  ? `${role.name} reads only rows where ${describeRowRule(checked.valid)}.`
                  : "Fix the problems above to see the rule in words."}
              </p>
            </div>
          </>
        )}
        {error && <Alert>{error}</Alert>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={busy}
            disabled={!canSave || (choice === "rule" && rulesReason !== null)}
            onClick={() => void save()}
          >
            Save
          </Button>
        </div>
      </div>
    </Card>
  );
}

/** "View as <role>": the layer with a tile token for that role, limited to this layer (D-084). */
function ViewAs({ layer, roles }: { layer: Layer; roles: RoleJson[] }) {
  const [roleId, setRoleId] = useState("");
  const source = useMemo(
    () => (roleId ? createTileTokenSource({ asRole: roleId, layers: [layer.id] }) : null),
    [roleId, layer.id],
  );
  const role = roles.find((item) => item.id === roleId);
  return (
    <Card
      title="View as a role"
      description="The layer as a role's users see it, through the role's permission and rule."
    >
      <SelectField
        label="Role"
        className="max-w-xs"
        value={roleId}
        placeholder="Choose a role"
        options={roles.map((item) => ({ value: item.id, label: item.name }))}
        onChange={(event) => setRoleId(event.target.value)}
      />
      {source && role && (
        <div className="mt-4 h-96 overflow-hidden rounded-lg border border-neutral-200">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center">
                <Spinner label="Loading map" />
              </div>
            }
          >
            <LayerMap
              key={roleId}
              slug={layer.slug}
              tokenSource={source}
              notVisibleTitle={`${role.name} cannot read this layer`}
            />
          </Suspense>
        </div>
      )}
    </Card>
  );
}
