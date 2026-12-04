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
  invalidate(): void;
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

function lookup(doc: KubeDoc, name: string): { user: Fields; cluster: Fields } | null {
  const context = doc.contexts?.find((entry) => entry.name === name)?.context;
  if (!context) return null;
  const user = doc.users?.find((entry) => entry.name === context.user)?.user ?? {};
  const cluster = doc.clusters?.find((entry) => entry.name === context.cluster)?.cluster ?? {};
  return { user, cluster };
}

/** Why a context's exec plugin or auth provider cannot be used here; null when it can. */
export function dynamicUnsupported(user: Fields | undefined): string | null {
  const exec = user?.exec as Fields | undefined;
  if (exec) {
    const command = string(exec.command);
    if (!command) return "its exec plugin names no command";
    if (!string(exec.apiVersion)) return `its exec plugin (${command}) names no apiVersion`;
    if (!EXEC_API.has(String(exec.apiVersion))) return `its exec plugin (${command}) speaks ${String(exec.apiVersion)}, which kubectl no longer runs`;
    if (exec.interactiveMode === "Always") return `its exec plugin (${command}) always asks for input, and the front runs it without a terminal`;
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

/** A JWT's `exp`, in milliseconds; null when it is not a JWT or has none. */
export function jwtExpiry(token: string): number | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const exp = (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp * 1000 : null;
  } catch {
    return null;
  }
}

function fresh(credential: Credential, now: number): boolean {
  return credential.expires === null || credential.expires - MARGIN_MS > now;
}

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
  refresh: (context: string, file: string) => Promise<KubeDoc>;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

class Source implements CredentialSource {
  private kept: Credential | null = null;
  private running: Promise<Credential> | null = null;

  constructor(
    private readonly obtain: () => Promise<Credential>,
    private readonly now: () => number,
  ) {}

  get(): Promise<Credential> {
    if (this.kept && fresh(this.kept, this.now())) return Promise.resolve(this.kept);
    // One run at a time: every request that comes meanwhile waits for it.
    this.running ??= this.obtain().then(
      (credential) => {
        this.kept = credential;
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

  invalidate(): void {
    this.kept = null;
  }
}

/** The credentials of every context of this host that needs one got, shared by the fronts. */
export class KubeCredentials {
  private readonly sources = new Map<string, { source: Source; config: Fields }>();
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
    const provider = found.user["auth-provider"] as { name?: unknown; config?: Fields } | undefined;
    if (!exec && !provider) return null;
    const unsupported = dynamicUnsupported(found.user);
    if (unsupported) throw new Error(unsupported);
    const key = JSON.stringify(exec ? { context, exec, server: found.cluster.server } : { context, file, provider: provider!.name, issuer: provider!.config?.["idp-issuer-url"] });
    let entry = this.sources.get(key);
    if (!entry) {
      const created: { source: Source; config: Fields } = {
        source: new Source(exec ? () => this.execute(exec, found.cluster) : () => this.oidc(context, file, created.config), this.now),
        config: {},
      };
      entry = created;
      this.sources.set(key, entry);
    }
    // An OIDC provider signs in with the kubeconfig as last read: a token got on this host meanwhile is used.
    entry.config = provider?.config ?? {};
    return entry.source;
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
    if (result.code !== 0) {
      const said = result.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400);
      throw new Error(`${command} failed${said ? `: ${said}` : ` (exit ${result.code})`}`);
    }
    try {
      return parseExecCredential(result.stdout);
    } catch (error) {
      throw new Error(`${command}: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async oidc(context: string, file: string, config: Fields): Promise<Credential> {
    const now = this.now();
    const held = string(config["id-token"]);
    const expires = held ? jwtExpiry(held) : null;
    if (held && (expires === null || expires - MARGIN_MS > now)) return { authorization: `Bearer ${held}`, cert: null, key: null, expires };
    if (!string(config["refresh-token"])) throw new Error(`its OIDC token expired and it has no refresh token: sign in again on this host`);
    // kubectl refreshes the token and writes it back to the kubeconfig, without asking.
    const doc = await this.deps.refresh(context, file);
    const provider = lookup(doc, context)?.user["auth-provider"] as { config?: Fields } | undefined;
    const token = string(provider?.config?.["id-token"]);
    const renewed = token ? jwtExpiry(token) : null;
    if (!token || (renewed !== null && renewed - MARGIN_MS <= now)) throw new Error(`kubectl could not refresh its OIDC token: sign in again on this host`);
    return { authorization: `Bearer ${token}`, cert: null, key: null, expires: renewed };
  }
}
