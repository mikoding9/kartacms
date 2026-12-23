/**
 * The confirmation for a change that removes a layer's row rules (D-086):
 * switching to cached, publishing, or making the layer public. Before the first
 * request it reads the layer's permissions and asks when rules exist; it also
 * catches the server's 409 `row_rules_present`. Confirm retries the change with
 * `dropRowRules: true` and, for cached and publish, `wholeLayerRead`. A team
 * left unchecked loses access to the layer (it fails closed). Only admins are
 * asked: a publisher can't remove a row rule (D-169), so theirs is refused, and said.
 */
import { useState } from "react";
import { layerPermissionsKey } from "../api/access.ts";
import { ApiError, api } from "../api/client.ts";
import type { LayerPermissions, RowRuleDrop } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { ROW_RULE_ADMIN_ONLY } from "../layers/messages.ts";
import { Checkbox, ConfirmDialog } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";

export type RowRuleChange = "cached" | "publish" | "public";

interface TeamRef {
  id: string;
  name: string;
  /** The rule in words, when known. */
  rule?: string | null;
}

type Retry = (drop: RowRuleDrop) => Promise<void>;

/** The teams named by a 409 `row_rules_present`; null for any other error. */
export function rowRulesTeams(error: unknown): TeamRef[] | null {
  if (!(error instanceof ApiError) || error.code !== "row_rules_present") return null;
  const teams = error.details.teams;
  if (!Array.isArray(teams)) return [];
  return teams.flatMap((team) =>
    typeof team === "object" && team !== null && "id" in team && typeof team.id === "string"
      ? [
          {
            id: team.id,
            name: "name" in team && typeof team.name === "string" ? team.name : team.id,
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
  const [pending, setPending] = useState<{ teams: TeamRef[]; retry: Retry } | null>(null);
  const [whole, setWhole] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const canAdminister = can(useCurrentUser(), "administer");

  const open = (teams: TeamRef[], retry: Retry) => {
    setWhole(new Set());
    setPending({ teams, retry });
  };

  /**
   * Reads the layer's permissions first. True when rules exist and the dialog
   * opened: the caller then waits for Confirm, which calls `retry`.
   */
  async function ask(retry: Retry): Promise<boolean> {
    // Permissions are for admins to read; for others the server decides.
    if (!canAdminister) return false;
    let data: LayerPermissions;
    try {
      data = await api<LayerPermissions>(layerPermissionsKey(layerId));
    } catch {
      // Unknown: send the change, and let the server's 409 ask.
      return false;
    }
    const teams = data.permissions
      .filter((permission) => permission.rowFilter !== null)
      .map((permission) => ({
        id: permission.teamId,
        name: permission.teamName,
        rule: permission.rowFilterText,
      }));
    if (teams.length === 0) return false;
    open(teams, retry);
    return true;
  }

  /** True when `error` is the 409 `row_rules_present`: the dialog opened, or a non-admin was told why. */
  function intercept(error: unknown, retry: Retry): boolean {
    const teams = rowRulesTeams(error);
    if (teams === null) return false;
    if (!canAdminister) {
      toast.error(ROW_RULE_ADMIN_ONLY);
      return true;
    }
    open(teams, retry);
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
      // A second 409 (rules added meanwhile) opens the dialog again with its teams.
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
          Everyone reads a public layer whole, so its row rules are removed. These teams have rules:
        </p>
      ) : (
        <p>
          Row rules apply in live mode only, so they are removed. Each of these teams loses access
          to the layer, unless you give it whole-layer read instead.
        </p>
      )}
      <ul aria-label="Teams with row rules" className="mt-3 space-y-2">
        {pending?.teams.map((team) => (
          <li key={team.id} className="rounded-md border border-neutral-200 p-2">
            <p className="font-medium text-neutral-900">{team.name}</p>
            {team.rule && <p className="text-xs text-neutral-600">Reads rows where {team.rule}</p>}
            {change !== "public" && (
              <Checkbox
                className="mt-1"
                label="Give whole-layer read instead"
                aria-label={`Give ${team.name} whole-layer read instead`}
                checked={whole.has(team.id)}
                onCheckedChange={(checked) =>
                  setWhole((current) => {
                    const next = new Set(current);
                    if (checked) next.add(team.id);
                    else next.delete(team.id);
                    return next;
                  })
                }
              />
            )}
          </li>
        ))}
      </ul>
      <p className="mt-3">Switching back to live later does not bring the rules back.</p>
    </ConfirmDialog>
  );

  return { ask, intercept, dialog };
}
