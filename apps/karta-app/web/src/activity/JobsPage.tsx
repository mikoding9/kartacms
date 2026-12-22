import { useId, useState } from "react";
import { Link } from "wouter";
import type { Job } from "../api/types.ts";
import { Alert, EmptyState, PageHeader, Spinner } from "../ui/index.tsx";
import {
  excerpt,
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
                <Link
                  href={`/activity/jobs/${job.id}`}
                  className="font-medium text-link hover:underline"
                >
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

/**
 * Activity › Jobs: background work, newest first; refreshes while any job is queued or running.
 * Maintenance jobs (tile-cache purges, cleanups) are hidden unless asked for (D-076, D-081).
 */
export function JobsPage() {
  const [maintenance, setMaintenance] = useState(false);
  const checkboxId = useId();
  const { data, error, isLoading } = usePolledSWR<{ jobs: Job[] }>(
    maintenance ? "/api/jobs?maintenance=true" : "/api/jobs",
    jobsRefreshInterval,
  );

  return (
    <div>
      <PageHeader
        title="Jobs"
        description="Background work such as loading uploaded files. The list updates while jobs run."
      />
      <div className="mb-4 flex items-center gap-2">
        <input
          id={checkboxId}
          type="checkbox"
          checked={maintenance}
          onChange={(event) => setMaintenance(event.target.checked)}
          className="size-4 accent-primary-600"
        />
        <label htmlFor={checkboxId} className="text-sm text-neutral-800">
          Show maintenance jobs
        </label>
      </div>
      {isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading jobs" />
        </div>
      ) : error && !data ? (
        <Alert title="The jobs could not be loaded">{error.message}</Alert>
      ) : !data || data.jobs.length === 0 ? (
        <EmptyState title="No jobs yet">
          Jobs appear here when you upload a file or delete an uploaded layer.
        </EmptyState>
      ) : (
        <JobsTable jobs={data.jobs} caption="Jobs" />
      )}
    </div>
  );
}
