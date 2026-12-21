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
    <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
      <table className="w-full text-left text-sm">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead className="border-b border-gray-200 bg-gray-50 text-xs font-medium tracking-wide text-gray-600 uppercase">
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
        <tbody className="divide-y divide-gray-100">
          {jobs.map((job) => (
            <tr key={job.id} className="hover:bg-gray-50">
              <td className="px-4 py-2.5">
                <Link
                  href={`/activity/jobs/${job.id}`}
                  className="font-medium text-blue-600 hover:underline"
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
              <td className="px-4 py-2.5 whitespace-nowrap text-gray-600">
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

/** Activity › Jobs: background work, newest first; refreshes while any job is queued or running. */
export function JobsPage() {
  const { data, error, isLoading } = usePolledSWR<{ jobs: Job[] }>(
    "/api/jobs",
    jobsRefreshInterval,
  );

  return (
    <div>
      <PageHeader
        title="Jobs"
        description="Background work such as loading uploaded files. The list updates while jobs run."
      />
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
