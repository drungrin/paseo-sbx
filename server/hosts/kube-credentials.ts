import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import type { KubeDoc } from "./kubeconfig";

/**
 * The credentials of contexts that sign in with a command (an exec plugin: EKS, GKE, kubelogin...)
 * or with the OIDC auth provider, got on this host as kubectl would get them, never interactively:
 * a plugin that must ask (`interactiveMode: Always`) is not run, and one that would ask gets its
 * stdin closed. Each credential is kept until it expires (or until the cluster refuses it), and a
 * context has at most one run in flight, shared by every front that asks.
 */

type Fields = Record<string, unknown>;

export interface Credential {
  /** The `Authorization` value: `Bearer <token>`; null when the credential is a client certificate. */
  authorization: string | null;
  cert: Buffer | null;
  key: Buffer | null;
  /** Milliseconds since the epoch; null when it does not say. */
  expires: number | null;
}

/** A context's credential, got when asked, kept while valid. */
export interface CredentialSource {
  get(): Promise<Credential>;
  /** The cluster refused it: the next `get` gets a new one. */
  invalidate(refused: Credential): void;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the command could not start (`ENOENT`) or ran out of time. */
  error?: { code?: string; message: string };
}

export type CommandRunner = (command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<RunResult>;

/** Runs a command with its stdin closed (it still shares the daemon's session, and a terminal the daemon may have). */
export const runCommand: CommandRunner = (command, args, env, timeoutMs) =>
  new Promise((resolve) => {
    const child = execFile(command, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const failed = error && typeof error.code !== "number" ? { code: typeof error.code === "string" ? error.code : undefined, message: error.message } : undefined;
      resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout, stderr, error: failed });
    });
    child.stdin?.end();
  });

/** Ahead of a stated expiry, a credential is got again: a request does not race it. */
const MARGIN_MS = 60_000;
const EXEC_TIMEOUT_MS = 60_000;
const EXEC_API = new Set(["client.authentication.k8s.io/v1", "client.authentication.k8s.io/v1beta1"]);

const string = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function lookup(doc: KubeDoc, name: string) {
  const context = doc.contexts?.find((entry) => entry.name === name)?.context;
  if (!context) return null;
  const user = doc.users?.find((entry) => entry.name === context.user)?.user ?? {};
  const cluster = doc.clusters?.find((entry) => entry.name === context.cluster)?.cluster ?? {};
  return { user, cluster, userName: context.user, clusterName: context.cluster };
}

/** Why a context's exec plugin or auth provider cannot be used here; null when it can. */
export function dynamicUnsupported(user: Fields | undefined): string | null {
  const exec = user?.exec as Fields | undefined;
  if (exec) {
    const command = string(exec.command);
    if (!command) return "its exec plugin names no command";
    if (!string(exec.apiVersion)) return `its exec plugin (${command}) names no apiVersion`;
    if (!EXEC_API.has(String(exec.apiVersion))) return `its exec plugin (${command}) speaks ${String(exec.apiVersion)}, which kubectl no longer runs`;
    if (exec.interactiveMode === "Always") return `its exec plugin (${command}) always asks for input, and the front closes standard input`;
    return null;
  }
  const provider = user?.["auth-provider"] as { name?: unknown; config?: Fields } | undefined;
  if (provider) {
    const name = string(provider.name) ?? "(unnamed)";
    if (name !== "oidc") return `it signs in with the ${name} auth provider, which kubectl no longer runs: switch it to its exec plugin`;
    if (!string(provider.config?.["id-token"]) && !string(provider.config?.["refresh-token"])) return "its OIDC auth provider has no token yet: sign in once on this host";
    return null;
  }
  return null;
}

function jwtClaims(token: string): Fields | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Fields | null;
  } catch {
    return null;
  }
}

/** A JWT's `exp`, in milliseconds; null when it is not a JWT or has none. */
export function jwtExpiry(token: string): number | null {
  const exp = jwtClaims(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp * 1000) ? exp * 1000 : null;
}

function oidcSubject(token: string): string | null {
  const claims = jwtClaims(token);
  return string(claims?.iss) && string(claims?.sub) ? JSON.stringify([claims?.iss, claims?.sub]) : null;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function oidcBinding(found: NonNullable<ReturnType<typeof lookup>>) {
  const provider = found.user["auth-provider"] as { name?: unknown; config?: Fields } | undefined;
  if (found.user.exec || provider?.name !== "oidc") return null;
  const { "id-token": id, "refresh-token": refresh, ...providerSettings } = provider.config ?? {};
  const route = fingerprint([found.clusterName, found.userName, found.cluster, providerSettings]);
  return { route, id: string(id), refresh: string(refresh) };
}

type OidcBinding = NonNullable<ReturnType<typeof oidcBinding>>;

/** What an exec plugin printed, as a credential. */
export function parseExecCredential(stdout: string): Credential {
  let parsed: { kind?: unknown; status?: Fields };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    throw new Error("it printed no ExecCredential (not JSON)");
  }
  const status = parsed.status ?? {};
  const token = string(status.token);
  const cert = string(status.clientCertificateData);
  const key = string(status.clientKeyData);
  if (parsed.kind !== "ExecCredential" || (!token && !(cert && key))) throw new Error("it printed no token and no client certificate");
  if (token && !/^[\x21-\x7e]+$/.test(token)) throw new Error("it printed a token with spaces or control characters");
  const stamp = string(status.expirationTimestamp);
  const expires = stamp ? Date.parse(stamp) : NaN;
  if (status.expirationTimestamp !== undefined && !Number.isFinite(expires)) throw new Error("it printed an invalid expirationTimestamp");
  return {
    authorization: token ? `Bearer ${token}` : null,
    cert: !token && cert ? Buffer.from(cert) : null,
    key: !token && key ? Buffer.from(key) : null,
    expires: Number.isFinite(expires) ? expires : token ? jwtExpiry(token) : null,
  };
}

export interface CredentialDeps {
  run?: CommandRunner;
  /**
   * Has this host's kubectl sign the context in again (it refreshes an OIDC token in the
   * kubeconfig), then reads the kubeconfig anew.
   */
  refresh: (context: string, file: string, matches: (doc: KubeDoc) => boolean) => Promise<KubeDoc>;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

class Source implements CredentialSource {
  private kept: Credential | null = null;
  private running: Promise<Credential> | null = null;
  private refused: Credential | null = null;

  constructor(
    private readonly obtain: (refused: Credential | null) => Promise<Credential>,
    private readonly now: () => number,
    private readonly margin: number,
  ) {}

  get(): Promise<Credential> {
    if (this.kept && (this.kept.expires === null || this.kept.expires - this.margin > this.now())) return Promise.resolve(this.kept);
    // One run at a time: every request that comes meanwhile waits for it.
    this.running ??= this.obtain(this.refused).then(
      (credential) => {
        this.kept = credential;
        this.refused = null;
        this.running = null;
        return credential;
      },
      (error: unknown) => {
        this.running = null;
        throw error;
      },
    );
    return this.running;
  }

  invalidate(refused: Credential): void {
    if (this.kept !== refused) return;
    this.refused = refused;
    this.kept = null;
  }
}

/** The credentials of every context of this host that needs one got, shared by the fronts. */
export class KubeCredentials {
  private readonly sources = new Map<string, Source>();
  private readonly run: CommandRunner;
  private readonly now: () => number;

  constructor(private readonly deps: CredentialDeps) {
    this.run = deps.run ?? runCommand;
    this.now = deps.now ?? Date.now;
  }

  /**
   * The source of a context's credential, or null for one whose credential is in the kubeconfig.
   * The same configuration gets the same source, so a refresh keeps what it holds.
   */
  source(doc: KubeDoc, context: string, file: string): CredentialSource | null {
    const found = lookup(doc, context);
    if (!found) return null;
    const exec = found.user.exec as Fields | undefined;
    const oidc = oidcBinding(found);
    if (!exec && !oidc && !found.user["auth-provider"]) return null;
    const unsupported = dynamicUnsupported(found.user);
    if (unsupported) throw new Error(unsupported);
    const key = fingerprint([file, context, exec ? [exec, found.cluster] : oidc]);
    let source = this.sources.get(key);
    if (!source) {
      if (exec) {
        source = new Source(() => this.execute(exec, found.cluster), this.now, MARGIN_MS);
      } else {
        let bound = oidc!;
        let boundKey = key;
        const oidcSource = new Source(async (refused) => {
          bound = await this.oidc(context, file, bound, refused);
          const currentKey = fingerprint([file, context, bound]);
          if (currentKey !== boundKey) {
            // kubectl wrote a new binding. Never return its cached token for a reread of the old one.
            if (this.sources.get(boundKey) === oidcSource) this.sources.delete(boundKey);
            if (!this.sources.has(currentKey)) this.sources.set(currentKey, oidcSource);
            boundKey = currentKey;
          }
          return { authorization: `Bearer ${bound.id}`, cert: null, key: null, expires: jwtExpiry(bound.id!) };
        }, this.now, 0);
        source = oidcSource;
      }
      this.sources.set(key, source);
    }
    return source;
  }

  private async execute(exec: Fields, cluster: Fields): Promise<Credential> {
    const command = string(exec.command)!;
    const env: NodeJS.ProcessEnv = { ...(this.deps.env ?? process.env) };
    for (const item of Array.isArray(exec.env) ? (exec.env as Fields[]) : []) {
      if (string(item.name)) env[item.name as string] = typeof item.value === "string" ? item.value : "";
    }
    const spec: Fields = { interactive: false };
    if (exec.provideClusterInfo === true) {
      spec.cluster = {
        server: cluster.server,
        ...(string(cluster["certificate-authority-data"]) ? { "certificate-authority-data": cluster["certificate-authority-data"] } : {}),
        ...(string(cluster["tls-server-name"]) ? { "tls-server-name": cluster["tls-server-name"] } : {}),
        ...(cluster["insecure-skip-tls-verify"] === true ? { "insecure-skip-tls-verify": true } : {}),
        ...(exec.config !== undefined ? { config: exec.config } : {}),
      };
    }
    env.KUBERNETES_EXEC_INFO = JSON.stringify({ apiVersion: exec.apiVersion, kind: "ExecCredential", spec });
    const args = Array.isArray(exec.args) ? (exec.args as unknown[]).map(String) : [];
    const result = await this.run(command, args, env, EXEC_TIMEOUT_MS);
    if (result.error?.code === "ENOENT") throw new Error(`${command} is not on the PATH of Paseo's daemon`);
    // Not Node's message: it holds the whole command line, and a plugin's arguments may hold a secret.
    if (result.error) throw new Error(`${command} did not finish${result.error.code ? ` (${result.error.code})` : " in time"}`);
    if (result.code !== 0) throw new Error(`${command} failed (exit ${result.code}): check its sign-in on this host`);
    try {
      return parseExecCredential(result.stdout);
    } catch (error) {
      throw new Error(`${command}: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async oidc(context: string, file: string, bound: OidcBinding, refused: Credential | null): Promise<OidcBinding> {
    const usable = (token: string | null) => {
      if (!token || `Bearer ${token}` === refused?.authorization || !/^[\x21-\x7e]+$/.test(token)) return false;
      const expiry = jwtExpiry(token);
      return expiry === null || expiry > this.now();
    };
    if (usable(bound.id)) return bound;
    if (!bound.refresh) throw new Error("its OIDC token expired or was refused and it has no refresh token: sign in again on this host");
    const bindingOf = (doc: KubeDoc) => {
      const found = lookup(doc, context);
      return found ? oidcBinding(found) : null;
    };
    const doc = await this.deps.refresh(context, file, (before) => fingerprint(bindingOf(before)) === fingerprint(bound));
    const next = bindingOf(doc);
    if (!next || next.route !== bound.route) throw new Error("its OIDC context changed on this host: reload the front");
    if (!usable(next.id)) throw new Error("kubectl could not refresh its OIDC token: sign in again on this host");
    // A reread by name is not proof of identity: accept the same issuer/subject, or an unchanged
    // refresh token when there was no usable subject to compare (for example on first sign-in).
    const subject = bound.id && oidcSubject(bound.id);
    if (subject ? subject !== oidcSubject(next.id!) : next.refresh !== bound.refresh) {
      throw new Error("its OIDC identity changed on this host: reload the front");
    }
    return next;
  }
}
