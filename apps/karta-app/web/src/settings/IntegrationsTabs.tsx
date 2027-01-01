import { PageTabs } from "../ui/index.tsx";

/** Integrations (D-269): webhooks and tools, one sidebar item with two tabs. Admins only. */
export function IntegrationsTabs({ current }: { current: "webhooks" | "tools" }) {
  return (
    <PageTabs
      label="Integrations sections"
      current={current}
      tabs={[
        { value: "webhooks", label: "Webhooks", href: "/settings/webhooks" },
        { value: "tools", label: "Tools", href: "/settings/tools" },
      ]}
    />
  );
}
