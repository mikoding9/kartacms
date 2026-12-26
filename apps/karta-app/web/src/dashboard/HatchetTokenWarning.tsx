import { Time } from "../activity/shared.tsx";
import { useHealth } from "../api/health.ts";
import { APP_NAME } from "../brand/name.ts";
import { Alert } from "../ui/index.tsx";

/** Tells admins that Hatchet's token ends, and how to renew it (D-223). */
export function HatchetTokenWarning() {
  const notice = useHealth().data?.hatchetToken;
  if (!notice) return null;
  const expired = notice.status === "expired";
  return (
    <Alert
      tone="warning"
      title={
        expired
          ? `${APP_NAME}'s access to Hatchet has ended`
          : `${APP_NAME}'s access to Hatchet ends soon`
      }
    >
      <p>
        {expired ? "It ended on " : "It ends on "}
        <Time iso={notice.expiresAt} />. Without it, uploads aren't loaded, and exports, schedules
        and webhooks stop. Maps and layers stay available.
      </p>
      <p className="mt-2">
        For whoever runs the server: Hatchet is the service that starts this work, and{" "}
        <code>HATCHET_CLIENT_TOKEN</code> needs a new token. Run{" "}
        <code>deploy/hatchet/create-token.sh --force</code>, then <code>docker compose up -d</code>.
        With Hatchet Cloud, make the token in its dashboard and put it in <code>.env</code>.
      </p>
    </Alert>
  );
}
