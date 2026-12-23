import { Redirect } from "wouter";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { PageTabs } from "../ui/index.tsx";

/** `/files`: the first tab the user has, Uploads for publishers and admins, Exports for others. */
export function FilesIndex() {
  const hasUploads = can(useCurrentUser(), "manage_layers");
  return <Redirect to={hasUploads ? "/files/uploads" : "/files/exports"} replace />;
}

/**
 * Files (D-141): for publishers and admins, the uploads that made layers first, then
 * exports; everyone else has only exports and sees no tab row.
 */
export function FilesTabs({ current }: { current: "exports" | "uploads" }) {
  const hasUploads = can(useCurrentUser(), "manage_layers");
  if (!hasUploads) return null;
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
