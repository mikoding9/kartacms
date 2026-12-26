/**
 * The map viewer's files, asked for with the page (M46). main.tsx imports ViewerApp only
 * on /m/…, so the browser would learn of MapLibre and the rest only after React had come
 * and run: one more round of waiting before anything shows, about a second on a slow
 * phone. The build puts the list into viewer.html (vite.config.ts), with a script that
 * asks for the files at once, on a map's page only: the catalogue needs none of them.
 */

/** What this needs to know of a file of the build. */
export interface BuiltFile {
  type: string;
  fileName: string;
  facadeModuleId?: string | null | undefined;
  imports?: string[] | undefined;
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
    (file) => file.type === "chunk" && file.facadeModuleId?.endsWith(module),
  );
  if (start) visit(start.fileName);
  return [...found];
}

/**
 * The inline script for viewer.html. `crossOrigin` as on the page's own script, or the
 * browser would fetch each file twice.
 */
export function preloadScript(files: readonly string[]): string {
  return `if(/^\\/m\\/./.test(location.pathname))for(const href of ${JSON.stringify(files)}){const link=document.createElement("link");link.rel="modulepreload";link.crossOrigin="";link.href=href;document.head.append(link)}`;
}
