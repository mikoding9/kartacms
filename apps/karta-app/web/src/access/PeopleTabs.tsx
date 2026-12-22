import { PageTabs } from "../ui/index.tsx";

/** People (D-141): users and the roles they hold, one sidebar item with two tabs. Admins only. */
export function PeopleTabs({ current }: { current: "users" | "roles" }) {
  return (
    <PageTabs
      label="People sections"
      current={current}
      tabs={[
        { value: "users", label: "Users", href: "/access/users" },
        { value: "roles", label: "Roles", href: "/access/roles" },
      ]}
    />
  );
}
