import { PageTabs } from "../ui/index.tsx";

/** People (D-141, D-165): users and the teams they are in, one sidebar item with two tabs. Admins only. */
export function PeopleTabs({ current }: { current: "users" | "teams" }) {
  return (
    <PageTabs
      label="People sections"
      current={current}
      tabs={[
        { value: "users", label: "Users", href: "/access/users" },
        { value: "teams", label: "Teams", href: "/access/teams" },
      ]}
    />
  );
}
