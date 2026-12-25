/**
 * What to do when the server has no KARTA_SECRETS_KEY (D-198). An admin of the
 * panel may not be the one who runs the server, so it says what to hand on.
 */
import { LuExternalLink } from "react-icons/lu";
import { SETTINGS_DOCS } from "../brand/docs.ts";
import { APP_NAME } from "../brand/name.ts";
import { Alert, CopyField } from "../ui/index.tsx";

export function SecretsKeyHelp({ what }: { what: string }) {
  return (
    <Alert tone="info" title="One setting is missing on the server">
      <div className="max-w-2xl space-y-3">
        <p>
          {what} {APP_NAME} encrypts it with a key, and this server has none yet. Whoever runs the
          server adds it once:
        </p>
        <ol className="list-decimal space-y-3 pl-5">
          <li>
            <CopyField label="Make a key" value="openssl rand -base64 32" />
          </li>
          <li>
            <CopyField
              label="Add it to the server's .env file, in place of the dots"
              value="KARTA_SECRETS_KEY=..."
            />
          </li>
          <li>
            <CopyField label="Restart the server" value="docker compose up -d" />
          </li>
        </ol>
        <p>Keep a copy of the key: without it, stored secrets can't be read any more.</p>
        <p>
          <a
            href={SETTINGS_DOCS}
            target="_blank"
            rel="noopener noreferrer"
            className="link-inline inline-flex items-center gap-1"
          >
            Settings in the documentation
            <LuExternalLink className="size-3.5" aria-hidden />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        </p>
      </div>
    </Alert>
  );
}
