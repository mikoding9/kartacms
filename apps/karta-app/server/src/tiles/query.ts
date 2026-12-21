/**
 * The query string a tile URL carries forward: the map the request comes
 * through (D-071), then the credentials that came in the query string. A
 * credential sent in a header is the client's to add again; it is never
 * written into a document.
 */
export function credentialQuery(url: URL, mapSlug?: string | undefined): string {
  const parts: string[] = [];
  if (mapSlug) parts.push(`map=${encodeURIComponent(mapSlug)}`);
  for (const name of ["token", "api_key"]) {
    const value = url.searchParams.get(name);
    if (value) parts.push(`${name}=${encodeURIComponent(value)}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}
