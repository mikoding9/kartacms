import { Dialog } from "@base-ui/react/dialog";
import { Toggle } from "@base-ui/react/toggle";
import { type FormEvent, useMemo, useState } from "react";
import { LuCloudDownload, LuDatabase, LuSearch, LuUpload } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link, useLocation, useSearch } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type { Layer, RegisterLayerInput, SourceTable } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import {
  Alert,
  Badge,
  Button,
  Collapsible,
  EmptyState,
  Fieldset,
  Input,
  PageHeader,
  Spinner,
  TextField,
  ToggleGroup,
} from "../ui/index.tsx";
import { UploadPanel } from "../uploads/UploadPanel.tsx";
import { AddRemoteLayer } from "./AddRemoteLayer.tsx";
import { Card, cx, SelectField, titleFromTableName } from "./shared.tsx";

const GRANT_SQL =
  "GRANT USAGE ON SCHEMA myschema TO karta_app;\nGRANT SELECT ON myschema.mytable TO karta_app;";

const KIND_LABEL: Record<SourceTable["kind"], string> = {
  table: "table",
  partitioned_table: "partitioned table",
  view: "view",
  materialized_view: "materialized view",
  foreign_table: "foreign table",
};

/** Tables have a primary key; everything else needs a unique column named by the admin. */
const HAS_OWN_KEY: SourceTable["kind"][] = ["table", "partitioned_table"];

interface Analysis {
  /** Reasons the table cannot be registered as it is. */
  blockers: string[];
  /** Geometry columns with a known SRID. */
  geometryOptions: SourceTable["geometryColumns"];
  needsGeometryChoice: boolean;
  needsKeyChoice: boolean;
}

/** What the source list already tells us, so problems show before submitting. */
export function analyseSource(source: SourceTable): Analysis {
  const blockers: string[] = [];
  const geometryOptions = source.geometryColumns.filter((column) => column.srid > 0);
  if (source.geometryColumns.length === 0) {
    blockers.push("It has no geometry column.");
  } else if (geometryOptions.length === 0) {
    blockers.push(
      `Its geometry has no SRID, so ${APP_NAME} cannot place it on the map. Set one with ST_SetSRID or a typed column such as geometry(Polygon, 4326).`,
    );
  }
  let needsKeyChoice = false;
  if (HAS_OWN_KEY.includes(source.kind)) {
    if (source.primaryKey.length === 0) {
      blockers.push(
        `It has no primary key. ${APP_NAME} needs one to identify features; the database owner can add one.`,
      );
    } else if (source.primaryKey.length > 1) {
      blockers.push(
        `Its primary key is composite (${source.primaryKey.join(", ")}). ${APP_NAME} needs a single-column key.`,
      );
    }
  } else if (source.primaryKey.length !== 1) {
    needsKeyChoice = true;
  }
  return {
    blockers,
    geometryOptions,
    needsGeometryChoice: geometryOptions.length > 1,
    needsKeyChoice,
  };
}

/** Add a layer (docs/architecture/07-admin-panel.md, "Layers"). */
export function AddLayerPage() {
  const canAdminister = can(useCurrentUser(), "administer");
  // ?source=upload opens the upload directly (e.g. from Files › Uploads).
  const wanted = new URLSearchParams(useSearch()).get("source");
  const [source, setSource] = useState<"postgis" | "upload" | "remote">(
    canAdminister && (wanted === "upload" || wanted === "remote") ? wanted : "postgis",
  );

  return (
    <div>
      <PageHeader
        title="Add layer"
        breadcrumbs={[{ label: "Layers", href: "/layers" }, { label: "Add layer" }]}
        description={`Register spatial data so ${APP_NAME} can style it and serve it as tiles and features.`}
      />
      {!canAdminister && (
        <div className="mb-4">
          <Alert tone="info">Only administrators can add layers. You can browse the sources.</Alert>
        </div>
      )}
      <Fieldset
        className="mb-6"
        legend="Source"
        legendClassName="mb-2 text-sm font-medium text-neutral-800"
      >
        <ToggleGroup
          value={[source]}
          onValueChange={(next) => {
            const chosen = next[0];
            if (chosen === "postgis" || chosen === "upload" || chosen === "remote") {
              setSource(chosen);
            }
          }}
          className="grid gap-3 sm:grid-cols-3"
        >
          <SourceOption
            icon={<LuDatabase className="size-5" aria-hidden />}
            title="PostGIS table"
            description="A table or view in the database."
            value="postgis"
            selected={source === "postgis"}
          />
          <SourceOption
            icon={<LuUpload className="size-5" aria-hidden />}
            title="Upload a file"
            description={
              canAdminister
                ? "GeoPackage, GeoJSON, a zipped Shapefile, CSV, KML and more, or a raster such as a GeoTIFF."
                : "Only administrators can upload files."
            }
            value="upload"
            selected={source === "upload"}
            disabled={!canAdminister}
          />
          <SourceOption
            icon={<LuCloudDownload className="size-5" aria-hidden />}
            title="Remote source"
            description={
              canAdminister
                ? "XYZ or vector tiles, WMS, TileJSON or a PMTiles file."
                : "Only administrators can add remote sources."
            }
            value="remote"
            selected={source === "remote"}
            disabled={!canAdminister}
          />
        </ToggleGroup>
      </Fieldset>
      {source === "postgis" && <PostgisSources canAdminister={canAdminister} />}
      {source === "upload" && canAdminister && <UploadPanel />}
      {source === "remote" && canAdminister && <AddRemoteLayer />}
    </div>
  );
}

/** One source card: a Base UI Toggle in the source ToggleGroup (D-140). */
function SourceOption({
  icon,
  title,
  description,
  value,
  selected = false,
  disabled = false,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  value: string;
  selected?: boolean;
  disabled?: boolean;
}) {
  return (
    <Toggle
      value={value}
      disabled={disabled}
      className={cx(
        "flex items-start gap-3 rounded-lg border bg-surface p-4 text-left",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600",
        selected
          ? "border-primary-600 ring-1 ring-primary-600"
          : "border-neutral-200 hover:border-neutral-300",
        disabled && "cursor-not-allowed opacity-60 hover:border-neutral-200",
      )}
    >
      <span className={selected ? "text-link" : "text-neutral-500"}>{icon}</span>
      <span>
        <span className="block text-sm font-medium text-neutral-900">{title}</span>
        <span className="block text-xs text-neutral-500">{description}</span>
      </span>
    </Toggle>
  );
}

function GrantHelp() {
  return (
    <div className="space-y-2 text-left">
      <p>
        {APP_NAME} only sees tables its database role can read. The database owner must grant USAGE
        on the schema and SELECT on the table, for example:
      </p>
      <pre className="overflow-x-auto rounded-md bg-ink p-3 font-mono text-xs text-paper">
        {GRANT_SQL}
      </pre>
      <p>A table also needs a geometry column to be listed.</p>
    </div>
  );
}

function PostgisSources({ canAdminister }: { canAdminister: boolean }) {
  const sources = useSWR<{ tables: SourceTable[] }, ApiError>("/api/sources/postgis");
  const layers = useSWR<{ layers: Layer[] }, ApiError>("/api/layers");
  const [filter, setFilter] = useState("");
  const [registering, setRegistering] = useState<SourceTable | null>(null);

  const registered = useMemo(() => {
    const map = new Map<string, Layer>();
    for (const layer of layers.data?.layers ?? []) {
      if (layer.sourceSchema && layer.sourceTable) {
        map.set(`${layer.sourceSchema}.${layer.sourceTable}`, layer);
      }
    }
    return map;
  }, [layers.data]);

  if (sources.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading tables" />
      </div>
    );
  }
  if (sources.error) {
    return <Alert title="The tables could not be loaded">{sources.error.message}</Alert>;
  }
  const tables = sources.data?.tables ?? [];
  if (tables.length === 0) {
    return (
      <EmptyState title={`No tables ${APP_NAME} can read`}>
        <GrantHelp />
      </EmptyState>
    );
  }

  const needle = filter.trim().toLowerCase();
  const visible = needle
    ? tables.filter((t) => `${t.schema}.${t.table}`.toLowerCase().includes(needle))
    : tables;

  return (
    <Card
      title="PostGIS tables"
      description={`Tables and views ${APP_NAME}'s database role can read.`}
      actions={
        <div className="relative w-64">
          <LuSearch
            className="pointer-events-none absolute top-2 left-2.5 size-4 text-neutral-400"
            aria-hidden
          />
          <Input
            type="search"
            aria-label="Filter tables"
            placeholder="Filter tables"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="pl-8"
          />
        </div>
      }
    >
      {visible.length === 0 ? (
        <p className="py-6 text-center text-sm text-neutral-500">No tables match “{filter}”.</p>
      ) : (
        <ul className="divide-y divide-neutral-100 border-t border-neutral-100">
          {visible.map((table) => {
            const key = `${table.schema}.${table.table}`;
            return (
              <SourceRow
                key={key}
                table={table}
                registeredLayer={registered.get(key)}
                canAdminister={canAdminister}
                onRegister={() => setRegistering(table)}
              />
            );
          })}
        </ul>
      )}
      <Collapsible
        summary="Don’t see your table?"
        className="mt-4 text-sm text-neutral-600"
        triggerClassName="text-neutral-700"
      >
        <GrantHelp />
      </Collapsible>
      {registering && <RegisterDialog table={registering} onClose={() => setRegistering(null)} />}
    </Card>
  );
}

function SourceRow({
  table,
  registeredLayer,
  canAdminister,
  onRegister,
}: {
  table: SourceTable;
  registeredLayer: Layer | undefined;
  canAdminister: boolean;
  onRegister: () => void;
}) {
  const analysis = analyseSource(table);
  const name = `${table.schema}.${table.table}`;
  const notes: string[] = [];
  if (analysis.needsKeyChoice && analysis.blockers.length === 0) {
    notes.push(
      `A ${KIND_LABEL[table.kind]} has no primary key: choose a column with unique values when registering.`,
    );
  }
  if (analysis.needsGeometryChoice && analysis.blockers.length === 0) {
    notes.push("It has several geometry columns: choose one when registering.");
  }

  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-medium text-neutral-900">{name}</span>
          <Badge>{KIND_LABEL[table.kind]}</Badge>
          {registeredLayer && <Badge tone="green">Registered</Badge>}
        </div>
        <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-neutral-600">
          <div className="flex gap-1">
            <dt className="text-neutral-500">Geometry:</dt>
            <dd>
              {table.geometryColumns.length === 0
                ? "none"
                : table.geometryColumns
                    .map(
                      (g) => `${g.name} (${g.type}, ${g.srid > 0 ? `EPSG:${g.srid}` : "no SRID"})`,
                    )
                    .join(", ")}
            </dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-neutral-500">Primary key:</dt>
            <dd>{table.primaryKey.length ? table.primaryKey.join(", ") : "none"}</dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-neutral-500">Rows:</dt>
            <dd>
              {table.estimatedRows < 0 ? "unknown" : `≈ ${table.estimatedRows.toLocaleString()}`}
            </dd>
          </div>
        </dl>
        {!registeredLayer &&
          analysis.blockers.map((blocker) => (
            <p key={blocker} className="text-xs text-red-700">
              Cannot register: {blocker}
            </p>
          ))}
        {!registeredLayer &&
          notes.map((note) => (
            <p key={note} className="text-xs text-amber-800">
              {note}
            </p>
          ))}
      </div>
      <div className="shrink-0">
        {registeredLayer ? (
          <Link
            href={`/layers/${registeredLayer.id}`}
            className="text-sm text-link hover:underline"
          >
            Open layer
          </Link>
        ) : canAdminister ? (
          <Button
            variant="primary"
            disabled={analysis.blockers.length > 0}
            onClick={onRegister}
            aria-label={`Register ${name}`}
          >
            Register
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function RegisterDialog({ table, onClose }: { table: SourceTable; onClose: () => void }) {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const analysis = analyseSource(table);
  const [title, setTitle] = useState(titleFromTableName(table.table));
  const [geometryColumn, setGeometryColumn] = useState(
    analysis.geometryOptions.length === 1 ? (analysis.geometryOptions[0]?.name ?? "") : "",
  );
  const [primaryKey, setPrimaryKey] = useState("");
  // The server may ask for a choice the list did not predict.
  const [askGeometry, setAskGeometry] = useState(analysis.needsGeometryChoice);
  const [askKey, setAskKey] = useState(analysis.needsKeyChoice);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    title?: string;
    geometry?: string;
    key?: string;
  }>({});

  const geometryNames = new Set(table.geometryColumns.map((g) => g.name));
  const keyOptions = table.attributes
    .filter((attribute) => !geometryNames.has(attribute.name))
    .map((attribute) => ({
      value: attribute.name,
      label: `${attribute.name} (${attribute.type})`,
    }));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const errors: typeof fieldErrors = {};
    if (!title.trim()) errors.title = "Enter a title.";
    if (askGeometry && !geometryColumn) errors.geometry = "Choose a geometry column.";
    if (askKey && !primaryKey) errors.key = "Choose a column with unique values.";
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    const body: RegisterLayerInput = {
      schema: table.schema,
      table: table.table,
      title: title.trim(),
    };
    if (geometryColumn) body.geometryColumn = geometryColumn;
    if (askKey && primaryKey) body.primaryKey = primaryKey;

    setBusy(true);
    setError(null);
    try {
      const { layer } = await api<{ layer: Layer }>("/api/layers", { method: "POST", body });
      await mutate(`/api/layers/${layer.id}`, { layer }, { revalidate: false });
      await mutate(
        "/api/layers",
        (current: { layers: Layer[] } | undefined) => ({
          layers: [layer, ...(current?.layers ?? []).filter((item) => item.id !== layer.id)],
        }),
        { revalidate: false },
      );
      navigate(`/layers/${layer.id}`);
    } catch (caught) {
      const apiError =
        caught instanceof ApiError
          ? caught
          : new ApiError(0, "unknown", "Something went wrong. Try again.");
      if (apiError.code === "geometry_column_required") {
        setAskGeometry(true);
        setFieldErrors({ geometry: apiError.message });
      } else if (apiError.code === "primary_key_required") {
        setAskKey(true);
        setFieldErrors({ key: apiError.message });
      } else if (apiError.code === "invalid_title") {
        setFieldErrors({ title: apiError.message });
      } else {
        setError(apiError.message);
      }
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open onOpenChange={(open) => !open && !busy && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 w-[min(30rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">
            Register layer
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-neutral-600">
            From <span className="font-mono">{`${table.schema}.${table.table}`}</span>. {APP_NAME}
            reads the table; it never changes it.
          </Dialog.Description>
          <form className="mt-4 space-y-4" onSubmit={submit} noValidate>
            <TextField
              label="Title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              error={fieldErrors.title}
              autoFocus
            />
            {askGeometry && (
              <SelectField
                label="Geometry column"
                description="The table has several geometry columns; a layer shows one."
                placeholder="Choose a column"
                options={analysis.geometryOptions.map((g) => ({
                  value: g.name,
                  label: `${g.name} (${g.type}, EPSG:${g.srid})`,
                }))}
                value={geometryColumn}
                onChange={(event) => setGeometryColumn(event.target.value)}
                error={fieldErrors.geometry}
              />
            )}
            {askKey && (
              <SelectField
                label="Key column"
                description="A column whose values are unique and never null, used to identify features."
                placeholder="Choose a column"
                options={keyOptions}
                value={primaryKey}
                onChange={(event) => setPrimaryKey(event.target.value)}
                error={fieldErrors.key}
              />
            )}
            {error && <Alert title="The layer could not be registered">{error}</Alert>}
            <div className="flex justify-end gap-2 pt-1">
              <Dialog.Close render={<Button variant="secondary" disabled={busy} />}>
                Cancel
              </Dialog.Close>
              <Button type="submit" variant="primary" busy={busy}>
                Register
              </Button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
