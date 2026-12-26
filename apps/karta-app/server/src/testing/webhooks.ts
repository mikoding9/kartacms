import { expect } from "vitest";
import { WEBHOOK_EVENTS } from "../db/schema.js";

/** A layer or a map in a webhook message: these fields and no others. */
const subject = (id: unknown) => ({
  id,
  slug: expect.any(String),
  title: expect.any(String),
  visibility: expect.stringMatching(/^(private|public)$/),
});

/**
 * The body of a webhook message is promised (D-220), and each trigger writes its
 * own: checks that it has exactly the fields docs/webhooks.md names. The other
 * fields of `job.failed` are in webhooks/triggers.integration.test.ts.
 */
export function expectWebhookBody(row: {
  event: string;
  subject_id: string;
  // biome-ignore lint/suspicious/noExplicitAny: a message as it is in the database.
  payload: any;
}) {
  expect(WEBHOOK_EVENTS).toContain(row.event);
  const { payload } = row;
  expect(payload, row.event).toEqual({
    type: row.event,
    timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
    data: row.event === "job.failed" ? expect.anything() : subject(row.subject_id),
  });
  if (row.event === "job.failed" && payload.data.layer !== null) {
    expect(payload.data.layer).toEqual(subject(expect.any(String)));
  }
}
