/**
 * The four fixed roles in words (D-165): for the pickers and badges only. What a
 * signed-in user may do is asked with `can()`, never read from here.
 */
import { useId } from "react";
import type { UserRole } from "../api/types.ts";
import { Badge, Radio, RadioGroup } from "../ui/index.tsx";

interface RoleText {
  label: string;
  /** One line for the picker. */
  help: string;
  /** Their layers and maps come from teams; without one they see public layers only. */
  usesTeams: boolean;
}

export const ROLES: Record<UserRole, RoleText> = {
  viewer: {
    label: "Viewer",
    help: "Reads and exports what their teams allow, and makes private maps.",
    usesTeams: true,
  },
  editor: {
    label: "Editor",
    help: "Also edits features, where a team allows it.",
    usesTeams: true,
  },
  publisher: {
    label: "Publisher",
    help: "Also uploads data and manages layers for their teams.",
    usesTeams: true,
  },
  admin: {
    label: "Admin",
    help: "Sees and changes everything. Needs no team.",
    usesTeams: false,
  },
};

/** Least to most. */
export const ROLE_ORDER: UserRole[] = ["viewer", "editor", "publisher", "admin"];

export const NO_TEAM_WARNING = "Without a team, they see public layers only.";

/** Someone with this role and these teams would see public layers only. */
export const lacksTeam = (role: UserRole, teamIds: readonly string[]) =>
  ROLES[role].usesTeams && teamIds.length === 0;

export function RoleBadge({ role }: { role: UserRole }) {
  return <Badge tone={ROLES[role].usesTeams ? "gray" : "blue"}>{ROLES[role].label}</Badge>;
}

/** One of the four roles, each with a line on what it may do. */
export function RolePicker({
  value,
  onChange,
}: {
  value: UserRole;
  onChange: (role: UserRole) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <span id={id} className="text-sm font-medium text-neutral-800">
        Role
      </span>
      <RadioGroup
        aria-labelledby={id}
        value={value}
        onValueChange={onChange}
        className="space-y-2 rounded-md border border-neutral-200 p-3"
      >
        {ROLE_ORDER.map((role) => (
          <Radio key={role} value={role} label={ROLES[role].label} description={ROLES[role].help} />
        ))}
      </RadioGroup>
    </div>
  );
}
