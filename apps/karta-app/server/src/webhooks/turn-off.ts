/**
 * Turning off what a person set up, with the change that ends their being an
 * admin (D-224). Karta only does it when asked: others may need the webhooks.
 */
import { and, eq } from "drizzle-orm";
import type { AuditEntry, AuditService } from "../audit/service.js";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";

/** The admin who asks, for the audit log. */
export interface TurningOff {
  id: string;
  email: string;
  key?: AuditEntry["key"];
}

/**
 * Turns off the person's webhooks that are on, each with its own audit entry, in
 * the caller's transaction. Call it before their row goes: `created_by` is null
 * after that. The sender marks what still waits as failed, as always.
 */
export async function turnOffWebhooksOf(
  tx: DbOrTx,
  audit: Pick<AuditService, "record">,
  person: { id: string; email: string },
  admin: TurningOff,
  method: "PATCH" | "DELETE",
): Promise<void> {
  const w = schema.webhooks;
  const off = await tx
    .update(w)
    .set({ enabled: false, updatedAt: new Date() })
    .where(and(eq(w.createdBy, person.id), eq(w.enabled, true)))
    .returning({ id: w.id, name: w.name });
  for (const { id, name } of off) {
    await audit.record(
      {
        actorId: admin.id,
        actorLabel: admin.email,
        action: "update",
        entityType: "webhook",
        entityId: id,
        title: name,
        method,
        route: "/api/users/:id",
        status: 200,
        details: { changed: ["enabled"], setUpBy: { id: person.id, email: person.email } },
        key: admin.key,
      },
      tx,
    );
  }
}
