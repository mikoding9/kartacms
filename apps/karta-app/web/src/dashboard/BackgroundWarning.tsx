import { Time } from "../activity/shared.tsx";
import { APP_NAME } from "../brand/name.ts";
import { useBackgroundStatus } from "../notifications/background.ts";
import { Alert } from "../ui/index.tsx";

/** Tells admins that the background work stands still, and what to check (D-185). */
export function BackgroundWarning() {
  const status = useBackgroundStatus();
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
        <code>background</code> or <code>all</code> (<code>KARTA_SERVER_ROLE</code>), and Hatchet,
        the service that starts this work. Check that both run and can reach each other; the log of
        that karta-app says what is wrong.
      </p>
    </Alert>
  );
}
