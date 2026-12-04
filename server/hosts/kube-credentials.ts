import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import type { KubeDoc } from "./kubeconfig";

/** Exec plugins run on this host with stdin closed and share one run in flight per context. */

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
  return { user, cluster };
}

/** Why a context's exec plugin or auth provider cannot be used here; null when it can. */
export function dynamicUnsupported(user: Fields | undefined): string | null {
  const provider = user?.["auth-provider"] as { name?: unknown } | undefined;
  if (provider) {
    const name = string(provider.name) ?? "(unnamed)";
    return `it uses the legacy ${name} auth provider, which this front does not support: configure a non-interactive exec credential plugin on this host`;
  }
  const exec = user?.exec as Fields | undefined;
  if (exec) {
    const command = string(exec.command);
    if (!command) return "its exec plugin names no command";
    if (!string(exec.apiVersion)) return `its exec plugin (${command}) names no apiVersion`;
    if (!EXEC_API.has(String(exec.apiVersion))) return `its exec plugin (${command}) speaks ${String(exec.apiVersion)}, which kubectl no longer runs`;
    if (exec.interactiveMode === "Always") return `its exec plugin (${command}) always asks for input, and the front closes standard input`;
    return null;
  }
  return null;
}

/** A JWT's `exp`, in milliseconds; null when it is not a JWT or has none. */
export function jwtExpiry(token: string): number | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const exp = (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown } | null)?.exp;
    return typeof exp === "number" && Number.isFinite(exp * 1000) ? exp * 1000 : null;
  } catch {
    return null;
  }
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
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

class ExecSource implements CredentialSource {
  private kept: Credential | null = null;
  private running: Promise<Credential> | null = null;

  constructor(
    private readonly obtain: () => Promise<Credential>,
    private readonly now: () => number,
  ) {}

  get(): Promise<Credential> {
    if (this.kept && (this.kept.expires === null || this.kept.expires - MARGIN_MS > this.now())) return Promise.resolve(this.kept);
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

  invalidate(refused: Credential): void {
    if (this.kept !== refused) return;
    this.kept = null;
  }
}

/** The credentials of every context of this host that needs one got, shared by the fronts. */
export class KubeCredentials {
  private readonly sources = new Map<string, ExecSource>();
  private readonly run: CommandRunner;
  private readonly now: () => number;

  constructor(private readonly deps: CredentialDeps = {}) {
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
    const { user, cluster } = found;
    const unsupported = dynamicUnsupported(user);
    if (unsupported) throw new Error(unsupported);
    const exec = user.exec as Fields | undefined;
    if (!exec) return null;
    const key = createHash("sha256").update(JSON.stringify([file, context, exec, cluster])).digest("hex");
    let source = this.sources.get(key);
    if (!source) {
      source = new ExecSource(() => this.execute(exec, cluster), this.now);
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
}
