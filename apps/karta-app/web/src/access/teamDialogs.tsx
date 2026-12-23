/** The dialogs of People › Teams (D-165): create or edit a team, and delete one. */
import { useState } from "react";
import { accessMessage, TEAMS_KEY, teamKey, useTeam, useTeamPermissions } from "../api/access.ts";
import { ApiError, api } from "../api/client.ts";
import type { TeamJson } from "../api/types.ts";
import {
  Alert,
  Checkbox,
  ConfirmDialog,
  FormDialog,
  Spinner,
  TextArea,
  TextField,
} from "../ui/index.tsx";

const MAX_NAME = 60;
const MAX_DESCRIPTION = 500;
/** How many names of a kind the delete dialog lists before "and N more". */
const LISTED = 8;

export function TeamFormDialog({
  team,
  onClose,
  onDone,
}: {
  /** Null: a new team. */
  team: Pick<TeamJson, "id" | "name" | "description" | "canMakePublic"> | null;
  onClose: () => void;
  onDone: (team: Pick<TeamJson, "id" | "name">) => Promise<void>;
}) {
  const [name, setName] = useState(team?.name ?? "");
  const [description, setDescription] = useState(team?.description ?? "");
  const [canMakePublic, setCanMakePublic] = useState(team?.canMakePublic ?? false);
  const [busy, setBusy] = useState(false);
  const [nameError, setNameError] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const body = { name: name.trim(), description: description.trim() || null, canMakePublic };
  const unchanged =
    team !== null &&
    body.name === team.name &&
    body.description === (team.description || null) &&
    canMakePublic === team.canMakePublic;

  async function submit() {
    setBusy(true);
    setNameError(undefined);
    setError(null);
    try {
      const result = await api<{ team: TeamJson }>(team ? teamKey(team.id) : TEAMS_KEY, {
        method: team ? "PATCH" : "POST",
        body,
      });
      await onDone(result.team);
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "team_name_taken") {
        setNameError(accessMessage(caught));
      } else setError(accessMessage(caught));
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={team ? `Edit “${team.name}”` : "New team"}
      submitLabel={team ? "Save" : "Create team"}
      busy={busy}
      submitDisabled={body.name === "" || unchanged}
      onSubmit={() => void submit()}
    >
      <TextField
        label="Name"
        value={name}
        maxLength={MAX_NAME}
        autoFocus
        error={nameError}
        onChange={(event) => setName(event.target.value)}
      />
      <TextArea
        label="Description"
        value={description}
        maxLength={MAX_DESCRIPTION}
        rows={2}
        onChange={(event) => setDescription(event.target.value)}
      />
      <Checkbox
        label="Can make public"
        description="Its publishers can open the layers it manages, and their maps of them, to everyone on the web."
        checked={canMakePublic}
        onCheckedChange={setCanMakePublic}
      />
      {error && <Alert>{error}</Alert>}
    </FormDialog>
  );
}

function Names({ label, names }: { label: string; names: string[] }) {
  return (
    <div>
      <dt className="font-medium text-neutral-900">
        {label} ({names.length})
      </dt>
      <dd>
        {names.length === 0
          ? "None"
          : names.slice(0, LISTED).join(", ") +
            (names.length > LISTED ? ` and ${names.length - LISTED} more` : "")}
      </dd>
    </div>
  );
}

/** Says who and what the team is attached to before it goes; needs the lists to have loaded. */
export function DeleteTeamDialog({
  team,
  onClose,
  onDone,
}: {
  team: Pick<TeamJson, "id" | "name">;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const detail = useTeam(team.id);
  const permissions = useTeamPermissions(team.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadError = detail.error ?? permissions.error;
  const loaded = detail.data && permissions.data;

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await api<void>(teamKey(team.id), { method: "DELETE" });
      await onDone();
    } catch (caught) {
      setError(accessMessage(caught));
      setBusy(false);
    }
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Delete “${team.name}”?`}
      confirmLabel="Delete team"
      tone="danger"
      busy={busy}
      confirmDisabled={!loaded}
      onConfirm={() => void confirm()}
    >
      <p>
        Its members lose what this team gave them. No person, layer or map is deleted. This cannot
        be undone.
      </p>
      {detail.data && permissions.data ? (
        <dl className="mt-3 space-y-2">
          <Names label="Members" names={detail.data.team.members.map((member) => member.name)} />
          <Names
            label="Layers"
            names={permissions.data.permissions.map((permission) => permission.layerTitle)}
          />
          <Names label="Shared maps" names={detail.data.team.maps.map((map) => map.title)} />
        </dl>
      ) : (
        <div className="mt-3">
          {loadError ? (
            <Alert title="What the team has could not be loaded">{loadError.message}</Alert>
          ) : (
            <Spinner label="Loading what the team has" />
          )}
        </div>
      )}
      {error && (
        <div className="mt-3">
          <Alert>{error}</Alert>
        </div>
      )}
    </ConfirmDialog>
  );
}
