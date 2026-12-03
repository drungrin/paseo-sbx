import { HostSbxError, sbxOk, type SbxRunner } from "./sbx";

/** Where a sandbox's allow rule comes from. */
export type RuleSource = "kit" | "gateway" | "repository";

export interface SandboxRule {
  resource: string;
  source: RuleSource;
}

interface ListedRule {
  scope?: string;
  resource_type?: string;
  decision?: string;
  resources?: string[];
  provenance?: { created_via?: string };
}

/**
 * The allow rules scoped to one sandbox, by source: the kit's own (sbx provisions them at create
 * and refuses to remove them), the gateway's (`gatewayRule`, added by the plugin at create), and
 * the rest, which the plugin adds from the repository's rules. One rule per resource: sbx splits a
 * comma-separated allow into one rule each.
 */
export function sandboxRules(stdout: string, sandbox: string, gatewayRule: string | null): SandboxRule[] {
  const parsed = JSON.parse(stdout || "{}") as { rules?: ListedRule[] };
  if (!Array.isArray(parsed.rules)) throw new Error("sbx policy ls returned no rules list");
  const rules: SandboxRule[] = [];
  for (const rule of parsed.rules) {
    if (rule.scope !== `sandbox:${sandbox}` || rule.decision !== "allow" || rule.resource_type !== "network") continue;
    const kit = rule.provenance?.created_via === "provisioned";
    for (const resource of rule.resources ?? []) {
      rules.push({ resource, source: kit ? "kit" : resource === gatewayRule ? "gateway" : "repository" });
    }
  }
  return rules;
}

export async function listSandboxRules(run: SbxRunner, sandbox: string, gatewayRule: string | null): Promise<SandboxRule[]> {
  return sandboxRules(await sbxOk(run, ["policy", "ls", sandbox, "--json"], "sbx policy ls"), sandbox, gatewayRule);
}

/** A repository rule as sbx takes it: one host pattern, optionally with a port, no spaces or commas. */
export const RULE_PATTERN = /^[^\s,]+$/;

/**
 * Brings a sandbox's repository rules to `wanted`: adds the missing ones, removes the ones the
 * repository no longer has. The kit's and the gateway's rules are left alone. Returns what changed.
 */
export async function reconcileSandboxRules(
  run: SbxRunner,
  sandbox: string,
  wanted: readonly string[],
  gatewayRule: string | null,
): Promise<{ added: string[]; removed: string[] }> {
  const current = await listSandboxRules(run, sandbox, gatewayRule);
  const present = new Set(current.map((rule) => rule.resource));
  const repository = current.filter((rule) => rule.source === "repository").map((rule) => rule.resource);
  const added = [...new Set(wanted)].filter((resource) => !present.has(resource));
  const removed = repository.filter((resource) => !wanted.includes(resource));
  for (const resource of added) {
    if (!RULE_PATTERN.test(resource)) throw new Error(`not a network rule: ${JSON.stringify(resource)}`);
    await sbxOk(run, ["policy", "allow", "network", "--sandbox", sandbox, resource], `sbx policy allow ${resource}`);
  }
  for (const resource of removed) {
    const result = await run(["policy", "rm", "network", "--sandbox", sandbox, "--resource", resource, "-f"]);
    // Already gone is what was wanted.
    if (result.code !== 0 && !/not found/i.test(result.stderr + result.stdout)) {
      throw new HostSbxError(`sbx policy rm ${resource}`, result);
    }
  }
  return { added, removed };
}

export interface AccessCheck {
  target: string;
  allowed: boolean;
  reason: string;
}

/** Whether the sandbox may reach `target` (`host`, `host:port` or a URL), as sbx's policy decides. */
export async function checkAccess(run: SbxRunner, sandbox: string, target: string): Promise<AccessCheck> {
  if (!RULE_PATTERN.test(target)) throw new Error(`not a host, host:port or URL: ${JSON.stringify(target)}`);
  // sbx 0.54 exits 1 for a destination it would block, with the same JSON on stdout.
  const result = await run(["policy", "check", "network", "--sandbox", sandbox, "--json", target]);
  let parsed: { allowed?: boolean; reason?: string; target?: string };
  try {
    parsed = JSON.parse(result.stdout) as typeof parsed;
  } catch {
    throw new HostSbxError("sbx policy check", result);
  }
  if (typeof parsed.allowed !== "boolean") throw new HostSbxError("sbx policy check", result);
  return { target: parsed.target ?? target, allowed: parsed.allowed, reason: parsed.reason ?? "" };
}

export interface BlockedDestination {
  host: string;
  count: number;
  lastSeen: string | null;
  reason: string;
}

/** What the sandbox tried to reach and sbx refused, most recent first (sbx 0.54 `policy log`). */
export async function blockedDestinations(run: SbxRunner, sandbox: string): Promise<BlockedDestination[]> {
  const stdout = await sbxOk(run, ["policy", "log", sandbox, "--json", "--limit", "50"], "sbx policy log");
  const parsed = JSON.parse(stdout || "{}") as {
    blocked?: Array<{ sandbox_id?: string; host?: string; count?: number; last_seen?: string; reason?: string }>;
  };
  return (parsed.blocked ?? [])
    .filter((entry) => entry.host && (!entry.sandbox_id || entry.sandbox_id === sandbox))
    .map((entry) => ({ host: entry.host!, count: entry.count ?? 1, lastSeen: entry.last_seen ?? null, reason: entry.reason ?? "" }))
    .sort((a, b) => (b.lastSeen ?? "").localeCompare(a.lastSeen ?? ""));
}
