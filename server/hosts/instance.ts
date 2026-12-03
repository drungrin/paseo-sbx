import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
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

export interface InstanceGuard {
  /**
   * File that exists while settings are written but sandboxd has not restarted with them: `settings
   * get` reads the stored value, while sandboxd uses what it read when it started, so after a crash
   * between the two only this file says a restart is still due.
   */
  pendingFile: string;
  /** True while another creation runs: a restart would cut its `sbx create` or its new VM. */
  othersCreating: () => boolean;
}

/** Statuses `sbx ls` gives a sandbox that is not running (`client/format.ts` shows both as Stopped). */
const NOT_RUNNING = new Set(["stopped", "exited"]);

async function runningSandboxes(run: SbxRunner): Promise<string[]> {
  const stdout = await sbxOk(run, ["ls", "--json"], "sbx ls");
  let listed: unknown;
  try {
    listed = JSON.parse(stdout || "[]");
  } catch (cause) {
    throw new Error(`sbx ls --json returned invalid JSON: ${stdout.slice(0, 200)}`, { cause });
  }
  if (!Array.isArray(listed)) throw new Error("sbx ls --json returned an unexpected format; not restarting sandboxd");
  return (listed as Array<{ name?: string; status?: string }>)
    .filter((sandbox) => !NOT_RUNNING.has(sandbox.status ?? ""))
    .map((sandbox) => sandbox.name ?? "?");
}

/**
 * Brings the instance's settings to `INSTANCE_SETTINGS`. sandboxd reads them when it starts, so a
 * change restarts it. Nothing is written while a sandbox runs or another creation is under way (the
 * restart would stop or cut them): the call is refused and the next one finds the same difference.
 * If the restart fails, the settings go back to what they were, so the next call tries again.
 */
export async function ensureInstanceSettings(run: SbxRunner, guard: InstanceGuard): Promise<void> {
  const previous = new Map<string, string>();
  for (const [key, value] of Object.entries(INSTANCE_SETTINGS)) {
    const current = (await sbxOk(run, ["settings", "get", key], `sbx settings get ${key}`)).trim();
    if (current !== value) previous.set(key, current);
  }
  const pending = existsSync(guard.pendingFile);
  if (previous.size === 0 && !pending) return;

  const running = await runningSandboxes(run);
  if (running.length > 0 || guard.othersCreating()) {
    const what = running.length > 0 ? `stop the running sandbox hosts (${running.join(", ")})` : "wait for the other creation to finish";
    throw new Error(`the sandbox instance needs a restart to keep the user's SSH agent and browser out of its VMs: ${what} and try again`);
  }
  mkdirSync(dirname(guard.pendingFile), { recursive: true });
  writeFileSync(guard.pendingFile, "");
  for (const key of previous.keys()) await sbxOk(run, ["settings", "set", key, INSTANCE_SETTINGS[key]], `sbx settings set ${key}`);
  try {
    await sbxOk(run, ["daemon", "restart"], "sbx daemon restart", { timeoutMs: 120_000 });
  } catch (error) {
    for (const [key, value] of previous) await run(["settings", "set", key, value]).catch(() => undefined);
    throw error;
  }
  rmSync(guard.pendingFile, { force: true });
}

/**
 * Brings the sandbox-host instance to deny-by-default before anything is created in it: its
 * settings keep the user's SSH agent and browser out of the VMs; a new instance has no global
 * network policy, so it is initialized deny-all; an instance that has a global allow (or no global
 * deny) is refused, since every sandbox would inherit it.
 */
export function ensureInstance(run: SbxRunner, guard: InstanceGuard): Promise<void> {
  // One at a time: two creations would otherwise both find the settings to change.
  const done = checking.then(() => checkInstance(run, guard));
  checking = done.then(
    () => undefined,
    () => undefined,
  );
  return done;
}

let checking: Promise<void> = Promise.resolve();

async function checkInstance(run: SbxRunner, guard: InstanceGuard): Promise<void> {
  await ensureInstanceSettings(run, guard);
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
