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
 * Brings the sandbox-host instance to deny-by-default before anything is created in it: a new
 * instance has no global network policy, so it is initialized deny-all; an instance that has a
 * global allow (or no global deny) is refused, since every sandbox would inherit it.
 */
export async function ensureInstance(run: SbxRunner): Promise<void> {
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
