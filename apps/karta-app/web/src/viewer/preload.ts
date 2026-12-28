/**
 * What the map viewer needs, asked for with the page (M46). main.tsx imports ViewerApp only
 * on /m/…, and that asks for the map's style and MapLibre's worker later still, so the
 * browser would learn of each only after the one before had come and run: about a second
 * for each round on a slow phone. The build puts the list into viewer.html
 * (vite.config.ts), with a script that asks for all of it at once, on a map's page only:
 * the catalogue needs none of it.
 */

/** What this needs to know of a file of the build. */
export interface BuiltFile {
  type: string;
  fileName: string;
  /** The modules in it; one that several pages load may lie in a file with others. */
  moduleIds?: string[] | undefined;
  imports?: string[] | undefined;
  /** Vite's own note of a chunk. */
  viteMetadata?: { importedCss: Set<string> } | undefined;
}

/** The scripts that `module` needs before it runs: its own chunk and all that it imports. */
export function scriptsOf(bundle: Record<string, BuiltFile>, module: string): string[] {
  const found = new Set<string>();
  const visit = (name: string) => {
    const file = bundle[name];
    if (file?.type !== "chunk" || found.has(name)) return;
    found.add(name);
    for (const imported of file.imports ?? []) visit(imported);
  };
  const start = Object.values(bundle).find(
    (file) => file.type === "chunk" && file.moduleIds?.some((id) => id.endsWith(module)),
  );
  if (start) visit(start.fileName);
  return [...found];
}

/** The stylesheets of these scripts. */
export const stylesOf = (bundle: Record<string, BuiltFile>, scripts: readonly string[]) => [
  ...new Set(scripts.flatMap((name) => [...(bundle[name]?.viteMetadata?.importedCss ?? [])])),
];

export interface Preloads {
  scripts: readonly string[];
  styles: readonly string[];
  /** MapLibre's worker, which no link can ask for in every browser. */
  worker: string;
}

/**
 * The inline script for viewer.html. `crossOrigin` as on the page's own script, or the
 * browser would fetch each file twice. The map's style is left on `window.kartaStyle` for
 * ViewerApp (opening.ts), asked for as it would; not with a key in the link, which has to
 * be exchanged first.
 */
export function preloadScript({ scripts, styles, worker }: Preloads): string {
  const list = JSON.stringify([
    ...styles.map((href) => ({ rel: "preload", as: "style", href })),
    ...scripts.map((href) => ({ rel: "modulepreload", href })),
  ]);
  return `if(/^\\/m\\/./.test(location.pathname)){for(const file of ${list})document.head.append(Object.assign(document.createElement("link"),{crossOrigin:""},file));if(!/[#&]key=/.test(location.hash)){window.kartaStyle=fetch("/pub/maps/"+location.pathname.split("/")[2]+"/style.json",{credentials:"omit"});window.kartaStyle.catch(()=>{})}fetch(${JSON.stringify(worker)},{priority:"low"}).catch(()=>{})}`;
}
