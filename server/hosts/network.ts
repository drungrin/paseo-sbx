import { NETWORK_RULE } from "../../shared/settings";
import { HostSbxError, sbxOk, type SbxRunner } from "./sbx";

/**
 * The repository rules a host gets: every rule of each of its repositories (`repositoriesOf`: a
 * work-folder host has its project's), once each, in order. The one place creation, its catch-up and
 * `reconcileNetwork` work them out.
 */
export async function hostRules(repositories: readonly string[], rules: (repository: string) => readonly string[] | Promise<readonly string[]>): Promise<string[]> {
  const all: string[] = [];
  for (const repository of new Set(repositories)) all.push(...(await rules(repository)));
  return [...new Set(all)];
}

/** Where a sandbox's allow rule comes from. */
export type RuleSource = "kit" | "gateway" | "front" | "endpoint" | "repository";

/** The rules the plugin itself made for a host, which its repository's rules leave alone. */
export interface PluginRules {
  /** An old host's rule to the Host gateway itself (before the host front). */
  gateway: string | null;
  front: string | null;
  /** Its agents' HTTPS endpoints (`host:port`), added at creation with their custom secrets. */
  endpoints?: readonly string[];
}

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
 * and refuses to remove them), the host front's (and an old host's gateway rule) and its agents'
 * endpoints', added by the plugin at create, and the rest, which the plugin adds from the
 * repository's rules (one the repository also lists stays the plugin's). One rule per resource:
 * sbx splits a comma-separated allow into one rule each.
 */
export function sandboxRules(stdout: string, sandbox: string, plugin: PluginRules): SandboxRule[] {
  const parsed = JSON.parse(stdout || "{}") as { rules?: ListedRule[] };
  if (!Array.isArray(parsed.rules)) throw new Error("sbx policy ls returned no rules list");
  const rules: SandboxRule[] = [];
  for (const rule of parsed.rules) {
    if (rule.scope !== `sandbox:${sandbox}` || rule.decision !== "allow" || rule.resource_type !== "network") continue;
    const kit = rule.provenance?.created_via === "provisioned";
    for (const resource of rule.resources ?? []) {
      const source = kit
        ? "kit"
        : resource === plugin.gateway
          ? "gateway"
          : resource === plugin.front
            ? "front"
            : plugin.endpoints?.includes(resource)
              ? "endpoint"
              : "repository";
      rules.push({ resource, source });
    }
  }
  return rules;
}

export async function listSandboxRules(run: SbxRunner, sandbox: string, plugin: PluginRules): Promise<SandboxRule[]> {
  return sandboxRules(await sbxOk(run, ["policy", "ls", sandbox, "--json"], "sbx policy ls"), sandbox, plugin);
}

/**
 * Brings a sandbox's repository rules to `wanted`: adds the missing ones, removes the ones the
 * repository no longer has. The kit's and the plugin's own rules are left alone. Returns what changed.
 */
export async function reconcileSandboxRules(
  run: SbxRunner,
  sandbox: string,
  wanted: readonly string[],
  plugin: PluginRules,
): Promise<{ added: string[]; removed: string[] }> {
  const current = await listSandboxRules(run, sandbox, plugin);
  const present = new Set(current.map((rule) => rule.resource));
  const repository = current.filter((rule) => rule.source === "repository").map((rule) => rule.resource);
  const added = [...new Set(wanted)].filter((resource) => !present.has(resource));
  const removed = repository.filter((resource) => !wanted.includes(resource));
  // Removals first: an allow sbx refuses must not keep a dropped rule open.
  for (const resource of removed) {
    const result = await run(["policy", "rm", "network", "--sandbox", sandbox, "--resource", resource, "-f"]);
    // Already gone is what was wanted.
    if (result.code !== 0 && !/not found/i.test(result.stderr + result.stdout)) {
      throw new HostSbxError(`sbx policy rm ${resource}`, result);
    }
  }
  for (const resource of added) {
    if (!NETWORK_RULE.test(resource)) throw new Error(`not a network rule: ${JSON.stringify(resource)}`);
    await sbxOk(run, ["policy", "allow", "network", "--sandbox", sandbox, resource], `sbx policy allow ${resource}`);
  }
  return { added, removed };
}

/** The repositories whose rules differ between two `hostNetwork` values; a removed key counts as `[]`. */
export function changedKeys(before: Record<string, string[]>, after: Record<string, string[]>): Set<string> {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return new Set([...keys].filter((key) => JSON.stringify(before[key] ?? []) !== JSON.stringify(after[key] ?? [])));
}

const applyErrors = new Map<string, string>();

/**
 * `reconcileSandboxRules`, remembering a failure for the host's network screen and for the next
 * round of changes to retry, until an attempt succeeds. In memory: a plugin start applies every
 * host's rules again.
 */
export async function applyRepositoryRules(
  run: SbxRunner,
  sandbox: string,
  wanted: readonly string[],
  plugin: PluginRules,
): Promise<{ added: string[]; removed: string[] }> {
  try {
    const changed = await reconcileSandboxRules(run, sandbox, wanted, plugin);
    applyErrors.delete(sandbox);
    return changed;
  } catch (error) {
    applyErrors.set(sandbox, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** The last failure applying a host's repository rules, or null when the last attempt succeeded. */
export function rulesApplyError(sandbox: string): string | null {
  return applyErrors.get(sandbox) ?? null;
}

export interface AccessCheck {
  target: string;
  allowed: boolean;
  reason: string;
}

/** Whether the sandbox may reach `target` (`host`, `host:port` or a URL), as sbx's policy decides. */
export async function checkAccess(run: SbxRunner, sandbox: string, target: string): Promise<AccessCheck> {
  if (!NETWORK_RULE.test(target)) throw new Error(`not a host, host:port or URL: ${JSON.stringify(target)}`);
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
    .sort((a, b) => seenAt(b) - seenAt(a));
}

function seenAt(entry: BlockedDestination): number {
  const time = entry.lastSeen ? Date.parse(entry.lastSeen) : NaN;
  return Number.isNaN(time) ? 0 : time;
}
