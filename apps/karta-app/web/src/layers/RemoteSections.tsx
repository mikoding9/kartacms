/**
 * A remote layer's Source and Proxy sections on its Overview (D-091 to D-093).
 * The secret is write-only: the panel never has it, only whether it is set
 * and when it last changed. Replace and Remove send `secret` in a PATCH.
 */
import { type ReactNode, useState } from "react";
import { LuPencil, LuPlugZap } from "react-icons/lu";
import { ApiError, api } from "../api/client.ts";
import type {
  Layer,
  RemoteLayerPatch,
  RemoteLayerResponse,
  RemoteOptions,
  RemoteProbeResult,
  RemoteSource,
} from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { Alert, Button, ConfirmDialog, FormDialog, Saving, TextField } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import {
  PMTILES_NOTE,
  ProbeSummary,
  ProxyToggle,
  RulesEditor,
  SecretHelp,
} from "./RemoteParts.tsx";
import {
  errorField,
  newRuleRow,
  protocolLabel,
  type RuleRow,
  ruleProblem,
  rulesFromRows,
  serverOf,
  splitList,
  toMessage,
} from "./remote.ts";
import { SecretGoesTo, useSecretOrigin } from "./SecretOrigin.tsx";
import { Card, formatDate, NumberTextField, SelectField, useStoreLayer } from "./shared.tsx";

/** PATCH /api/layers/:id/remote and store the answer. `dialog` asks where the secret may go. */
function usePatchRemote(layer: Layer) {
  const storeLayer = useStoreLayer();
  const { confirmed, dialog } = useSecretOrigin();
  async function patch(changes: RemoteLayerPatch): Promise<RemoteLayerResponse> {
    const options = changes.options ?? layer.remote?.options;
    const answer = await confirmed((secretOrigin) =>
      api<RemoteLayerResponse>(`/api/layers/${layer.id}/remote`, {
        method: "PATCH",
        body: secretOrigin ? { ...changes, options: { ...options, secretOrigin } } : changes,
      }),
    );
    await storeLayer(answer.layer);
    return answer;
  }
  return { patch, dialog };
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 min-w-0 break-words text-neutral-900">{children}</dd>
    </div>
  );
}

function Warnings({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return null;
  return (
    <Alert tone="warning" title={`${APP_NAME} could not reach the remote server`}>
      <ul className="list-disc pl-5">
        {warnings.map((warning) => (
          <li key={warning}>{warning}</li>
        ))}
      </ul>
      <p className="mt-1">The change is saved: browsers may still reach the server.</p>
    </Alert>
  );
}

export function RemoteSourceSection({
  layer,
  canAdminister,
}: {
  layer: Layer;
  canAdminister: boolean;
}) {
  const remote = layer.remote;
  const options = remote?.options ?? {};
  const [editing, setEditing] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const minZoom = options.minZoom ?? layer.minZoom;
  const maxZoom = options.maxZoom ?? layer.maxZoom;
  const attribution = options.attribution ?? layer.attribution;
  return (
    <Card
      title="Source"
      actions={
        canAdminister && remote?.url !== undefined ? (
          <Button onClick={() => setEditing(true)}>
            <LuPencil className="size-4" aria-hidden />
            Edit
          </Button>
        ) : undefined
      }
    >
      <dl className="divide-y divide-neutral-100 text-sm">
        <Row label="Protocol">{protocolLabel(remote?.protocol)}</Row>
        <Row label="Kind">{layer.kind === "vector" ? "Vector" : "Raster"}</Row>
        {remote?.url !== undefined && (
          <Row label="Address">
            <span className="font-mono text-xs">{remote.url}</span>
          </Row>
        )}
        {canAdminister && remote?.urlTemplate && (
          <Row label="Template">
            <span className="font-mono text-xs">{remote.urlTemplate}</span>
          </Row>
        )}
        {options.wmsLayers && options.wmsLayers.length > 0 && (
          <Row label="WMS layers">
            <span className="font-mono text-xs">{options.wmsLayers.join(", ")}</span>
          </Row>
        )}
        {options.sourceLayers && options.sourceLayers.length > 0 && (
          <Row label="Source layers">
            <span className="font-mono text-xs">{options.sourceLayers.join(", ")}</span>
          </Row>
        )}
        <Row label="Zooms">
          {minZoom} to {maxZoom}
        </Row>
        {options.tileSize && <Row label="Tile size">{options.tileSize} px</Row>}
        <Row label="Attribution">{attribution || "—"}</Row>
      </dl>
      {warnings.length > 0 && (
        <div className="mt-3">
          <Warnings warnings={warnings} />
        </div>
      )}
      {editing && remote && (
        <EditSourceDialog
          layer={layer}
          remote={remote}
          onClose={() => setEditing(false)}
          onSaved={(next) => {
            setWarnings(next);
            setEditing(false);
          }}
        />
      )}
    </Card>
  );
}

function EditSourceDialog({
  layer,
  remote,
  onClose,
  onSaved,
}: {
  layer: Layer;
  remote: RemoteSource;
  onClose: () => void;
  onSaved: (warnings: string[]) => void;
}) {
  const { patch, dialog } = usePatchRemote(layer);
  const options = remote.options ?? {};
  const [url, setUrl] = useState(remote.url ?? "");
  const [secret, setSecret] = useState("");
  /** The server wants it, for a reason that the address doesn't show. */
  const [secretWanted, setSecretWanted] = useState(false);
  const moved = url.trim() !== remote.url && serverOf(url.trim()) !== serverOf(remote.url);
  const askSecret = remote.hasSecret === true && (moved || secretWanted);
  const [tileSize, setTileSize] = useState(
    String(options.tileSize ?? (layer.kind === "vector" ? 512 : 256)),
  );
  const [minZoom, setMinZoom] = useState(String(options.minZoom ?? layer.minZoom));
  const [maxZoom, setMaxZoom] = useState(String(options.maxZoom ?? layer.maxZoom));
  const [attribution, setAttribution] = useState(options.attribution ?? "");
  const [sourceLayers, setSourceLayers] = useState((options.sourceLayers ?? []).join(", "));
  const [wmsLayers, setWmsLayers] = useState((options.wmsLayers ?? []).join(", "));
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [formError, setFormError] = useState<string | null>(null);

  async function submit() {
    const found: Record<string, string> = {};
    const min = Number(minZoom);
    const max = Number(maxZoom);
    if (!url.trim()) found.url = "Enter an address.";
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 24 || min > max)
      found.zoom = "The zooms must satisfy 0 ≤ minimum ≤ maximum ≤ 24.";
    if (remote.protocol === "vector_xyz" && splitList(sourceLayers).length === 0)
      found.sourceLayers = "Name at least one source layer.";
    if (remote.protocol === "wms" && splitList(wmsLayers).length === 0)
      found.wmsLayers = "Name at least one layer.";
    setErrors(found);
    setFormError(null);
    if (Object.keys(found).length > 0) return;

    const next: RemoteOptions = { ...options, minZoom: min, maxZoom: max };
    const size = Number(tileSize);
    if (size === 256 || size === 512) next.tileSize = size;
    if (attribution.trim()) next.attribution = attribution.trim();
    else delete next.attribution;
    if (remote.protocol === "vector_xyz") next.sourceLayers = splitList(sourceLayers);
    if (remote.protocol === "wms") {
      const names = splitList(wmsLayers);
      const before = options.wmsLayers ?? [];
      next.wmsLayers = names;
      next.wmsStyles = names.map((name) => options.wmsStyles?.[before.indexOf(name)] ?? "");
    }
    const body: RemoteLayerPatch = { options: next };
    if (url.trim() !== remote.url) body.url = url.trim();
    if (askSecret && secret) body.secret = secret;
    setBusy(true);
    try {
      const answer = await patch(body);
      if (answer.removed?.includes("secret")) toast.success("Saved. The secret was removed.");
      onSaved(answer.warnings ?? []);
    } catch (error) {
      const field = error instanceof ApiError ? errorField(error) : null;
      if (field === "url") setErrors({ url: toMessage(error) });
      else if (error instanceof ApiError && error.code === "secret_needed") {
        setSecretWanted(true);
        setErrors({ secret: toMessage(error) });
      } else setFormError(toMessage(error));
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title="Edit source"
      description={`${APP_NAME} tests the address again when you save.`}
      submitLabel="Save"
      busy={busy}
      onSubmit={() => void submit()}
    >
      <TextField
        label="Address"
        value={url}
        spellCheck={false}
        error={errors.url}
        onChange={(event) => setUrl(event.target.value)}
      />
      {askSecret && (
        <TextField
          label="Secret"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          description="The stored secret was for the old server and is not sent to this one. Enter the secret for this address, or leave it empty if it needs none."
          value={secret}
          error={errors.secret}
          onChange={(event) => setSecret(event.target.value)}
        />
      )}
      {remote.protocol === "wms" && (
        <TextField
          label="WMS layers"
          description="Layer names, separated by commas."
          value={wmsLayers}
          error={errors.wmsLayers}
          onChange={(event) => setWmsLayers(event.target.value)}
        />
      )}
      {remote.protocol === "vector_xyz" && (
        <TextField
          label="Source layers"
          description="Layer names inside the tiles, separated by commas."
          value={sourceLayers}
          error={errors.sourceLayers}
          onChange={(event) => setSourceLayers(event.target.value)}
        />
      )}
      <div className="grid grid-cols-3 gap-3">
        <SelectField
          label="Tile size"
          options={[
            { value: "256", label: "256 px" },
            { value: "512", label: "512 px" },
          ]}
          value={tileSize}
          onChange={(event) => setTileSize(event.target.value)}
        />
        <NumberTextField
          label="Minimum zoom"
          min={0}
          max={24}
          value={minZoom}
          onChange={setMinZoom}
        />
        <NumberTextField
          label="Maximum zoom"
          min={0}
          max={24}
          value={maxZoom}
          onChange={setMaxZoom}
        />
      </div>
      {errors.zoom && <p className="text-xs text-red-600">{errors.zoom}</p>}
      <TextField
        label="Attribution"
        value={attribution}
        onChange={(event) => setAttribution(event.target.value)}
      />
      {formError && <Alert>{formError}</Alert>}
      {dialog}
    </FormDialog>
  );
}

const REMOVED_LABEL = {
  headerRules: "header rules",
  queryRules: "query rules",
  secret: "the secret",
} as const;

const ruleKey = (remote: RemoteSource) =>
  JSON.stringify([remote.headerRules ?? [], remote.queryRules ?? []]);

/** The proxy switch, its rules, the secret and Test connection (admins). */
export function ProxySection({ layer }: { layer: Layer }) {
  const remote = layer.remote;
  const { patch, dialog } = usePatchRemote(layer);
  const [busy, setBusy] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [confirmOff, setConfirmOff] = useState(false);
  if (!remote) return null;
  const on = remote.proxy;

  async function send(body: RemoteLayerPatch, done: string) {
    setBusy(true);
    setWarnings([]);
    try {
      const answer = await patch(body);
      setWarnings(answer.warnings ?? []);
      const removed = (answer.removed ?? []).map((item) => REMOVED_LABEL[item]);
      toast.success(removed.length > 0 ? `${done} Removed: ${removed.join(", ")}.` : done);
      return true;
    } catch (caught) {
      toast.error(toMessage(caught));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Proxy">
      <div className="space-y-4">
        <ProxyToggle
          checked={on}
          disabled={busy}
          onChange={(checked) => {
            if (checked) void send({ proxy: true }, "The proxy is on.");
            else setConfirmOff(true);
          }}
        />
        <Saving show={busy} />
        {!on && remote.protocol === "pmtiles" && (
          <p className="text-xs text-neutral-600">{PMTILES_NOTE}</p>
        )}
        <Warnings warnings={warnings} />
        {on && (
          <>
            <RulesForm
              key={ruleKey(remote)}
              remote={remote}
              onSave={(rules) => send(rules, "Rules saved.")}
            />
            <SecretRow remote={remote} onSend={send} />
          </>
        )}
        <ConnectionTest layer={layer} remote={remote} />
      </div>
      {dialog}
      <ConfirmDialog
        open={confirmOff}
        onOpenChange={(open) => !busy && setConfirmOff(open)}
        title="Turn off the proxy?"
        confirmLabel="Turn off"
        tone="danger"
        busy={busy}
        onConfirm={async () => {
          await send({ proxy: false }, "The proxy is off.");
          setConfirmOff(false);
        }}
      >
        <p>The rules and the secret are removed.</p>
      </ConfirmDialog>
    </Card>
  );
}

function RulesForm({
  remote,
  onSave,
}: {
  remote: RemoteSource;
  onSave: (rules: Pick<RemoteLayerPatch, "headerRules" | "queryRules">) => Promise<boolean>;
}) {
  const [headerRows, setHeaderRows] = useState<RuleRow[]>(() =>
    (remote.headerRules ?? []).map(newRuleRow),
  );
  const [queryRows, setQueryRows] = useState<RuleRow[]>(() =>
    (remote.queryRules ?? []).map(newRuleRow),
  );
  const [saving, setSaving] = useState(false);
  const headerRules = rulesFromRows(headerRows);
  const queryRules = rulesFromRows(queryRows);
  const dirty =
    JSON.stringify([headerRules, queryRules]) !==
    JSON.stringify([remote.headerRules ?? [], remote.queryRules ?? []]);
  const headerProblem = ruleProblem(headerRows, "header");
  const queryProblem = ruleProblem(queryRows, "query");
  return (
    <div className="space-y-4">
      <RulesEditor kind="header" rows={headerRows} onChange={setHeaderRows} error={headerProblem} />
      <RulesEditor kind="query" rows={queryRows} onChange={setQueryRows} error={queryProblem} />
      <div className="flex justify-end">
        <Button
          variant="primary"
          busy={saving}
          disabled={!dirty || headerProblem !== null || queryProblem !== null}
          onClick={async () => {
            setSaving(true);
            await onSave({ headerRules, queryRules });
            setSaving(false);
          }}
        >
          Save rules
        </Button>
      </div>
    </div>
  );
}

function SecretRow({
  remote,
  onSend,
}: {
  remote: RemoteSource;
  onSend: (body: RemoteLayerPatch, done: string) => Promise<boolean>;
}) {
  const [replacing, setReplacing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const set = remote.hasSecret === true;

  const close = () => {
    setReplacing(false);
    setValue("");
  };

  return (
    <div>
      <p className="text-sm font-medium text-neutral-800">Secret</p>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-neutral-700">
          {set
            ? `Set${remote.secretUpdatedAt ? ` (changed ${formatDate(remote.secretUpdatedAt)})` : ""}`
            : "Not set"}
        </p>
        <div className="flex gap-2">
          <Button onClick={() => setReplacing(true)}>{set ? "Replace" : "Set secret"}</Button>
          {set && (
            <Button variant="ghost" onClick={() => setRemoving(true)}>
              Remove
            </Button>
          )}
        </div>
      </div>
      <p className="mt-1 text-xs text-neutral-500">
        <SecretHelp />
      </p>
      <SecretGoesTo remote={remote} />
      <FormDialog
        open={replacing}
        onOpenChange={(open) => !open && !busy && close()}
        title={set ? "Replace the secret" : "Set the secret"}
        description="The secret cannot be read back."
        submitLabel="Save secret"
        busy={busy}
        submitDisabled={value === ""}
        onSubmit={async () => {
          setBusy(true);
          const ok = await onSend({ secret: value }, "Secret saved.");
          setBusy(false);
          if (ok) close();
        }}
      >
        <TextField
          label="New secret"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={value}
          autoFocus
          onChange={(event) => setValue(event.target.value)}
        />
      </FormDialog>
      <ConfirmDialog
        open={removing}
        onOpenChange={(open) => !busy && setRemoving(open)}
        title="Remove the secret?"
        confirmLabel="Remove secret"
        tone="danger"
        busy={busy}
        onConfirm={async () => {
          setBusy(true);
          await onSend({ secret: null }, "Secret removed.");
          setBusy(false);
          setRemoving(false);
        }}
      >
        <p>It is deleted and cannot be recovered.</p>
      </ConfirmDialog>
    </div>
  );
}

function ConnectionTest({ layer, remote }: { layer: Layer; remote: RemoteSource }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RemoteProbeResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (remote.url === undefined) return null;
  async function test() {
    setBusy(true);
    setError(null);
    try {
      const answer = await api<RemoteProbeResult>("/api/remote/probe", {
        method: "POST",
        body: {
          protocol: remote.protocol,
          url: remote.url,
          proxy: remote.proxy,
          ...(remote.options ? { options: remote.options } : {}),
          ...(remote.proxy
            ? {
                headerRules: remote.headerRules ?? [],
                queryRules: remote.queryRules ?? [],
                // The server uses the stored secret; it never comes back.
                layerId: layer.id,
              }
            : {}),
        },
      });
      setResult(answer);
    } catch (caught) {
      setResult(null);
      toast.error(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2 border-t border-neutral-100 pt-4">
      <Button onClick={() => void test()} busy={busy} aria-describedby={`test-${layer.id}`}>
        {!busy && <LuPlugZap className="size-4" aria-hidden />}
        Test connection
      </Button>
      <p id={`test-${layer.id}`} className="text-xs text-neutral-500">
        Tests the saved address{remote.proxy ? ", rules and secret" : ""}.
      </p>
      {error && <Alert>{error}</Alert>}
      {result && <ProbeSummary probe={result.probe} />}
    </div>
  );
}
