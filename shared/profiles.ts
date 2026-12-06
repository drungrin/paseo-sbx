import { z } from "zod";
import { AGENT_ID } from "./catalog";
import { SKILL_NAME_PATTERN } from "./skills";

/**
 * Each agent's profile in a sandbox: what the plugin delivers to that agent alone. For now its
 * skills; rules and MCP follow. The plugin knows no roles ("main", "reviewer"): a profile is only a
 * choice per agent, and a template carries them.
 */
export const agentProfileSchema = z.object({
  /** The agent's catalog id. */
  id: z.string().regex(AGENT_ID),
  /** Skills from the library this agent gets. */
  skills: z.array(z.string().regex(SKILL_NAME_PATTERN)),
});
export type AgentProfile = z.infer<typeof agentProfileSchema>;

/**
 * How a sandbox's VM delivers skills, fixed when it is made:
 * - `shared`: one folder, mounted where every agent reads skills (`GUEST_SKILL_DIRS`), so every agent
 *   gets the same skills. Sandboxes made before per-agent profiles, until a Recreate.
 * - `per-agent`: one folder per agent under the profiles mount (`GUEST_PROFILES`), linked where that
 *   agent alone reads skills (`AGENT_SKILL_LINKS`).
 */
export const SKILLS_MOUNTS = ["shared", "per-agent"] as const;
export const skillsMountSchema = z.enum(SKILLS_MOUNTS);
export type SkillsMount = z.infer<typeof skillsMountSchema>;

/** Every skill of the profiles, each once, in the order first met. */
export function skillsUnion(profiles: readonly Pick<AgentProfile, "skills">[]): string[] {
  return [...new Set(profiles.flatMap((profile) => profile.skills))];
}

/**
 * A sandbox's profiles, one per agent: the recorded ones, else (a sandbox made before profiles) each
 * agent with the sandbox's skills, which is what each of them sees. Null for a sandbox made before
 * per-sandbox skills (`skills: null`), which sees the whole library.
 */
export function profilesOf(record: { profiles: readonly AgentProfile[] | null; skills: readonly string[] | null }, agents: readonly string[]): AgentProfile[] | null {
  if (record.profiles) return record.profiles.map((profile) => ({ ...profile, skills: [...profile.skills] }));
  if (record.skills === null) return null;
  return agents.map((id) => ({ id, skills: [...record.skills!] }));
}

/**
 * Each agent's profile from a list given by agent: the given one, else `fallback` (the sandbox's
 * skills). A profile for an agent not among `agents`, or two for one agent, is refused, named.
 */
export function resolveProfiles(
  agents: readonly string[],
  fallback: readonly string[],
  given: readonly { id: string; skills: readonly string[] }[] = [],
): AgentProfile[] {
  const seen = new Set<string>();
  for (const profile of given) {
    if (!agents.includes(profile.id)) throw new Error(`a profile was given for ${profile.id}, which is not one of the sandbox's agents`);
    if (seen.has(profile.id)) throw new Error(`two profiles were given for ${profile.id}`);
    seen.add(profile.id);
  }
  return agents.map((id) => {
    const profile = given.find((candidate) => candidate.id === id);
    return { id, skills: [...new Set(profile ? profile.skills : fallback)] };
  });
}
