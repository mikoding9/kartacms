/**
 * Random worlds against a model (D-197): people, teams, layers, files, maps,
 * jobs and schedules at random, then a person deleted with their data, some of
 * the time with failures on the way. What the whole database, its tables and the
 * storage hold afterwards must be what a few plain rules over the drawn world
 * say, written apart from the queries in data.ts.
 *
 * `DELETION_MODEL_SECONDS` and `DELETION_MODEL_SEED` make it longer or repeat a run.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestTeam } from "../testing/people.js";
import { addPerson, addTeam } from "../testing/people.js";
import {
  type AddedFile,
  type AddedLayer,
  addFile,
  addJob,
  addLayer,
  addMap,
  addPersonWithTeam,
  addRegistered,
  afterCancel,
  type Bench,
  call,
  deleteWithData,
  dropTables,
  lookAt,
  openBench,
} from "../testing/person-worlds.js";
import { adminUrl } from "../testing/pg.js";

const SECONDS = Number(process.env.DELETION_MODEL_SECONDS ?? 8);
const SEED = Number(process.env.DELETION_MODEL_SEED ?? 1);

/** mulberry32: the same world for the same seed. */
function randomFrom(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    below: (n: number) => Math.floor(next() * n),
    chance: (p: number) => next() < p,
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T,
    some: <T>(list: readonly T[], p: number): T[] => list.filter(() => next() < p),
  };
}
type Random = ReturnType<typeof randomFrom>;

interface Person {
  id: string;
  own: TestTeam | null;
}
interface File extends AddedFile {
  team: string | null;
  status: string;
  /** The layer whose schedule fetched it. */
  fetchedFor: string | null;
}
interface Layer extends AddedLayer {
  registered: boolean;
  managers: string[];
  scheduled: boolean;
}
interface Load {
  id: string;
  file: File;
  /** Into this layer, or a new one of the team's. */
  into: Layer | null;
  team: string | null;
}
interface World {
  people: Person[];
  teams: string[];
  files: File[];
  layers: Layer[];
  maps: { id: string; owner: string | null; layers: string[] }[];
  loads: Load[];
}

async function draw(bench: Bench, random: Random): Promise<World> {
  const people: Person[] = [];
  const teams: TestTeam[] = [];
  for (let n = 2 + random.below(3); n > 0; n--) {
    if (random.chance(0.8)) {
      const { user, team } = await addPersonWithTeam(bench, "P");
      people.push({ id: user.id, own: team });
      teams.push(team);
    } else {
      const user = await addPerson(bench.testDb, `Q${crypto.randomUUID()}`, "publisher");
      people.push({ id: user.id, own: null });
    }
  }
  for (let n = 1 + random.below(2); n > 0; n--) {
    teams.push(await addTeam(bench.testDb, `Shared ${crypto.randomUUID()}`));
  }
  for (const team of teams) {
    for (const person of random.some(people, 0.3)) {
      await bench.sql(
        "insert into karta.team_members (team_id, user_id) values ($1, $2) on conflict do nothing",
        [team.id, person.id],
      );
    }
  }
  const anyTeam = () => (random.chance(0.1) ? null : random.pick(teams).id);
  const anyone = () => (random.chance(0.1) ? null : random.pick(people).id);

  const files: File[] = [];
  for (let n = random.below(8); n > 0; n--) {
    const team = anyTeam();
    const status = random.pick([
      "done",
      "done",
      "done",
      "uploaded",
      "failed",
      "pending",
      "aborted",
    ]);
    const multipart = status === "pending" && random.chance(0.5);
    files.push({
      ...(await addFile(bench, { team, by: anyone(), status, multipart })),
      team,
      status,
      fetchedFor: null,
    });
  }
  const ready = files.filter((f) => !["pending", "aborted"].includes(f.status));
  const layers: Layer[] = [];
  for (let n = random.below(9); n > 0; n--) {
    const registered = random.chance(0.25);
    const managers = random.chance(0.6)
      ? [random.pick(teams).id]
      : random.some(teams, 0.4).map((t) => t.id);
    const readers = random
      .some(teams, 0.2)
      .map((t) => t.id)
      .filter((t) => !managers.includes(t));
    const file = ready.length > 0 && random.chance(0.8) ? random.pick(ready) : null;
    const added = registered
      ? await addRegistered(bench, managers)
      : await addLayer(bench, { file, managers, readers });
    const scheduled = !registered && random.chance(0.3);
    if (scheduled) {
      await bench.sql(
        "insert into karta.layer_schedules (layer_id, url, every) values ($1, 'https://a.example', 'day')",
        [added.id],
      );
      const loaded = files.find((f) => f.id === file?.id && f.fetchedFor === null);
      if (loaded && random.chance(0.5)) {
        loaded.fetchedFor = added.id;
        await bench.sql("update karta.uploads set schedule_layer_id = $1 where id = $2", [
          added.id,
          loaded.id,
        ]);
      }
      if (random.chance(0.4)) {
        const team = random.chance(0.3) ? null : (managers[0] ?? null);
        const status = random.pick(["done", "failed", "pending"]);
        const fetched = await addFile(bench, { team, by: null, status, scheduleLayer: added.id });
        files.push({ ...fetched, team, status, fetchedFor: added.id });
      }
    }
    if (random.chance(0.2)) {
      await bench.sql("update karta.layers set visibility = 'public' where id = $1", [added.id]);
    }
    layers.push({ ...added, registered, managers, scheduled });
  }
  const maps: World["maps"] = [];
  for (let n = random.below(6); n > 0; n--) {
    const owner = anyone();
    const on = random.some(layers, 0.4).map((l) => l.id);
    const id = await addMap(bench, owner, on);
    if (random.chance(0.3)) {
      await bench.sql("update karta.maps set visibility = 'public' where id = $1", [id]);
    }
    for (const team of random.some(teams, 0.2)) {
      await bench.sql(
        "insert into karta.map_teams (map_id, team_id, grants) values ($1, $2, false)",
        [id, team.id],
      );
    }
    maps.push({ id, owner, layers: on });
  }
  const loads: Load[] = [];
  for (const file of random.some(ready, 0.5)) {
    const uploaded = layers.filter((l) => !l.registered);
    const into = uploaded.length > 0 && random.chance(0.5) ? random.pick(uploaded) : null;
    const id = await addJob(bench, {
      type: "vector_ingest",
      upload: file.id,
      payload: { upload_id: file.id, ...(into ? {} : { team_id: file.team }) },
      ...(into ? { layer: into.id } : {}),
    });
    loads.push({ id, file, into, team: file.team });
  }
  return { people, teams: teams.map((t) => t.id), files, layers, maps, loads };
}

/** Everything there is, as sorted lines. */
async function everything(bench: Bench): Promise<Set<string>> {
  const rows = await bench.sql(`
    select 'user ' || id as line from karta.users
    union all select 'team ' || id from karta.teams
    union all select 'member ' || team_id || ' ' || user_id from karta.team_members
    union all select 'layer ' || id || ' ' || coalesce(upload_id::text, '-') from karta.layers
    union all select 'may ' || layer_id || ' ' || team_id || ' ' || action::text from karta.permissions
    union all select 'schedule ' || layer_id from karta.layer_schedules
    union all select 'file ' || id || ' ' || coalesce(team_id::text, '-') from karta.uploads
      where status <> 'aborted'
    union all select 'map ' || id || ' ' || coalesce(owner_id::text, '-') from karta.maps
    union all select 'shares ' || map_id || ' ' || team_id from karta.map_teams
    union all select 'on map ' || map_id || ' ' || layer_id from karta.map_layers
    union all select 'running ' || id from karta.jobs where status in ('queued', 'running')
    union all select 'table ' || schemaname || '.' || tablename from pg_tables
      where schemaname in ('karta_data', 'city')
    union all select 'approval ' || key from karta.instance_settings`);
  const lines = rows.map((r) => r.line as string);
  for (const key of bench.api.storage.objects.keys()) lines.push(`object ${key}`);
  for (const key of bench.api.storage.multipart.values()) lines.push(`parts ${key}`);
  return new Set(lines);
}

/** The rules of D-197, over the drawn world. */
function whatGoes(world: World, person: Person) {
  const own = person.own?.id;
  const layers = world.layers.filter((l) => l.managers.length === 1 && l.managers[0] === own);
  const goes = new Set(layers.map((l) => l.id));
  const files = world.files.filter(
    (f) =>
      own !== undefined &&
      f.team === own &&
      f.status !== "aborted" &&
      world.layers.every((l) => (l.file?.id !== f.id && l.id !== f.fetchedFor) || goes.has(l.id)) &&
      world.loads.every((j) => j.file.id !== f.id || j.into === null || goes.has(j.into.id)),
  );
  const maps = world.maps.filter((m) => m.owner === person.id);
  const loads = world.loads.filter((j) =>
    j.into ? goes.has(j.into.id) : own !== undefined && j.team === own,
  );
  // The clean-up's: what the schedule of a layer that goes had fetched beside the file in use.
  const listed = new Set(files.map((f) => f.id));
  const swept = world.files.filter(
    (f) =>
      f.fetchedFor !== null &&
      !world.layers.some((l) => l.id === f.fetchedFor && !goes.has(l.id)) &&
      !listed.has(f.id) &&
      !["pending", "aborted"].includes(f.status) &&
      world.layers.every((l) => l.file?.id !== f.id) &&
      world.loads.every((j) => j.file.id !== f.id || loads.includes(j)),
  );
  const others = world.maps.some((m) => m.owner !== person.id && m.layers.some((l) => goes.has(l)));
  return { own, goes, layers, files: [...files, ...swept], maps, loads, others, shown: files };
}

function expectedAfter(before: Set<string>, world: World, person: Person): string[] {
  const { own, goes, layers, files, maps, loads } = whatGoes(world, person);
  const gone = new Set([
    person.id,
    own,
    ...goes,
    ...[...files, ...maps, ...loads].map((x) => x.id),
  ]);
  const tables = new Set(layers.filter((l) => !l.registered).map((l) => `karta_data.${l.table}`));
  const keys = new Set(files.map((f) => f.key));
  // A line goes with the first thing it names; a permission or a map's layer with either.
  return [...before]
    .filter((line) => {
      const [kind, a, b, c] = line.split(" ");
      if (kind === "table") return !tables.has(a as string);
      if (kind === "object" || kind === "parts") return !keys.has(a as string);
      if (kind === "on") return !gone.has(b as string) && !gone.has(c as string);
      if (kind === "may" || kind === "member" || kind === "shares")
        return !gone.has(a as string) && !gone.has(b as string);
      return !gone.has(a as string);
    })
    .map((line) =>
      // A file or a layer's file link that stays loses only a team that is gone.
      own && line.startsWith("file ") ? line.replace(own, "-") : line,
    )
    .sort();
}

/** The world after the deletion, for the next one. */
function without(world: World, person: Person): World {
  const { own, goes, files, maps, loads } = whatGoes(world, person);
  const drop = (list: { id: string }[]) => new Set(list.map((x) => x.id));
  const [f, m, j] = [drop(files), drop(maps), drop(loads)];
  return {
    people: world.people.filter((p) => p !== person),
    teams: world.teams.filter((t) => t !== own),
    files: world.files
      .filter((x) => !f.has(x.id))
      // The file of a deleted layer is one like any other from then on.
      .map((x) => ({
        ...x,
        team: x.team === own ? null : x.team,
        fetchedFor: world.layers.some((l) => goes.has(l.id) && l.file?.id === x.id)
          ? null
          : x.fetchedFor,
      })),
    layers: world.layers
      .filter((l) => !goes.has(l.id))
      .map((l) => ({ ...l, managers: l.managers.filter((t) => t !== own) })),
    maps: world.maps
      .filter((x) => !m.has(x.id))
      .map((x) => ({ ...x, layers: x.layers.filter((l) => !goes.has(l)) })),
    loads: world.loads.filter((x) => !j.has(x.id)),
  };
}

describe.skipIf(!adminUrl)("deleting a person, against a model (integration, D-197)", () => {
  let bench: Bench;
  beforeAll(async () => {
    bench = await openBench();
  });
  afterAll(() => bench?.close());

  it(
    "leaves exactly what the rules say",
    async () => {
      const until = Date.now() + SECONDS * 1000;
      const seen = {
        ...{ worlds: 0, deletions: 0, stops: 0, ended: 0, managed: 0, read: 0 },
        ...{ layers: 0, files: 0, others: 0 },
      };
      for (let seed = SEED * 1_000_000; Date.now() < until || seen.worlds === 0; seed++) {
        const random = randomFrom(seed);
        let world = await draw(bench, random);
        seen.worlds++;
        for (let n = 1 + random.below(2); n > 0; n--) {
          const person = random.pick(world.people);
          const label = `seed ${seed}, person ${person.id}`;
          const goes = whatGoes(world, person);
          let before = await everything(bench);
          const spell = () => (random.chance(0.3) ? person.id.toUpperCase() : person.id);
          let data = await lookAt(bench, spell());
          expect(new Set(data.files.map((f) => f.id)), label).toEqual(
            new Set(goes.shown.map((f) => f.id)),
          );
          expect(new Set(data.layers.map((l) => l.id)), label).toEqual(goes.goes);
          expect(data.otherMaps.length > 0, label).toBe(goes.others);

          /**
           * It may run between any two requests; also before each look, as it may take a file
           * whose schedule the deletion has ended, and what was shown must still be there.
           */
          const cleanUp = async () => {
            await bench.api.uploads.deleteLeftScheduled();
            await bench.api.uploads.deleteLateFiles();
          };
          // Now and then something fails, at any statement, a few times in a row.
          let failures = random.chance(0.5) ? 1 + random.below(3) : 0;
          /**
           * Another team comes to manage or read a layer that goes. From then on the rules
           * hold for the world as it is at that moment, with the jobs that still run in it.
           */
          let reads = false;
          const meddle = async () => {
            const layer = random.pick(goes.layers);
            const team = random.pick(world.teams.filter((t) => t !== goes.own));
            const manage = random.chance(0.6);
            for (const action of manage ? ["read", "manage"] : ["read"]) {
              await bench.sql(
                `insert into karta.permissions (layer_id, team_id, action)
                 values ($1, $2, $3::karta.permission_action) on conflict do nothing`,
                [layer.id, team, action],
              );
            }
            const now = await everything(bench);
            reads = !manage && !before.has(`may ${layer.id} ${team} read`);
            before = new Set([...now].filter((line) => !line.startsWith("approval ")));
            world = {
              ...world,
              layers: world.layers.map((l) =>
                l === layer && manage ? { ...l, managers: [...l.managers, team] } : l,
              ),
              loads: world.loads.filter((j) => now.has(`running ${j.id}`)),
            };
            seen[manage ? "managed" : "read"]++;
          };
          const meddling =
            goes.loads.length > 0 &&
            goes.layers.length > 0 &&
            world.teams.length > 1 &&
            random.chance(0.5)
              ? afterCancel(bench, meddle, 1 + random.below(goes.loads.length))
              : undefined;
          // And now and then an admin enables the person while jobs are being cancelled.
          const enabling =
            !meddling && goes.loads.length > 0 && random.chance(0.7)
              ? afterCancel(
                  bench,
                  () => call(bench, "PATCH", `/users/${spell()}`, { status: "active" }),
                  1 + random.below(goes.loads.length),
                )
              : undefined;
          let goOn = false;
          /** After a second look, until an answer says that its deletion has begun. */
          let unsure = false;
          let ended = false;
          for (;;) {
            await cleanUp();
            bench.statements.reset();
            const at = failures > 0 ? 1 + random.below(120) : 0;
            bench.statements.before = (text, i) => {
              if (i === at && !/^rollback/i.test(text)) throw new Error("a statement failed");
            };
            const { status, json } = await deleteWithData(bench, spell(), data.fingerprint, {
              others: goes.others,
              goOn,
            });
            bench.statements.reset();
            if (status === 200 || json?.error === "user_not_found") break;
            const enabled = enabling?.happened() === true && !ended;
            if (json?.error === "deletion_ended") {
              // Ended by the admin, or never begun, as the first request failed too early.
              expect(enabled || goOn, label).toBe(true);
              const [now] = await bench.sql("select status::text from karta.users where id = $1", [
                person.id,
              ]);
              expect(now?.status, label).toBe("active");
              const more = await deleteWithData(bench, spell(), data.fingerprint, {
                others: goes.others,
                goOn: true,
              });
              expect(more.json.error, label).toBe("deletion_ended");
              if (enabled) {
                ended = true;
                seen.ended++;
              }
              await cleanUp();
              data = await lookAt(bench, spell());
              expect(data.started, label).toBe(false);
              goOn = false;
              continue;
            }
            if (json?.error === "deletion_stopped") unsure = false;
            if (json?.error === "data_changed" && (reads || (unsure && goOn))) {
              // Shared since: an admin looks again. Or their request after such a look failed
              // before it was stored, so there is nothing of it to go on with.
              reads = false;
              unsure = true;
              await cleanUp();
              data = await lookAt(bench, spell());
              expect(data.started, label).toBe(true);
              goOn = false;
              continue;
            }
            goOn = true;
            expect(failures, `${label}: ${status} ${JSON.stringify(json)}`).toBeGreaterThan(0);
            failures--;
            seen.stops++;
          }
          enabling?.restore();
          meddling?.restore();
          await dropTables(bench);
          await bench.api.uploads.deleteLeftScheduled();
          expect([...(await everything(bench))].sort(), label).toEqual(
            expectedAfter(before, world, person),
          );
          seen.deletions++;
          seen.layers += goes.layers.length;
          seen.files += goes.files.length;
          if (goes.others) seen.others++;
          world = without(world, person);
        }
      }
      console.log(`deletion model, seed ${SEED}: ${JSON.stringify(seen)}`);
    },
    (SECONDS + 60) * 1000,
  );
});
