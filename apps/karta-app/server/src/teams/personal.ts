/**
 * A team of one's own (D-195): made with an account that sign-in makes, so the
 * person has a place to upload to. `teams.personal` marks it, and
 * `personal_user_id` says whose; otherwise it is a team like any other.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { addTo } from "./members.js";
import { MAX_TEAM_NAME } from "./service.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The name with a number after it when there is one, never longer than a team's name may be. */
export function numbered(name: string, n: number): string {
  const suffix = n > 1 ? ` ${n}` : "";
  // By whole characters: half of an emoji is not text PostgreSQL takes.
  let kept = "";
  for (const char of name.trim() || "Personal") {
    if (kept.length + char.length + suffix.length > MAX_TEAM_NAME) break;
    kept += char;
  }
  return kept.trimEnd() + suffix;
}

/** Names tried one after the other; past these the number is a random one. */
const IN_ORDER = 20;

/** Makes the person's team, named after them, with them as its only member. */
export async function makePersonalTeam(
  tx: Tx,
  userId: string,
  /** Whether it may make its layers and maps public (D-208). */
  canMakePublic = false,
): Promise<string> {
  const [person] = await tx
    .select({ name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  if (!person) throw new Error("The person is not there.");
  // Without a name, the account has the address for one. Others can see a team's name.
  const name = person.name.includes("@") ? "" : person.name;
  for (let n = 1; n <= IN_ORDER + 5; n++) {
    const number = n <= IN_ORDER ? n : 1000 + Math.floor(Math.random() * 1e9);
    // Waits for another transaction that is taking the same name.
    const [team] = await tx
      .insert(schema.teams)
      .values({
        name: numbered(name, number),
        personal: true,
        personalUserId: userId,
        canMakePublic,
      })
      .onConflictDoNothing()
      .returning({ id: schema.teams.id });
    if (team) {
      await addTo(tx, userId, [team.id], null);
      return team.id;
    }
  }
  throw new Error("No free name for the person's team.");
}
