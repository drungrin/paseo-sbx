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
    .map((sandbox) => {
      if (!sandbox.name) throw new Error(`sbx ls --json listed a running sandbox without a name: ${JSON.stringify(sandbox)}`);
      return sandbox.name;
    });
}

/**
 * Brings the instance's settings to `INSTANCE_SETTINGS`, at plugin start, before any B is launched
 * and before creations and Starts may run (they wait for it). sandboxd reads its settings when it
 * starts while `settings get` reads the stored value, so a change takes a restart: the instance's
 * running VMs are stopped first (they keep their disks; plugin start launches the B of active hosts
 * again only if this succeeds), then the settings are written and sandboxd restarts. `pendingFile` exists from the first write
 * until the restart succeeds: if anything fails or the process dies in between, the next plugin
 * start sees it and restarts again even though the stored values already match. Returns whether it
 * restarted sandboxd.
 */
export async function applyInstanceSettings(run: SbxRunner, pendingFile: string): Promise<boolean> {
  const differing: string[] = [];
  for (const [key, value] of Object.entries(INSTANCE_SETTINGS)) {
    const current = (await sbxOk(run, ["settings", "get", key], `sbx settings get ${key}`)).trim();
    if (current !== value) differing.push(key);
  }
  if (differing.length === 0 && !existsSync(pendingFile)) return false;
  for (const name of await runningSandboxes(run)) {
    await sbxOk(run, ["stop", name], `sbx stop ${name}`, { timeoutMs: 120_000 });
  }
  mkdirSync(dirname(pendingFile), { recursive: true });
  writeFileSync(pendingFile, "");
  for (const key of differing) await sbxOk(run, ["settings", "set", key, INSTANCE_SETTINGS[key]], `sbx settings set ${key}`);
  await sbxOk(run, ["daemon", "restart"], "sbx daemon restart", { timeoutMs: 120_000 });
  rmSync(pendingFile, { force: true });
  return true;
}

let ready: Promise<void> = Promise.resolve();
let secured = true;
let retry: (() => Promise<unknown>) | null = null;
let failed = false;

/** True once the instance's settings are known to be applied: B may be launched. */
export function instanceSecured(): boolean {
  return secured;
}

/**
 * Settles once the instance's settings are applied; rejects with why they could not be. After a
 * failure, the next call tries again (a passing glitch, such as a keyring not yet unlocked at boot,
 * does not lock creations out until Paseo restarts).
 */
export function instanceReady(): Promise<void> {
  if (failed && retry) setInstanceReady(retry(), retry);
  return ready;
}

/** Plugin start hands over its settings work, and how to run it again after a failure. */
export function setInstanceReady(work: Promise<unknown>, again: (() => Promise<unknown>) | null = null): void {
  secured = false;
  failed = false;
  retry = again;
  ready = work.then(
    () => {
      secured = true;
    },
    (error: unknown) => {
      failed = true;
      throw new Error(`the sandbox instance could not be secured (${error instanceof Error ? error.message : error})`);
    },
  );
  // A rejection is reported where it is awaited; keep it from counting as unhandled here.
  ready.catch(() => undefined);
}

/**
 * Brings the sandbox-host instance to deny-by-default before anything is created in it: once plugin
 * start has kept the user's SSH agent and browser out of the VMs (`applyInstanceSettings`), a new instance has no global
 * network policy, so it is initialized deny-all; an instance that has a global allow (or no global
 * deny) is refused, since every sandbox would inherit it.
 */
export async function ensureInstance(run: SbxRunner): Promise<void> {
  await instanceReady();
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
