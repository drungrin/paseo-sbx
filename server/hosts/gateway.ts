import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HostSbxError, sbxOk, type SbxRunner } from "./sbx";

export interface Gateway {
  /** `ANTHROPIC_BASE_URL` as B's agents use it. */
  baseUrl: string;
  /** Network rule letting the sandbox reach it (`host:port`). */
  rule: string;
  /** Hosts sbx's proxy swaps the token placeholder on. */
  secretHosts: string[];
  /** The real token, or null when the gateway takes none. Never written to disk by the plugin. */
  token: string | null;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * The Claude gateway of your host Claude settings (`env.ANTHROPIC_BASE_URL`, `env.ANTHROPIC_AUTH_TOKEN`),
 * or null when there is no settings file or no base URL. A settings file that cannot be read or
 * parsed, or a base URL that is not a URL, is an error: a sandbox created without its gateway
 * would only fail later, in the agent. A loopback gateway is reached from the VM at
 * `host.docker.internal`, which sbx's policy names `localhost`.
 */
export function readGateway(env: NodeJS.ProcessEnv = process.env, home = homedir()): Gateway | null {
  const file = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read ${file}: ${error instanceof Error ? error.message : error}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : error}`);
  }
  const rawEnv = parsed && typeof parsed === "object" ? (parsed as { env?: unknown }).env : undefined;
  const settingsEnv = rawEnv && typeof rawEnv === "object" ? (rawEnv as Record<string, unknown>) : {};
  const base = typeof settingsEnv.ANTHROPIC_BASE_URL === "string" ? settingsEnv.ANTHROPIC_BASE_URL : null;
  if (!base) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error(`env.ANTHROPIC_BASE_URL in ${file} is not a URL`);
  }
  // The URL is given to the VM as is: a credential in it would reach the agent.
  if (url.username || url.password) {
    throw new Error(`env.ANTHROPIC_BASE_URL in ${file} carries a credential: put the token in env.ANTHROPIC_AUTH_TOKEN`);
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const loopback = LOOPBACK.has(url.hostname);
  if (loopback) url.hostname = "host.docker.internal";
  const token = typeof settingsEnv.ANTHROPIC_AUTH_TOKEN === "string" && settingsEnv.ANTHROPIC_AUTH_TOKEN ? settingsEnv.ANTHROPIC_AUTH_TOKEN : null;
  return {
    baseUrl: url.toString(),
    rule: `${loopback ? "localhost" : url.hostname}:${port}`,
    secretHosts: loopback ? ["host.docker.internal", "localhost"] : [url.hostname],
    token,
  };
}

/**
 * The gateway's network rule of a host recorded before `gatewayRule` was: guessed from the base URL,
 * where a loopback gateway is `host.docker.internal` (`localhost` in sbx's policy).
 */
export function gatewayRuleOf(record: { gatewayRule?: string | null; gatewayBaseUrl: string | null }): string | null {
  if (record.gatewayRule) return record.gatewayRule;
  const baseUrl = record.gatewayBaseUrl;
  if (!baseUrl) return null;
  const url = new URL(baseUrl);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.hostname === "host.docker.internal" ? "localhost" : url.hostname}:${port}`;
}

const PLACEHOLDER = /sbx-cs-[A-Za-z0-9]+/;

/**
 * A custom secret scoped to one sandbox: sbx's proxy swaps its placeholder for `value` in requests to
 * `hosts`, and the VM only sees the placeholder (in `env`). The value goes to sbx over stdin; storing
 * it again under its `placeholder` replaces the value and keeps the placeholder. Returns the
 * placeholder. `sbx rm` removes it with the sandbox (sbx 0.54).
 */
export async function setCustomSecret(
  run: SbxRunner,
  sandbox: string,
  hosts: readonly string[],
  env: string,
  value: string,
  placeholder?: string,
): Promise<string> {
  // A new one gets a placeholder from sbx. One that exists is replaced only under its own
  // placeholder: without it, sbx 0.54 refuses a second secret for the same env.
  const keep = placeholder ? ["--placeholder", placeholder] : [];
  const result = await run(
    ["secret", "set-custom", "--sandbox", sandbox, ...hosts.flatMap((host) => ["--host", host]), "--env", env, ...keep, "--value-stdin"],
    { input: value },
  );
  if (result.code !== 0) throw new HostSbxError("sbx secret set-custom", result);
  // sbx prints the generated placeholder on stdout or stderr depending on the terminal.
  const reported = PLACEHOLDER.exec(`${result.stdout}\n${result.stderr}`)?.[0];
  if (!reported) throw new Error(`sbx did not report the secret's placeholder: ${`${result.stdout} ${result.stderr}`.trim()}`);
  return reported;
}

/**
 * Stores the gateway's token for one sandbox; given the placeholder it has, stores it again under it
 * (from the current Claude settings, before its Kubernetes front starts).
 */
export function setGatewaySecret(run: SbxRunner, sandbox: string, gateway: Gateway & { token: string }, placeholder?: string): Promise<string> {
  return setCustomSecret(run, sandbox, gateway.secretHosts, "ANTHROPIC_AUTH_TOKEN", gateway.token, placeholder);
}

/**
 * Lets one sandbox use the gateway: a network rule for it and, with a token, a sandbox-scoped custom
 * secret whose placeholder is all the VM sees. Returns the placeholder, or null without a token.
 * Both are scoped to the sandbox and `sbx rm` removes them with it (checked with sbx 0.54), so there
 * is no separate cleanup.
 */
export async function installGateway(run: SbxRunner, sandbox: string, gateway: Gateway): Promise<string | null> {
  await sbxOk(run, ["policy", "allow", "network", "--sandbox", sandbox, gateway.rule], `sbx policy allow ${gateway.rule}`);
  if (!gateway.token) return null;
  return setGatewaySecret(run, sandbox, { ...gateway, token: gateway.token });
}

/** The rules the plugin made for a host (`PluginRules`): the gateway's and the Kubernetes front's. */
export function pluginRulesOf(record: { gatewayRule?: string | null; gatewayBaseUrl: string | null; kube?: { rule: string } | null }) {
  return { gateway: gatewayRuleOf(record), kubernetes: record.kube?.rule ?? null };
}
