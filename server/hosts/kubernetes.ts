import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostRecord, KubeAccess, KubeContextView, KubeSelection, KubernetesView } from "../../shared/hosts";
import type { KubernetesSettings } from "../../shared/settings";
import { GUEST_KUBECONFIG } from "../../shared/kubernetes";
import { tokenHeader } from "../../shared/access";
import { frontToken } from "./credentials";
import type { Gateway } from "./gateway";
import { KubeCredentials } from "./kube-credentials";
import { askCluster, HostFront, type Injection } from "./host-front";
import { contextDefinition, guestKubeconfig, hostContexts, hostKubeconfigPath, readHostKubeconfig, upstreamOf, type KubeDoc, type Upstream } from "./kubeconfig";
import type { HostPaths } from "./paths";
import { readRecord, updateRecord } from "./records";
import { sbxOk, type SbxRunner } from "./sbx";

/**
 * Each sandbox host made with the Host gateway, an agent endpoint over plain HTTP, an IP or
 * loopback, or Kubernetes has a front on this host's loopback
 * (`host-front.ts`) that its VM, and only its VM, reaches through sbx's proxy. sbx 0.55 and later
 * substitute credentials only over HTTPS, so the VM holds a random front key of its own, usable only
 * from this host's loopback for this one sandbox; the real credentials stay here.
 *
 * - At creation (and Recreate) the host gets a loopback port, a front key (in a file of its own,
 *   never in the record), the key in the VM (`writeFrontKey`, for B's gateway environment), and a
 *   network rule to the front (`installFront`).
 * - The front runs while the host's B does (`HostFronts`, started and stopped with it). Each time it
 *   starts, and when the Kubernetes settings change, it reads this host's kubeconfig again and
 *   writes the VM's kubeconfig (whose `as:` is the key). The Host gateway's route reads the
 *   gateway from the current Claude settings on each request; an endpoint's, its token from the
 *   plugin's state on this host (`credentials.ts`), used only for the URL it was given for.
 */

const RESELECT = "the Kubernetes context or its credentials changed; choose the context again in Recreate";
const STALE_TICKET = "the Kubernetes context selection is out of date; refresh the list and choose the context again";
const CONTEXT_UNAVAILABLE = "the saved Kubernetes context is unavailable in the kubeconfig";
const CREDENTIAL_UNREADABLE = "the saved Kubernetes credential could not be read on this host";

/** Where B finds the front key in the VM. */
export const GUEST_FRONT_KEY = "$HOME/.paseo-sbx-front-key";

/** The route B's Claude agents use for the gateway, and the base URL they are given. */
export const CLAUDE_GATEWAY_ROUTE = "claude";
export function frontRouteUrl(port: number, route: string): string {
  return `http://host.docker.internal:${port}/r/${route}`;
}

export interface PreparedKubeAccess {
  access: KubeAccess;
  bind(token: string): string;
}

function bindingKey(key: string | Buffer, { file, context }: KubeAccess, definition: string): string {
  return createHmac("sha256", key).update(JSON.stringify(["paseo-sbx kube access v1", file, context, definition])).digest("hex");
}

function keyFile(paths: HostPaths, name: string): string {
  return join(paths.root, "front", `${name}.key`);
}

/** Before the host front, Kubernetes hosts kept the same kind of key as their front's token here. */
function legacyKeyFile(paths: HostPaths, name: string): string {
  return join(paths.root, "kube", `${name}.token`);
}

function readToken(paths: HostPaths, name: string): string {
  for (const file of [keyFile(paths, name), legacyKeyFile(paths, name)]) {
    try {
      const token = readFileSync(file, "utf8").trim();
      if (token) return token;
    } catch {
      // The same recovery applies when the file cannot be read or contains no key.
    }
  }
  throw new Error("the front's key is missing on this host: Recreate the host to make a new one");
}

export function removeFrontKey(paths: HostPaths, name: string): void {
  rmSync(keyFile(paths, name), { force: true });
  rmSync(legacyKeyFile(paths, name), { force: true });
}

/**
 * Gives a sandbox its front: a new key (a file only this user reads) and the network rule to the
 * front's port (`localhost:<port>` in sbx's policy, `host.docker.internal` in the VM). Returns what
 * the record keeps, and the key, for `writeFrontKey` and the Kubernetes binding.
 */
export async function installFront(run: SbxRunner, paths: HostPaths, name: string, port: number): Promise<{ front: { port: number; rule: string }; key: string }> {
  const key = randomBytes(24).toString("base64url");
  const file = keyFile(paths, name);
  mkdirSync(join(paths.root, "front"), { recursive: true, mode: 0o700 });
  chmodSync(join(paths.root, "front"), 0o700);
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  const rule = `localhost:${port}`;
  await sbxOk(run, ["policy", "allow", "network", "--sandbox", name, rule], `sbx policy allow ${rule}`);
  return { front: { port, rule }, key };
}

/** Puts the front key in the VM, where B reads it at launch (over stdin: never in a command line). */
export async function writeFrontKey(run: SbxRunner, name: string, key: string): Promise<void> {
  await sbxOk(run, ["exec", "-i", name, "sh", "-c", `umask 077; cat > "${GUEST_FRONT_KEY}"`], "give the VM its front key", {
    input: `${key}\n`,
    timeoutMs: 120_000,
  });
}

export interface KubeDeps {
  paths: HostPaths;
  run: SbxRunner;
  readGateway: () => Gateway | null;
  kubeSettings: () => Promise<KubernetesSettings>;
  readKubeconfig?: (file: string) => Promise<KubeDoc>;
  /** The credentials of contexts that sign in with an exec plugin, shared by every front. */
  credentials?: KubeCredentials;
}

interface Running {
  front: HostFront;
  port: number;
  /** False until the front holds its port: each refresh tries again (another process may have had it). */
  listening: boolean;
  /** Bumped by each refresh and by stop: a refresh that is no longer the latest leaves no trace. */
  generation: number;
  queue: Promise<void>;
  view: KubernetesView;
  /** The key and injection routes last configured: Kubernetes failing leaves them served. */
  base: { token: string; injections: ReadonlyMap<string, Injection> } | null;
}

/** Whether a host has a front to run: an injection route (Claude's gateway, an endpoint), or Kubernetes with an explicit grant. */
export function needsFront(record: HostRecord): boolean {
  return record.front !== null && (record.routes.length > 0 || (record.kube && record.kubeAccess !== null));
}

/**
 * An endpoint route's upstream: the recorded URL, with the token the plugin keeps on this host in
 * the header the agent's protocol uses. Codex's: Paseo gives Codex the route's URL with `/v1`
 * appended, so an endpoint URL that already ends in `/v1` loses it here rather than doubling it.
 */
function endpointInjection(record: HostRecord, id: string, endpointToken: (id: string) => string | null): Injection {
  return {
    resolve: () => {
      const entry = record.access.find((access) => access.id === id && access.mode === "endpoint" && access.url);
      if (!entry) return { error: `this sandbox has no ${id} endpoint` };
      const url = new URL(entry.url!);
      if (id === "codex") url.pathname = url.pathname.replace(/\/v1\/*$/, "") || "/";
      if (entry.token !== "host") return { url, headers: {} };
      const token = endpointToken(id);
      if (!token) return { error: `the ${id} endpoint's token is missing on this host: Recreate the host with it` };
      const header = tokenHeader(id, entry);
      return { url, headers: { [header]: header === "authorization" ? `Bearer ${token}` : token } };
    },
  };
}

/**
 * A host's injection routes, each resolved from this host's current settings on every request. Why
 * the Claude settings cannot be read goes to `log` (once until it changes), not to the VM.
 */
export function injectionsOf(
  record: HostRecord,
  readGateway: () => Gateway | null,
  log: (message: string) => void = () => undefined,
  endpointToken: (id: string) => string | null = () => null,
): Map<string, Injection> {
  const injections = new Map<string, Injection>();
  let logged: string | null = null;
  for (const route of record.routes) {
    if (route.kind === "endpoint") {
      injections.set(route.name, endpointInjection(record, route.name, endpointToken));
      continue;
    }
    if (route.kind !== "claude-gateway") continue;
    injections.set(route.name, {
      resolve: () => {
        let gateway: Gateway | null;
        try {
          gateway = readGateway();
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          if (why !== logged) log(`the Host gateway's route cannot read the Claude settings: ${why}`);
          logged = why;
          return { error: "the Claude settings on this host cannot be read: see the plugin's log on this host" };
        }
        logged = null;
        if (!gateway) return { error: "there is no gateway in the Claude settings on this host now" };
        const headers: Record<string, string> = gateway.token ? { authorization: `Bearer ${gateway.token}` } : {};
        return { url: new URL(gateway.baseUrl), headers };
      },
    });
  }
  return injections;
}

/**
 * The fronts of the hosts whose B runs. `start` and `stop` follow B (`HostDaemons`); `refreshAll`
 * applies changed Kubernetes settings to the running ones.
 */
export class HostFronts {
  private readonly running = new Map<string, Running>();
  private readonly selectionKey = randomBytes(32);
  private readonly tickets = new Map<string, string>();
  private readonly contexts: KubeContexts;
  readonly credentials: KubeCredentials;

  constructor(
    private readonly deps: KubeDeps,
    private readonly log: (message: string) => void = (message) => console.warn(`[paseo-sbx] ${message}`),
  ) {
    this.credentials = deps.credentials ?? new KubeCredentials();
    this.contexts = new KubeContexts(this.credentials, (file) => this.read(file));
  }

  async listContexts(setting: string, ask: readonly string[], record?: HostRecord | null, ticket?: string) {
    const result = await this.contexts.list(setting, ask, record === undefined ? undefined : { fronts: this, record, ticket });
    if (result.error === null && record?.kubeBinding && record.kubeAccess?.file === result.file && !result.retained) {
      // A failed kubeconfig listing compared nothing. For a successful listing, handle only the grant it read.
      const saved = readRecord(this.deps.paths, record.name);
      if (saved?.kubeBinding === record.kubeBinding) {
        const unreadable = result.retentionError;
        const entry = this.running.get(record.name);
        if (entry) {
          entry.generation += 1;
          this.fail(entry, unreadable ?? RESELECT);
        }
        // Unreadable is not a changed definition: stay closed, but compare again next refresh.
        if (unreadable === undefined) updateRecord(this.deps.paths, record.name, { kubeBinding: undefined });
      }
    }
    return result;
  }

  private read(file: string): Promise<KubeDoc> {
    return (this.deps.readKubeconfig ?? readHostKubeconfig)(file);
  }

  /** The picker gets a random handle, not the key or a credential digest. Keep only recent handles. */
  selectionTicket(access: KubeAccess, definition: string): string {
    const key = bindingKey(this.selectionKey, access, definition);
    const ticket = this.tickets.get(key) ?? randomBytes(24).toString("base64url");
    this.tickets.delete(key);
    this.tickets.set(key, ticket);
    if (this.tickets.size > 2048) this.tickets.delete(this.tickets.keys().next().value!);
    return ticket;
  }

  /** Null means the host could not check the binding, not that it differs. */
  retainsAccess(record: HostRecord, access: KubeAccess, definition: string): boolean | null {
    if (!record.kubeBinding || record.kubeAccess?.file !== access.file || record.kubeAccess.context !== access.context) return false;
    try {
      return record.kubeBinding === bindingKey(readToken(this.deps.paths, record.name), access, definition);
    } catch {
      return null;
    }
  }

  /** Validate before changing a VM, without signing in. Seal this snapshot with the new token later. */
  async validateAccess(selection: KubeSelection | HostRecord, keep?: HostRecord): Promise<PreparedKubeAccess> {
    const explicit = "ticket" in selection;
    const saved = explicit ? keep : selection;
    const picked = explicit ? selection : selection.kubeAccess;
    if (!picked) throw new Error(RESELECT);
    const access = { context: picked.context, file: picked.file };
    const settings = await this.deps.kubeSettings();
    if (!settings.enabled) throw new Error("Kubernetes is disabled in the plugin settings");
    const file = hostKubeconfigPath(settings.kubeconfig);
    if (file !== access.file) throw new Error("the plugin's kubeconfig changed: choose a Kubernetes context again");
    const doc = await this.read(file);
    const upstream = upstreamOf(doc, access.context, undefined, (from, name) => this.credentials.source(from, name, file));
    const definition = contextDefinition(doc, access.context, upstream);
    if (explicit && (!selection.ticket || selection.ticket !== this.tickets.get(bindingKey(this.selectionKey, access, definition)))) {
      throw new Error(STALE_TICKET);
    }
    if (saved) {
      const retained = this.retainsAccess(saved, access, definition);
      if (!retained) throw new Error(retained === null ? CREDENTIAL_UNREADABLE : RESELECT);
    }
    return { access, bind: (token) => bindingKey(token, access, definition) };
  }

  /** Starts a host's front (nothing for a host without one, or one already running). */
  start(record: HostRecord): void {
    if (!needsFront(record) || !record.front || this.running.has(record.name)) return;
    const front = new HostFront(record.front.port);
    const entry: Running = {
      front,
      port: record.front.port,
      listening: false,
      generation: 0,
      queue: Promise.resolve(),
      view: { state: "starting", port: record.front.port, contexts: [], skipped: [], error: null },
      base: null,
    };
    this.running.set(record.name, entry);
    entry.queue = this.refresh(record.name, entry);
  }

  stop(name: string): void {
    const entry = this.running.get(name);
    if (!entry) return;
    this.running.delete(name);
    entry.generation += 1;
    void entry.front.close();
  }

  stopAll(): void {
    for (const name of [...this.running.keys()]) this.stop(name);
  }

  /** The running fronts read their settings and this host's kubeconfig again. */
  refreshAll(revoke = false): void {
    for (const [name, entry] of this.running) {
      // Revoke now, even if a previous refresh is waiting on a guest or the host kubeconfig.
      const generation = ++entry.generation;
      if (revoke) this.fail(entry, "Kubernetes settings changed; checking access again");
      entry.queue = entry.queue.then(() => {
        if (this.running.get(name) === entry && entry.generation === generation) return this.refresh(name, entry);
      });
    }
  }

  /** What a host's front serves now; null while it is not running. */
  view(name: string): KubernetesView | null {
    return this.running.get(name)?.view ?? null;
  }

  /** Resolves once the host's front has applied what it was asked so far (for tests). */
  settled(name: string): Promise<void> {
    return this.running.get(name)?.queue ?? Promise.resolve();
  }

  /** Kubernetes is not served, with why; the key and injection routes stay as they were. */
  private fail(entry: Running, error: string): void {
    if (entry.base) {
      const why = `Kubernetes is not available in this sandbox: ${error}`;
      entry.front.configure({ token: entry.base.token, secrets: [entry.base.token], routes: new Map(), injections: entry.base.injections, kubeUnavailable: why });
    } else entry.front.configure(null, `this sandbox's host front is not available: ${error}`);
    entry.view = { ...entry.view, state: "failed", contexts: [], skipped: [], error };
  }

  private async refresh(name: string, entry: Running): Promise<void> {
    const generation = ++entry.generation;
    const current = () => this.running.get(name) === entry && entry.generation === generation;
    try {
      if (!entry.listening) {
        await entry.front.listen().catch((error: unknown) => {
          throw new Error(`cannot listen on 127.0.0.1:${entry.port}: ${error instanceof Error ? error.message : error}`);
        });
        entry.listening = true;
        // Stopped while it got the port: let it go again.
        if (this.running.get(name) !== entry) {
          void entry.front.close();
          return;
        }
      }
      const record = readRecord(this.deps.paths, name);
      if (!record || !needsFront(record)) throw new Error("this sandbox has no front");
      const access = record.kube ? record.kubeAccess : null;
      const settings = access ? await this.deps.kubeSettings() : null;
      if (!current()) return;
      const file = settings ? hostKubeconfigPath(settings.kubeconfig) : null;
      // Before the key: a grant to another kubeconfig must not come back once a lost key is restored.
      if (access && file !== access.file && record.kubeBinding) updateRecord(this.deps.paths, name, { kubeBinding: undefined });
      const token = readToken(this.deps.paths, name);
      const injections = injectionsOf(
        record,
        this.deps.readGateway,
        (message) => this.log(`${name}: host front: ${message}`),
        (id) => frontToken(this.deps.paths, name, id, record.access.find((entry) => entry.id === id)?.url ?? null),
      );
      entry.base = { token, injections };
      if (!access || !settings || !file) {
        entry.front.configure({ token, secrets: [token], routes: new Map(), injections, kubeUnavailable: "this sandbox was made without Kubernetes" });
        entry.view = { state: "ready", port: entry.port, contexts: [], skipped: [], error: null };
        return;
      }
      let disabled = !settings.enabled ? "Kubernetes is off in the plugin settings" : null;
      let invalidate = file !== access.file;
      let doc: KubeDoc = {};
      let upstream: Upstream | null = null;
      if (invalidate) {
        disabled = "the plugin's kubeconfig changed; choose a context in Recreate";
      } else if (!disabled && !record.kubeBinding) {
        disabled = RESELECT;
      } else if (!disabled) {
        doc = await this.read(file);
        if (!current()) return;
        // Missing or unreadable definitions throw and fail closed without forgetting the binding.
        // Compare and serve the same snapshot, including the value read from any static token file.
        upstream = upstreamOf(doc, access.context, undefined, (from, context) => this.credentials.source(from, context, file));
        if (record.kubeBinding !== bindingKey(token, access, contextDefinition(doc, access.context, upstream))) {
          disabled = RESELECT;
          invalidate = true;
        }
      }
      if (disabled) {
        this.fail(entry, disabled); // Close existing HTTP and WebSocket streams before touching the VM.
        if (invalidate && record.kubeBinding) updateRecord(this.deps.paths, name, { kubeBinding: undefined });
      }
      const { config, contexts, skipped } = guestKubeconfig(doc, {
        names: disabled ? [] : [access.context],
        port: entry.port,
        token,
      });
      if (upstream && contexts[0]) {
        // Serving first: a kubectl that reads the new file finds its route.
        entry.front.configure({ token, secrets: [token], routes: new Map([[contexts[0].id, upstream]]), injections });
      }
      // Keep the new routes active even if the VM file could not be updated. An old file may point to a removed route.
      let unwritten: string | null = null;
      await sbxOk(
        this.deps.run,
        ["exec", "-i", name, "sh", "-c", `umask 077; mkdir -p "$(dirname '${GUEST_KUBECONFIG}')"; cat > '${GUEST_KUBECONFIG}'`],
        "write the VM's kubeconfig",
        { input: `${JSON.stringify(config, null, 2)}\n`, timeoutMs: 120_000 },
      ).catch((error: unknown) => {
        unwritten = `the VM's kubeconfig was not written: ${error instanceof Error ? error.message : String(error)}`;
      });
      if (!current()) return;
      if (unwritten) this.log(`${name}: Kubernetes front: ${unwritten}`);
      entry.view = {
        state: "ready",
        port: entry.port,
        contexts: contexts.map((context) => ({
          name: context.name,
          namespace: context.namespace,
          url: `http://host.docker.internal:${entry.port}/c/${context.id}`,
        })),
        skipped,
        error: unwritten ?? disabled,
      };
    } catch (error) {
      if (!current()) return;
      const why = error instanceof Error ? error.message : String(error);
      this.log(`${name}: host front: ${why}`);
      this.fail(entry, why);
    }
  }
}

const ADMIN_TTL_MS = 5 * 60_000;
const ADMIN_TIMEOUT_MS = 8000;

/**
 * Whether a context's identity may do anything in its cluster (`*` on `*`), asked with a
 * SelfSubjectAccessReview: what a sandbox given it could do too.
 */
async function isAdmin(upstream: Upstream): Promise<boolean> {
  const review = {
    apiVersion: "authorization.k8s.io/v1",
    kind: "SelfSubjectAccessReview",
    spec: { resourceAttributes: { verb: "*", group: "*", resource: "*" } },
  };
  const answer = await askCluster(upstream, "POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", review, ADMIN_TIMEOUT_MS);
  if (answer.status !== 201 && answer.status !== 200) {
    let message = "";
    try {
      message = String((JSON.parse(answer.body) as { message?: unknown }).message ?? "");
    } catch {
      // not a Status
    }
    throw new Error(`the cluster answered ${answer.status}${message ? `: ${message.slice(0, 200)}` : ""}`);
  }
  const decision = (JSON.parse(answer.body) as { status?: { allowed?: unknown; evaluationError?: unknown } } | null)?.status;
  if (typeof decision?.allowed !== "boolean" || (!decision.allowed && decision.evaluationError)) {
    throw new Error("the cluster returned no conclusive permissions decision");
  }
  return decision.allowed;
}

/**
 * This host's kubeconfig contexts for the settings. Only those named in `ask` (the chosen ones) are
 * asked whether they are admins, since asking runs a context's sign-in command; an answer is kept a
 * few minutes.
 */
export class KubeContexts {
  private readonly admins = new Map<string, { at: number; admin: boolean | null; error: string | null }>();

  constructor(
    private readonly credentials: KubeCredentials,
    private readonly read: (file: string) => Promise<KubeDoc> = (file) => readHostKubeconfig(file),
    private readonly now: () => number = Date.now,
    private readonly admin: (upstream: Upstream) => Promise<boolean> = isAdmin,
  ) {}

  async list(
    setting: string,
    ask: readonly string[] = [],
    picker?: { fronts: HostFronts; record: HostRecord | null; ticket?: string },
  ): Promise<{ file: string; error: string | null; current: string | null; contexts: KubeContextView[]; retained?: string | null; retentionError?: string }> {
    const file = hostKubeconfigPath(setting);
    let doc: KubeDoc;
    try {
      doc = await this.read(file);
    } catch (error) {
      return { file, error: error instanceof Error ? error.message : String(error), current: null, contexts: [] };
    }
    let retained: string | null = null;
    const saved = picker?.record?.kubeBinding ? picker.record.kubeAccess : null;
    const savedName = saved?.file === file ? saved.context : undefined;
    const listed = hostContexts(doc);
    // kubectl can report an empty document successfully when its file is missing.
    let retentionError = savedName && !listed.some(({ name }) => name === savedName) ? CONTEXT_UNAVAILABLE : undefined;
    const contexts = await Promise.all(
      listed.map(async (context): Promise<KubeContextView> => {
        const asked = ask.includes(context.name);
        const view: KubeContextView = { ...context, admin: null, adminError: null };
        if (context.unsupported) {
          if (context.name === savedName) retentionError = CONTEXT_UNAVAILABLE;
          return view;
        }
        if (!picker && !asked) return view;
        let upstream: Upstream;
        try {
          upstream = upstreamOf(doc, context.name, undefined, (from, name) => this.credentials.source(from, name, file));
        } catch (error) {
          if (context.name === savedName) retentionError = CREDENTIAL_UNREADABLE;
          return picker
            ? { ...view, unsupported: "its credential could not be read on this host" }
            : { ...view, adminError: error instanceof Error ? error.message : String(error) };
        }
        if (picker) {
          const access = { context: context.name, file };
          const definition = contextDefinition(doc, context.name, upstream);
          const keep = picker.record !== null && picker.fronts.retainsAccess(picker.record, access, definition);
          if (keep === null) retentionError = CREDENTIAL_UNREADABLE;
          else if (keep) retained = context.name;
          view.ticket = picker.fronts.selectionTicket(access, definition);
          // Do not sign in to a definition the operator hasn't selected, even when the alias matches.
          if (picker.ticket ? picker.ticket !== view.ticket : !keep) return view;
        }
        return asked ? { ...view, ...(await this.adminOf(upstream, file)) } : view;
      }),
    );
    return { file, error: null, current: doc["current-context"] || null, contexts, ...(picker ? { retained, retentionError } : {}) };
  }

  private async adminOf(upstream: Upstream, file: string): Promise<{ admin: boolean | null; adminError: string | null }> {
    // Same cluster, same identity: the answer kept is still good.
    const key = upstream.credential ? null : createHash("sha256").update(JSON.stringify([
      file, upstream.context, upstream.url.href, upstream.authorization, upstream.cert, upstream.key, upstream.ca, upstream.servername, upstream.insecure,
    ])).digest("hex");
    const kept = key ? this.admins.get(key) : undefined;
    if (kept && this.now() - kept.at < ADMIN_TTL_MS) return { admin: kept.admin, adminError: kept.error };
    const answer = await this.admin(upstream).then(
      (admin) => ({ admin, error: null }),
      (error: unknown) => ({ admin: null, error: `could not ask the cluster: ${error instanceof Error ? error.message : String(error)}` }),
    );
    // A failure is asked again next time: it may have been the network, or a credential since renewed.
    if (key && answer.error === null) this.admins.set(key, { at: this.now(), ...answer });
    return { admin: answer.admin, adminError: answer.error };
  }
}
