import type { ReactNode } from "react";
import type { Ability } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Alert } from "../ui/index.tsx";

function Requires({
  ability,
  note,
  children,
}: {
  ability: Ability;
  note: string;
  children: ReactNode;
}) {
  const user = useCurrentUser();
  if (can(user, ability)) return <>{children}</>;
  return (
    <div className="mx-auto max-w-md py-16">
      <Alert tone="info">{note}</Alert>
    </div>
  );
}

/** Renders its children for admins; others reaching an admin page by URL get a short note (D-085). */
export function AdminOnly({ children }: { children: ReactNode }) {
  return (
    <Requires ability="administer" note="Only admins can see this.">
      {children}
    </Requires>
  );
}

/** The same for pages anyone who manages layers may open (D-169). */
export function ManagersOnly({ children }: { children: ReactNode }) {
  return (
    <Requires ability="manage_layers" note="Only publishers and admins can see this.">
      {children}
    </Requires>
  );
}
