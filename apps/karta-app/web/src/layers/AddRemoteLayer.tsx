/**
 * Add layer › Remote (D-091): protocol, address and Test connection, the
 * proxy with its rules and write-only secret (D-092, D-093), then the title.
 * Creating answers `warnings` when the proxy is off and the server's test
 * failed: the layer is saved anyway, since browsers may still reach it.
 */
import { type FormEvent, type ReactNode, useState } from "react";
import { LuPlugZap } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type {
  CreateRemoteLayerInput,
  Layer,
  RemoteLayerResponse,
  RemoteOptions,
  RemoteProbeInput,
  RemoteProbeResult,
  RemoteProtocol,
} from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { Alert, Button, TextArea, TextField } from "../ui/index.tsx";
import {
  PMTILES_NOTE,
  ProbeSummary,
  ProxyToggle,
  RulesEditor,
  SecretHelp,
} from "./RemoteParts.tsx";
import {
  ADDRESS_HELP,
  errorField,
  PROTOCOLS,
  type RemoteField,
  type RuleRow,
  ruleProblem,
  rulesFromRows,
  splitList,
  titleFromUrl,
  toMessage,
  wmsStyles,
} from "./remote.ts";
import { Card, cx, SelectField } from "./shared.tsx";

const DEFAULT_WMS_FORMATS = ["image/png", "image/jpeg"];

type FieldErrors = Partial<Record<RemoteField | "wmsLayers" | "sourceLayers", string>>;

/** The kind the protocol implies before a test says otherwise. */
function expectedKind(protocol: RemoteProtocol): "raster" | "vector" | null {
  if (protocol === "xyz" || protocol === "wms") return "raster";
  if (protocol === "vector_xyz") return "vector";
  return null;
}

export function AddRemoteLayer() {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const [protocol, setProtocol] = useState<RemoteProtocol>("xyz");
  const [url, setUrl] = useState("");
  const [probing, setProbing] = useState(false);
  const [result, setResult] = useState<RemoteProbeResult | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  // WMS
  const [wmsLayers, setWmsLayers] = useState<string[]>([]);
  const [wmsStyleOf, setWmsStyleOf] = useState<Record<string, string>>({});
  const [wmsFormat, setWmsFormat] = useState("");
  // Vector template
  const [sourceLayersText, setSourceLayersText] = useState("");
  // Proxy
  const [proxy, setProxy] = useState(false);
  const [headerRows, setHeaderRows] = useState<RuleRow[]>([]);
  const [queryRows, setQueryRows] = useState<RuleRow[]>([]);
  const [secret, setSecret] = useState("");
  // Title and display
  const [title, setTitle] = useState<string | null>(null);
  const [tileSize, setTileSize] = useState<string | null>(null);
  const [attribution, setAttribution] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [created, setCreated] = useState<RemoteLayerResponse | null>(null);

  const derived = result?.derived ?? null;
  const kind = derived?.kind ?? expectedKind(protocol);
  const wmsChoices = derived?.layers ?? [];
  const formats = derived?.formats?.length ? derived.formats : DEFAULT_WMS_FORMATS;
  const format = wmsFormat || derived?.options.wmsFormat || formats[0] || "image/png";

  const suggestedTitle =
    (protocol === "wms" &&
      wmsLayers[0] &&
      (wmsChoices.find((layer) => layer.name === wmsLayers[0])?.title || wmsLayers[0])) ||
    titleFromUrl(url);
  const titleValue = title ?? suggestedTitle;
  const tileSizeValue =
    tileSize ?? String(derived?.options.tileSize ?? (kind === "vector" ? 512 : 256));
  const attributionValue = attribution ?? derived?.options.attribution ?? "";

  const clearResult = () => {
    setResult(null);
    setProbeError(null);
    setWmsLayers([]);
    setWmsStyleOf({});
    setWmsFormat("");
  };

  function chooseProtocol(next: RemoteProtocol) {
    if (next === protocol) return;
    setProtocol(next);
    clearResult();
    setErrors({});
  }

  function proxyInput(): Pick<RemoteProbeInput, "proxy" | "headerRules" | "queryRules" | "secret"> {
    if (!proxy) return { proxy: false };
    return {
      proxy: true,
      headerRules: rulesFromRows(headerRows),
      queryRules: rulesFromRows(queryRows),
      ...(secret ? { secret } : {}),
    };
  }

  async function test() {
    if (!url.trim()) {
      setErrors({ url: "Enter an address." });
      return;
    }
    setProbing(true);
    setProbeError(null);
    setErrors(({ url: _cleared, ...rest }) => rest);
    try {
      const body: RemoteProbeInput = { protocol, url: url.trim(), ...proxyInput() };
      const answer = await api<RemoteProbeResult>("/api/remote/probe", { method: "POST", body });
      setResult(answer);
      // A WMS with one layer: pick it.
      const layers = answer.derived?.layers ?? [];
      if (protocol === "wms" && layers.length === 1 && layers[0]) setWmsLayers([layers[0].name]);
    } catch (error) {
      setResult(null);
      setProbeError(toMessage(error));
    } finally {
      setProbing(false);
    }
  }

  function options(): RemoteOptions {
    const next: RemoteOptions = { ...(derived?.options ?? {}) };
    const size = Number(tileSizeValue);
    if (size === 256 || size === 512) next.tileSize = size;
    if (attributionValue.trim()) next.attribution = attributionValue.trim();
    else delete next.attribution;
    if (protocol === "wms") {
      next.wmsLayers = wmsLayers;
      next.wmsStyles = wmsLayers.map((name) => wmsStyleOf[name] ?? "");
      next.wmsFormat = format;
    }
    if (protocol === "vector_xyz") next.sourceLayers = splitList(sourceLayersText);
    return next;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const found: FieldErrors = {};
    if (!url.trim()) found.url = "Enter an address.";
    if (!titleValue.trim()) found.title = "Enter a title.";
    if (protocol === "wms" && wmsLayers.length === 0)
      found.wmsLayers = "Test the connection, then choose at least one layer.";
    if (protocol === "vector_xyz" && splitList(sourceLayersText).length === 0)
      found.sourceLayers = "Name at least one source layer.";
    if (proxy) {
      const header = ruleProblem(headerRows, "header");
      const query = ruleProblem(queryRows, "query");
      if (header) found.headerRules = header;
      if (query) found.queryRules = query;
    }
    setErrors(found);
    setFormError(null);
    if (Object.keys(found).length > 0) return;

    const body: CreateRemoteLayerInput = {
      title: titleValue.trim(),
      protocol,
      url: url.trim(),
      options: options(),
      proxy,
      headerRules: proxy ? rulesFromRows(headerRows) : [],
      queryRules: proxy ? rulesFromRows(queryRows) : [],
      ...(proxy && secret ? { secret } : {}),
    };
    setBusy(true);
    try {
      const answer = await api<RemoteLayerResponse>("/api/layers/remote", {
        method: "POST",
        body,
      });
      const layer = answer.layer;
      await mutate(`/api/layers/${layer.id}`, { layer }, { revalidate: false });
      await mutate(
        "/api/layers",
        (current: { layers: Layer[] } | undefined) => ({
          layers: [layer, ...(current?.layers ?? []).filter((item) => item.id !== layer.id)],
        }),
        { revalidate: false },
      );
      setSecret("");
      if (answer.warnings && answer.warnings.length > 0) setCreated(answer);
      else navigate(`/layers/${layer.id}`);
    } catch (error) {
      const field = error instanceof ApiError ? errorField(error) : null;
      if (field) setErrors({ [field]: toMessage(error) });
      else setFormError(toMessage(error));
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <Card title="Layer added">
        <Alert tone="warning" title={`${APP_NAME} could not reach the remote server`}>
          <ul className="list-disc pl-5">
            {created.warnings?.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
          <p className="mt-1">
            The layer is saved: browsers may still reach the server. Check it on the map.
          </p>
        </Alert>
        <div className="mt-4">
          <Link href={`/layers/${created.layer.id}`} className="text-sm text-link hover:underline">
            Open {created.layer.title}
          </Link>
        </div>
      </Card>
    );
  }

  const address = ADDRESS_HELP[protocol];

  return (
    <form className="space-y-6" onSubmit={submit} noValidate>
      <Step number={1} title="Protocol">
        <div role="radiogroup" aria-label="Protocol" className="grid gap-2 sm:grid-cols-2">
          {PROTOCOLS.map((item) => (
            <label
              key={item.value}
              className={cx(
                "flex cursor-pointer items-start gap-3 rounded-md border p-3",
                protocol === item.value
                  ? "border-primary-600 bg-primary-50/50"
                  : "border-neutral-200",
              )}
            >
              <input
                type="radio"
                name="remote-protocol"
                value={item.value}
                checked={protocol === item.value}
                onChange={() => chooseProtocol(item.value)}
                className="mt-0.5 accent-primary-600"
              />
              <span>
                <span className="block text-sm font-medium text-neutral-900">{item.label}</span>
                <span className="block text-xs text-neutral-600">{item.help}</span>
              </span>
            </label>
          ))}
        </div>
      </Step>

      <Step number={2} title="Address">
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-2">
            <TextField
              label={address.label}
              placeholder={address.placeholder}
              value={url}
              spellCheck={false}
              className="min-w-64 flex-1"
              error={errors.url}
              onChange={(event) => {
                setUrl(event.target.value);
                clearResult();
              }}
            />
            <Button onClick={() => void test()} busy={probing} className="mb-px">
              {!probing && <LuPlugZap className="size-4" aria-hidden />}
              Test connection
            </Button>
          </div>
          {probeError && <Alert>{probeError}</Alert>}
          {result && <ProbeSummary probe={result.probe} />}
          {protocol === "wms" && (
            <WmsChoice
              result={result}
              selected={wmsLayers}
              styleOf={wmsStyleOf}
              format={format}
              formats={formats}
              error={errors.wmsLayers}
              onSelect={setWmsLayers}
              onStyle={(name, style) => setWmsStyleOf((current) => ({ ...current, [name]: style }))}
              onFormat={setWmsFormat}
            />
          )}
          {protocol === "vector_xyz" && (
            <TextArea
              label="Source layers"
              description="The layer names inside the tiles, one per line or separated by commas."
              rows={2}
              value={sourceLayersText}
              error={errors.sourceLayers}
              onChange={(event) => setSourceLayersText(event.target.value)}
            />
          )}
          {(protocol === "tilejson" || protocol === "pmtiles") && derived && (
            <Found
              kind={derived.kind}
              minZoom={derived.options.minZoom}
              maxZoom={derived.options.maxZoom}
              sourceLayers={derived.sourceLayers ?? derived.options.sourceLayers}
            />
          )}
        </div>
      </Step>

      <Step number={3} title="Proxy">
        <div className="space-y-4">
          <ProxyToggle checked={proxy} onChange={setProxy} error={errors.proxy} />
          {protocol === "pmtiles" && !proxy && (
            <p className="text-xs text-neutral-600">{PMTILES_NOTE}</p>
          )}
          {proxy && (
            <>
              <RulesEditor
                kind="header"
                rows={headerRows}
                onChange={setHeaderRows}
                error={errors.headerRules}
              />
              <RulesEditor
                kind="query"
                rows={queryRows}
                onChange={setQueryRows}
                error={errors.queryRules}
              />
              <TextField
                label="Secret"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                value={secret}
                error={errors.secret}
                description={<SecretHelp />}
                onChange={(event) => setSecret(event.target.value)}
              />
              <p className="text-xs text-neutral-500">
                Test the connection again after changing these.
              </p>
            </>
          )}
        </div>
      </Step>

      <Step number={4} title="Title">
        <div className="space-y-4">
          <TextField
            label="Title"
            value={titleValue}
            error={errors.title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <SelectField
              label="Tile size"
              options={[
                { value: "256", label: "256 px" },
                { value: "512", label: "512 px" },
              ]}
              value={tileSizeValue}
              onChange={(event) => setTileSize(event.target.value)}
              error={errors.options}
            />
            <TextField
              label="Attribution"
              value={attributionValue}
              onChange={(event) => setAttribution(event.target.value)}
            />
          </div>
          {formError && <Alert title="The layer could not be added">{formError}</Alert>}
          <div className="flex justify-end">
            <Button type="submit" variant="primary" busy={busy}>
              Create layer
            </Button>
          </div>
        </div>
      </Step>
    </form>
  );
}

function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return <Card title={`${number}. ${title}`}>{children}</Card>;
}

function Found({
  kind,
  minZoom,
  maxZoom,
  sourceLayers,
}: {
  kind: "raster" | "vector";
  minZoom: number | undefined;
  maxZoom: number | undefined;
  sourceLayers: string[] | undefined;
}) {
  return (
    <dl aria-label="Found" className="grid grid-cols-3 gap-2 rounded-md bg-neutral-50 p-3 text-sm">
      <dt className="text-neutral-500">Kind</dt>
      <dd className="col-span-2 text-neutral-900">{kind === "vector" ? "Vector" : "Raster"}</dd>
      <dt className="text-neutral-500">Zooms</dt>
      <dd className="col-span-2 text-neutral-900">
        {minZoom ?? "?"} to {maxZoom ?? "?"}
      </dd>
      {kind === "vector" && (
        <>
          <dt className="text-neutral-500">Source layers</dt>
          <dd className="col-span-2 font-mono text-xs text-neutral-900">
            {sourceLayers && sourceLayers.length > 0 ? sourceLayers.join(", ") : "none listed"}
          </dd>
        </>
      )}
    </dl>
  );
}

function WmsChoice({
  result,
  selected,
  styleOf,
  format,
  formats,
  error,
  onSelect,
  onStyle,
  onFormat,
}: {
  result: RemoteProbeResult | null;
  selected: string[];
  styleOf: Record<string, string>;
  format: string;
  formats: string[];
  error: string | undefined;
  onSelect: (names: string[]) => void;
  onStyle: (name: string, style: string) => void;
  onFormat: (format: string) => void;
}) {
  const layers = result?.derived?.layers ?? [];
  if (!result?.derived) {
    return (
      <div>
        <p className="text-sm text-neutral-600">
          Test the connection to list the service's layers.
        </p>
        {error && <p className="text-xs text-red-600">{error}</p>}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <fieldset>
        <legend className="mb-1 text-sm font-medium text-neutral-800">WMS layers</legend>
        {layers.length === 0 ? (
          <p className="text-sm text-neutral-600">The service lists no layers.</p>
        ) : (
          <ul
            aria-label="WMS layers"
            className="max-h-72 divide-y divide-neutral-100 overflow-y-auto rounded-md border border-neutral-200"
          >
            {layers.map((layer) => {
              const checked = selected.includes(layer.name);
              const unusable = layer.supports3857 === false;
              const styles = wmsStyles(layer);
              return (
                <li
                  key={layer.name}
                  className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-sm"
                >
                  <label
                    className={cx(
                      "flex min-w-0 flex-1 items-center gap-2",
                      unusable && "text-neutral-400",
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={unusable}
                      onChange={(event) =>
                        onSelect(
                          event.target.checked
                            ? [...selected, layer.name]
                            : selected.filter((name) => name !== layer.name),
                        )
                      }
                      className="accent-primary-600"
                    />
                    <span className="truncate">{layer.title || layer.name}</span>
                    <span className="font-mono text-xs text-neutral-500">{layer.name}</span>
                    {unusable && <span className="text-xs">(no EPSG:3857)</span>}
                  </label>
                  {checked && styles.length > 0 && (
                    <select
                      aria-label={`Style of ${layer.name}`}
                      value={styleOf[layer.name] ?? ""}
                      onChange={(event) => onStyle(layer.name, event.target.value)}
                      className="rounded-md border border-neutral-300 bg-surface px-2 py-1 text-xs"
                    >
                      <option value="">Default style</option>
                      {styles.map((style) => (
                        <option key={style.name} value={style.name}>
                          {style.title}
                        </option>
                      ))}
                    </select>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
      </fieldset>
      <SelectField
        label="Format"
        options={formats.map((item) => ({ value: item, label: item }))}
        value={format}
        onChange={(event) => onFormat(event.target.value)}
      />
    </div>
  );
}
