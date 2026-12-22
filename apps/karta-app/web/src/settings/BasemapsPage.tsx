/**
 * Assets › Basemaps (/assets/basemaps, D-070, D-141): the basemaps with the default marked. Admins
 * add and edit them (with a Check of the URL first), make one the default and
 * delete the others. A key in a URL is public, and the form says so.
 */
import { useState } from "react";
import { LuCheck, LuPencil, LuPlus, LuStar, LuTrash2 } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { ApiError, api } from "../api/client.ts";
import type { Basemap, BasemapCheck, BasemapInput } from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Card, SelectField } from "../layers/shared.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  PageHeader,
  Spinner,
  TextField,
  Tooltip,
} from "../ui/index.tsx";

const LIST = "/api/basemaps";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

const TYPE_LABEL: Record<Basemap["type"], string> = {
  vector_style: "Vector style",
  raster_tiles: "Raster tiles",
};

/** A long URL shortened for the table: the host and the start of the path. */
export function shortUrl(url: string, max = 48): string {
  let text = url;
  try {
    const parsed = new URL(url);
    text = `${parsed.host}${decodeURI(parsed.pathname)}${parsed.search ? "?…" : ""}`;
  } catch {
    // Not a URL: show it as it is.
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A URL with a query string may carry a provider key (D-070). */
export const hasQuery = (url: string) => /\?./.test(url);

const usedByText = (count: number) =>
  count === 0 ? "No maps" : count === 1 ? "1 map" : `${count} maps`;

export function BasemapsPage() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  const { mutate: globalMutate } = useSWRConfig();
  const { data, error, isLoading, mutate } = useSWR<{ basemaps: Basemap[] }, ApiError>(LIST);
  const [editing, setEditing] = useState<Basemap | "new" | null>(null);
  const [toDelete, setToDelete] = useState<Basemap | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (!isAdmin) {
    return (
      <div>
        <PageHeader title="Basemaps" />
        <Alert tone="info">Only administrators manage basemaps.</Alert>
      </div>
    );
  }

  /** The maps list shows basemap names, so it is refreshed with every change. */
  const refresh = async () => {
    await mutate();
    void globalMutate("/api/maps");
  };

  async function makeDefault(basemap: Basemap) {
    setBusy(basemap.id);
    setActionError(null);
    setNotice(null);
    try {
      await api<{ basemap: Basemap }>(`${LIST}/${basemap.id}/default`, { method: "POST" });
      await refresh();
      setNotice(`${basemap.name} is now the default basemap.`);
    } catch (caught) {
      setActionError(toMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!toDelete) return;
    setBusy(toDelete.id);
    setActionError(null);
    try {
      await api<void>(`${LIST}/${toDelete.id}`, { method: "DELETE" });
      await refresh();
      setNotice(`${toDelete.name} was deleted.`);
      setToDelete(null);
    } catch (caught) {
      setActionError(toMessage(caught));
      setToDelete(null);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <PageHeader
        title="Basemaps"
        description="The backgrounds maps and layer previews draw over. Maps without a basemap of their own use the default."
        actions={
          <Button variant="primary" onClick={() => setEditing("new")}>
            <LuPlus className="size-4" aria-hidden />
            Add basemap
          </Button>
        }
      />
      {notice && (
        <div className="mb-4">
          <Alert tone="success">{notice}</Alert>
        </div>
      )}
      {actionError && (
        <div className="mb-4">
          <Alert>{actionError}</Alert>
        </div>
      )}
      {isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading basemaps" />
        </div>
      ) : error || !data ? (
        <Alert title="The basemaps could not be loaded">
          {error?.message ?? "No data received."}
        </Alert>
      ) : data.basemaps.length === 0 ? (
        <EmptyState title="No basemaps">Add one so maps have a background.</EmptyState>
      ) : (
        <Card>
          <p id="basemap-default-reason" className="sr-only">
            The default basemap cannot be deleted. Make another one the default first.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Basemaps</caption>
              <thead className="text-xs text-neutral-500 uppercase">
                <tr>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Name
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Type
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    URL
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Used by
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {data.basemaps.map((basemap) => (
                  <tr key={basemap.id} aria-label={basemap.name} className="align-middle">
                    <td className="py-2 pr-3">
                      <span className="flex flex-wrap items-center gap-2 font-medium text-neutral-900">
                        {basemap.name}
                        {basemap.isDefault && <Badge tone="blue">Default</Badge>}
                      </span>
                    </td>
                    <td className="py-2 pr-3 text-neutral-700">{TYPE_LABEL[basemap.type]}</td>
                    <td
                      className="py-2 pr-3 font-mono text-xs text-neutral-700"
                      title={basemap.url}
                    >
                      {shortUrl(basemap.url)}
                    </td>
                    <td className="py-2 pr-3 text-neutral-700">
                      {usedByText(basemap.usedBy ?? 0)}
                    </td>
                    <td className="py-2">
                      <span className="flex justify-end gap-1">
                        {!basemap.isDefault && (
                          <Tooltip label="Make default">
                            <Button
                              variant="ghost"
                              busy={busy === basemap.id}
                              onClick={() => makeDefault(basemap)}
                              aria-label={`Make ${basemap.name} the default`}
                            >
                              {busy !== basemap.id && <LuStar className="size-4" aria-hidden />}
                            </Button>
                          </Tooltip>
                        )}
                        <Tooltip label="Edit">
                          <Button
                            variant="ghost"
                            aria-label={`Edit ${basemap.name}`}
                            onClick={() => setEditing(basemap)}
                          >
                            <LuPencil className="size-4" aria-hidden />
                          </Button>
                        </Tooltip>
                        <Tooltip
                          label={
                            basemap.isDefault
                              ? "The default basemap cannot be deleted. Make another one the default first."
                              : "Delete"
                          }
                        >
                          <Button
                            variant="ghost"
                            aria-label={`Delete ${basemap.name}`}
                            aria-describedby={
                              basemap.isDefault ? "basemap-default-reason" : undefined
                            }
                            disabled={basemap.isDefault}
                            focusableWhenDisabled
                            className="data-disabled:cursor-not-allowed data-disabled:text-neutral-400"
                            onClick={() => {
                              setActionError(null);
                              setToDelete(basemap);
                            }}
                          >
                            <LuTrash2 className="size-4" aria-hidden />
                          </Button>
                        </Tooltip>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-neutral-500">
            The default basemap cannot be deleted. Make another one the default first.
          </p>
        </Card>
      )}
      {editing && (
        <BasemapDialog
          basemap={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onDone={async (saved) => {
            const created = editing === "new";
            setEditing(null);
            await refresh();
            setNotice(created ? `${saved.name} was added.` : `${saved.name} was saved.`);
          }}
        />
      )}
      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && busy === null && setToDelete(null)}
        title={`Delete “${toDelete?.name ?? ""}”?`}
        confirmLabel="Delete basemap"
        tone="danger"
        busy={busy !== null && busy === toDelete?.id}
        onConfirm={remove}
      >
        {(toDelete?.usedBy ?? 0) > 0 ? (
          <p>
            {usedByText(toDelete?.usedBy ?? 0)} chose this basemap.{" "}
            {toDelete?.usedBy === 1 ? "It switches" : "They switch"} to the default basemap.
          </p>
        ) : (
          <p>No map chose this basemap. Layer previews that picked it switch to the default.</p>
        )}
      </ConfirmDialog>
    </div>
  );
}

type CheckState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "ok"; name?: string | undefined }
  | { kind: "failed"; message: string };

function BasemapDialog({
  basemap,
  onClose,
  onDone,
}: {
  basemap: Basemap | null;
  onClose: () => void;
  onDone: (basemap: Basemap) => Promise<void>;
}) {
  const [name, setName] = useState(basemap?.name ?? "");
  const [type, setType] = useState<Basemap["type"]>(basemap?.type ?? "vector_style");
  const [url, setUrl] = useState(basemap?.url ?? "");
  const [attribution, setAttribution] = useState(basemap?.attribution ?? "");
  const [check, setCheck] = useState<CheckState>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ name?: string; url?: string; form?: string }>({});

  const trimmedUrl = url.trim();
  const urlProblem =
    trimmedUrl === ""
      ? undefined
      : !/^https?:\/\//i.test(trimmedUrl)
        ? "Use an http or https URL."
        : trimmedUrl.length > 2000
          ? "At most 2,000 characters."
          : type === "raster_tiles" &&
              !(
                trimmedUrl.includes("{z}") &&
                trimmedUrl.includes("{x}") &&
                (trimmedUrl.includes("{y}") || trimmedUrl.includes("{-y}"))
              )
            ? "A tile URL needs {z}, {x} and {y} (or {-y})."
            : undefined;

  async function runCheck() {
    setCheck({ kind: "checking" });
    try {
      const result = await api<BasemapCheck>(`${LIST}/check`, {
        method: "POST",
        body: { type, url: trimmedUrl },
      });
      setCheck({ kind: "ok", name: result.name });
      if (name.trim() === "" && result.name) setName(result.name);
      if (attribution.trim() === "" && result.attribution) setAttribution(result.attribution);
    } catch (caught) {
      setCheck({ kind: "failed", message: toMessage(caught) });
    }
  }

  async function submit() {
    const trimmedName = name.trim();
    const nextErrors: typeof errors = {};
    if (trimmedName === "") nextErrors.name = "Give the basemap a name.";
    else if (trimmedName.length > 100) nextErrors.name = "At most 100 characters.";
    if (trimmedUrl === "") nextErrors.url = "Enter the URL.";
    else if (urlProblem) nextErrors.url = urlProblem;
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const input: BasemapInput = {
      name: trimmedName,
      type,
      url: trimmedUrl,
      attribution: attribution.trim() === "" ? null : attribution.trim(),
    };
    setBusy(true);
    try {
      let body: Partial<BasemapInput> = input;
      if (basemap) {
        // Only what changed.
        body = Object.fromEntries(
          Object.entries(input).filter(([key, value]) => basemap[key as keyof Basemap] !== value),
        );
        if (Object.keys(body).length === 0) {
          await onDone(basemap);
          return;
        }
      }
      const result = basemap
        ? await api<{ basemap: Basemap }>(`${LIST}/${basemap.id}`, { method: "PATCH", body })
        : await api<{ basemap: Basemap }>(LIST, { method: "POST", body });
      await onDone(result.basemap);
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "basemap_name_taken")
        setErrors({ name: caught.message || "Another basemap has this name." });
      else if (
        caught instanceof ApiError &&
        (caught.code === "basemap_unreachable" || caught.code === "invalid_basemap")
      )
        setErrors({ url: caught.message });
      else setErrors({ form: toMessage(caught) });
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={basemap ? `Edit ${basemap.name}` : "Add basemap"}
      description="Saving checks the URL first, as the Check button does."
      submitLabel={basemap ? "Save" : "Add basemap"}
      busy={busy}
      onSubmit={submit}
    >
      <TextField
        label="Name"
        value={name}
        maxLength={100}
        error={errors.name}
        onChange={(event) => setName(event.target.value)}
      />
      <SelectField
        label="Type"
        value={type}
        options={[
          { value: "vector_style", label: "Vector style (a MapLibre style.json URL)" },
          { value: "raster_tiles", label: "Raster tiles (a {z}/{x}/{y} tile URL)" },
        ]}
        onChange={(event) => {
          setType(event.target.value as Basemap["type"]);
          setCheck({ kind: "idle" });
        }}
      />
      <div className="space-y-2">
        <TextField
          label="URL"
          value={url}
          spellCheck={false}
          inputMode="url"
          error={errors.url ?? urlProblem}
          placeholder={
            type === "vector_style"
              ? "https://example.org/styles/streets/style.json"
              : "https://tiles.example.org/{z}/{x}/{y}.png"
          }
          onChange={(event) => {
            setUrl(event.target.value);
            setCheck({ kind: "idle" });
          }}
        />
        {hasQuery(trimmedUrl) && (
          <Alert tone="info" title="A key in this URL is public">
            If the query string holds a provider key, it reaches the browser of everyone who views a
            map with this basemap, as it must for the browser to fetch tiles. Limit the key at the
            provider, for example to your site's address (referrer).
          </Alert>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            busy={check.kind === "checking"}
            disabled={trimmedUrl === "" || urlProblem !== undefined}
            onClick={runCheck}
          >
            Check
          </Button>
          {check.kind === "ok" && (
            <span role="status" className="flex items-center gap-1 text-xs text-green-700">
              <LuCheck className="size-4" aria-hidden />
              {check.name ? `Reachable: “${check.name}”.` : "Reachable."}
            </span>
          )}
          {check.kind === "failed" && (
            <span role="alert" className="text-xs text-red-600">
              {check.message}
            </span>
          )}
        </div>
      </div>
      <TextField
        label="Attribution"
        value={attribution}
        description="Shown on maps, e.g. © OpenStreetMap contributors. A vector style usually brings its own."
        onChange={(event) => setAttribution(event.target.value)}
      />
      {errors.form && <Alert>{errors.form}</Alert>}
    </FormDialog>
  );
}
