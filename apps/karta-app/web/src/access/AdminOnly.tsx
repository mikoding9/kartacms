import type { ReactNode } from "react";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Alert } from "../ui/index.tsx";

/** Renders its children for admins; others reaching an admin page by URL get a short note (D-085). */
export function AdminOnly({ children }: { children: ReactNode }) {
  const user = useCurrentUser();
  if (can(user, "administer")) return <>{children}</>;
  return (
    <div className="mx-auto max-w-md py-16">
      <Alert tone="info">Only admins can see this.</Alert>
    </div>
  );
}
