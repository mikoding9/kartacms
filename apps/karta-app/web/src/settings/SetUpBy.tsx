import type { Webhook } from "../api/types.ts";
import { Badge } from "../ui/index.tsx";

/** Who set a webhook up, marked when they are no active admin any more (D-224). */
export function SetUpBy({
  webhook: { createdBy, createdByActiveAdmin },
}: {
  webhook: Pick<Webhook, "createdBy" | "createdByActiveAdmin">;
}) {
  if (!createdBy) return <Badge tone="amber">Deleted person</Badge>;
  return (
    <span className="flex flex-wrap items-center gap-2">
      {createdBy.name}
      {!createdByActiveAdmin && <Badge tone="amber">No longer an active admin</Badge>}
    </span>
  );
}
