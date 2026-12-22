import { Redirect } from "wouter";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { PageTabs } from "../ui/index.tsx";

/** `/files`: the first tab the user has, Uploads for admins and Exports for others. */
export function FilesIndex() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  return <Redirect to={isAdmin ? "/files/uploads" : "/files/exports"} replace />;
}

/**
 * Files (D-141): for admins, the uploads that made layers first, then
 * exports; everyone else has only exports and sees no tab row.
 */
export function FilesTabs({ current }: { current: "exports" | "uploads" }) {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  if (!isAdmin) return null;
  return (
    <PageTabs
      label="Files sections"
      current={current}
      tabs={[
        { value: "uploads", label: "Uploads", href: "/files/uploads" },
        { value: "exports", label: "Exports", href: "/files/exports" },
      ]}
    />
  );
}
