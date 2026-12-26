/**
 * The names of people in answers (D-220): `{ id, name }`, with a name only
 * where the caller may see it. The list of people is for admins, so an admin
 * sees every name, and anyone else only their own.
 */
import { inArray } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

/** A person as answers name them. Null instead of it: nobody, or someone who was deleted. */
export interface PersonRef {
  id: string;
  /** Null when the caller may not see it. */
  name: string | null;
}

type Reader = Pick<CurrentUser, "id" | "name" | "isAdmin">;

/** Fills in, on the given objects, the names that the caller may see. */
export type NamePeople = (
  reader: Reader,
  people: readonly (PersonRef | null | undefined)[],
) => Promise<void>;

/** A person whose name isn't read yet; `NamePeople` fills it in. */
export const personRef = (id: string | null): PersonRef | null =>
  id === null ? null : { id, name: null };

/** At most one query for an answer, and none for who isn't an admin. */
export function createNamePeople(db: Db): NamePeople {
  return async (reader, people) => {
    await nameOwn(reader, people);
    if (!reader.isAdmin) return;
    const others = people.filter((p) => p != null && p.name === null) as PersonRef[];
    if (others.length === 0) return;
    const u = schema.users;
    const rows = await db
      .select({ id: u.id, name: u.name })
      .from(u)
      .where(inArray(u.id, [...new Set(others.map((p) => p.id))]));
    const names = new Map(rows.map((r) => [r.id, r.name]));
    for (const person of others) person.name = names.get(person.id) ?? null;
  };
}

/** The caller's own name only: what a route does without the names of others. */
export const nameOwn: NamePeople = async (reader, people) => {
  for (const person of people) if (person?.id === reader.id) person.name = reader.name;
};
