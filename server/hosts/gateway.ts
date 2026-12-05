import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Gateway {
  /** The gateway's base URL as the Claude settings give it; the host front calls it from this host. */
  baseUrl: string;
  /** The real token, or null when the gateway takes none. Never written to disk or given to a VM. */
  token: string | null;
}

/**
 * The Claude gateway of your host Claude settings (`env.ANTHROPIC_BASE_URL`, `env.ANTHROPIC_AUTH_TOKEN`),
 * or null when there is no settings file or no base URL. A settings file that cannot be read or
 * parsed, or a base URL that is not an http(s) URL, is an error: a sandbox created without its
 * gateway would only fail later, in the agent. Sandboxes reach it through their host front
 * (`host-front.ts`), which calls it from this host, so a loopback gateway works as it is.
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
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`env.ANTHROPIC_BASE_URL in ${file} is not an http(s) URL`);
  // A credential in the URL would be sent on as it is, outside the token the front adds.
  if (url.username || url.password) {
    throw new Error(`env.ANTHROPIC_BASE_URL in ${file} carries a credential: put the token in env.ANTHROPIC_AUTH_TOKEN`);
  }
  const token = typeof settingsEnv.ANTHROPIC_AUTH_TOKEN === "string" && settingsEnv.ANTHROPIC_AUTH_TOKEN ? settingsEnv.ANTHROPIC_AUTH_TOKEN : null;
  return { baseUrl: url.toString(), token };
}

/**
 * The gateway's network rule of a host made before the host front (`gatewayRule`, or guessed from
 * the base URL it got, where a loopback gateway is `host.docker.internal`, `localhost` in sbx's policy).
 */
export function gatewayRuleOf(record: { gatewayRule?: string | null; gatewayBaseUrl: string | null }): string | null {
  if (record.gatewayRule) return record.gatewayRule;
  const baseUrl = record.gatewayBaseUrl;
  if (!baseUrl) return null;
  const url = new URL(baseUrl);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.hostname === "host.docker.internal" ? "localhost" : url.hostname}:${port}`;
}

/** The rules the plugin made for a host (`PluginRules`): its front's, its endpoints', and an old host's gateway rule. */
export function pluginRulesOf(record: {
  gatewayRule?: string | null;
  gatewayBaseUrl: string | null;
  front?: { rule: string } | null;
  access?: readonly { rule: string | null }[];
}) {
  const endpoints = [...new Set((record.access ?? []).flatMap((entry) => (entry.rule ? [entry.rule] : [])))];
  return { gateway: gatewayRuleOf(record), front: record.front?.rule ?? null, endpoints };
}
