/**
 * Remote layers (D-091): test a source, create a layer from it, and change its
 * source and proxy settings. Admins only (the /api guards).
 *
 * The secret (D-093) is encrypted here, stored as ciphertext, and never
 * returned: the JSON says only whether one is set and when it changed.
 */
import { eq, like, or } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notAChoice, notThere } from "../errors.js";
import { type Layer, nextFreeSlug, slugify } from "../registry/layers.js";
import { rasterStartingStyle, remoteVectorStartingStyle } from "../registry/starting-styles.js";
import {
  SECRETS_KEY_MISSING,
  type SecretBox as SecretBoxImpl,
  SecretsUnavailable,
} from "../secrets.js";
import {
  cleanRules,
  type RemoteOptions,
  type RemoteProtocol,
  ruleProblems,
  SECRET_PLACEHOLDER,
  templateProblem,
  urlProblem,
  usesSecret,
} from "./options.js";
import {
  type Derived,
  type ProbeFetcher,
  type ProbeResult,
  type ProbeRules,
  probeRemote,
} from "./probe.js";
import { originOf, sameServer, secretTarget } from "./secret-target.js";

export type RemoteRow = typeof schema.remoteSources.$inferSelect;

/** Encrypts and decrypts proxy secrets (D-093). */
export type SecretBox = Pick<SecretBoxImpl, "encrypt" | "decrypt">;

/** What an admin sees of a layer's source (D-093: never the secret or its ciphertext). */
export interface RemoteJsonAdmin {
  protocol: RemoteProtocol;
  url: string;
  urlTemplate: string;
  options: RemoteOptions;
  proxy: boolean;
  headerRules: schema.RemoteRule[];
  queryRules: schema.RemoteRule[];
  hasSecret: boolean;
  secretUpdatedAt: Date | null;
}

/** What anyone else sees, and an admin's API key (D-172). */
export interface RemoteJsonPublic {
  protocol: RemoteProtocol;
  proxy: boolean;
}

/** A layer's `remote` field. Built field by field, so nothing else can slip in. */
export function remoteJson(row: RemoteRow, admin: true): RemoteJsonAdmin;
export function remoteJson(row: RemoteRow, admin: boolean): RemoteJsonAdmin | RemoteJsonPublic;
export function remoteJson(row: RemoteRow, admin: boolean): RemoteJsonAdmin | RemoteJsonPublic {
  if (!admin) return { protocol: row.protocol, proxy: row.proxy };
  return {
    protocol: row.protocol,
    url: row.url,
    urlTemplate: row.urlTemplate,
    options: row.options as RemoteOptions,
    proxy: row.proxy,
    headerRules: row.headerRules,
    queryRules: row.queryRules,
    hasSecret: row.secretCiphertext !== null,
    secretUpdatedAt: row.secretUpdatedAt,
  };
}

export interface ProbeRequest {
  protocol: RemoteProtocol;
  url: string;
  options?: RemoteOptions | undefined;
  proxy?: boolean | undefined;
  headerRules?: schema.RemoteRule[] | undefined;
  queryRules?: schema.RemoteRule[] | undefined;
  /** Used for this test only; never stored or echoed. */
  secret?: string | undefined;
  /**
   * An existing remote layer: without `secret`, its stored secret is used
   * for the test (Test connection on the layer page), while the address is on
   * the server the secret is for. Never returned.
   */
  layerId?: string | undefined;
}

export interface CreateRemoteLayer {
  title: string;
  protocol: RemoteProtocol;
  url: string;
  options: RemoteOptions;
  proxy: boolean;
  headerRules: schema.RemoteRule[];
  queryRules: schema.RemoteRule[];
  secret?: string | undefined;
}

export interface RemotePatch {
  url?: string | undefined;
  options?: RemoteOptions | undefined;
  proxy?: boolean | undefined;
  headerRules?: schema.RemoteRule[] | undefined;
  queryRules?: schema.RemoteRule[] | undefined;
  /** null removes it; a string replaces it; absent keeps it. */
  secret?: string | null | undefined;
}

export interface RemoteResult {
  layer: Layer;
  remote: RemoteRow;
  probe: ProbeResult;
  /** With the proxy off a failed probe only warns (D-091). */
  warnings: string[];
}

/** The stored secret is only for the server it was entered for (D-223). */
const secretNeeded = () =>
  new ApiError(
    400,
    "secret_needed",
    "The stored secret is only for the server it was entered for. Enter the secret for this address.",
  );

/**
 * The options as they are stored: with the other server that gets the secret,
 * if there is one. Throws when an admin has not confirmed that server.
 */
function withSecretOrigin(c: Checked, derived: Derived): RemoteOptions {
  const { secretOrigin, ...options } = derived.options;
  if (!c.hasSecret || !usesSecret([...c.headerRules, ...c.queryRules])) return options;
  const target = secretTarget(c.url, derived.urlTemplate);
  if (target === "own") return options;
  if (target === "insecure") {
    throw new ApiError(
      400,
      "secret_over_http",
      "The address is https, but its tiles are http, where others could read the secret. Ask the service for https tiles.",
    );
  }
  if (target === "unclear") {
    throw new ApiError(
      400,
      "invalid_url",
      "The server's name in the tiles' address changes with the tile, so the secret can't be sent there.",
    );
  }
  if (secretOrigin !== target.origin) {
    throw new ApiError(
      400,
      "secret_host_unconfirmed",
      `The tiles come from another server, ${target.origin}. Confirm that it may get the secret too.`,
      { origin: target.origin },
    );
  }
  return { ...options, secretOrigin };
}

export interface RemoteService {
  probe(input: ProbeRequest): Promise<{ probe: ProbeResult; derived: Derived }>;
  create(input: CreateRemoteLayer): Promise<RemoteResult>;
  /** `removed` names what switching the proxy off, or a new server, took away. */
  update(
    layerId: string,
    patch: RemotePatch,
  ): Promise<RemoteResult & { removed: ("headerRules" | "queryRules" | "secret")[] }>;
  /** The remote sources of these layers (all when omitted), by layer id. */
  forLayers(ids?: readonly string[]): Promise<Map<string, RemoteRow>>;
}

export interface RemoteServiceOptions {
  /** The guard in probe mode (D-091, D-094). */
  fetcher: ProbeFetcher;
  /** Without one, no secret can be set (409 secrets_key_missing). */
  secrets?: SecretBox | undefined;
  log?: ((message: string) => void) | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ZOOM = 24;

const keyMissing = () => new ApiError(409, "secrets_key_missing", SECRETS_KEY_MISSING);

/** Whether an error is the secret box's "no key" (src/secrets.ts). */
const isSecretsUnavailable = (e: unknown) => e instanceof SecretsUnavailable;

interface Checked {
  protocol: RemoteProtocol;
  url: string;
  options: RemoteOptions;
  proxy: boolean;
  headerRules: schema.RemoteRule[];
  queryRules: schema.RemoteRule[];
  /** Whether the layer will hold a secret after the change. */
  hasSecret: boolean;
}

/** The checks every request shares (contract §2 "Validation"). */
function check(input: Checked): Checked {
  const url = input.url.trim();
  const problem =
    urlProblem(url) ??
    (input.protocol === "xyz" || input.protocol === "vector_xyz"
      ? templateProblem(url)
      : undefined);
  if (problem) throw new ApiError(400, "invalid_url", problem);
  const headerRules = cleanRules(input.headerRules);
  const queryRules = cleanRules(input.queryRules);
  if (!input.proxy && (headerRules.length > 0 || queryRules.length > 0 || input.hasSecret)) {
    throw new ApiError(
      400,
      "proxy_required",
      "Rules and a secret need the proxy: without it, browsers read the remote server directly.",
    );
  }
  const problems = [...ruleProblems("header", headerRules), ...ruleProblems("query", queryRules)];
  if (problems.length > 0) throw new ApiError(400, "invalid_rules", problems.join(" "));
  if (!input.hasSecret && usesSecret([...headerRules, ...queryRules])) {
    throw new ApiError(
      400,
      "invalid_rules",
      `A rule uses ${SECRET_PLACEHOLDER}, but the layer has no secret.`,
    );
  }
  return { ...input, url, headerRules, queryRules };
}

/** Layer columns that follow the options: extent, zoom range, attribution. */
function layerColumns(options: RemoteOptions) {
  const minZoom = options.minZoom ?? 0;
  return {
    extent: options.bounds ? [...options.bounds] : null,
    minZoom,
    maxZoom: Math.max(minZoom, Math.min(options.maxZoom ?? 22, MAX_ZOOM)),
    attribution: options.attribution?.trim() || null,
  };
}

/** The checks on what the probe derived that a layer needs. */
function checkDerived(protocol: RemoteProtocol, derived: Derived): void {
  if (protocol === "wms" && (!derived.options.wmsLayers?.length || !derived.urlTemplate)) {
    throw new ApiError(400, "invalid_options", "Pick at least one WMS layer (options.wmsLayers).");
  }
  if (derived.kind === "vector" && !derived.options.sourceLayers?.length) {
    throw new ApiError(
      400,
      "invalid_options",
      "Name at least one source layer (options.sourceLayers): the style draws them.",
    );
  }
}

export function createRemoteService(db: Db, options: RemoteServiceOptions): RemoteService {
  const { fetcher, secrets } = options;
  const log = options.log ?? ((m: string) => console.warn(`[karta-app] ${m}`));

  function encrypt(plain: string): Buffer {
    if (!secrets) throw keyMissing();
    try {
      return secrets.encrypt(plain);
    } catch (e) {
      if (isSecretsUnavailable(e)) throw keyMissing();
      throw e;
    }
  }

  function decrypt(layerId: string, cipher: Buffer): string {
    if (!secrets) throw keyMissing();
    try {
      return secrets.decrypt(cipher);
    } catch (e) {
      if (isSecretsUnavailable(e)) throw keyMissing();
      log(`Remote layer ${layerId}: the stored secret cannot be decrypted.`);
      // Never the secret or the cause: only that it could not be read.
      throw new ApiError(
        409,
        "secret_unreadable",
        "The stored secret cannot be decrypted with the current keys. Set it again.",
      );
    }
  }

  async function runProbe(c: Checked, secret: string | null) {
    const rules: ProbeRules | null = c.proxy
      ? { headerRules: c.headerRules, queryRules: c.queryRules, secret }
      : null;
    return probeRemote(fetcher, {
      protocol: c.protocol,
      url: c.url,
      options: c.options,
      rules,
    });
  }

  /** Proxy on: the probe must pass. Off: a failure is a warning (D-091). */
  function judge(c: Checked, probe: ProbeResult): string[] {
    if (probe.ok) return [];
    if (c.proxy) {
      throw new ApiError(400, "probe_failed", probe.message, { probe });
    }
    return [`Test connection failed: ${probe.message} The layer is saved anyway.`];
  }

  /**
   * The remote layer: 404 when the id is in the path, 422 when the body names
   * it (D-111); 409 layer_not_remote for another kind of layer.
   */
  async function getLayer(
    id: string,
    missing: 404 | 422 = 404,
  ): Promise<{ layer: Layer; remote: RemoteRow }> {
    const [row] = UUID.test(id)
      ? await db
          .select({ layer: schema.layers, remote: schema.remoteSources })
          .from(schema.layers)
          .leftJoin(schema.remoteSources, eq(schema.remoteSources.layerId, schema.layers.id))
          .where(eq(schema.layers.id, id))
      : [];
    if (!row) throw missing === 404 ? notThere("layer", id) : notAChoice("layer", id);
    if (!row.remote) {
      throw new ApiError(409, "layer_not_remote", "The layer is not a remote layer.");
    }
    return { layer: row.layer, remote: row.remote };
  }

  return {
    async probe(input) {
      const proxy = input.proxy ?? false;
      let secret = input.secret ?? null;
      if (secret === null && proxy && input.layerId !== undefined) {
        const { url, secretCiphertext } = (await getLayer(input.layerId, 422)).remote;
        if (secretCiphertext !== null) {
          if (sameServer(input.url.trim(), url)) {
            secret = decrypt(input.layerId, secretCiphertext);
          } else if (usesSecret([...(input.headerRules ?? []), ...(input.queryRules ?? [])])) {
            throw secretNeeded();
          }
        }
      }
      const c = check({
        protocol: input.protocol,
        url: input.url,
        options: input.options ?? {},
        proxy,
        headerRules: input.headerRules ?? [],
        queryRules: input.queryRules ?? [],
        hasSecret: secret !== null,
      });
      return runProbe(c, secret);
    },

    async create(input) {
      const title = input.title.trim();
      if (!title) throw new ApiError(400, "invalid_body", "The title cannot be empty.");
      const secret = input.secret ?? null;
      const c = check({ ...input, hasSecret: secret !== null });
      // Encrypt before any request: a missing key is known without a probe.
      const ciphertext = secret !== null ? encrypt(secret) : null;
      const { probe, derived } = await runProbe(c, secret);
      const warnings = judge(c, probe);
      checkDerived(c.protocol, derived);
      const options = withSecretOrigin(c, derived);
      const style =
        derived.kind === "raster"
          ? rasterStartingStyle()
          : remoteVectorStartingStyle(derived.options.sourceLayers ?? []);
      const base = slugify(title);

      for (let attempt = 0; ; attempt++) {
        try {
          const created = await transact(db, async (tx) => {
            const taken = await tx
              .select({ slug: schema.layers.slug })
              .from(schema.layers)
              .where(or(eq(schema.layers.slug, base), like(schema.layers.slug, `${base}-%`)));
            const slug = nextFreeSlug(
              base,
              taken.map((t) => t.slug),
            );
            const [layer] = await tx
              .insert(schema.layers)
              .values({
                slug,
                kind: derived.kind,
                sourceType: "remote",
                title,
                ...layerColumns(options),
              })
              .returning();
            if (!layer) throw new Error("Inserting the layer returned no row.");
            const [defaultStyle] = await tx
              .insert(schema.styles)
              .values({ layerId: layer.id, name: "Default", spec: style })
              .returning({ id: schema.styles.id });
            if (!defaultStyle) throw new Error("Inserting the style returned no row.");
            const [withStyle] = await tx
              .update(schema.layers)
              .set({ defaultStyleId: defaultStyle.id })
              .where(eq(schema.layers.id, layer.id))
              .returning();
            const [remote] = await tx
              .insert(schema.remoteSources)
              .values({
                layerId: layer.id,
                protocol: c.protocol,
                url: c.url,
                urlTemplate: derived.urlTemplate,
                options,
                proxy: c.proxy,
                headerRules: c.headerRules,
                queryRules: c.queryRules,
                secretCiphertext: ciphertext,
                secretUpdatedAt: ciphertext ? new Date() : null,
              })
              .returning();
            if (!withStyle || !remote)
              throw new Error("Creating the remote layer returned no row.");
            await notifyCatalog(tx, { entity: "layer", id: layer.id, action: "insert" });
            return { layer: withStyle, remote };
          });
          return { ...created, probe, warnings };
        } catch (e) {
          // Someone took the slug meanwhile: try again with a fresh list.
          if (pgError(e)?.constraint === "layers_slug_key" && attempt < 5) continue;
          throw e;
        }
      }
    },

    async update(layerId, patch) {
      const current = await getLayer(layerId);
      const old = current.remote;
      const oldOptions = old.options as RemoteOptions;
      const proxy = patch.proxy ?? old.proxy;
      const removed: ("headerRules" | "queryRules" | "secret")[] = [];
      let headerRules = patch.headerRules ?? old.headerRules;
      let queryRules = patch.queryRules ?? old.queryRules;
      // The secret after the change: a new plain one, the stored one, or none.
      let ciphertext: Buffer | null = old.secretCiphertext;
      let secretChanged = false;
      if (patch.secret === null) {
        ciphertext = null;
        secretChanged = old.secretCiphertext !== null;
      }
      if (!proxy) {
        // Switching the proxy off takes the rules and the secret away (D-093).
        const sentRules = (patch.headerRules?.length ?? 0) + (patch.queryRules?.length ?? 0) > 0;
        if (sentRules || typeof patch.secret === "string") {
          throw new ApiError(
            400,
            "proxy_required",
            "Rules and a secret need the proxy: without it, browsers read the remote server directly.",
          );
        }
        if (old.headerRules.length > 0) removed.push("headerRules");
        if (old.queryRules.length > 0) removed.push("queryRules");
        if (old.secretCiphertext !== null) removed.push("secret");
        headerRules = [];
        queryRules = [];
        if (ciphertext !== null) secretChanged = true;
        ciphertext = null;
      }
      const newSecret = typeof patch.secret === "string" ? patch.secret : null;
      const usedSecret = usesSecret([...old.headerRules, ...old.queryRules]);
      const moved = patch.url !== undefined && !sameServer(patch.url.trim(), old.url);
      if (moved && newSecret === null && ciphertext !== null) {
        if (usesSecret([...headerRules, ...queryRules])) throw secretNeeded();
        ciphertext = null;
        secretChanged = true;
        removed.push("secret");
      }
      const c = check({
        protocol: old.protocol,
        url: patch.url ?? old.url,
        options: patch.options ?? oldOptions,
        proxy,
        headerRules,
        queryRules,
        hasSecret: newSecret !== null || ciphertext !== null,
      });
      if (newSecret !== null) {
        ciphertext = encrypt(newSecret);
        secretChanged = true;
      }
      // The probe needs the plain secret only if a rule uses it.
      const needsSecret = c.proxy && usesSecret([...c.headerRules, ...c.queryRules]);
      const plain =
        newSecret ?? (needsSecret && ciphertext !== null ? decrypt(layerId, ciphertext) : null);
      const { probe, derived } = await runProbe(c, plain);
      const warnings = judge(c, probe);
      checkDerived(c.protocol, derived);
      const options = withSecretOrigin(c, derived);
      // Confirming a server is not enough for a secret that this admin may not know.
      if (
        newSecret === null &&
        options.secretOrigin !== undefined &&
        options.secretOrigin !== oldOptions.secretOrigin &&
        !(usedSecret && options.secretOrigin === originOf(old.urlTemplate))
      ) {
        throw secretNeeded();
      }
      if (derived.kind !== current.layer.kind) {
        throw new ApiError(
          400,
          "kind_changed",
          `The source now gives ${derived.kind} tiles, but the layer is ${current.layer.kind}. Create a new layer instead.`,
        );
      }

      const updated = await transact(db, async (tx) => {
        const [remote] = await tx
          .update(schema.remoteSources)
          .set({
            url: c.url,
            urlTemplate: derived.urlTemplate,
            options,
            proxy: c.proxy,
            headerRules: c.headerRules,
            queryRules: c.queryRules,
            secretCiphertext: ciphertext,
            ...(secretChanged ? { secretUpdatedAt: ciphertext ? new Date() : null } : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.remoteSources.layerId, layerId))
          .returning();
        // No revision bump: nothing is cached for a remote layer. updated_at
        // changes, so a remote PMTiles header is read again (section 1).
        const [layer] = await tx
          .update(schema.layers)
          .set({
            ...(patch.options !== undefined || patch.url !== undefined
              ? layerColumns(options)
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.layers.id, layerId))
          .returning();
        if (!remote || !layer) {
          throw notThere("layer", layerId);
        }
        await notifyCatalog(tx, { entity: "layer", id: layerId, action: "update" });
        return { layer, remote };
      });
      return { ...updated, probe, warnings, removed };
    },

    async forLayers(ids) {
      if (ids && ids.length === 0) return new Map();
      const rows = await db.select().from(schema.remoteSources);
      const wanted = ids ? new Set(ids) : undefined;
      return new Map(
        rows.filter((r) => !wanted || wanted.has(r.layerId)).map((r) => [r.layerId, r]),
      );
    },
  };
}
