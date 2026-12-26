/**
 * Where a remote layer's secret goes (D-223). An admin enters it for the
 * server of the layer's address. The tiles can be on another one, when a
 * TileJSON says so; that one gets the secret only once an admin confirmed it.
 */

/**
 * The server a template's tiles come from, as `https://tiles.example.com`.
 * Undefined when it isn't one server, whatever the tile.
 */
export function originOf(template: string): string | undefined {
  const filled = (value: string) => {
    try {
      const { origin } = new URL(template.replace(/\{[^{}]*\}|%7B[^{}%]*%7D/gi, value));
      return origin === "null" ? undefined : origin;
    } catch {
      return undefined;
    }
  };
  // A tile's numbers in the server's name or port would make it many.
  const origin = filled("1");
  return origin === filled("2") ? origin : undefined;
}

/** Whether two addresses are on one server. */
export function sameServer(a: string, b: string): boolean {
  if (a === b) return true;
  const origin = originOf(a);
  return origin !== undefined && origin === originOf(b);
}

/**
 * "own": the address's server. "insecure": the address is https and the tiles
 * are not. "unclear": no fixed server. Otherwise the other server.
 */
export function secretTarget(
  url: string,
  template: string,
): "own" | "insecure" | "unclear" | { origin: string } {
  if (sameServer(url, template)) return "own";
  const from = originOf(url);
  const to = originOf(template);
  if (from === undefined || to === undefined) return "unclear";
  if (from.startsWith("https:") && !to.startsWith("https:")) return "insecure";
  return { origin: to };
}
