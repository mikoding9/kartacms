// pnpm install hook. Keeps better-auth's optional peers out of production.
//
// better-auth declares optional peers for every framework and tool it can work
// with. pnpm links an optional peer whenever the workspace has it, so drizzle-kit
// and vitest (the server's dev tools), react (the admin SPA's) and vue (the API
// reference's, which brings TypeScript's compiler) became
// dependencies of better-auth itself, and `pnpm install --prod` then put them,
// with vite, jsdom and the rest, into the karta-app image.
//
// kartaCMS uses only better-auth's core and its Drizzle adapter, which need
// drizzle-orm and pg; those stay. The peers below serve its CLI, test helpers
// and React and Vue clients (React's types too), which kartaCMS does not use, so
// they are removed from better-auth's manifest before resolution.
const UNUSED_BETTER_AUTH_PEERS = [
  "drizzle-kit",
  "vitest",
  "react",
  "react-dom",
  "@types/react",
  "vue",
];

function readPackage(pkg) {
  if (pkg.name === "better-auth") {
    for (const name of UNUSED_BETTER_AUTH_PEERS) {
      if (pkg.peerDependencies) delete pkg.peerDependencies[name];
      if (pkg.peerDependenciesMeta) delete pkg.peerDependenciesMeta[name];
    }
  }
  return pkg;
}

module.exports = { hooks: { readPackage } };
