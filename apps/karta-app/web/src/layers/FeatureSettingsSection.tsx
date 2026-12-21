/**
 * Layer detail › Overview › Features (admin, feature layers): the column OGC API
 * Features identifies features by and the attribute `datetime` filters on (D-088,
 * D-089). Neither changes tiles, so neither bumps the revision.
 */
import { type FormEvent, useState } from "react";
import { LuCheck } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { ApiError, api } from "../api/client.ts";
import type { FeatureSettings, Layer, LayerUpdate } from "../api/types.ts";
import { Alert, Button, Spinner } from "../ui/index.tsx";
import { Card, SelectField, useStoreLayer } from "./shared.tsx";

export const featureSettingsKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/feature-settings`;

export function FeatureSettingsSection({ layer }: { layer: Layer }) {
  const { data, error } = useSWR<FeatureSettings, ApiError>(featureSettingsKey(layer.id));
  return (
    <Card
      title="Features"
      description="How OGC API Features identifies and filters this layer's features. Tiles are not affected."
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
  const [idColumn, setIdColumn] = useState(settings.featureIdColumn ?? "");
  const [time, setTime] = useState(settings.timeAttribute ?? "");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ id?: string; time?: string; other?: string }>({});
  const [saved, setSaved] = useState(false);

  // The primary key is the default id when its kind allows it; then it is also a candidate.
  const pk = layer.primaryKey;
  const pkUsable =
    pk !== null &&
    (settings.idCandidates.includes(pk) ||
      (settings.featureIdColumn === null && settings.effectiveFeatureId === pk));
  const idOptions = [
    { value: "", label: pkUsable ? `Primary key (${pk})` : "None" },
    ...settings.idCandidates
      .filter((name) => name !== pk)
      .map((name) => ({ value: name, label: name })),
  ];
  const noIds = !pkUsable && settings.idCandidates.length === 0;
  const timeOptions = [
    { value: "", label: "None" },
    ...settings.timeCandidates.map((name) => ({ value: name, label: name })),
  ];

  const changes: LayerUpdate = {};
  if ((idColumn || null) !== settings.featureIdColumn) changes.featureIdColumn = idColumn || null;
  if ((time || null) !== settings.timeAttribute) changes.timeAttribute = time || null;
  const dirty = Object.keys(changes).length > 0;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty) return;
    setBusy(true);
    setErrors({});
    setSaved(false);
    try {
      const result = await api<{ layer: Layer }>(`/api/layers/${layer.id}`, {
        method: "PATCH",
        body: changes,
      });
      await storeLayer(result.layer);
      setSaved(true);
      // The data table's rows carry the feature id.
      void mutate(
        (key) => typeof key === "string" && key.startsWith(`/api/layers/${layer.id}/items`),
      );
      void mutate(featureSettingsKey(layer.id));
    } catch (caught) {
      const message =
        caught instanceof ApiError ? caught.message : "Something went wrong. Try again.";
      const code = caught instanceof ApiError ? caught.code : "";
      setErrors(
        code === "invalid_feature_id_column"
          ? { id: message }
          : code === "invalid_time_attribute"
            ? { time: message }
            : { other: message },
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-4" onSubmit={save} noValidate>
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
          setSaved(false);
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
          setSaved(false);
          setTime(event.target.value);
        }}
      />
      {errors.other && <Alert>{errors.other}</Alert>}
      {saved && (
        <p role="status" className="flex items-center gap-1 text-sm text-green-700">
          <LuCheck className="size-4" aria-hidden /> Saved
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" variant="primary" busy={busy} disabled={!dirty}>
          Save
        </Button>
      </div>
    </form>
  );
}
