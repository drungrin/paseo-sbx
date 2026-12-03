import { HostSbxError, sbxOk, type SbxRunner } from "./sbx";

export interface PolicyRule {
  id: string;
  scope: string;
  resource_type: string;
  decision: string;
  resources: string[];
  sandbox_id?: string;
  layer?: string;
}

export function parsePolicyRules(stdout: string): PolicyRule[] {
  const parsed = JSON.parse(stdout || "{}") as { rules?: unknown };
  if (!Array.isArray(parsed.rules)) throw new Error("sbx policy ls returned no rules list");
  return parsed.rules as PolicyRule[];
}

/** Global rules that would let a sandbox reach a destination nobody chose for it. */
export function globalAllows(rules: readonly PolicyRule[]): PolicyRule[] {
  return rules.filter(
    (rule) => rule.scope === "global" && rule.decision === "allow" && !rule.resource_type.startsWith("filesystem"),
  );
}

const NOT_INITIALIZED = /not been initialized/i;

/**
 * Instance settings that would let a VM reach this host's user, with the value the sandbox-host
 * instance must have (sbx 0.54 defaults to true for both): the user's SSH agent forwarded into the
 * VM, and URLs opened in the host's browser. The instance is the plugin's own, so this never
 * touches the user's sbx.
 */
export const INSTANCE_SETTINGS: Readonly<Record<string, string>> = {
  "ssh.agentForwardingEnabled": "false",
  "browser.enabled": "false",
};

/**
 * Brings the instance's settings to `INSTANCE_SETTINGS`. sandboxd reads them when it starts, so a
 * change restarts it, which is refused while a sandbox runs: stopping it would stop them.
 */
export async function ensureInstanceSettings(run: SbxRunner): Promise<void> {
  const changed: string[] = [];
  for (const [key, value] of Object.entries(INSTANCE_SETTINGS)) {
    const current = (await sbxOk(run, ["settings", "get", key], `sbx settings get ${key}`)).trim();
    if (current === value) continue;
    await sbxOk(run, ["settings", "set", key, value], `sbx settings set ${key}`);
    changed.push(key);
  }
  if (changed.length === 0) return;
  const listed = JSON.parse((await sbxOk(run, ["ls", "--json"], "sbx ls")) || "[]") as unknown;
  const sandboxes = Array.isArray(listed) ? (listed as Array<{ name?: string; status?: string }>) : [];
  const running = sandboxes.filter((sandbox) => sandbox.status !== "stopped").map((sandbox) => sandbox.name);
  if (running.length > 0) {
    throw new Error(
      `the sandbox instance needs a restart to apply ${changed.join(", ")}: stop the running sandbox hosts (${running.join(", ")}) and try again`,
    );
  }
  await sbxOk(run, ["daemon", "restart"], "sbx daemon restart", { timeoutMs: 120_000 });
}

/**
 * Brings the sandbox-host instance to deny-by-default before anything is created in it: its
 * settings keep the user's SSH agent and browser out of the VMs; a new instance has no global
 * network policy, so it is initialized deny-all; an instance that has a global allow (or no global
 * deny) is refused, since every sandbox would inherit it.
 */
export async function ensureInstance(run: SbxRunner): Promise<void> {
  await ensureInstanceSettings(run);
  let result = await run(["policy", "ls", "--json"], { timeoutMs: 120_000 });
  if (result.code !== 0 && NOT_INITIALIZED.test(result.stderr + result.stdout)) {
    await sbxOk(run, ["policy", "init", "deny-all"], "sbx policy init deny-all", { timeoutMs: 120_000 });
    result = await run(["policy", "ls", "--json"], { timeoutMs: 120_000 });
  }
  if (result.code !== 0) throw new HostSbxError("sbx policy ls", result);
  const rules = parsePolicyRules(result.stdout);
  const allows = globalAllows(rules);
  if (allows.length > 0) {
    const list = allows.map((rule) => `${rule.resource_type} ${rule.resources.join(",")} (${rule.id})`).join("; ");
    throw new Error(`the sandbox instance has global allow rules, which every sandbox would inherit: ${list}`);
  }
  const denyAll = rules.some(
    (rule) => rule.scope === "global" && rule.resource_type === "network" && rule.decision === "deny" && rule.resources.includes("**"),
  );
  if (!denyAll) throw new Error("the sandbox instance's global network policy does not deny by default");
}
