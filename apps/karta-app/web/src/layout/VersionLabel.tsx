/**
 * The version that runs, small, for who reports a problem or reads the changelog.
 * From GET /api/health, which already tells it to anyone; nothing shows until it answers.
 */
import { useHealth } from "../api/health.ts";
import { APP_NAME, RELEASES } from "../brand/name.ts";

export function VersionLabel({ link = false, className }: { link?: boolean; className?: string }) {
  const version = useHealth().data?.version;
  if (!version) return null;
  const text = `${APP_NAME} ${version}`;
  if (!link) return <p className={className}>{text}</p>;
  return (
    <a
      href={`${RELEASES}/v${encodeURIComponent(version)}`}
      target="_blank"
      rel="noreferrer"
      title="What this version changed"
      className={className}
    >
      {text}
    </a>
  );
}
