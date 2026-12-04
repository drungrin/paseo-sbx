import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostRecord, KubeAccess, KubeContextView, KubeSelection, KubernetesView } from "../../shared/hosts";
import type { KubernetesSettings } from "../../shared/settings";
import { GUEST_KUBECONFIG } from "../../shared/kubernetes";
import { setCustomSecret, setGatewaySecret, type Gateway } from "./gateway";
import { KubeCredentials } from "./kube-credentials";
import { askCluster, KubeFront } from "./kube-front";
import { contextDefinition, guestKubeconfig, hostContexts, hostKubeconfigPath, readHostKubeconfig, upstreamOf, type KubeDoc, type Upstream } from "./kubeconfig";
import type { HostPaths } from "./paths";
import { readRecord, updateRecord } from "./records";
import { sbxOk, type SbxRunner } from "./sbx";

/**
 * Kubernetes in sandbox hosts (K2): each host made with it has a front on this host's loopback
 * (`kube-front.ts`) that its VM reaches through sbx's proxy, and a kubeconfig in the VM that points
 * at the front and holds only a placeholder. The host's credentials stay here.
 *
 * - At creation (and Recreate) the host gets a loopback port, a token (in a file of its own, never in
 *   the record), a sandbox-scoped custom secret whose placeholder stands for the token, and a
 *   network rule to the front (`installKube`).
 * - The front runs while the host's B does (`KubeFronts`, started and stopped with it). Each time it
 *   starts, and when the Kubernetes settings change, it reads this host's kubeconfig again, stores
 *   the sandbox's Claude gateway token again from the current Claude settings (so the token it
 *   refuses to forward is the one the proxy has), and writes the VM's kubeconfig.
 */

const ENV = "PASEO_SBX_KUBE_TOKEN";
const HOSTS = ["host.docker.internal", "localhost"];
const RESELECT = "the Kubernetes context or its credentials changed; choose the context again in Recreate";
const STALE_TICKET = "the Kubernetes context selection is out of date; refresh the list and choose the context again";
const CONTEXT_UNAVAILABLE = "the saved Kubernetes context is unavailable in the kubeconfig";
const CREDENTIAL_UNREADABLE = "the saved Kubernetes credential could not be read on this host";

export interface PreparedKubeAccess {
  access: KubeAccess;
  bind(token: string): string;
}

function bindingKey(key: string | Buffer, { file, context }: KubeAccess, definition: string): string {
  return createHmac("sha256", key).update(JSON.stringify(["paseo-sbx kube access v1", file, context, definition])).digest("hex");
}

function tokenFile(paths: HostPaths, name: string): string {
  return join(paths.root, "kube", `${name}.token`);
}

function readToken(paths: HostPaths, name: string): string {
  try {
    const token = readFileSync(tokenFile(paths, name), "utf8").trim();
    if (token) return token;
  } catch {
    // The same recovery applies when the file cannot be read or contains no token.
  }
  throw new Error("the front's token is missing on this host: Recreate the host to make a new one");
}

export function removeKubeToken(paths: HostPaths, name: string): void {
  rmSync(tokenFile(paths, name), { force: true });
}

/**
 * Gives a sandbox its front's credentials: a new token (a file only this user reads), its
 * sandbox-scoped custom secret, and the network rule to the front's port (`localhost:<port>` in
 * sbx's policy, `host.docker.internal` in the VM). Returns what the record keeps.
 */
export async function installKube(run: SbxRunner, paths: HostPaths, name: string, port: number, access: PreparedKubeAccess) {
  const token = randomBytes(24).toString("base64url");
  const file = tokenFile(paths, name);
  mkdirSync(join(paths.root, "kube"), { recursive: true, mode: 0o700 });
  chmodSync(join(paths.root, "kube"), 0o700);
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  const placeholder = await setCustomSecret(run, name, HOSTS, ENV, token);
  const rule = `localhost:${port}`;
  await sbxOk(run, ["policy", "allow", "network", "--sandbox", name, rule], `sbx policy allow ${rule}`);
  return { kube: { port, placeholder, rule }, kubeBinding: access.bind(token) };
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
  front: KubeFront;
  port: number;
  /** False until the front holds its port: each refresh tries again (another process may have had it). */
  listening: boolean;
  /** Bumped by each refresh and by stop: a refresh that is no longer the latest leaves no trace. */
  generation: number;
  queue: Promise<void>;
  view: KubernetesView;
}

/**
 * The fronts of the hosts whose B runs. `start` and `stop` follow B (`HostDaemons`); `refreshAll`
 * applies changed Kubernetes settings to the running ones.
 */
export class KubeFronts {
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

  /** Starts a host's front (nothing for a host made without Kubernetes, or one already running). */
  start(record: HostRecord): void {
    if (!record.kube || !record.kubeAccess || this.running.has(record.name)) return;
    const front = new KubeFront(record.kube.port);
    const entry: Running = {
      front,
      port: record.kube.port,
      listening: false,
      generation: 0,
      queue: Promise.resolve(),
      view: { state: "starting", port: record.kube.port, contexts: [], skipped: [], error: null },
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

  private fail(entry: Running, error: string): void {
    entry.front.configure(null, `Kubernetes is not available in this sandbox: ${error}`);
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
      if (!record?.kube || !record.kubeAccess) throw new Error("this sandbox has no Kubernetes selection");
      const settings = await this.deps.kubeSettings();
      const file = hostKubeconfigPath(settings.kubeconfig);
      if (!current()) return;
      const access = record.kubeAccess;
      let disabled = !settings.enabled ? "Kubernetes is off in the plugin settings" : null;
      let invalidate = file !== access.file;
      let doc: KubeDoc = {};
      let upstream: Upstream | null = null;
      let token = ""; // An empty guest kubeconfig has no route IDs and does not need the token.
      if (invalidate) {
        disabled = "the plugin's kubeconfig changed; choose a context in Recreate";
      } else if (!disabled && !record.kubeBinding) {
        disabled = RESELECT;
      } else if (!disabled) {
        token = readToken(this.deps.paths, name);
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
        port: record.kube.port,
        token,
        placeholder: record.kube.placeholder,
      });
      if (upstream && contexts[0]) {
        const routes = new Map([[contexts[0].id, upstream]]);
        const secrets = [token, ...(await this.gatewayToken(record, entry.front))];
        if (!current()) return;
        // Serving first: a kubectl that reads the new file finds its route.
        entry.front.configure({ token, secrets, routes });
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
      this.log(`${name}: Kubernetes front: ${why}`);
      this.fail(entry, why);
    }
  }

  /**
   * The sandbox's Claude gateway token, stored again from the current Claude settings: the proxy
   * then writes in the token the front checks for. None for a host without one.
   */
  private async gatewayToken(record: HostRecord, front: KubeFront): Promise<string[]> {
    if (!record.gatewayPlaceholder) return [];
    const gateway = this.deps.readGateway();
    if (!gateway?.token) {
      throw new Error("the host's Claude gateway has no token in the Claude settings now, so the front cannot tell it from a request: restore it, then stop and start the host, or Recreate it");
    }
    // Stored for another gateway's hosts, the secret would no longer reach the one B calls.
    if (gateway.baseUrl !== record.gatewayBaseUrl) {
      throw new Error("the Claude gateway in the Claude settings changed since the host was made, so the front cannot tell its token from a request: Recreate the host");
    }
    // The proxy can substitute the new token before sbx reports that it has installed it.
    front.protectSecret(gateway.token);
    const placeholder = await setGatewaySecret(this.deps.run, record.name, { ...gateway, token: gateway.token }, record.gatewayPlaceholder);
    if (placeholder !== record.gatewayPlaceholder) {
      throw new Error("sbx gave the Claude gateway's secret a new placeholder: Recreate the host");
    }
    return [gateway.token];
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
    picker?: { fronts: KubeFronts; record: HostRecord | null; ticket?: string },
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
