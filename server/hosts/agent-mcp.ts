import { startingMix, type HostRecord } from "../../shared/hosts";
import { profilesOf } from "../../shared/profiles";
import { agentMcpLines, execScript } from "./daemon";
import type { HostPaths } from "./paths";
import { hostQueue } from "./queue";
import { readRecord, updateRecord } from "./records";
import { sbxOk, type SbxRunner } from "./sbx";

/**
 * Each agent's MCP on or off. sbx serves a sandbox's MCP servers through one gateway, registered in
 * every agent's settings, and cannot give an agent part of them (spike S8: no path, query or header
 * narrows it, and its `mcp-exec` tool reaches every server), so an agent gets all of them or none.
 * The choice is recorded in its profile; B's launch applies it at every VM start (`agentMcpLines`),
 * and a running VM gets it at once by `sbx exec` (never a stopped one, which that would start).
 * Agents read their MCP settings when a session starts.
 */

const applyErrors = new Map<string, string>();
/** One change in a VM at a time, each applying the record as it is then: the last applies the last choices. */
const queued = hostQueue();

/** Why the last change of a host's agents' MCP failed in its VM, or null. */
export function agentMcpError(name: string): string | null {
  return applyErrors.get(name) ?? null;
}

/** Forgets a host's MCP failure: B's launch applies every agent's choice again (a failure there is a notice). */
export function forgetAgentMcpError(name: string): void {
  applyErrors.delete(name);
}

/** Turns the sandbox's MCP servers on or off for some agents. */
export async function setAgentMcp(
  deps: { paths: HostPaths; run: SbxRunner },
  name: string,
  given: readonly { id: string; mcp: boolean }[],
): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if (record.state !== "active" && record.state !== "stopped" && record.state !== "archived") {
    throw new Error(`sandbox host ${name} is ${record.state}: its agents' MCP changes once it is made`);
  }
  if (record.skills === null) {
    throw new Error(`${name} was made before per-sandbox skills, so it has no profiles: Recreate it to choose MCP per agent`);
  }
  const agents = startingMix(record);
  const seen = new Set<string>();
  for (const choice of given) {
    if (!agents.includes(choice.id)) throw new Error(`${choice.id} is not one of ${name}'s agents`);
    if (seen.has(choice.id)) throw new Error(`two choices were given for ${choice.id}`);
    seen.add(choice.id);
  }
  const profiles = (profilesOf(record, agents) ?? []).map((profile) => {
    const choice = given.find((candidate) => candidate.id === profile.id);
    return choice ? { ...profile, mcp: choice.mcp } : profile;
  });
  const updated = updateRecord(deps.paths, name, { profiles });
  await queued(name, async () => {
    // Every agent's choice as recorded now, not only the ones given: a success leaves none behind.
    const current = readRecord(deps.paths, name);
    if (current?.state !== "active") {
      applyErrors.delete(name);
      return;
    }
    try {
      await sbxOk(deps.run, ["exec", name, "sh", "-c", execScript(agentMcpLines(current))], "change the agents' MCP in the VM", { timeoutMs: 60_000 });
      applyErrors.delete(name);
    } catch (error) {
      // Recorded: B's launch applies it at the next start.
      applyErrors.set(name, `${error instanceof Error ? error.message : String(error)} (it is applied again when the VM starts)`);
    }
  });
  return updated;
}
