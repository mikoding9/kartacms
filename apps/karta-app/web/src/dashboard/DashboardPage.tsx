/**
 * The signed-in home (D-145): figures, what needs attention, what is running and
 * what changed recently. Publishers and admins also get the jobs and uploads cards
 * and the getting-started checklist; other users get their exports. Maps moved to /maps.
 * The guided tour starts here once per user, and "Take the tour" replays it.
 */
import { LuCircleCheck, LuCompass, LuPlus } from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import { NoTeamNote } from "../access/NoTeamNote.tsx";
import {
  excerpt,
  JobProgress,
  JobStatusBadge,
  jobsRefreshInterval,
  jobTypeLabel,
  progressInJobs,
  Time,
  UploadStatusBadge,
  usePolledSWR,
} from "../activity/shared.tsx";
import type { ApiError } from "../api/client.ts";
import type { ExportJson, Job, Layer, Upload } from "../api/types.ts";
import { can, canAddData } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { formatDate } from "../layers/shared.tsx";
import { type MapList, mapsKey } from "../maps/list.ts";
import { startTour, useFirstVisitTour } from "../onboarding/tour.ts";
import { SampleCard } from "../sample/SampleOffer.tsx";
import { Button, PageHeader } from "../ui/index.tsx";
import { BackgroundWarning } from "./BackgroundWarning.tsx";
import { Card, CardEmpty, CardError, CardRow, CardRowsSkeleton } from "./Card.tsx";
import { Checklist } from "./Checklist.tsx";
import { HatchetTokenWarning } from "./HatchetTokenWarning.tsx";
import { StatTiles } from "./StatTiles.tsx";
import { StorageCard } from "./StorageCard.tsx";
import type { Stats } from "./types.ts";

const LIMIT = 5;
export const STATS_KEY = "/api/stats";
export const FAILED_JOBS_KEY = `/api/jobs?status=failed&limit=${LIMIT}`;
export const RUNNING_JOBS_KEY = `/api/jobs?status=queued%2Crunning&limit=${LIMIT}`;
export const RECENT_UPLOADS_KEY = `/api/uploads?limit=${LIMIT}`;
export const RECENT_LAYERS_KEY = `/api/layers?sort=-updated&limit=${LIMIT}`;
export const MAPS_KEY = mapsKey({ sort: "-updated", limit: LIMIT });
export const MY_EXPORTS_KEY = `/api/exports?limit=${LIMIT}`;

const LINK = "font-medium text-link hover:underline";

/** The first word of the name, for the greeting. */
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

export function DashboardPage() {
  const user = useCurrentUser();
  const admin = can(user, "administer");
  const publishes = can(user, "manage_layers");
  // A job ending changes the figures; progress alone does not.
  const stats = usePolledSWR<Stats>(STATS_KEY, () => 0, {
    matchEvent: (event) => event.status !== "running",
  });
  const maps = useSWR<MapList, ApiError>(MAPS_KEY);
  const uploads = useSWR<{ uploads: Upload[]; total: number }, ApiError>(
    publishes ? RECENT_UPLOADS_KEY : null,
  );

  useFirstVisitTour(user, stats.data !== undefined);

  const canAdd = canAddData(user);

  // The server sorts and cuts the list (D-226).
  const recentMaps = maps.data?.maps;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Dashboard"
        description={`Welcome back, ${firstName(user.name)}.`}
        actions={
          <>
            <Button onClick={() => void startTour(user)}>
              <LuCompass aria-hidden className="size-4" />
              Take the tour
            </Button>
            {canAdd && (
              <Link
                href="/layers/new"
                className="inline-flex items-center gap-2 rounded-md bg-primary-600 px-3 py-1.5 text-sm font-medium text-on-primary hover:bg-primary-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600"
              >
                <LuPlus aria-hidden className="size-4" />
                {admin ? "New layer" : "Upload data"}
              </Link>
            )}
          </>
        }
      />
      {admin && <HatchetTokenWarning />}
      <BackgroundWarning />
      <NoTeamNote />
      {stats.error ? <CardError /> : <StatTiles stats={stats.data} />}
      <div className="grid gap-4 lg:grid-cols-2">
        {canAdd && stats.data?.firstSteps && (
          <Checklist userId={user.id} admin={admin} firstSteps={stats.data.firstSteps} />
        )}
        {publishes && <SampleCard />}
        {publishes && <NeedsAttention />}
        {publishes && <RunningJobs />}
        <RecentLayers />
        <Card title="Recent maps" href="/maps">
          {maps.error ? (
            <CardError />
          ) : !recentMaps ? (
            <CardRowsSkeleton />
          ) : recentMaps.length === 0 ? (
            <CardEmpty>
              No maps yet. {stats.data && <FirstMap layers={stats.data.layers} canAdd={canAdd} />}
            </CardEmpty>
          ) : (
            <ul className="divide-y divide-neutral-100">
              {recentMaps.map((map) => (
                <CardRow key={map.id} aside={formatDate(map.updatedAt)}>
                  <Link href={`/maps/${map.id}`} className={`${LINK} block truncate`}>
                    {map.title}
                  </Link>
                </CardRow>
              ))}
            </ul>
          )}
        </Card>
        {publishes ? (
          <Card title="Recent uploads" href="/files/uploads">
            {uploads.error ? (
              <CardError />
            ) : !uploads.data ? (
              <CardRowsSkeleton />
            ) : uploads.data.uploads.length === 0 ? (
              <CardEmpty>No uploads yet.</CardEmpty>
            ) : (
              <ul className="divide-y divide-neutral-100">
                {uploads.data.uploads.map((upload) => (
                  <CardRow key={upload.id} aside={<UploadStatusBadge status={upload.status} />}>
                    <Link href={`/files/uploads/${upload.id}`} className={`${LINK} block truncate`}>
                      {upload.filename}
                    </Link>
                  </CardRow>
                ))}
              </ul>
            )}
          </Card>
        ) : (
          <MyExports />
        )}
        {admin && <StorageCard />}
      </div>
    </div>
  );
}

/** What to do about having no maps: a map needs a layer the person can read. */
function FirstMap({ layers, canAdd }: { layers: number; canAdd: boolean }) {
  if (layers === 0 && !canAdd) return "A map needs a layer. Ask an admin for access to one.";
  return (
    <>
      <Link href={layers === 0 ? "/layers/new" : "/maps"} className={LINK}>
        {layers === 0 ? "Add data first" : "Make one"}
      </Link>
      .
    </>
  );
}

/** A job by what it is about, then its type; the type alone when that is not known. */
function JobLink({ job }: { job: Job }) {
  const type = jobTypeLabel(job.type);
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <Link
        href={`/jobs/${job.id}`}
        className={`${LINK} truncate`}
        title={job.subject ?? undefined}
        aria-label={job.subject ? `${job.subject}, ${type}` : undefined}
      >
        {job.subject ?? type}
      </Link>
      {job.subject && <span className="shrink-0 text-xs text-neutral-500">{type}</span>}
    </span>
  );
}

/** A failure older than this is no news. */
const RECENT_FAILURE_MS = 7 * 86_400_000;

/** The jobs that failed in the last 7 days, newest first; for publishers and admins. */
function NeedsAttention() {
  const { data, error } = usePolledSWR<{ jobs: Job[]; total: number }>(FAILED_JOBS_KEY, () => 0, {
    matchEvent: (event) => event.status === "failed",
  });
  const failed = data?.jobs.filter(
    (job) => Date.parse(job.finishedAt ?? job.createdAt) > Date.now() - RECENT_FAILURE_MS,
  );
  return (
    <Card title="Needs attention" href="/jobs?status=failed" linkLabel="All failed jobs">
      {error ? (
        <CardError />
      ) : !failed ? (
        <CardRowsSkeleton />
      ) : failed.length === 0 ? (
        <CardEmpty>
          <span className="inline-flex items-center gap-2">
            <LuCircleCheck aria-hidden className="size-4 text-green-700" />
            Nothing failed in the last 7 days.
          </span>
        </CardEmpty>
      ) : (
        <ul className="divide-y divide-neutral-100">
          {failed.map((job) => (
            <CardRow key={job.id} aside={<Time iso={job.finishedAt ?? job.createdAt} />}>
              <JobLink job={job} />
              {job.error && (
                <p className="truncate text-xs text-red-700" title={job.error}>
                  {excerpt(job.error)}
                </p>
              )}
            </CardRow>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Queued and running jobs, with live progress, while there are any; for publishers and admins. */
function RunningJobs() {
  const { data, error } = usePolledSWR<{ jobs: Job[]; total: number }>(
    RUNNING_JOBS_KEY,
    jobsRefreshInterval,
    { progressIn: progressInJobs },
  );
  if (!error && !data?.jobs.length) return null;
  return (
    <Card title="Running jobs" href="/jobs?status=running">
      {error ? (
        <CardError />
      ) : (
        <ul className="divide-y divide-neutral-100">
          {data?.jobs.map((job) => (
            <CardRow
              key={job.id}
              aside={
                job.status === "running" ? (
                  <JobProgress job={job} />
                ) : (
                  <JobStatusBadge status={job.status} />
                )
              }
            >
              <JobLink job={job} />
            </CardRow>
          ))}
        </ul>
      )}
    </Card>
  );
}

function RecentLayers() {
  const { data, error } = useSWR<{ layers: Layer[]; total: number }, ApiError>(RECENT_LAYERS_KEY);
  return (
    <Card title="Recently edited layers" href="/layers?sort=-updated">
      {error ? (
        <CardError />
      ) : !data ? (
        <CardRowsSkeleton />
      ) : data.layers.length === 0 ? (
        <CardEmpty>No layers yet.</CardEmpty>
      ) : (
        <ul className="divide-y divide-neutral-100">
          {data.layers.map((layer) => (
            <CardRow key={layer.id} aside={formatDate(layer.updatedAt)}>
              <Link href={`/layers/${layer.id}`} className={`${LINK} block truncate`}>
                {layer.title}
              </Link>
            </CardRow>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** The caller's own exports; for users who publish nothing. */
function MyExports() {
  const { data, error } = usePolledSWR<{ exports: ExportJson[]; total: number }>(
    MY_EXPORTS_KEY,
    () => 0,
    { matchEvent: (event) => event.type === "export" },
  );
  return (
    <Card title="My exports" href="/files/exports">
      {error ? (
        <CardError />
      ) : !data ? (
        <CardRowsSkeleton />
      ) : data.exports.length === 0 ? (
        <CardEmpty>No exports yet. Export a layer from its page.</CardEmpty>
      ) : (
        <ul className="divide-y divide-neutral-100">
          {data.exports.map((item) => (
            <CardRow key={item.id} aside={<JobStatusBadge status={item.status} />}>
              <span className="block truncate font-medium text-neutral-900">{item.filename}</span>
              {item.layer && (
                <span className="block truncate text-xs text-neutral-600">{item.layer.title}</span>
              )}
            </CardRow>
          ))}
        </ul>
      )}
    </Card>
  );
}
