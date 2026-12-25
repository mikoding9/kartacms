/**
 * Layer detail › Fields › Features (managers, feature layers): the column OGC API
 * Features identifies features by, the attribute `datetime` filters on (D-088,
 * D-089), and the text attributes the map viewer searches (D-134). None changes
 * tiles, so none bumps the revision.
 */
import { type FormEvent, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { ApiError, api } from "../api/client.ts";
import type { FeatureSettings, Layer, LayerUpdate } from "../api/types.ts";
import { fieldLabel } from "../fields/layerFields.ts";
import { Alert, Button, Checkbox, Fieldset, Spinner } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { FieldsChangedNotice } from "./FieldDialogs.tsx";
import { FieldOption } from "./FieldName.tsx";
import { useFieldChanges, useFieldsChanged, useFollowRename } from "./fieldChanges.ts";
import { fieldOption } from "./fieldText.ts";
import { Card, SelectField, useStoreLayer } from "./shared.tsx";

export const featureSettingsKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/feature-settings`;

export function FeatureSettingsSection({ layer }: { layer: Layer }) {
  const { data, error } = useSWR<FeatureSettings, ApiError>(featureSettingsKey(layer.id));
  return (
    <Card
      title="Features"
      description="How OGC API Features identifies and filters this layer's features, and what the map viewer's search looks in. Tiles are not affected."
    >
      {error ? (
        <Alert>{error.message}</Alert>
      ) : !data ? (
        <div className="flex justify-center py-4">
          <Spinner label="Loading feature settings" />
        </div>
      ) : (
        <FeatureSettingsForm layer={layer} settings={data} />
      )}
    </Card>
  );
}

function FeatureSettingsForm({ layer, settings }: { layer: Layer; settings: FeatureSettings }) {
  const { mutate } = useSWRConfig();
  const storeLayer = useStoreLayer();
  // Null: not touched, so it follows what is saved. A chosen field that is gone counts as that.
  const [idDraft, setIdColumn] = useState<string | null>(null);
  const [timeDraft, setTime] = useState<string | null>(null);
  const chosen = (draft: string | null, saved: string | null, candidates: string[]) =>
    draft === "" || (draft !== null && candidates.includes(draft)) ? draft : (saved ?? "");
  const idColumn = chosen(idDraft, settings.featureIdColumn, settings.idCandidates);
  const time = chosen(timeDraft, settings.timeAttribute, settings.timeCandidates);
  const savedSearch = settings.searchAttributes ?? [];
  const searchCandidates = settings.searchCandidates ?? [];
  const [searchDraft, setSearch] = useState<string[] | null>(null);
  const search = searchDraft ?? savedSearch;
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{
    id?: string;
    time?: string;
    search?: string;
  }>({});

  const [stale, setStale] = useState(false);
  const fieldsChanged = useFieldsChanged(layer.id);
  const { job: changing } = useFieldChanges(layer.id);
  useFollowRename(layer, (from, to) => {
    const follow = (name: string | null) => (name === from ? to : name);
    setIdColumn(follow);
    setTime(follow);
    setSearch((current) => current?.map((name) => (name === from ? to : name)) ?? null);
  });

  // The primary key is the default id when its kind allows it; then it is also a candidate.
  const pk = layer.primaryKey;
  const pkUsable =
    pk !== null &&
    (settings.idCandidates.includes(pk) ||
      (settings.featureIdColumn === null && settings.effectiveFeatureId === pk));
  const idOptions = [
    { value: "", label: pkUsable ? `Primary key (${fieldLabel(layer, pk)})` : "None" },
    ...settings.idCandidates
      .filter((name) => name !== pk)
      .map((name) => ({ value: name, label: fieldOption(layer, name) })),
  ];
  const noIds = !pkUsable && settings.idCandidates.length === 0;
  const timeOptions = [
    { value: "", label: "None" },
    ...settings.timeCandidates.map((name) => ({ value: name, label: fieldOption(layer, name) })),
  ];

  const changes: LayerUpdate = {};
  if ((idColumn || null) !== settings.featureIdColumn) changes.featureIdColumn = idColumn || null;
  if ((time || null) !== settings.timeAttribute) changes.timeAttribute = time || null;
  // Kept in the candidates' order, so the same choice compares equal.
  const searchInOrder = searchCandidates.filter((name) => search.includes(name));
  if (searchInOrder.join("\u0000") !== savedSearch.join("\u0000")) {
    changes.searchAttributes = searchInOrder;
  }
  const dirty = Object.keys(changes).length > 0;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || changing) return;
    setBusy(true);
    setErrors({});
    setStale(false);
    try {
      const result = await api<{ layer: Layer }>(`/api/layers/${layer.id}`, {
        method: "PATCH",
        body: changes,
      });
      await storeLayer(result.layer);
      toast.success("Saved.");
      // The data table's rows carry the feature id.
      void mutate(
        (key) => typeof key === "string" && key.startsWith(`/api/layers/${layer.id}/items`),
      );
      void mutate(featureSettingsKey(layer.id));
    } catch (caught) {
      const sent = [
        ...(changes.featureIdColumn ? [changes.featureIdColumn] : []),
        ...(changes.timeAttribute ? [changes.timeAttribute] : []),
        ...(changes.searchAttributes ?? []),
      ];
      if (await fieldsChanged(caught, sent)) {
        await mutate(featureSettingsKey(layer.id));
        setStale(true);
        return;
      }
      const message =
        caught instanceof ApiError ? caught.message : "Something went wrong. Try again.";
      const code = caught instanceof ApiError ? caught.code : "";
      // An error about one setting goes beside it; any other is a toast.
      const field =
        code === "invalid_feature_id_column"
          ? "id"
          : code === "invalid_time_attribute"
            ? "time"
            : code === "invalid_search_attributes"
              ? "search"
              : null;
      if (field) setErrors({ [field]: message });
      else toast.error(message, "The feature settings could not be saved");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-4" onSubmit={save} noValidate>
      <div className="grid gap-4 md:grid-cols-2">
        <SelectField
          label="Feature id"
          options={idOptions}
          value={idColumn}
          disabled={noIds}
          error={errors.id}
          description={
            noIds
              ? "None available: no column is unique and not null with a single-column unique index."
              : "Gives each feature a stable id and URL. Must be unique and not null."
          }
          onChange={(event) => {
            setIdColumn(event.target.value);
          }}
        />
        <SelectField
          label="Time attribute"
          options={timeOptions}
          value={time}
          disabled={settings.timeCandidates.length === 0}
          error={errors.time}
          description={
            settings.timeCandidates.length === 0
              ? "None available: the layer has no date or timestamp attribute."
              : "The datetime filter uses this attribute."
          }
          onChange={(event) => {
            setTime(event.target.value);
          }}
        />
      </div>
      <Fieldset
        aria-describedby="search-attributes-help"
        className="space-y-1.5"
        legend="Searchable in the map viewer"
        legendClassName="text-sm font-medium text-neutral-900"
      >
        <p id="search-attributes-help" className="text-xs text-neutral-600">
          {searchCandidates.length === 0
            ? "None available: the layer has no text attribute."
            : "Readers of a map with this layer find its features by these attributes, as their access allows. Up to 10; a large table may need an index on them."}
        </p>
        {searchCandidates.length > 0 && (
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {searchCandidates.map((name) => {
              const checked = search.includes(name);
              return (
                <Checkbox
                  key={name}
                  label={<FieldOption layer={layer} name={name} />}
                  checked={checked}
                  disabled={!checked && search.length >= 10}
                  onCheckedChange={() => {
                    setSearch(checked ? search.filter((n) => n !== name) : [...search, name]);
                  }}
                  className="items-center gap-1.5"
                />
              );
            })}
          </div>
        )}
        {errors.search && <p className="text-sm text-red-700">{errors.search}</p>}
      </Fieldset>
      {stale && (
        <FieldsChangedNotice
          onLoad={() => {
            setIdColumn(null);
            setTime(null);
            setSearch(null);
            setStale(false);
          }}
        />
      )}
      <div className="flex flex-wrap items-center justify-end gap-3">
        {dirty && changing && (
          <p className="text-xs text-neutral-500">You can save when the field change is done.</p>
        )}
        <Button type="submit" variant="primary" busy={busy} disabled={!dirty || changing !== null}>
          Save
        </Button>
      </div>
    </form>
  );
}
