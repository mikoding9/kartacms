/** No log may hold a query's values (D-223). */
import { DrizzleQueryError } from "drizzle-orm/errors";
import { DatabaseError } from "pg";
import { describe, expect, it } from "vitest";
import { authLogger } from "./auth/log.js";
import { errorForLog, reason, reasons } from "./reason.js";

function dbError(message: string, fields: Partial<DatabaseError> = {}): DrizzleQueryError {
  const cause = Object.assign(new DatabaseError(message, 1, "error"), fields);
  return new DrizzleQueryError("select $1", ["s3cr3t-token", "ada@example.org"], cause);
}
const duplicate = dbError('duplicate key value violates unique constraint "users_email_key"', {
  code: "23505",
  constraint: "users_email_key",
  detail: "Key (email)=(ada@example.org) already exists.",
});
const secret = /s3cr3t|ada@example|select \$1/;

describe("what a log says of an error", () => {
  it("is the driver's reason, never the query or its values", () => {
    expect(reason(duplicate)).toBe(
      'duplicate key value violates unique constraint "users_email_key"',
    );
    expect(reason(new Error("Saving failed", { cause: duplicate }))).toBe(reason(duplicate));
    expect(reason(new DrizzleQueryError("select $1", ["s3cr3t"]))).toBe("A query failed.");
    expect(reason(new Error("Oh: Failed query: select 1\nparams: s3cr3t"))).toBe(
      "Oh: A query failed.",
    );
    expect(reasons(new Error("Saving failed", { cause: duplicate }))).toEqual([
      "Saving failed",
      reason(duplicate),
    ]);
  });

  it("leaves out a value that the database repeats", () => {
    const uuid = { code: "22P02" };
    expect(reason(dbError('invalid input syntax for type uuid: "s3cr3t"', uuid))).toBe(
      "invalid input syntax for type uuid: …",
    );
    expect(
      reason(dbError('value "s3"cr3t" is out of range for type integer', { code: "22003" })),
    ).toBe("value … is out of range for type integer");
  });

  it("says something of whatever is thrown", () => {
    expect(reason("plain")).toBe("plain");
    expect(reason(undefined)).toBe("undefined");
    const refused = Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" });
    expect(reason(new TypeError("fetch failed", { cause: refused }))).toBe("ECONNREFUSED");
    const round = new Error("round");
    round.cause = round;
    expect(reason(round)).toBe("round");
  });

  it("has the place in the code, and what names the fault", () => {
    const text = errorForLog(duplicate);
    expect(text).toMatch(/^Error: duplicate key .*\(23505, users_email_key\)\n\s+at /);
    expect(text).not.toMatch(secret);
    const wrapped = errorForLog(
      Object.assign(new Error("Outer", { cause: duplicate }), { config: { token: "s3cr3t" } }),
    );
    expect(wrapped).toMatch(/^Error: Outer: duplicate key/);
    expect(wrapped).not.toMatch(secret);
  });

  it("holds for better-auth", () => {
    const lines: string[] = [];
    const { logger, onAPIError } = authLogger((line) => lines.push(line));
    logger.log("error", "Failed to delete session", duplicate, { token: "s3cr3t" });
    logger.log("error", duplicate.message);
    onAPIError.onError(duplicate);
    onAPIError.onError(Object.assign(new Error("Wrong"), { statusCode: 401 }));
    expect(lines).toEqual([
      "sign-in: Failed to delete session: duplicate key value violates unique constraint " +
        '"users_email_key"',
      "sign-in: A query failed.",
      expect.stringMatching(/^sign-in: Error: duplicate key/),
    ]);
    expect(lines.join()).not.toMatch(secret);
  });
});
