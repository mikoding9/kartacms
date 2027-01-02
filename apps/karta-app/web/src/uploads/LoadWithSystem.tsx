/**
 * A load that failed because the file's coordinate system is unknown or wrong (D-281):
 * choose it, and the stored file is loaded again. Nothing is sent a second time.
 */
import { useState } from "react";
import { useSWRConfig } from "swr";
import { ApiError, api } from "../api/client.ts";
import type { Job } from "../api/types.ts";
import { Alert, Button } from "../ui/index.tsx";
import { SystemField, useSystemChoice } from "./CoordinateSystem.tsx";

export default function LoadWithSystem({ job }: { job: Pick<Job, "id" | "uploadId"> }) {
  const { mutate } = useSWRConfig();
  const system = useSystemChoice();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    if (system.srid === undefined) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await api<{ job: Job }>(`/api/jobs/${job.id}/retry`, {
        method: "POST",
        body: { sourceSrid: system.srid },
      });
      await mutate(`/api/jobs/${job.id}`, answer, { revalidate: false });
      // The lists of jobs, and the upload's page, show it too.
      await mutate(
        (key) =>
          typeof key === "string" &&
          (/^\/api\/(jobs|uploads)(\?|$)/.test(key) || key === `/api/uploads/${job.uploadId}`),
      );
    } catch (cause) {
      if (system.refuse(cause)) return;
      setError(cause instanceof ApiError ? cause.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="space-y-3"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void load();
      }}
    >
      <SystemField {...system.field} />
      {error && <Alert title="The file could not be loaded again">{error}</Alert>}
      <Button type="submit" variant="primary" busy={busy} disabled={system.srid === undefined}>
        Load with this system
      </Button>
    </form>
  );
}
