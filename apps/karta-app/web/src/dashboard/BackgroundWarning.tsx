import { Time } from "../activity/shared.tsx";
import { APP_NAME } from "../brand/name.ts";
import { useBackgroundStatus } from "../notifications/background.ts";
import { Alert } from "../ui/index.tsx";

/** Tells admins that the background work or the worker stands still, and what to check (D-185, D-239). */
export function BackgroundWarning() {
  const { data: status } = useBackgroundStatus();
  if (status?.workerStalled) return <WorkerWarning seenAt={status.workerSeenAt} />;
  if (!status?.stalled) return null;
  const { lastRoundAt } = status;
  return (
    <Alert
      tone="warning"
      title={lastRoundAt ? "Background work has stopped" : "Background work has never started"}
    >
      <p>
        {lastRoundAt && (
          <>
            It last ran on <Time iso={lastRoundAt} />.{" "}
          </>
        )}
        Until it runs, layers don't reload on their schedules, and webhook messages and the clean-up
        of old files may wait too. Nothing is lost, and maps and layers stay available.
      </p>
      <p className="mt-2">
        For whoever runs the server: {APP_NAME} needs a running karta-app with the role{" "}
        <code>background</code> or <code>all</code> (<code>KARTA_SERVER_ROLE</code>). Check that it
        runs and can reach the database; its log says what is wrong.
      </p>
    </Alert>
  );
}

/** Nothing takes the jobs: they stay "Queued", which alone doesn't say why. */
function WorkerWarning({ seenAt }: { seenAt: string | null }) {
  return (
    <Alert
      tone="warning"
      title={seenAt ? "The worker has stopped" : "The worker has never started"}
    >
      <p>
        {seenAt && (
          <>
            It was last there on <Time iso={seenAt} />.{" "}
          </>
        )}
        Until it runs, uploads, map tiles, exports and other jobs stay queued. They start by
        themselves once it is back. Jobs that wait for a day or longer may fail, and can be retried.
        Maps and layers stay available.
      </p>
      <p className="mt-2">
        For whoever runs the server: check that <code>karta-worker</code> runs and can reach the
        database; its log says what is wrong.
      </p>
    </Alert>
  );
}
