/**
 * What is a person's alone (D-197): what goes when they are deleted together
 * with their data. `GET /api/users/:id/data` shows it and the deletion
 * (deletion.ts) works through it, so the two can't disagree. Only reads.
 *
 * A layer goes when the person's own team manages it (`teams.personal_user_id`,
 * D-195, never its name) and no other team does. A file goes when it is that
 * team's and nothing that stays uses it. A map goes when the person owns it.
 */
import { createHash } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import type { DbOrTx } from "../jobs/service.js";
import { approvalKey } from "./approval.js";

export interface LayerThatGoes {
  id: string;
  slug: string;
  title: string;
  /** `public`: its addresses stop working for everyone. */
  visibility: "public" | "private";
  /** A registered table stays where it is; only the layer goes. */
  sourceType: "postgis_table" | "upload" | "remote";
  /** Other teams that read it and lose it, by name. */
  readers: string[];
}

export interface MapThatGoes {
  id: string;
  slug: string;
  title: string;
  /** `public`: its address, also embedded in other sites, stops working. */
  visibility: "public" | "private";
  /** Map keys that still work, and stop working. */
  keys: number;
  /** Other teams it is shared with, by name. */
  teams: string[];
}

export interface FileThatGoes {
  id: string;
  filename: string;
  size: number;
  /** It is still being sent; it is aborted. */
  pending: boolean;
}

export interface LayerThatStays {
  id: string;
  slug: string;
  title: string;
  /** `managed`: another team manages it too, or instead. `unmanaged`: no team does. */
  reason: "managed" | "unmanaged";
  /** The other teams that manage it, by name. */
  teams: string[];
}

export interface MapOfOthers {
  id: string;
  slug: string;
  title: string;
  /** Null: nobody's any more. */
  owner: { id: string; name: string } | null;
  /** The layers it loses. */
  layers: { id: string; title: string }[];
}

/** `GET /api/users/:id/data`. */
export interface PersonDataJson {
  /** A deletion with the data has begun and is not finished: the account is disabled. */
  started: boolean;
  /** Their personal team, and how many other people are in it. */
  team: { id: string; name: string; otherMembers: number } | null;
  layers: LayerThatGoes[];
  maps: MapThatGoes[];
  files: FileThatGoes[];
  fileBytes: number;
  /** Photos and PDFs on the features of the layers that go. */
  attachments: { count: number; bytes: number };
  /** Empty layers and files that a job is making into layers now. */
  loading: number;
  /** Export files of theirs that can still be downloaded. */
  exports: number;
  /** Personal API keys. */
  keys: number;
  stays: LayerThatStays[];
  otherMaps: MapOfOthers[];
  /** Names what goes: a deletion sends it back. */
  fingerprint: string;
}

/** What the deletion needs beside it. */
export interface PersonData extends Omit<PersonDataJson, "layers" | "files"> {
  layers: (LayerThatGoes & { uploadId: string | null; scheduled: boolean })[];
  files: (FileThatGoes & { scheduleLayerId: string | null })[];
  /** The other people in the team, by id. */
  members: string[];
  /** Who else can see what goes, see `publicMark` and `shareMark`. */
  open: string[];
  /** Jobs under way that will give the team new layers. */
  jobs: { id: string; uploadId: string | null }[];
}

/** An interface as a row that `execute` can answer. */
type Row<T> = { [K in keyof T]: T[K] };

/** A map of someone else's and a layer that goes, as one text. */
export const useOf = (mapId: string, layerId: string): string => `${mapId}:${layerId}`;

/** A layer or a map is public. */
export const publicMark = (id: string): string => `public:${id}`;
/** A team that isn't the person's own has a map shared with it, or may read a layer. */
export const shareMark = (id: string, teamId: string): string => `share:${id}:${teamId}`;

/** The team manages the layer, and no other does. False without a team. */
const isAlone = (layer: SQL, teamId: string | null): SQL => sql`(
  exists (select 1 from karta.permissions am where am.layer_id = ${layer}
    and am.action = 'manage' and am.team_id = ${teamId}::uuid)
  and not exists (select 1 from karta.permissions am where am.layer_id = ${layer}
    and am.action = 'manage' and am.team_id <> ${teamId}::uuid))`;

/**
 * The file is the team's, and neither a layer that stays was made from it nor
 * is a job loading it into one, nor did the schedule of one fetch it. An
 * aborted upload has no file any more.
 */
const fileGoesSql = (teamId: string | null): SQL => sql`(
  u.team_id = ${teamId}::uuid and not u.for_attachments and u.status <> 'aborted'
  and not exists (select 1 from karta.layers fl
    where fl.upload_id = u.id and not ${isAlone(sql`fl.id`, teamId)})
  and not exists (select 1 from karta.layers fl
    where fl.id = u.schedule_layer_id and not ${isAlone(sql`fl.id`, teamId)})
  and not exists (select 1 from karta.jobs fj
    join karta.layers fl on fl.id = fj.layer_id
    where fj.upload_id = u.id and fj.status in ('queued', 'running')
      and fj.type <> 'drop_uploaded_table' and not ${isAlone(sql`fl.id`, teamId)}))`;

/** The other teams with any permission on the layer, by id. */
const layerShares = (layer: SQL, teamId: string | null): SQL => sql`array(
  select distinct sp.team_id::text from karta.permissions sp
  where sp.layer_id = ${layer} and sp.team_id is distinct from ${teamId}::uuid)`;

/** The maps of other people, or of nobody, that show the layer. */
const othersMaps = (layer: SQL, userId: string): SQL => sql`
  from karta.map_layers oml join karta.maps om on om.id = oml.map_id
  where oml.layer_id = ${layer} and om.owner_id is distinct from ${userId}::uuid`;

/** One layer as it is now, for the deletion, which holds its lock. */
export async function layerNow(
  tx: DbOrTx,
  of: { userId: string; teamId: string | null; layerId: string },
): Promise<{ goes: boolean; uses: string[]; open: string[] }> {
  const id = sql`${of.layerId}::uuid`;
  const { rows } = await tx.execute<{
    goes: boolean;
    isPublic: boolean;
    shares: string[];
    maps: string[];
  }>(sql`
    select ${isAlone(id, of.teamId)} as goes,
      exists (select 1 from karta.layers l where l.id = ${id} and l.visibility = 'public')
        as "isPublic",
      ${layerShares(id, of.teamId)} as shares,
      array(select om.id::text ${othersMaps(id, of.userId)}) as maps`);
  const row = rows[0];
  return {
    goes: row?.goes === true,
    uses: (row?.maps ?? []).map((m) => useOf(m, of.layerId)),
    open: [
      ...(row?.isPublic ? [publicMark(of.layerId)] : []),
      ...(row?.shares ?? []).map((team) => shareMark(of.layerId, team)),
    ],
  };
}

/** Who else can see a map now, for the deletion, which holds its lock. */
export async function mapOpenNow(
  tx: DbOrTx,
  teamId: string | null,
  map: { id: string; visibility: "public" | "private" },
): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select mt.team_id as id from karta.map_teams mt
    where mt.map_id = ${map.id}::uuid and mt.team_id is distinct from ${teamId}::uuid`);
  return [
    ...(map.visibility === "public" ? [publicMark(map.id)] : []),
    ...rows.map((t) => shareMark(map.id, t.id)),
  ];
}

/** Whether a file still goes, for the deletion, which holds its lock. */
export async function fileGoesNow(
  tx: DbOrTx,
  teamId: string | null,
  uploadId: string,
): Promise<boolean> {
  const { rows } = await tx.execute<{ goes: boolean }>(sql`
    select ${fileGoesSql(teamId)} as goes from karta.uploads u where u.id = ${uploadId}::uuid`);
  return rows[0]?.goes === true;
}

/**
 * The open jobs that the deletion cancels: on layers and files that go, those
 * that make layers for the team, and the person's exports. Not those that tidy
 * up after a layer. `layerId`: the job goes only if this layer still does; none
 * for their exports, which end whatever becomes of the layer.
 */
export async function openJobs(
  tx: DbOrTx,
  data: Pick<PersonData, "layers" | "files" | "jobs">,
  userId: string,
): Promise<{ id: string; layerId: string | null }[]> {
  const layers = data.layers.map((l) => l.id);
  const { rows } = await tx.execute<{ id: string; layerId: string | null }>(sql`
    select j.id, case when exists (select 1 from karta.exports e
      where e.job_id = j.id and e.requested_by = ${userId}::uuid) then null else j.layer_id end
      as "layerId"
    from karta.jobs j
    where j.status in ('queued', 'running')
      and j.type not in ('drop_uploaded_table', 'tile_cache_purge', 'cleanup')
      and (j.layer_id = any(${sql.param(layers)}::uuid[])
        or j.upload_id = any(${sql.param(data.files.map((f) => f.id))}::uuid[])
        or j.id = any(${sql.param(data.jobs.map((j) => j.id))}::uuid[])
        or exists (select 1 from karta.exports e
          where e.job_id = j.id and e.requested_by = ${userId}::uuid))
    order by j.created_at, j.id`);
  return rows;
}

/** Of these layers, those that one of these jobs made. */
export async function madeByJobs(
  tx: DbOrTx,
  layerIds: readonly string[],
  jobIds: readonly string[],
): Promise<Set<string>> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select l.id from unnest(${sql.param([...layerIds])}::uuid[]) as l(id)
    where exists (select 1 from karta.jobs j where j.id = any(${sql.param([...jobIds])}::uuid[])
      and (j.layer_id = l.id
        or coalesce(j.result -> 'layer_ids', '[]'::jsonb) @> jsonb_build_array(l.id::text)))`);
  return new Set(rows.map((r) => r.id));
}

/**
 * What goes, by id, and who else has it now: what an admin agreed to, whatever
 * it is called by now. Also whether a deletion had begun: what someone saw of
 * one never begins it again once an admin has ended it.
 */
function fingerprintOf(userId: string, data: Omit<PersonData, "fingerprint">): string {
  const ids = (list: { id: string }[]) => list.map((x) => x.id).sort();
  const uses = data.otherMaps.flatMap((m) => m.layers.map((l) => useOf(m.id, l.id))).sort();
  const { started, team, layers, maps, files, jobs, members, open } = data;
  return createHash("sha256")
    .update(
      JSON.stringify([
        userId,
        started,
        team?.id ?? null,
        ids(layers),
        ids(maps),
        ids(files),
        ids(jobs),
        uses,
        [...members].sort(),
        [...open].sort(),
      ]),
    )
    .digest("base64url");
}

/** What goes with the person, and what stays although it is their team's. */
export async function personData(tx: DbOrTx, userId: string): Promise<PersonData> {
  const id = sql`${userId}::uuid`;
  const teams = await tx.execute<{ id: string; name: string; members: string[] }>(sql`
    select t.id, t.name, array(select m.user_id::text from karta.team_members m
      where m.team_id = t.id and m.user_id <> ${id}) as members
    from karta.teams t where t.personal_user_id = ${id}`);
  const approval = await tx.execute(sql`
    select 1 from karta.instance_settings where key = ${approvalKey(userId)}`);
  const [own] = teams.rows;
  const members = own?.members ?? [];
  const team = own ? { id: own.id, name: own.name, otherMembers: members.length } : null;
  const teamId = team?.id ?? null;
  const ours = sql`${teamId}::uuid`;
  const teamNames = (action: string) => sql`array(
    select t.name from karta.permissions p join karta.teams t on t.id = p.team_id
    where p.layer_id = l.id and p.action = ${action}::karta.permission_action
      and p.team_id <> ${ours} order by lower(t.name), t.id)`;

  // Those the team manages, and those made from its files.
  const layers = await tx.execute<
    Row<PersonData["layers"][number] & { goes: boolean; managers: string[]; shares: string[] }>
  >(sql`
    select l.id, l.slug, l.title, l.visibility, l.source_type as "sourceType", l.upload_id as "uploadId",
      exists (select 1 from karta.layer_schedules s where s.layer_id = l.id) as scheduled,
      ${isAlone(sql`l.id`, teamId)} as goes,
      ${teamNames("manage")} as managers, ${teamNames("read")} as readers,
      ${layerShares(sql`l.id`, teamId)} as shares
    from karta.layers l left join karta.uploads u on u.id = l.upload_id
    where u.team_id = ${ours} or exists (select 1 from karta.permissions p
      where p.layer_id = l.id and p.team_id = ${ours} and p.action = 'manage')
    order by lower(l.title), l.id`);
  const going = layers.rows.filter((l) => l.goes);
  const goingIds = sql`${sql.param(going.map((l) => l.id))}::uuid[]`;

  const files = await tx.execute<
    Row<Omit<PersonData["files"][number], "size"> & { size: string | number }>
  >(sql`
    select u.id, u.filename, u.size, u.status = 'pending' as pending,
      u.schedule_layer_id as "scheduleLayerId"
    from karta.uploads u where ${fileGoesSql(teamId)}
    order by lower(u.filename), u.id`);
  const maps = await tx.execute<Row<MapThatGoes & { shares: string[] }>>(sql`
    select m.id, m.slug, m.title, m.visibility,
      (select count(*)::int from karta.api_keys k where k.map_id = m.id
        and k.revoked_at is null and (k.expires_at is null or k.expires_at > now())) as keys,
      array(select t.name from karta.map_teams mt join karta.teams t on t.id = mt.team_id
        where mt.map_id = m.id and t.id is distinct from ${ours}
        order by lower(t.name), t.id) as teams,
      array(select mt.team_id::text from karta.map_teams mt
        where mt.map_id = m.id and mt.team_id is distinct from ${ours}) as shares
    from karta.maps m where m.owner_id = ${id}
    order by lower(m.title), m.id`);
  const otherMaps = await tx.execute<Row<MapOfOthers>>(sql`
    select m.id, m.slug, m.title,
      case when o.id is null then null else json_build_object('id', o.id, 'name', o.name) end
        as owner,
      (select json_agg(json_build_object('id', l.id, 'title', l.title) order by lower(l.title), l.id)
        from karta.map_layers ml join karta.layers l on l.id = ml.layer_id
        where ml.map_id = m.id and l.id = any(${goingIds})) as layers
    from karta.maps m left join karta.users o on o.id = m.owner_id
    where m.owner_id is distinct from ${id} and exists (select 1 from karta.map_layers ml
      where ml.map_id = m.id and ml.layer_id = any(${goingIds}))
    order by lower(m.title), m.id`);
  const jobs = await tx.execute<Row<PersonData["jobs"][number]>>(sql`
    select j.id, j.upload_id as "uploadId" from karta.jobs j
    where j.status in ('queued', 'running')
      and j.type in ('vector_ingest', 'raster_build', 'layer_create', 'recipe_run')
      and lower(j.payload ->> 'team_id') = ${teamId}::text
    order by j.id`);
  const counts = await tx.execute<{
    photos: number;
    bytes: string | number;
    exports: number;
    keys: number;
  }>(sql`
    select (select count(*)::int from karta.attachments a
        where a.layer_id = any(${goingIds}) and a.deleted_at is null) as photos,
      (select coalesce(sum(a.size + a.versions_size), 0) from karta.attachments a
        where a.layer_id = any(${goingIds}) and a.deleted_at is null) as bytes,
      (select count(*)::int from karta.exports e
        where e.requested_by = ${id} and e.expires_at > now()) as exports,
      (select count(*)::int from karta.api_keys k
        where k.user_id = ${id} and k.kind = 'personal' and k.revoked_at is null) as keys`);
  const n = counts.rows[0];

  const data: Omit<PersonData, "fingerprint"> = {
    started: approval.rows.length > 0,
    team,
    layers: going.map(({ goes: _, managers: __, shares: ___, ...layer }) => layer),
    maps: maps.rows.map(({ shares: _, ...map }) => map),
    files: files.rows.map((f) => ({ ...f, size: Number(f.size) })),
    fileBytes: files.rows.reduce((sum, f) => sum + Number(f.size), 0),
    attachments: { count: n?.photos ?? 0, bytes: Number(n?.bytes ?? 0) },
    loading: jobs.rows.length,
    exports: n?.exports ?? 0,
    keys: n?.keys ?? 0,
    stays: layers.rows
      .filter((l) => !l.goes)
      .map(({ id, slug, title, managers }) => ({
        id,
        slug,
        title,
        reason: managers.length > 0 ? "managed" : "unmanaged",
        teams: managers,
      })),
    otherMaps: otherMaps.rows,
    jobs: jobs.rows,
    members,
    open: [
      ...[...going, ...maps.rows]
        .filter((x) => x.visibility === "public")
        .map((x) => publicMark(x.id)),
      ...[...going, ...maps.rows].flatMap((x) => x.shares.map((other) => shareMark(x.id, other))),
    ],
  };
  return { ...data, fingerprint: fingerprintOf(userId, data) };
}
