/**
 * The confirmation for a change that removes a layer's row rules (D-086):
 * switching to cached, publishing, or making the layer public. Before the first
 * request it reads the layer's permissions and asks when rules exist; it also
 * catches the server's 409 `row_rules_present`. Confirm retries the change with
 * `dropRowRules: true` and, for cached and publish, `wholeLayerRead`. A role
 * left unchecked loses access to the layer (it fails closed).
 */
import { useState } from "react";
import { layerPermissionsKey } from "../api/access.ts";
import { ApiError, api } from "../api/client.ts";
import type { LayerPermissions, RowRuleDrop } from "../api/types.ts";
import { ConfirmDialog } from "../ui/index.tsx";

export type RowRuleChange = "cached" | "publish" | "public";

interface RoleRef {
  id: string;
  name: string;
  /** The rule in words, when known. */
  rule?: string | null;
}

type Retry = (drop: RowRuleDrop) => Promise<void>;

/** The roles named by a 409 `row_rules_present`; null for any other error. */
export function rowRulesRoles(error: unknown): RoleRef[] | null {
  if (!(error instanceof ApiError) || error.code !== "row_rules_present") return null;
  const roles = error.details.roles;
  if (!Array.isArray(roles)) return [];
  return roles.flatMap((role) =>
    typeof role === "object" && role !== null && "id" in role && typeof role.id === "string"
      ? [
          {
            id: role.id,
            name: "name" in role && typeof role.name === "string" ? role.name : role.id,
          },
        ]
      : [],
  );
}

const TITLE: Record<RowRuleChange, string> = {
  cached: "Switch to Cached and remove the row rules?",
  publish: "Publish and remove the row rules?",
  public: "Make the layer public and remove the row rules?",
};

const CONFIRM: Record<RowRuleChange, string> = {
  cached: "Remove rules and switch",
  publish: "Remove rules and publish",
  public: "Remove rules and make public",
};

export function useRowRulesConfirm(layerId: string, change: RowRuleChange) {
  const [pending, setPending] = useState<{ roles: RoleRef[]; retry: Retry } | null>(null);
  const [whole, setWhole] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const open = (roles: RoleRef[], retry: Retry) => {
    setWhole(new Set());
    setPending({ roles, retry });
  };

  /**
   * Reads the layer's permissions first. True when rules exist and the dialog
   * opened: the caller then waits for Confirm, which calls `retry`.
   */
  async function ask(retry: Retry): Promise<boolean> {
    let data: LayerPermissions;
    try {
      data = await api<LayerPermissions>(layerPermissionsKey(layerId));
    } catch {
      // Unknown: send the change, and let the server's 409 ask.
      return false;
    }
    const roles = data.permissions
      .filter((permission) => permission.rowFilter !== null)
      .map((permission) => ({
        id: permission.roleId,
        name: permission.roleName,
        rule: permission.rowFilterText,
      }));
    if (roles.length === 0) return false;
    open(roles, retry);
    return true;
  }

  /** True when `error` is the 409 `row_rules_present` and the dialog opened. */
  function intercept(error: unknown, retry: Retry): boolean {
    const roles = rowRulesRoles(error);
    if (roles === null) return false;
    open(roles, retry);
    return true;
  }

  async function confirm() {
    const current = pending;
    if (!current) return;
    setBusy(true);
    try {
      await current.retry(
        change === "public"
          ? { dropRowRules: true }
          : { dropRowRules: true, wholeLayerRead: [...whole] },
      );
    } finally {
      setBusy(false);
      // A second 409 (rules added meanwhile) opens the dialog again with its roles.
      setPending((now) => (now === current ? null : now));
    }
  }

  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(next) => !next && !busy && setPending(null)}
      title={TITLE[change]}
      confirmLabel={CONFIRM[change]}
      tone="danger"
      busy={busy}
      onConfirm={() => void confirm()}
    >
      {change === "public" ? (
        <p>
          Everyone reads a public layer whole, so its row rules are removed. These roles have rules:
        </p>
      ) : (
        <p>
          Row rules apply in live mode only, so they are removed. Each of these roles loses access
          to the layer, unless you give it whole-layer read instead.
        </p>
      )}
      <ul aria-label="Roles with row rules" className="mt-3 space-y-2">
        {pending?.roles.map((role) => (
          <li key={role.id} className="rounded-md border border-neutral-200 p-2">
            <p className="font-medium text-neutral-900">{role.name}</p>
            {role.rule && <p className="text-xs text-neutral-600">Reads rows where {role.rule}</p>}
            {change !== "public" && (
              <label className="mt-1 flex items-center gap-2 text-neutral-800">
                <input
                  type="checkbox"
                  className="accent-primary-600"
                  aria-label={`Give ${role.name} whole-layer read instead`}
                  checked={whole.has(role.id)}
                  onChange={(event) =>
                    setWhole((current) => {
                      const next = new Set(current);
                      if (event.target.checked) next.add(role.id);
                      else next.delete(role.id);
                      return next;
                    })
                  }
                />
                Give whole-layer read instead
              </label>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-3">Switching back to live later does not bring the rules back.</p>
    </ConfirmDialog>
  );

  return { ask, intercept, dialog };
}
