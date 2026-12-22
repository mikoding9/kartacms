import type { ColumnDef } from "@tanstack/react-table";
import { Link } from "wouter";
import type { Job } from "../api/types.ts";
import {
  Alert,
  Checkbox,
  DataTable,
  EmptyState,
  PageHeader,
  type TableFilter,
  useTableView,
} from "../ui/index.tsx";
import {
  excerpt,
  JOB_STATUS_OPTIONS,
  JOB_TYPE_OPTIONS,
  JobProgress,
  JobStatusBadge,
  jobsRefreshInterval,
  jobTypeLabel,
  Time,
  usePolledSWR,
} from "./shared.tsx";

const TH = "px-4 py-2.5";

/** A table of jobs, each linking to its detail. Used by the jobs list and an upload's detail. */
export function JobsTable({ jobs, caption }: { jobs: Job[]; caption?: string }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-surface">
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

const COLUMNS: ColumnDef<Job>[] = [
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

const FILTERS: TableFilter<Job>[] = [
  { id: "status", label: "Status", options: JOB_STATUS_OPTIONS },
  { id: "type", label: "Type", options: JOB_TYPE_OPTIONS },
];

/**
 * Jobs (/jobs, admins, D-141, D-143): background work, newest first by default, sorted,
 * searched, filtered and paged on the server; refreshes while any job is queued or running.
 * Maintenance jobs (tile-cache purges, cleanups) are hidden unless asked for (D-076, D-081).
 */
export function JobsPage() {
  const table = useTableView({ sort: "-created", filters: ["status", "type", "maintenance"] });
  const maintenance = table.view.filters.maintenance === "true";
  const { data, error } = usePolledSWR<{ jobs: Job[]; total?: number }>(
    `/api/jobs?${table.query()}`,
    jobsRefreshInterval,
    { keepPreviousData: true },
  );

  return (
    <div>
      <PageHeader
        title="Jobs"
        description="Background work such as loading uploaded files. The list updates while jobs run."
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
          searchPlaceholder="Search type or error"
          skeletonColumns={5}
          toolbar={
            <Checkbox
              label="Show maintenance jobs"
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
