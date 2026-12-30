/** Integrations › Tools (/settings/tools, admins, D-260): the custom tools that are installed, to read only. */
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import { docsUrl } from "../brand/docs.ts";
import { RelativeTime } from "../layers/PublishingTab.tsx";
import { type InstalledTool, TOOLS_KEY } from "../recipes/api.ts";
import { Alert, Badge, PageHeader, Spinner } from "../ui/index.tsx";
import { IntegrationsTabs } from "./IntegrationsTabs.tsx";

const STATE = {
  ok: { label: "Ready", tone: "green" },
  unreachable: { label: "No answer", tone: "amber" },
  invalid: { label: "Can't be used", tone: "red" },
} as const;

const Guide = () => (
  <a
    href={docsUrl("operate/custom-tools")}
    target="_blank"
    rel="noreferrer"
    className="link-inline"
  >
    How to install a tool
  </a>
);

export function ToolsPage() {
  const { data, error } = useSWR<{ tools: InstalledTool[] }, ApiError>(TOOLS_KEY);
  return (
    <div>
      <PageHeader
        title="Integrations"
        description="Experimental. Extra steps for making a layer from other layers. Whoever runs the server installs them."
      />
      <IntegrationsTabs current="tools" />
      {error ? (
        <Alert title="The tools could not be loaded">{error.message}</Alert>
      ) : !data ? (
        <Spinner label="Loading tools" />
      ) : data.tools.length === 0 ? (
        <p className="text-sm text-neutral-600">
          No tools are installed. <Guide />
        </p>
      ) : (
        <div className="max-w-3xl space-y-3">
          <ul
            aria-label="Installed tools"
            className="divide-y divide-neutral-100 rounded-lg border border-neutral-200 bg-surface"
          >
            {data.tools.map((tool) => (
              <ToolRow key={tool.name} tool={tool} />
            ))}
          </ul>
          <p className="text-sm">
            <Guide />
          </p>
        </div>
      )}
    </div>
  );
}

function ToolRow({ tool }: { tool: InstalledTool }) {
  const { name, title, description, version, image, state, message, seenAt } = tool;
  return (
    <li className="space-y-1 px-5 py-4 text-sm">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 font-medium break-words text-neutral-900">{title ?? name}</p>
        <span className="shrink-0">
          <Badge tone={STATE[state].tone}>{STATE[state].label}</Badge>
        </span>
      </div>
      {description && <p className="break-words text-neutral-600">{description}</p>}
      {state !== "ok" && message && <p className="break-words text-neutral-900">{message}</p>}
      <p className="text-xs break-words text-neutral-500">
        {title && <span className="font-mono">{name}</span>}
        {version && ` · version ${version}`}
        {state !== "ok" && seenAt && (
          <>
            {" · last seen "}
            <RelativeTime iso={seenAt} />
          </>
        )}
        {image && <span className="block break-all">{image}</span>}
      </p>
    </li>
  );
}
