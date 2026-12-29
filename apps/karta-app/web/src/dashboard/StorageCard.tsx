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
import { cx } from "../layers/shared.tsx";
import { ProgressBar } from "../ui/index.tsx";
// From this share the card says "Nearly full": where `docs/operations.md` alerts.
import { NEARLY_FULL } from "../uploads/storage.tsx";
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
  const { data, error } = useSWR<StorageUse, ApiError>(STORAGE_USE_KEY, {
    // As the line where files are added: never an old number on a page left open.
    revalidateOnFocus: true,
  });
  return (
    <Card title="Storage" href="/files/uploads?unused=true" linkLabel="Files that no layer uses">
      {error ? <CardError /> : !data ? <CardRowsSkeleton rows={4} /> : <Figures use={data} />}
    </Card>
  );
}

function Figures({ use }: { use: StorageUse }) {
  const { limit, used } = use;
  const share = limit === null ? 0 : limit > 0 ? used / limit : 1;
  const state = limit === null || share < NEARLY_FULL ? "room" : share < 1 ? "nearly" : "full";
  const unused = (
    <Link href="/files/uploads?unused=true" className="link-inline">
      files that no layer uses
    </Link>
  );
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
            {/* The words carry the state; the bar's colour only repeats them. */}
            <p
              className={cx(
                "font-medium",
                { room: "text-neutral-900", nearly: "text-amber-800", full: "text-red-700" }[state],
              )}
            >
              {
                {
                  room: "Used of the installation's limit",
                  nearly: "Nearly full",
                  full: "The installation is full",
                }[state]
              }
            </p>
            <ProgressBar
              value={share}
              label="Storage used of the installation's limit"
              valueText={`${formatBytes(used)} of ${formatBytes(limit)}`}
              tone={({ room: "primary", nearly: "warning", full: "danger" } as const)[state]}
              className="mt-1"
            />
          </>
        )}
        <p className="mt-1 text-xs text-neutral-600">
          {state === "full" && "Nobody can add files until some are deleted. "}
          This number is exact. It counts what people sent, admins too, and layers made from other
          layers. An upload under way counts, and so do {unused} and earlier files of replaced data,
          until they are deleted. Tables, tiles and exports that {APP_NAME} makes from them don't
          count.
        </p>
      </div>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-neutral-700">
        {KINDS.map(([kind, label]) => (
          <Row key={kind} label={label} bytes={use.counted[kind]} />
        ))}
      </dl>
      {/* Not what the limit is judged by: smaller, and each says why it is another number. */}
      <div className="border-t border-neutral-100 pt-3 text-xs text-neutral-600">
        <p className="font-medium text-neutral-700">
          {limit === null ? "Also on the server" : "Also on the server, outside the limit"}
        </p>
        <dl className="mt-1 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
          <Row label="Database" bytes={use.database} small />
          <dd className="col-span-2">
            Exact, as PostgreSQL measures it: every table, with indexes and the tile cache.
          </dd>
          <Row label="Object storage" bytes={sum(use.objects)} about small />
          <dd className="col-span-2">
            An estimate from {APP_NAME}'s records, and another sum than the one above: it has what{" "}
            {APP_NAME} makes too (tile files, exports, smaller versions of photos), and leaves out
            thumbnails, sprites and fonts. The bucket itself is not measured.
          </dd>
        </dl>
      </div>
    </div>
  );
}

function Row({
  label,
  bytes,
  about = false,
  small = false,
}: {
  label: string;
  bytes: number;
  about?: boolean;
  small?: boolean;
}) {
  return (
    <>
      <dt>{label}</dt>
      <dd
        className={cx("text-right tabular-nums", small ? "text-neutral-700" : "text-neutral-900")}
      >
        {about ? "about " : ""}
        {formatBytes(bytes)}
      </dd>
    </>
  );
}
