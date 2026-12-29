import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { type Connect, defineConfig, type Plugin } from "vite";
import { APP_NAME } from "./src/brand/name.ts";
import { isExplorePath } from "./src/explore/paths.ts";
import { preloadScript, scriptsOf, stylesOf } from "./src/viewer/preload.ts";

// The Hono dev server runs on the host; Vite forwards the three route prefixes to it.
// Storage is never proxied: a signed URL includes the host in its signature.
const target = `http://127.0.0.1:${process.env.KARTA_PORT ?? 3000}`;

/**
 * A viewer-page route without a file extension (as karta-app's src/spa.ts
 * serves it): /m or /m/… (D-073), and /explore or /explore/… (D-122).
 */
export const isViewerPath = (path: string) =>
  (/^\/(m|preview)(\/|$)/.test(path) || isExplorePath(path)) && !/\/[^/]*\.[^/]*$/.test(path);

/**
 * Serves viewer.html for /m/* and /explore* on the Vite dev and preview
 * servers, as karta-app does in production (D-073, D-122). The query string is
 * kept; the fragment never reaches a server.
 */
function viewerRoutes(): Plugin {
  const rewrite: Connect.NextHandleFunction = (req, _res, next) => {
    const url = req.url ?? "";
    const queryAt = url.indexOf("?");
    const path = queryAt === -1 ? url : url.slice(0, queryAt);
    if (isViewerPath(path)) req.url = `/viewer.html${queryAt === -1 ? "" : url.slice(queryAt)}`;
    next();
  };
  return {
    name: "karta-viewer-routes",
    configureServer: (server) => {
      server.middlewares.use(rewrite);
    },
    configurePreviewServer: (server) => {
      server.middlewares.use(rewrite);
    },
  };
}

/** Puts the app name (src/brand/name.ts) into the HTML pages' %KARTA_APP_NAME%. */
function appName(): Plugin {
  return {
    name: "karta-app-name",
    transformIndexHtml: (html) => html.replaceAll("%KARTA_APP_NAME%", APP_NAME),
  };
}

/**
 * Makes a map's page ask for all it needs at once (src/viewer/preload.ts). The
 * script is inline, and karta-app allows it by its hash, as it does the theme's (D-182).
 */
function viewerPreload(): Plugin {
  return {
    name: "karta-viewer-preload",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, { filename, bundle }) {
        if (!filename.endsWith("viewer.html") || !bundle) return html;
        // MapLibre first: it is the largest, and over HTTP/1.1 only six files come at a time.
        const map = scriptsOf(bundle, "/src/viewer/gl.ts");
        const viewer = scriptsOf(bundle, "/src/viewer/ViewerApp.tsx");
        // The parts of a designed page are few KB, and most maps have a design.
        const parts = scriptsOf(bundle, "/src/page/parts.tsx");
        const worker = Object.keys(bundle).find((file) => file.includes("maplibre-gl-worker"));
        if (![map, viewer, parts].every((files) => files.length > 0) || !worker)
          throw new Error("viewer.html: the map viewer's files were not found");
        const all = [...new Set([...map, ...viewer, ...parts])];
        // Without those the page names already.
        const paths = (files: string[]) =>
          files.map((file) => `/${file}`).filter((file) => !html.includes(file));
        const preloads = {
          scripts: paths(all),
          styles: paths(stylesOf(bundle, all)),
          worker: `/${worker}`,
        };
        return [{ tag: "script", children: preloadScript(preloads), injectTo: "head" }];
      },
    },
  };
}

/**
 * A Brotli copy beside each script and stylesheet, which karta-app sends as it is (src/spa.ts):
 * smaller than what a proxy can make in passing, and made once. Only of the hashed files:
 * the pages change on their way out.
 */
function brotliCopies(): Plugin {
  let dir = "";
  return {
    name: "karta-brotli",
    apply: "build",
    configResolved: (config) => {
      dir = join(config.root, config.build.outDir, config.build.assetsDir);
    },
    closeBundle: () => {
      for (const name of readdirSync(dir)) {
        if (!/\.(js|css|svg)$/.test(name)) continue;
        const file = readFileSync(join(dir, name));
        if (file.length < 1024) continue;
        const params = { [constants.BROTLI_PARAM_SIZE_HINT]: file.length };
        writeFileSync(join(dir, `${name}.br`), brotliCompressSync(file, { params }));
      }
    },
  };
}

export default defineConfig({
  plugins: [viewerRoutes(), appName(), viewerPreload(), react(), tailwindcss(), brotliCopies()],
  build: {
    // What each page loads, for the page-size check (scripts/page-size.mjs).
    manifest: true,
    // Two pages: the admin panel and the shared map viewer (D-073). React and
    // MapLibre (with PMTiles) go into named chunks that both pages share.
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        viewer: fileURLToPath(new URL("./viewer.html", import.meta.url)),
      },
      output: {
        // MapLibre's worker is an .mjs file. Cloudflare and others keep files by their
        // ending, and don't know that one: every first visit would fetch it from karta-app.
        assetFileNames: ({ names }) =>
          names.some((name) => name.endsWith(".mjs"))
            ? "assets/[name]-[hash].js"
            : "assets/[name]-[hash][extname]",
        codeSplitting: {
          groups: [
            // The PMTiles protocol (D-095) loads only with MapLibre.
            { name: "maplibre", test: /node_modules[\\/](maplibre-gl|pmtiles|fflate)[\\/]/ },
            { name: "react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": target,
      "/ogc": target,
      "/pub": target,
      // The root files follow the catalogue setting (D-124).
      "/robots.txt": target,
      "/sitemap.xml": target,
      "/llms.txt": target,
    },
  },
});
