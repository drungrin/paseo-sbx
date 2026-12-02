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
 * or null when there is none. A loopback gateway is reached from the VM at `host.docker.internal`,
 * which sbx's policy names `localhost`.
 */
export function readGateway(env: NodeJS.ProcessEnv = process.env, home = homedir()): Gateway | null {
  const file = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");
  let settingsEnv: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { env?: Record<string, unknown> };
    settingsEnv = parsed.env ?? {};
  } catch {
    return null;
  }
  const base = typeof settingsEnv.ANTHROPIC_BASE_URL === "string" ? settingsEnv.ANTHROPIC_BASE_URL : null;
  if (!base) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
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

const PLACEHOLDER = /sbx-cs-[A-Za-z0-9]+/;

/**
 * Lets one sandbox use the gateway: a network rule for it and, with a token, a sandbox-scoped custom
 * secret whose placeholder is all the VM sees. The token goes to sbx over stdin. Returns the
 * placeholder, or null without a token.
 */
export async function installGateway(run: SbxRunner, sandbox: string, gateway: Gateway): Promise<string | null> {
  await sbxOk(run, ["policy", "allow", "network", "--sandbox", sandbox, gateway.rule], `sbx policy allow ${gateway.rule}`);
  if (!gateway.token) return null;
  const hosts = gateway.secretHosts.flatMap((host) => ["--host", host]);
  const result = await run(
    ["secret", "set-custom", "--sandbox", sandbox, ...hosts, "--env", "ANTHROPIC_AUTH_TOKEN", "--value-stdin"],
    { input: gateway.token },
  );
  if (result.code !== 0) throw new HostSbxError("sbx secret set-custom", result);
  // sbx prints the generated placeholder on stdout or stderr depending on the terminal.
  const placeholder = PLACEHOLDER.exec(`${result.stdout}\n${result.stderr}`)?.[0];
  if (!placeholder) throw new Error("sbx did not report the gateway secret's placeholder");
  return placeholder;
}

/** Removes the sandbox's gateway secret; the sandbox's own rules go with it. */
export async function removeGatewaySecret(run: SbxRunner, sandbox: string, placeholder: string): Promise<void> {
  await run(["secret", "rm", "--placeholder", placeholder, "--sandbox", sandbox, "-f"]);
}
