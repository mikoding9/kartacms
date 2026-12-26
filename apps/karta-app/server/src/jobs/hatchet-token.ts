/**
 * When Hatchet's token ends (D-223). Without it no job starts, and Hatchet says nothing
 * before. The token itself holds the date; whoever has the token may read it, so its
 * signature isn't checked. For the log and the health route. Never log the token.
 */

const DAY_MS = 24 * 60 * 60_000;
const WARN_BEFORE_MS = 30 * DAY_MS;

export interface HatchetTokenNotice {
  status: "expires_soon" | "expired";
  expiresAt: string;
}

export interface HatchetTokenWatch {
  /** Null while there is nothing to say. */
  current(): HatchetTokenNotice | null;
  stop(): void;
}

/** The `exp` of a JWT; undefined for one without it, or that can't be read. */
export function tokenExpiry(token: string): Date | undefined {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    );
    const { exp } = claims as { exp?: unknown };
    if (typeof exp !== "number") return undefined;
    const date = new Date(exp * 1000);
    return Number.isNaN(date.getTime()) ? undefined : date;
  } catch {
    return undefined;
  }
}

export function watchHatchetToken(
  token: string | undefined,
  log: (message: string) => void,
): HatchetTokenWatch {
  const expiresAt = token ? tokenExpiry(token) : undefined;
  if (!expiresAt) return { current: () => null, stop: () => {} };

  const current = (): HatchetTokenNotice | null => {
    const left = expiresAt.getTime() - Date.now();
    if (left > WARN_BEFORE_MS) return null;
    return {
      status: left > 0 ? "expires_soon" : "expired",
      expiresAt: expiresAt.toISOString(),
    };
  };
  const say = () => {
    const notice = current();
    if (!notice) return;
    const day = notice.expiresAt.slice(0, 10);
    const what =
      notice.status === "expired"
        ? `Hatchet's token (HATCHET_CLIENT_TOKEN) ended on ${day}: no job, schedule or webhook starts.`
        : `Hatchet's token (HATCHET_CLIENT_TOKEN) ends on ${day}. After that no job, schedule or webhook starts.`;
    log(
      `${what} Make a new one: deploy/hatchet/create-token.sh --force, then docker compose up -d. See docs/operations.md, "Hatchet's token".`,
    );
  };
  say();
  const timer = setInterval(say, DAY_MS);
  timer.unref();
  return { current, stop: () => clearInterval(timer) };
}
