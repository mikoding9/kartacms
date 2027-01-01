import { useSWRConfig } from "swr";
import { Link } from "wouter";
import { api } from "../api/client.ts";
import type { Job } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { BulkAction, runBulk } from "../ui/bulk.tsx";
import {
  Alert,
  Checkbox,
  DataTable,
  EmptyState,
  PageHeader,
  type TableColumn,
  type TableFilter,
  useTableView,
} from "../ui/index.tsx";
import {
  canRetryJob,
  excerpt,
  isJobActive,
  JOB_STATUS_OPTIONS,
  JOB_TYPE_OPTIONS,
  JobProgress,
  JobStatusBadge,
  jobsRefreshInterval,
  jobTypeLabel,
  progressInJobs,
  Time,
  usePolledSWR,
} from "./shared.tsx";

const TH = "px-4 py-2.5";

/** A table of jobs, each linking to its detail. Used by the jobs list and an upload's detail. */
export function JobsTable({ jobs, caption }: { jobs: Job[]; caption?: string }) {
  return (
    <div className="relative overflow-x-auto rounded-lg border border-neutral-200 bg-surface">
      <table className="w-full text-left text-sm">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-medium tracking-wide text-neutral-600 uppercase">
          <tr>
            <th scope="col" className={TH}>
              Job
            </th>
            <th scope="col" className={TH}>
              Status
            </th>
            <th scope="col" className={TH}>
              Created
            </th>
            <th scope="col" className={TH}>
              Error
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-neutral-100">
          {jobs.map((job) => (
            <tr key={job.id} className="hover:bg-neutral-50">
              <td className="px-4 py-2.5">
                <Link href={`/jobs/${job.id}`} className="font-medium text-link hover:underline">
                  {jobTypeLabel(job.type)}
                </Link>
              </td>
              <td className="px-4 py-2.5">
                <div className="flex flex-wrap items-center gap-3">
                  <JobStatusBadge status={job.status} />
                  <JobProgress job={job} />
                </div>
              </td>
              <td className="px-4 py-2.5 whitespace-nowrap text-neutral-600">
                <Time iso={job.createdAt} />
              </td>
              <td className="max-w-sm px-4 py-2.5 text-red-700" title={job.error ?? undefined}>
                {excerpt(job.error)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const COLUMNS: TableColumn<Job>[] = [
  {
    id: "type",
    header: "Job",
    accessorFn: (job) => jobTypeLabel(job.type),
    enableSorting: true,
    enableHiding: false,
    cell: ({ row }) => (
      <Link href={`/jobs/${row.original.id}`} className="font-medium text-link hover:underline">
        {jobTypeLabel(row.original.type)}
      </Link>
    ),
  },
  {
    id: "subject",
    header: "Name",
    meta: { className: "max-w-56 text-neutral-900" },
    cell: ({ row }) =>
      row.original.subject ? (
        <span className="block truncate" title={row.original.subject}>
          {row.original.subject}
        </span>
      ) : (
        <span className="text-neutral-500">—</span>
      ),
  },
  {
    id: "status",
    header: "Status",
    accessorFn: (job) => job.status,
    enableSorting: true,
    cell: ({ row }) => (
      <div className="flex flex-wrap items-center gap-3">
        <JobStatusBadge status={row.original.status} />
        <JobProgress job={row.original} />
      </div>
    ),
  },
  {
    id: "created",
    header: "Created",
    accessorFn: (job) => job.createdAt,
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-600" },
    cell: ({ row }) => <Time iso={row.original.createdAt} />,
  },
  {
    id: "finished",
    header: "Finished",
    accessorFn: (job) => job.finishedAt ?? "",
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-600" },
    cell: ({ row }) => (row.original.finishedAt ? <Time iso={row.original.finishedAt} /> : "—"),
  },
  {
    id: "error",
    header: "Error",
    meta: { className: "max-w-sm text-red-700" },
    cell: ({ row }) => (
      <span title={row.original.error ?? undefined}>{excerpt(row.original.error)}</span>
    ),
  },
];

const JOB_WORDS = { noun: ["job", "jobs"] } as const;

/** The jobs bulk bar (D-145): cancel the queued or running ones, retry the failed or cancelled ones. */
function JobsBulkActions({ selected, clear }: { selected: Job[]; clear: () => void }) {
  const { mutate } = useSWRConfig();
  const refresh = () =>
    mutate((key) => typeof key === "string" && /^\/api\/jobs(\?|\/|$)/.test(key));
  const active = selected.filter(isJobActive);
  const retryable = selected.filter(canRetryJob);
  const post = (action: "cancel" | "retry") => (job: Job) =>
    api(`/api/jobs/${job.id}/${action}`, { method: "POST" });
  return (
    <>
      <BulkAction
        label={`Cancel ${active.length || ""}`.trim()}
        tone="danger"
        disabled={active.length === 0}
        confirm={{
          title: `Cancel ${active.length === 1 ? "1 job" : `${active.length} jobs`}?`,
          body:
            active.length < selected.length
              ? `Only queued or running jobs can be cancelled; the other ${selected.length - active.length} selected are left as they are.`
              : `Their work stops, and what they made so far is discarded.${
                  active.some((job) => job.type === "recipe_run" && job.layerId)
                    ? " A layer that follows its sources is made again after about 10 minutes, unless you pause it on its page."
                    : ""
                }`,
          confirmLabel: "Cancel jobs",
        }}
        run={() =>
          runBulk(
            active,
            post("cancel"),
            { ...JOB_WORDS, past: "Cancelled", verb: "cancel" },
            refresh,
          )
        }
        onDone={clear}
      />
      <BulkAction
        label={`Retry ${retryable.length || ""}`.trim()}
        disabled={retryable.length === 0}
        run={() =>
          runBulk(
            retryable,
            post("retry"),
            { ...JOB_WORDS, past: "Retried", verb: "retry" },
            refresh,
          )
        }
        onDone={clear}
      />
    </>
  );
}

const FILTERS: TableFilter<Job>[] = [
  { id: "status", label: "Status", options: JOB_STATUS_OPTIONS },
  { id: "type", label: "Type", options: JOB_TYPE_OPTIONS },
];

/**
 * Jobs (/jobs, D-141, D-143): background work, newest first by default, sorted,
 * searched, filtered and paged on the server; refreshes while any job is queued or running.
 * Admins get every job, publishers their own and those of layers they manage (D-169).
 * Maintenance jobs (tile-cache purges, cleanups) are hidden unless asked for (D-076, D-081).
 */
export function JobsPage() {
  const admin = can(useCurrentUser(), "administer");
  const table = useTableView({ sort: "-created", filters: ["status", "type", "maintenance"] });
  const maintenance = table.view.filters.maintenance === "true";
  const { data, error } = usePolledSWR<{ jobs: Job[]; total?: number }>(
    `/api/jobs?${table.query()}`,
    jobsRefreshInterval,
    { keepPreviousData: true, progressIn: progressInJobs },
  );

  return (
    <div>
      <PageHeader
        title="Jobs"
        description={
          admin
            ? "Background work such as loading uploaded files. The list updates while jobs run."
            : "Your background work, and that of the layers you manage. The list updates while jobs run."
        }
      />
      {error && !data ? (
        <Alert title="The jobs could not be loaded">{error.message}</Alert>
      ) : (
        <DataTable
          id="jobs"
          label="Jobs"
          mode="server"
          table={table}
          columns={COLUMNS}
          rows={data?.jobs}
          total={data?.total}
          getRowId={(job) => job.id}
          filters={FILTERS}
          selectable
          bulkActions={(selected, clear) => <JobsBulkActions selected={selected} clear={clear} />}
          rowLabel={(job) => `${jobTypeLabel(job.type)} ${job.subject ?? job.id.slice(0, 8)}`}
          searchPlaceholder="Search name or error"
          skeletonColumns={6}
          toolbar={
            <Checkbox
              label="Show maintenance jobs"
              className="self-center"
              checked={maintenance}
              onCheckedChange={(checked) =>
                table.update({ filters: { maintenance: checked ? "true" : "" } })
              }
            />
          }
          empty={
            <EmptyState title="No jobs yet">
              Jobs appear here when you upload a file or delete an uploaded layer.
            </EmptyState>
          }
        />
      )}
    </div>
  );
}
