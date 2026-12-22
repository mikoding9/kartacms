import { useCurrentUser } from "../auth/RequireSession.tsx";
import { PageTabs } from "../ui/index.tsx";

/**
 * Files (D-141): exports for everyone, and the uploads that made layers for
 * admins. Someone who only has exports sees no tab row.
 */
export function FilesTabs({ current }: { current: "exports" | "uploads" }) {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  if (!isAdmin) return null;
  return (
    <PageTabs
      label="Files sections"
      current={current}
      tabs={[
        { value: "exports", label: "Exports", href: "/files/exports" },
        { value: "uploads", label: "Uploads", href: "/files/uploads" },
      ]}
    />
  );
}
