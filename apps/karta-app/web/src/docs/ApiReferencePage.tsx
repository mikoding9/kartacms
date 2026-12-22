/**
 * The API reference (/docs/api, D-108): the three OpenAPI documents in Scalar,
 * readable without a session. Loaded lazily (App.tsx), so Scalar and its CSS stay
 * out of the panel's main chunk. The Scalar options, and why, are in
 * scalarConfiguration.ts.
 *
 * Scalar's stylesheet is attached only while this page is mounted, and the
 * classes it puts on <body> are taken off again, so nothing of it reaches the panel.
 */
import { ApiReferenceReact } from "@scalar/api-reference-react";
import scalarCss from "@scalar/api-reference-react/style.css?inline";
import type { CSSProperties } from "react";
import { useInsertionEffect, useMemo, useState } from "react";
import { LuArrowLeft, LuKeyRound } from "react-icons/lu";
import { Link, useSearch } from "wouter";
import { ApiError, api } from "../api/client.ts";
import { useSession } from "../auth/session.ts";
import { Logo } from "../brand/Logo.tsx";
import { APP_NAME } from "../brand/name.ts";
import { useResolvedTheme } from "../theme/theme.ts";
import { Button } from "../ui/index.tsx";
import { documentFromSearch, scalarConfiguration } from "./scalarConfiguration.ts";

/** Height of the page's own header; Scalar offsets its sticky parts by it. */
const HEADER_HEIGHT = "3rem";

interface TileToken {
  token: string;
  expiresAt: string;
  expiresIn: number;
}

/**
 * Scalar's "API hosting beta" invitation (an e-mail form for scalar.com) opens on
 * pages served from localhost with a port, and no option turns it off. It stays
 * closed once this key says it was seen.
 */
export const HOSTING_PROMPT_SEEN_KEY = "scalar-api-hosting-beta-prompt-seen";

/**
 * Attaches `css` to <head> while the calling component is mounted, and undoes
 * what Scalar leaves outside its own element. Runs before Scalar mounts.
 */
function useScalarPageScope(css: string) {
  useInsertionEffect(() => {
    try {
      localStorage.setItem(HOSTING_PROMPT_SEEN_KEY, "true");
    } catch {
      // Storage refused: the invitation could open on a dev server; nothing else changes.
    }
    const style = document.createElement("style");
    style.dataset.kartaScope = "api-reference";
    style.textContent = css;
    document.head.appendChild(style);
    const title = document.title;
    return () => {
      style.remove();
      // Scalar's colour mode marks <body>, and its head manager sets the title.
      document.body.classList.remove("light-mode", "dark-mode");
      document.title = title;
    };
  }, [css]);
}

export default function ApiReferencePage() {
  useScalarPageScope(scalarCss);
  const search = useSearch();
  // Read once: Scalar keeps the choice in the URL itself after that.
  const [initial] = useState(() => documentFromSearch(search));
  const [tileToken, setTileToken] = useState<TileToken>();
  const theme = useResolvedTheme();
  const configuration = useMemo(
    () => scalarConfiguration({ initial, tileToken: tileToken?.token, theme }),
    [initial, tileToken, theme],
  );

  return (
    <div
      className="min-h-screen bg-surface text-sm text-neutral-900"
      style={{ "--scalar-custom-header-height": HEADER_HEIGHT } as CSSProperties}
    >
      <Header tileToken={tileToken} onTileToken={setTileToken} />
      {/* A new token or theme remounts Scalar: it reads prefilled authentication and
          its colour mode when it loads a document. The URL keeps the document and the section. */}
      <ApiReferenceReact
        key={`${tileToken?.token ?? "no-token"}-${theme}`}
        configuration={configuration}
      />
    </div>
  );
}

function Header({
  tileToken,
  onTileToken,
}: {
  tileToken: TileToken | undefined;
  onTileToken: (token: TileToken) => void;
}) {
  const { user } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const requestToken = async () => {
    setBusy(true);
    setError(undefined);
    try {
      onTileToken(await api<TileToken>("/api/tile-tokens", { method: "POST", body: {} }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "The tile token could not be made.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <header
      className="sticky top-0 z-50 flex items-center gap-3 border-b border-neutral-200 bg-neutral-100 px-4"
      style={{ height: HEADER_HEIGHT }}
    >
      <Link
        href="/"
        aria-label={`${APP_NAME} home`}
        className="shrink-0 rounded-md focus-visible:outline-2 focus-visible:outline-primary-600"
      >
        <Logo className="h-7 w-auto" />
      </Link>
      <span className="text-neutral-300" aria-hidden>
        /
      </span>
      <h1 className="font-medium text-neutral-700">API reference</h1>
      <div className="ml-auto flex min-w-0 items-center gap-3">
        {user ? (
          <>
            {error ? (
              <p role="alert" className="truncate text-xs text-red-600">
                {error}
              </p>
            ) : (
              tileToken && (
                <p className="truncate text-xs text-neutral-600" role="status">
                  Tile token in use for OGC and public delivery, until{" "}
                  <time dateTime={tileToken.expiresAt}>
                    {new Date(tileToken.expiresAt).toLocaleTimeString()}
                  </time>
                </p>
              )
            )}
            <Button busy={busy} onClick={requestToken} className="shrink-0">
              {!busy && <LuKeyRound className="size-4" aria-hidden />}
              {tileToken ? "Use a new tile token" : "Use a tile token"}
            </Button>
            <Link
              href="/"
              className="inline-flex shrink-0 items-center gap-1 font-medium text-link hover:underline"
            >
              <LuArrowLeft className="size-4" aria-hidden />
              Back to the panel
            </Link>
          </>
        ) : (
          user === null && (
            <p className="truncate text-xs text-neutral-600">
              Public layers and maps need no token. Sign in to try private data.
            </p>
          )
        )}
      </div>
    </header>
  );
}
