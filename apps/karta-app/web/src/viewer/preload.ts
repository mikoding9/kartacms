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
 * Asks for the tiles of the first view as soon as the style is there, while MapLibre still
 * loads (D-242). Only those a browser keeps, whose address names their build: MapLibre then
 * finds them in the browser's cache. It works out the same tiles as MapLibre does for a flat
 * map, and asks for none on a tilted, turned or round one, or for more than 12. As text: it
 * is part of the inline script.
 */
export const FIRST_TILES = `function(s,w,h){
const c=s.center,m=s.zoom,p=s.projection&&s.projection.type;
if(!c||m==null||s.pitch||s.bearing||(p&&p!=="mercator"))return[];
const out=[],r=c[1]*Math.PI/180,cx=(c[0]+180)/360,cy=(1-Math.asinh(Math.tan(r))/Math.PI)/2;
for(const id in s.sources){
const q=s.sources[id],u=q.tiles&&q.tiles[0];
if(q.type!=="vector"||!u||!/[?&]build=/.test(u)||m<(q.minzoom||0))continue;
if(!s.layers.some(l=>l.source===id&&(l.layout||{}).visibility!=="none"&&m>=(l.minzoom||0)&&m<(l.maxzoom||99)))continue;
const z=Math.min(Math.floor(m),q.maxzoom==null?22:q.maxzoom),n=2**z,a=w/1024/2**m,b=h/1024/2**m;
const x=v=>Math.floor(v*n),y=v=>Math.max(0,Math.min(n-1,x(v))),k=q.bounds;
for(let j=y(cy-b);j<=y(cy+b);j++)for(let i=x(cx-a);i<=x(cx+a);i++){
if(i<0||i>=n)continue;
const lon=i/n*360-180,lat=v=>Math.atan(Math.sinh(Math.PI*(1-2*v/n)))*180/Math.PI;
if(k&&(lon>k[2]||lon+360/n<k[0]||lat(j)<k[1]||lat(j+1)>k[3]))continue;
out.push(u.replace("{z}",z).replace("{x}",i).replace("{y}",j))}}
return out.length>12?[]:out}`.replaceAll("\n", "");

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
  return `if(/^\\/m\\/./.test(location.pathname)){for(const file of ${list})document.head.append(Object.assign(document.createElement("link"),{crossOrigin:""},file));if(!/[#&]key=/.test(location.hash)){window.kartaStyle=fetch("/pub/maps/"+location.pathname.split("/")[2]+"/style.json",{credentials:"omit"});window.kartaStyle.then(r=>r.ok&&r.clone().json()).then(s=>{if(s)for(const u of (${FIRST_TILES})(s,innerWidth,innerHeight))fetch(u,{priority:"low"}).catch(()=>{})}).catch(()=>{})}fetch(${JSON.stringify(worker)},{priority:"low"}).catch(()=>{})}`;
}
