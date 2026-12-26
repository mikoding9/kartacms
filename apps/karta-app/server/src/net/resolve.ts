/**
 * How the outbound guard finds the addresses of a host name (rule 13, D-223).
 *
 * The system's own lookup (getaddrinfo) holds one of the few threads that Node
 * has for it, for as long as the name's server keeps it waiting, and the
 * database's connections wait for the same threads. So a name that a person
 * typed is looked up without it: in the hosts file, then by DNS queries over
 * sockets of their own, which end after a few seconds.
 *
 * Only a host that the operator listed by name (`KARTA_PROXY_ALLOW_PRIVATE`)
 * still goes to the system, which may know it in other ways (mDNS, for one).
 * Nobody else can choose those names, and each holds one thread at most.
 *
 * This finds addresses and allows none: the guard checks each one it is given.
 */
import dns, { type LookupAddress } from "node:dns";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";

/** Resolves a host name to all its addresses; rejects when it has none. */
export type HostResolver = (hostname: string) => Promise<LookupAddress[]>;

export interface ResolverOptions {
  /** Whether the operator listed the host by its name. */
  isListed?: ((hostname: string) => boolean) | undefined;
  /** For tests: the name servers, the files and the time limit. */
  servers?: string[] | undefined;
  hostsFile?: string | undefined;
  resolvFile?: string | undefined;
  limitMs?: number | undefined;
}

/** For the whole of a lookup, whatever it has to ask. */
const LIMIT_MS = 4_000;
/** For the first try of one query; the second gets more. */
const QUERY_MS = 1_500;
/** How long the other kind of address may take once there is one. */
const OTHER_KIND_MS = 300;
/** How long the two files are kept. */
const FILES_MS = 5_000;
const MAX_SEARCH = 6;

const notFound = () => new Error("The host name could not be resolved.");

const isTimeout = (e: unknown) =>
  ["ETIMEOUT", "ECANCELLED"].includes((e as { code?: string } | null)?.code ?? "");

const lines = (text: string) => text.split("\n").map((l) => l.replace(/[#;].*/, "").trim());

function parseHosts(text: string): Map<string, LookupAddress[]> {
  const hosts = new Map<string, LookupAddress[]>();
  for (const line of lines(text)) {
    const [address = "", ...names] = line.split(/\s+/);
    const family = isIP(address);
    // Not one with a zone: it is of one network card, and never public.
    if (family === 0 || address.includes("%")) continue;
    for (const name of names) {
      const key = name.toLowerCase();
      hosts.set(key, [...(hosts.get(key) ?? []), { address, family }]);
    }
  }
  return hosts;
}

/** The domains a name is tried in, as in Kubernetes: the last line counts. */
function parseSearch(text: string): string[] {
  let search: string[] = [];
  for (const line of lines(text)) {
    const [word, ...domains] = line.split(/\s+/);
    if (word === "search" || word === "domain") search = domains;
  }
  return search
    .map((d) => d.replace(/\.$/, ""))
    .filter((d) => d !== "")
    .slice(0, MAX_SEARCH);
}

const v4First = (all: LookupAddress[]) => all.toSorted((a, b) => a.family - b.family);

export function createResolver(options: ResolverOptions = {}): HostResolver {
  const limitMs = options.limitMs ?? LIMIT_MS;
  let files: Promise<{ hosts: Map<string, LookupAddress[]>; search: string[] }> | undefined;
  let filesUntil = 0;
  const asking = new Map<string, Promise<LookupAddress[]>>();

  function readFiles() {
    if (files && Date.now() < filesUntil) return files;
    filesUntil = Date.now() + FILES_MS;
    const read = (path: string) => readFile(path, "utf8").catch(() => "");
    files = Promise.all([
      read(options.hostsFile ?? "/etc/hosts"),
      read(options.resolvFile ?? "/etc/resolv.conf"),
    ]).then(([hosts, resolv]) => ({ hosts: parseHosts(hosts), search: parseSearch(resolv) }));
    return files;
  }

  /** One name's addresses by DNS; empty when it has none. Rejects when no server answers. */
  async function query(name: string, signal: AbortSignal): Promise<LookupAddress[]> {
    // One of its own, so that it can be ended without ending another's.
    const resolver = new dns.promises.Resolver({ timeout: QUERY_MS, tries: 2 });
    if (options.servers) resolver.setServers(options.servers);
    const cancel = () => resolver.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    let other: NodeJS.Timeout | undefined;
    const ask = async (family: 4 | 6) => {
      const found = await (family === 4 ? resolver.resolve4(name) : resolver.resolve6(name));
      if (found.length > 0) other ??= setTimeout(cancel, OTHER_KIND_MS);
      return found.map((address) => ({ address, family }));
    };
    try {
      const answers = await Promise.allSettled([ask(4), ask(6)]);
      const found = answers.flatMap((a) => (a.status === "fulfilled" ? a.value : []));
      if (found.length > 0) return found;
      for (const a of answers) if (a.status === "rejected" && isTimeout(a.reason)) throw a.reason;
      return [];
    } finally {
      clearTimeout(other);
      signal.removeEventListener("abort", cancel);
    }
  }

  async function find(hostname: string, signal: AbortSignal): Promise<LookupAddress[]> {
    const name = hostname.toLowerCase().replace(/\.$/, "");
    const { hosts, search } = await readFiles();
    const known = hosts.get(name);
    if (known) return v4First(known);
    // A name of one word is first another machine's nearby, as the system has it.
    const near = hostname.endsWith(".") ? [] : search.map((domain) => `${name}.${domain}`);
    for (const full of name.includes(".") ? [name, ...near] : [...near, name]) {
      signal.throwIfAborted();
      const found = await query(full, signal);
      if (found.length > 0) return found;
    }
    throw notFound();
  }

  /** By the system. All who ask for a name share one lookup, also after they gave up. */
  function askSystem(hostname: string): Promise<LookupAddress[]> {
    const key = hostname.toLowerCase();
    let going = asking.get(key);
    if (!going) {
      going = dns.promises.lookup(hostname, { all: true }).finally(() => asking.delete(key));
      asking.set(key, going);
    }
    return going;
  }

  return async (hostname) => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(notFound());
      }, limitMs);
    });
    try {
      return await Promise.race([
        options.isListed?.(hostname) ? askSystem(hostname) : find(hostname, controller.signal),
        late,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}
