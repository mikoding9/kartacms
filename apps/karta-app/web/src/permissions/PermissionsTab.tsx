/**
 * Layer detail › Permissions (/layers/:id/permissions, admins): what each
 * team reads of the layer, none, the whole layer, or the rows a rule
 * matches (D-083, D-084), with the rule builder, and a preview of the layer
 * as a team. Row rules are offered only while the server allows them (live,
 * private, vector, no build running: D-086). Export (D-099), edit (D-125) and
 * manage (D-169) are saved per team beside read. Before a row rule is stored,
 * the public maps that show the layer whole to everyone are named, with the
 * offer to make them private in the same step (D-225).
 */
import { attributeKind, type RowRule, type RuleAttribute } from "@karta/job-types/row-rule";
import { lazy, Suspense, useMemo, useState } from "react";
import { LuPencil } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import {
  accessMessage,
  layerPermissionsKey,
  TEAMS_KEY,
  teamPermissionsKey,
  useLayerPermissions,
  useTeams,
} from "../api/access.ts";
import { ApiError, api, NO_DATA } from "../api/client.ts";
import type {
  Layer,
  LayerMaps,
  MapRef,
  PermissionJson,
  RowRulesReason,
  TeamJson,
} from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { fieldViews } from "../fields/layerFields.ts";
import { fieldOption, fieldOptionWithType } from "../layers/fieldText.ts";
import { Card, SelectField } from "../layers/shared.tsx";
import { editingSectionHref } from "../layers/tableEditing.ts";
import { createTileTokenSource } from "../map/tileToken.ts";
import { MapLinks } from "../maps/MapLinks.tsx";
import { type MadeLayer, madeLayersKey } from "../recipes/api.ts";
import { LayerLinks } from "../recipes/MadeLayersSection.tsx";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  Radio,
  RadioGroup,
  Saving,
  Spinner,
  TableSkeleton,
  Tooltip,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { RuleBuilder } from "./RuleBuilder.tsx";
import {
  checkDraft,
  draftToRule,
  errorsByNode,
  type GroupDraft,
  newRule,
  ruleInWords,
  ruleToDraft,
} from "./ruleDraft.ts";

// MapLibre is most of the bundle: load it only where a map is shown.
const LayerMap = lazy(() =>
  import("../map/LayerMap.tsx").then((module) => ({ default: module.LayerMap })),
);

/** Why row rules cannot be added now, in words (D-086). */
export const ROW_RULES_REASON: Record<RowRulesReason, string> = {
  not_live: "Row rules apply in live mode only.",
  public: "Public layers are read whole by everyone; make the layer private first.",
  build_active: "A build is running.",
  not_vector: "Row rules are for vector layers only.",
  remote: "Row rules do not apply to remote layers.",
};

/** `write` on a permission (D-125); absent from older servers. */
const writeOf = (permission: PermissionJson | undefined): boolean => permission?.write === true;

/**
 * Why no team can be given edit, or null. Not while a replace runs or a registered
 * table is paused: both pass by themselves.
 */
export function editBlockedNote(layer: Pick<Layer, "editBlock" | "hasRecipe">): string | null {
  if (layer.hasRecipe) {
    return "This layer is made from other layers, so its features can't be edited.";
  }
  switch (layer.editBlock) {
    case "not_upload":
      return "Rasters and remote layers have no features to edit.";
    case "no_feature_id":
      return "The layer needs a feature id before it can be edited.";
    case "locked":
      return "This table is locked. Allow changes first, under Editing in the Data tab.";
    default:
      return null;
  }
}

/** D-096: without the proxy, kartaCMS only decides where the layer is listed. */
export const UNPROXIED_NOTE = `This layer is not proxied. ${APP_NAME} only decides which styles and maps list it; anyone with the remote address can still read the remote server.`;

const MANAGE_NEEDS_WHOLE = "Needs whole-layer read, so not with a row rule.";

type Choice = "none" | "whole" | "rule";

export function PermissionsTab({ layer }: { layer: Layer }) {
  const teams = useTeams();
  const permissions = useLayerPermissions(layer.id);
  const [editing, setEditing] = useState<string | null>(null);
  /** The public maps the row rule just saved doesn't reach (D-170). */
  const [bypassing, setBypassing] = useState<MapRef[]>([]);
  /** The layers made from this one, which hold every row (D-253). */
  const [holding, setHolding] = useState<MadeLayer[]>([]);

  if ((teams.isLoading && !teams.data) || (permissions.isLoading && !permissions.data)) {
    return <TableSkeleton label="Loading permissions" columns={4} />;
  }
  if (!teams.data || !permissions.data) {
    return (
      <Alert title="The permissions could not be loaded">
        {(teams.error ?? permissions.error)?.message ?? NO_DATA}
      </Alert>
    );
  }

  const list = teams.data.teams;
  const byTeam = new Map(permissions.data.permissions.map((p) => [p.teamId, p]));
  const { allowed, reason } = permissions.data.rowRules;
  const remote = layer.sourceType === "remote";
  const reasonText = remote
    ? ROW_RULES_REASON.remote
    : allowed
      ? null
      : reason
        ? (ROW_RULES_REASON[reason] ?? "Row rules are off.")
        : "Row rules are off.";
  const editingTeam = list.find((team) => team.id === editing) ?? null;

  return (
    <div className="space-y-6">
      <Card
        title="Teams"
        description={
          layer.visibility === "public"
            ? "The layer is public: everyone reads it whole, signed in or not. Permissions matter again if it becomes private."
            : "What each team reads of this layer. Someone in several teams gets what any of them allows; admins read every layer. Changes reach map tiles within about 5 minutes."
        }
      >
        {remote && layer.remote?.proxy !== true && (
          <div className="mb-4">
            <Alert tone="warning">{UNPROXIED_NOTE}</Alert>
          </div>
        )}
        {reasonText && (
          <div className="mb-4">
            <Alert tone="info">
              {reasonText}
              {!remote && " Row rules cannot be added now."}
            </Alert>
          </div>
        )}
        {list.length === 0 ? (
          <p className="text-sm text-neutral-600">
            There are no teams yet. Make one under People › Teams.
          </p>
        ) : (
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Access by team</caption>
            <thead className="text-xs text-neutral-500 uppercase">
              <tr>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Team
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Access
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Can export
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Can edit
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Can manage
                </th>
                <th scope="col" className="py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {list.map((team) => (
                <tr key={team.id} aria-label={team.name}>
                  <td className="py-2 pr-3 font-medium text-neutral-900">{team.name}</td>
                  <td className="py-2 pr-3 text-neutral-700">
                    <AccessText permission={byTeam.get(team.id)} attributes={layer.attributes} />
                  </td>
                  <td className="py-2 pr-3">
                    <PermissionToggle
                      kind="export"
                      layer={layer}
                      team={team}
                      permission={byTeam.get(team.id)}
                    />
                  </td>
                  <td className="py-2 pr-3">
                    <PermissionToggle
                      kind="write"
                      layer={layer}
                      team={team}
                      permission={byTeam.get(team.id)}
                    />
                  </td>
                  <td className="py-2 pr-3">
                    <PermissionToggle
                      kind="manage"
                      layer={layer}
                      team={team}
                      permission={byTeam.get(team.id)}
                    />
                  </td>
                  <td className="py-2 text-right">
                    <Button
                      variant="ghost"
                      aria-label={`Edit access of ${team.name}`}
                      onClick={() => {
                        setBypassing([]);
                        setHolding([]);
                        setEditing(team.id);
                      }}
                    >
                      <LuPencil className="size-4" aria-hidden />
                      Edit
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {list.length > 0 && (
          <p className="mt-3 text-xs text-neutral-500">
            Export needs read. Exports use the team's row rule.
            {layer.visibility === "public" && " Any signed-in user may export a public layer."} Edit
            needs read, and is limited to the rows this team reads. Editing also needs the Editor
            role or above.
            {editBlockedNote(layer) && ` ${editBlockedNote(layer)}`}
            {layer.editBlock === "locked" && (
              <>
                {" "}
                <Link href={editingSectionHref(layer.id)} className="link-inline">
                  Open Editing
                </Link>
                {". Teams that can edit already keep it for then."}
              </>
            )}{" "}
            Manage lets the team's publishers change the layer: its details, styles, data and
            publishing. It needs whole-layer read, and changes nothing for the team's editors and
            viewers.
          </p>
        )}
      </Card>
      {editingTeam && (
        <AccessEditor
          key={editingTeam.id}
          layer={layer}
          team={editingTeam}
          permission={byTeam.get(editingTeam.id)}
          rulesReason={reasonText}
          onClose={() => setEditing(null)}
          onRuleSaved={(maps, madeLayers) => {
            setBypassing(maps);
            setHolding(madeLayers);
          }}
        />
      )}
      {bypassing.length > 0 && (
        <Alert tone="warning">
          These public maps still show every row: <MapLinks maps={bypassing} />.
        </Alert>
      )}
      {holding.length > 0 && (
        <Alert tone="warning">
          {holding.length === 1 ? "This layer is" : "These layers are"} made from this one and still{" "}
          {holding.length === 1 ? "holds" : "hold"} every row: <LayerLinks layers={holding} />.
          Check who may read {holding.length === 1 ? "it" : "them"}.
        </Alert>
      )}
      {list.length > 0 && <ViewAs layer={layer} teams={list} />}
    </div>
  );
}

const KIND_VERB = { export: "export", write: "edit", manage: "manage" } as const;

/**
 * The team's export (D-099), edit (D-125) or manage (D-169) permission: only with
 * read, saved at once, the others kept as they are. Edit is off for layers that
 * cannot be edited (a locked table, a raster, or no feature id), manage for a
 * team with a row rule.
 */
function PermissionToggle({
  kind,
  layer,
  team,
  permission,
}: {
  kind: keyof typeof KIND_VERB;
  layer: Layer;
  team: TeamJson;
  permission: PermissionJson | undefined;
}) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = {
    export: permission?.export === true,
    write: writeOf(permission),
    manage: permission?.manage === true,
  };
  const checked = current[kind];
  // A team that already has write keeps the box enabled, so it can be taken away.
  const blocked = checked
    ? null
    : kind === "write"
      ? editBlockedNote(layer)
      : kind === "manage" && permission?.rowFilter
        ? MANAGE_NEEDS_WHOLE
        : null;

  async function toggle(next: boolean) {
    if (!permission) return;
    setBusy(true);
    setError(null);
    try {
      await api<{ permission: PermissionJson }>(
        `/api/layers/${encodeURIComponent(layer.id)}/permissions/${encodeURIComponent(team.id)}`,
        {
          method: "PUT",
          body: { rowFilter: permission.rowFilter, ...current, [kind]: next },
        },
      );
      await Promise.all([
        mutate(layerPermissionsKey(layer.id)),
        mutate(teamPermissionsKey(team.id)),
      ]);
    } catch (caught) {
      setError(accessMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <Tooltip
        label={blocked ?? "Give the team read access first."}
        disabled={blocked === null && Boolean(permission)}
      >
        <span className="inline-flex w-fit">
          <Checkbox
            aria-label={`${team.name} may ${KIND_VERB[kind]}`}
            checked={checked}
            disabled={!permission || busy || blocked !== null}
            onCheckedChange={(next) => void toggle(next)}
          />
        </span>
      </Tooltip>
      <Saving show={busy} />
      {error && (
        <span role="alert" className="text-xs text-red-700">
          {error}
        </span>
      )}
    </div>
  );
}

/** A rule that uses a column the table no longer has (D-132): the tile path denies it. */
export function RuleMisfitBadge() {
  return (
    <span title="A column this rule uses is gone from the table, so the team can't read the layer. Change the rule, or refresh the layer to remove it.">
      <Badge tone="red">No longer fits</Badge>
    </span>
  );
}

function AccessText({
  permission,
  attributes,
}: {
  permission: PermissionJson | undefined;
  attributes: readonly RuleAttribute[];
}) {
  if (!permission) return <span className="text-neutral-500">No access</span>;
  if (!permission.rowFilter) return <Badge tone="green">Whole layer</Badge>;
  return (
    <span>
      <Badge tone="amber">Rows</Badge>{" "}
      <span>where {ruleInWords(permission.rowFilter, attributes)}</span>
      {permission.ruleFits === false && (
        <>
          {" "}
          <RuleMisfitBadge />
        </>
      )}
    </span>
  );
}

/** "Label (column)"; a type no rule can compare is named, since it only offers "is empty". */
function ruleOption(layer: Layer, attribute: { name: string; type: string }): string {
  return attributeKind(attribute.type) === "other"
    ? fieldOptionWithType(layer, attribute)
    : fieldOption(layer, attribute.name);
}

/** The public maps that show the layer whole to everyone, whatever its row rules (D-170). */
interface ShownWhole {
  maps: MapRef[];
  /** More of them, which the person can't open. */
  others: number;
}

/** What the request says about those maps (D-225); nothing leaves them public too. */
type PublicMapsChoice = "keep" | "makePrivate";

const mapsWord = (count: number) => (count === 1 ? "1 map" : `${count} maps`);

function ShownWholeText({ shown, team }: { shown: ShownWhole | "unknown"; team: string }) {
  if (shown === "unknown") {
    return (
      <p>
        The rule hides rows from {team} only. The public maps that show this layer could not be
        looked up. If there are any, they show every row to everyone.
      </p>
    );
  }
  const { maps, others } = shown;
  const several = maps.length + others !== 1;
  return (
    <p>
      The rule hides rows from {team} only.{" "}
      {maps.length === 0 ? (
        `${others === 1 ? "1 public map" : `${others} public maps`} you can't open ${several ? "show" : "shows"} every row of this layer to everyone.`
      ) : (
        <>
          {several ? "These public maps show" : "This public map shows"} every row of this layer to
          everyone: <MapLinks maps={maps} />
          {others > 0 && ` and ${mapsWord(others)} you can't open`}.
        </>
      )}
    </p>
  );
}

/** What a row rule means for the layers made from this one (D-253). */
function MadeLayersText({ layers }: { layers: readonly MadeLayer[] }) {
  const one = layers.length === 1;
  return (
    <p className="mt-3">
      {one ? "This layer was" : "These layers were"} made from it and still {one ? "holds" : "hold"}{" "}
      every row: <LayerLinks layers={layers} />. {one ? "It is" : "They are"} no longer made again.
      Whoever may read {one ? "it" : "them"} sees those rows.
    </p>
  );
}

function AccessEditor({
  layer,
  team,
  permission,
  rulesReason,
  onClose,
  onRuleSaved,
}: {
  layer: Layer;
  team: TeamJson;
  permission: PermissionJson | undefined;
  rulesReason: string | null;
  onClose: () => void;
  /** With the public maps that show the layer whole, whatever its row rules, and the made layers. */
  onRuleSaved: (publicMaps: MapRef[], madeLayers: MadeLayer[]) => void;
}) {
  const { mutate } = useSWRConfig();
  const attributes = layer.attributes;
  const initialChoice: Choice = !permission ? "none" : permission.rowFilter ? "rule" : "whole";
  const [choice, setChoice] = useState<Choice>(initialChoice);
  const [draft, setDraft] = useState<GroupDraft>(() =>
    permission?.rowFilter ? ruleToDraft(permission.rowFilter, attributes) : newRule(attributes),
  );
  const [serverErrors, setServerErrors] = useState<Map<string, string[]> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checked = useMemo(() => checkDraft(draft, attributes), [draft, attributes]);
  const errors = serverErrors ?? checked.errors;
  const ruleDisabled = rulesReason !== null && initialChoice !== "rule";
  /** Asked before a rule is stored: the public maps it doesn't reach (D-225). */
  const [asking, setAsking] = useState<ShownWhole | "unknown" | null>(null);
  const [sending, setSending] = useState<PublicMapsChoice | null>(null);
  /** Told with it: the layers made from this one, which keep every row (D-253). */
  const [madeLayers, setMadeLayers] = useState<MadeLayer[]>([]);

  /** "unknown" when they could not be asked for. */
  async function mapsShowingWhole(): Promise<ShownWhole | "unknown"> {
    try {
      const { maps, otherOpening } = await api<LayerMaps>(
        `/api/layers/${encodeURIComponent(layer.id)}/maps`,
      );
      return { maps: maps.filter((map) => map.opensLayer), others: otherOpening };
    } catch {
      return "unknown";
    }
  }

  /** None when they could not be asked for: the answer to the save names them again. */
  async function layersMadeFromThis(): Promise<MadeLayer[]> {
    // With a rule there already, they stopped then.
    if (initialChoice === "rule") return [];
    try {
      return (await api<{ layers: MadeLayer[] }>(madeLayersKey(layer.id))).layers;
    } catch {
      return [];
    }
  }

  async function save() {
    if (choice === "rule") {
      setBusy(true);
      setError(null);
      const [shown, made] = await Promise.all([mapsShowingWhole(), layersMadeFromThis()]);
      setBusy(false);
      setMadeLayers(made);
      if (shown === "unknown" || shown.maps.length + shown.others + made.length > 0) {
        setAsking(shown);
        return;
      }
    }
    await send();
  }

  async function answer(publicMaps: PublicMapsChoice) {
    setSending(publicMaps);
    try {
      await send(publicMaps);
    } finally {
      setSending(null);
      setAsking(null);
    }
  }

  async function send(publicMapsChoice?: PublicMapsChoice) {
    setBusy(true);
    setError(null);
    setServerErrors(null);
    const url = `/api/layers/${encodeURIComponent(layer.id)}/permissions/${encodeURIComponent(team.id)}`;
    // The paths of what is sent, to put the server's errors on their nodes.
    const sent = choice === "rule" ? draftToRule(draft, attributes) : null;
    let publicMaps: MapRef[] = [];
    let made: MadeLayer[] = [];
    try {
      if (choice === "none") {
        if (permission) await api<void>(url, { method: "DELETE" });
      } else {
        const saved = await api<{
          permission: PermissionJson;
          publicMaps?: MapRef[];
          madePrivate?: MapRef[];
          madeLayers?: MadeLayer[];
        }>(url, {
          method: "PUT",
          // The rest is kept as it was; it needs read, so "none" removes it too
          // (D-099, D-125). A rule takes away manage, which needs the whole layer (D-169).
          body: {
            rowFilter: sent ? (sent.rule as RowRule) : null,
            export: permission?.export === true,
            write: writeOf(permission),
            manage: sent === null && permission?.manage === true,
            ...(sent && publicMapsChoice ? { publicMaps: publicMapsChoice } : {}),
          },
        });
        if (sent) {
          publicMaps = saved.publicMaps ?? [];
          made = saved.madeLayers ?? [];
        }
        const madePrivate = saved.madePrivate ?? [];
        if (madePrivate.length > 0) {
          toast.success(
            `The rule is saved. Private now: ${madePrivate.map((map) => map.title).join(", ")}.`,
          );
        }
      }
      await Promise.all([
        mutate(layerPermissionsKey(layer.id)),
        mutate(TEAMS_KEY),
        mutate(teamPermissionsKey(team.id)),
      ]);
      onRuleSaved(publicMaps, made);
      onClose();
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "invalid_row_rule" && sent) {
        const list = Array.isArray(caught.details.errors) ? caught.details.errors : [];
        setServerErrors(
          errorsByNode(
            list.filter(
              (e): e is { path: string; message: string } =>
                typeof e === "object" &&
                e !== null &&
                typeof (e as { path?: unknown }).path === "string" &&
                typeof (e as { message?: unknown }).message === "string",
            ),
            sent.paths,
          ),
        );
        setError("The server refused the rule. See the problems below.");
      } else if (caught instanceof ApiError && caught.code === "row_rule_not_allowed") {
        const reason = caught.details.reason as RowRulesReason | undefined;
        setError(
          `${reason && ROW_RULES_REASON[reason] ? ROW_RULES_REASON[reason] : "Row rules cannot be added now."} Reload to see the layer as it is now.`,
        );
        void mutate(layerPermissionsKey(layer.id));
      } else {
        setError(accessMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  const options: { value: Choice; label: string; help: string; disabled?: string | null }[] = [
    { value: "none", label: "No access", help: "The team cannot read the layer." },
    { value: "whole", label: "Whole layer", help: "The team reads every row." },
    {
      value: "rule",
      label: "Rows matching a rule",
      help: "The team reads only the rows the rule matches, in live mode.",
      disabled: ruleDisabled ? rulesReason : null,
    },
  ];

  const canSave = choice !== "rule" || checked.ok;
  /** Only the made layers are to be told: no public map shows the layer. */
  const onlyMade =
    asking !== null && asking !== "unknown" && asking.maps.length + asking.others === 0;
  const oneMap =
    asking !== null && asking !== "unknown" && asking.maps.length + asking.others === 1;

  return (
    <Card title={`Access of ${team.name}`}>
      <div className="space-y-4">
        <RadioGroup
          aria-label="Access"
          value={choice}
          disabled={busy}
          onValueChange={(next) => {
            setChoice(next);
            setError(null);
          }}
          className="grid gap-2 sm:grid-cols-3"
        >
          {options.map((option) => (
            <Radio
              key={option.value}
              value={option.value}
              variant="card"
              label={option.label}
              description={option.disabled ?? option.help}
              disabled={Boolean(option.disabled)}
            />
          ))}
        </RadioGroup>
        {choice === "rule" && (
          <>
            {rulesReason && (
              <Alert tone="info">
                {rulesReason} You can remove the rule or give whole-layer read, but not change it.
              </Alert>
            )}
            {permission?.manage && (
              <Alert tone="warning">
                Saving also takes away “Can manage”: it needs whole-layer read.
              </Alert>
            )}
            <RuleBuilder
              slug={layer.slug}
              attributes={attributes}
              optionOf={(attribute) => ruleOption(layer, attribute)}
              value={draft}
              errors={errors}
              disabled={busy || rulesReason !== null}
              onChange={(next) => {
                setServerErrors(null);
                setError(null);
                setDraft(next);
              }}
            />
            <div className="rounded-md bg-neutral-50 p-3 text-sm" aria-live="polite">
              <p className="text-xs font-medium tracking-wide text-neutral-500 uppercase">
                In words
              </p>
              <p className="mt-1 text-neutral-900" data-testid="rule-words">
                {checked.valid
                  ? `${team.name} reads only rows where ${ruleInWords(checked.valid, attributes)}.`
                  : "Fix the problems above to see the rule in words."}
              </p>
            </div>
          </>
        )}
        {error && <Alert>{error}</Alert>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={busy}
            disabled={!canSave || (choice === "rule" && rulesReason !== null)}
            onClick={() => void save()}
          >
            Save
          </Button>
        </div>
      </div>
      {/* One map known: "it"; several, or not known: "them". */}
      <ConfirmDialog
        open={onlyMade}
        onOpenChange={(next) => !next && !busy && setAsking(null)}
        title="Layers made from this one keep every row"
        confirmLabel="Save the rule"
        busy={busy}
        onConfirm={() => void send().finally(() => setAsking(null))}
      >
        <p>The rule hides rows from {team.name} in this layer only.</p>
        <MadeLayersText layers={madeLayers} />
      </ConfirmDialog>
      <ConfirmDialog
        open={asking !== null && !onlyMade}
        onOpenChange={(next) => !next && sending === null && setAsking(null)}
        title={
          oneMap
            ? "Everyone still sees every row on a public map"
            : "Everyone still sees every row on public maps"
        }
        confirmLabel={
          asking === "unknown" || asking === null
            ? "Make them private and save"
            : asking.maps.length + asking.others === 1
              ? "Make this map private and save"
              : `Make ${mapsWord(asking.maps.length + asking.others)} private and save`
        }
        busy={sending === "makePrivate"}
        onConfirm={() => void answer("makePrivate")}
        alternative={{
          label: "Save and leave public",
          busy: sending === "keep",
          onClick: () => void answer("keep"),
        }}
      >
        {asking !== null && !onlyMade && <ShownWholeText shown={asking} team={team.name} />}
        {madeLayers.length > 0 && <MadeLayersText layers={madeLayers} />}
        <p className="mt-3">
          If you leave {oneMap ? "it" : "them"} public, everyone still sees all rows there, people
          in {team.name} too. A private map no longer opens for visitors. An admin can make it
          public again.
        </p>
      </ConfirmDialog>
    </Card>
  );
}

/** "View as <team>": the layer with a tile token for that team, limited to this layer (D-084). */
function ViewAs({ layer, teams }: { layer: Layer; teams: TeamJson[] }) {
  const [teamId, setTeamId] = useState("");
  const source = useMemo(
    () => (teamId ? createTileTokenSource({ asTeam: teamId, layers: [layer.id] }) : null),
    [teamId, layer.id],
  );
  const team = teams.find((item) => item.id === teamId);
  const fields = useMemo(() => fieldViews(layer), [layer]);
  return (
    <Card title="View as a team" description="The layer as someone in only this team sees it.">
      <SelectField
        label="Team"
        className="max-w-xs"
        value={teamId}
        placeholder="Choose a team"
        options={teams.map((item) => ({ value: item.id, label: item.name }))}
        onChange={(event) => setTeamId(event.target.value)}
      />
      {source && team && (
        <div className="mt-4 h-96 overflow-hidden rounded-lg border border-neutral-200">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center">
                <Spinner label="Loading map" />
              </div>
            }
          >
            <LayerMap
              key={teamId}
              slug={layer.slug}
              tokenSource={source}
              notVisibleTitle={`${team.name} cannot read this layer`}
              fields={fields}
              popupTitle={layer.popupTitle ?? null}
            />
          </Suspense>
        </div>
      )}
    </Card>
  );
}
