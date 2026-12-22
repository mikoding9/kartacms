/**
 * Pieces shared by Add layer › Remote and a remote layer's detail: the proxy
 * choice, the rule rows, the connection test result (D-091 to D-093).
 */
import { useId } from "react";
import { LuCircleCheck, LuCircleX, LuPlus, LuTrash2 } from "react-icons/lu";
import type { RemoteProbe } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { Button, Checkbox, Fieldset, IconButton, Input, Switch } from "../ui/index.tsx";
import { formatBytes, MAX_RULES, newRuleRow, type RuleRow } from "./remote.ts";
import { cx } from "./shared.tsx";

export const PROXY_OFF_HELP = `Browsers read the remote server directly. ${APP_NAME} only decides which maps list it.`;
export const PROXY_ON_HELP = `${APP_NAME} fetches the tiles, can add a secret, and applies its permissions.`;
export const PMTILES_NOTE =
  "Without the proxy, clients must read PMTiles themselves. Clients that cannot should use the proxy.";

/** The proxy switch with its one-sentence explanation each way. */
export function ProxyToggle({
  checked,
  disabled,
  onChange,
  error,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  error?: string | undefined;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <Switch
        id={id}
        checked={checked}
        disabled={disabled ?? false}
        aria-describedby={`${id}-help`}
        onCheckedChange={onChange}
        label={`Proxy through ${APP_NAME}`}
        className="gap-3"
      />
      <p id={`${id}-help`} className="text-xs text-neutral-600">
        {checked ? PROXY_ON_HELP : PROXY_OFF_HELP}
      </p>
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

/** Editable name/value rows. Query rules can remove a parameter instead of setting it. */
export function RulesEditor({
  kind,
  rows,
  onChange,
  error,
  disabled,
}: {
  kind: "header" | "query";
  rows: RuleRow[];
  onChange: (rows: RuleRow[]) => void;
  error?: string | null | undefined;
  disabled?: boolean;
}) {
  const label = kind === "header" ? "Header rules" : "Query rules";
  const noun = kind === "header" ? "header" : "parameter";
  const set = (key: number, change: Partial<RuleRow>) =>
    onChange(rows.map((row) => (row.key === key ? { ...row, ...change } : row)));
  return (
    <Fieldset className="space-y-2" disabled={disabled ?? false} legend={label}>
      <p className="text-xs text-neutral-500">
        {kind === "header"
          ? `Headers ${APP_NAME} sends upstream, e.g. Authorization: Bearer {secret}.`
          : `Parameters ${APP_NAME} sets or removes in the upstream URL, e.g. key={secret}.`}
      </p>
      {rows.length > 0 && (
        <ul aria-label={label} className="space-y-2">
          {rows.map((row, index) => (
            <li key={row.key} className="flex flex-wrap items-center gap-2">
              <Input
                aria-label={`${label}: name ${index + 1}`}
                placeholder={kind === "header" ? "Header" : "Parameter"}
                value={row.name}
                disabled={disabled}
                spellCheck={false}
                onChange={(event) => set(row.key, { name: event.target.value })}
                className="w-40! min-w-0 font-mono"
              />
              <Input
                aria-label={`${label}: value ${index + 1}`}
                placeholder={row.remove ? "(removed)" : "Value"}
                value={row.remove ? "" : row.value}
                disabled={disabled || row.remove}
                spellCheck={false}
                onChange={(event) => set(row.key, { value: event.target.value })}
                className="w-auto! min-w-0 flex-1 font-mono"
              />
              {kind === "query" && (
                <Checkbox
                  label="Remove"
                  checked={row.remove}
                  disabled={disabled ?? false}
                  onCheckedChange={(next) => set(row.key, { remove: next })}
                  className="items-center gap-1 text-xs text-neutral-700"
                />
              )}
              <IconButton
                label={`Delete ${noun} rule ${index + 1}`}
                disabled={disabled}
                onClick={() => onChange(rows.filter((item) => item.key !== row.key))}
              >
                <LuTrash2 className="size-4" aria-hidden />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <Button onClick={() => onChange([...rows, newRuleRow()])} disabled={rows.length >= MAX_RULES}>
        <LuPlus className="size-4" aria-hidden />
        Add {noun} rule
      </Button>
      {error && <p className="text-xs text-red-600">{error}</p>}
    </Fieldset>
  );
}

/** The write-only secret's help: where `{secret}` goes. */
export function SecretHelp() {
  return (
    <>
      Use <span className="font-mono">{"{secret}"}</span> in a rule value; it is filled in on the
      server. The secret is stored encrypted and never shown again.
    </>
  );
}

/** The outcome of Test connection. */
export function ProbeSummary({ probe }: { probe: RemoteProbe }) {
  const facts = [
    probe.status !== undefined ? `HTTP ${probe.status}` : null,
    probe.contentType ?? null,
    probe.bytes !== undefined ? formatBytes(probe.bytes) : null,
    `${Math.round(probe.ms)} ms`,
  ].filter((fact): fact is string => fact !== null);
  return (
    <div
      role="status"
      className={cx(
        "flex items-start gap-2 rounded-md border p-3 text-sm",
        probe.ok
          ? "border-green-200 bg-green-50 text-green-900"
          : "border-red-200 bg-red-50 text-red-800",
      )}
    >
      {probe.ok ? (
        <LuCircleCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
      ) : (
        <LuCircleX className="mt-0.5 size-4 shrink-0" aria-hidden />
      )}
      <div>
        <p className="font-medium">{probe.ok ? "Connected" : "The test failed"}</p>
        {probe.message && <p>{probe.message}</p>}
        <p className="text-xs opacity-80">{facts.join(" · ")}</p>
      </div>
    </div>
  );
}
