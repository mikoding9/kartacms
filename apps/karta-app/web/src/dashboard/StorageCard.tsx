/**
 * What the installation stores (D-263), for admins: the figures that `/api/metrics` gives
 * the operator, so that both read one number. Each row says what kind of number it is.
 */
import useSWR from "swr";
import { Link } from "wouter";
import type { ApiError } from "../api/client.ts";
import type { StorageUse } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { formatBytes } from "../fields/bytes.ts";
import { ProgressBar } from "../ui/index.tsx";
import { Card, CardError, CardRowsSkeleton } from "./Card.tsx";

export const STORAGE_USE_KEY = "/api/storage";

const sum = (bytes: Record<string, number>) => Object.values(bytes).reduce((a, b) => a + b, 0);

const KINDS: [keyof StorageUse["counted"], string][] = [
  ["uploads", "Uploaded files"],
  ["attachments", "Photos and PDFs"],
  ["mapPictures", "Pictures on maps' pages"],
  ["madeLayers", "Layers made from other layers"],
];

export function StorageCard() {
  const { data, error } = useSWR<StorageUse, ApiError>(STORAGE_USE_KEY);
  return (
    <Card title="Storage" href="/files/uploads?unused=true" linkLabel="Files that no layer uses">
      {error ? <CardError /> : !data ? <CardRowsSkeleton rows={4} /> : <Figures use={data} />}
    </Card>
  );
}

function Figures({ use }: { use: StorageUse }) {
  const { limit, used } = use;
  const full = limit !== null && used >= limit;
  return (
    <div className="flex flex-col gap-3 text-sm">
      <div>
        {limit === null ? (
          <p className="text-neutral-900">
            <span className="font-medium">{formatBytes(used)}</span> counts as stored. This
            installation has no limit.
          </p>
        ) : (
          <>
            <p className="font-medium text-neutral-900">
              {full ? "The installation is full" : "Used of the installation's limit"}
            </p>
            <ProgressBar
              value={limit > 0 ? used / limit : 1}
              label="Storage used of the installation's limit"
              valueText={`${formatBytes(used)} of ${formatBytes(limit)}`}
              className="mt-1"
            />
          </>
        )}
        <p className="mt-1 text-xs text-neutral-600">
          Exact. It counts what people sent, admins too, and layers made from other layers. Tables,
          tiles and exports that {APP_NAME} makes from them don't count.
          {full && (
            <>
              {" "}
              Nobody can add files until some are deleted.{" "}
              <Link
                href="/files/uploads?unused=true"
                className="font-medium text-link hover:underline"
              >
                Files that no layer uses
              </Link>{" "}
              are the first to look at.
            </>
          )}
        </p>
      </div>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-neutral-700">
        {KINDS.map(([kind, label]) => (
          <Row key={kind} label={label} bytes={use.counted[kind]} />
        ))}
      </dl>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 border-t border-neutral-100 pt-3 text-neutral-700">
        <Row label="Database" bytes={use.database} />
        <dd className="col-span-2 text-xs text-neutral-600">
          Exact, as PostgreSQL measures it: every table, with indexes and the tile cache.
        </dd>
        <Row label="Object storage" bytes={sum(use.objects)} about />
        <dd className="col-span-2 text-xs text-neutral-600">
          An estimate, added up from {APP_NAME}'s records: uploaded files, tiles, exports, photos
          and their smaller versions. The bucket itself is not measured.
        </dd>
      </dl>
    </div>
  );
}

function Row({ label, bytes, about = false }: { label: string; bytes: number; about?: boolean }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className="text-right tabular-nums text-neutral-900">
        {about ? "about " : ""}
        {formatBytes(bytes)}
      </dd>
    </>
  );
}
