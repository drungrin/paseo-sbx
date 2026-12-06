import { z } from "zod";
import { AGENT_ID } from "./catalog";
import { RULE_NAME_PATTERN } from "./rules";
import { SKILL_NAME_PATTERN } from "./skills";

/**
 * Each agent's profile in a sandbox: what the plugin delivers to that agent alone: its skills, its
 * rules, and whether it gets the sandbox's MCP servers. The plugin knows no roles ("main",
 * "reviewer"): a profile is only a choice per agent, and a template carries them.
 */
export const agentProfileSchema = z.object({
  /** The agent's catalog id. */
  id: z.string().regex(AGENT_ID),
  /** Skills from the library this agent gets. */
  skills: z.array(z.string().regex(SKILL_NAME_PATTERN)),
  /** Rules from the rules library this agent gets (`server/hosts/rules.ts`); none in a profile made before them. */
  rules: z.array(z.string().regex(RULE_NAME_PATTERN)).default([]),
  /**
   * Whether it gets the sandbox's MCP servers: sbx gives every agent one gateway with all of them, so
   * an agent gets all or none (spike S8). On in a profile made before it.
   */
  mcp: z.boolean().default(true),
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
export function skillsUnion(profiles: readonly { skills?: readonly string[] }[]): string[] {
  return [...new Set(profiles.flatMap((profile) => profile.skills ?? []))];
}

/** Every rule of the profiles, each once, in the order first met. */
export function rulesUnion(profiles: readonly { rules?: readonly string[] }[]): string[] {
  return [...new Set(profiles.flatMap((profile) => profile.rules ?? []))];
}

/** An agent's profile with nothing but its skills given: no rules, MCP on (as before profiles had them). */
export function profileOf(id: string, skills: readonly string[], rest: { rules?: readonly string[]; mcp?: boolean } = {}): AgentProfile {
  return { id, skills: [...new Set(skills)], rules: [...new Set(rest.rules ?? [])], mcp: rest.mcp ?? true };
}

/**
 * A sandbox's profiles, one per agent: the recorded ones, else (a sandbox made before profiles) each
 * agent with the sandbox's skills, which is what each of them sees, no rules and MCP on. Null for a
 * sandbox made before per-sandbox skills (`skills: null`), which sees the whole library.
 */
export function profilesOf(record: { profiles: readonly AgentProfile[] | null; skills: readonly string[] | null }, agents: readonly string[]): AgentProfile[] | null {
  if (record.profiles) return record.profiles.map((profile) => profileOf(profile.id, profile.skills, profile));
  if (record.skills === null) return null;
  return agents.map((id) => profileOf(id, record.skills!));
}

/** A profile as the RPCs take it: an omitted field comes from elsewhere (`resolveProfiles`). */
export interface ProfileInput {
  id: string;
  skills?: readonly string[];
  rules?: readonly string[];
  mcp?: boolean;
}

/**
 * Each agent's profile from a list given by agent: the given one's fields, else `fallback` (the
 * sandbox's skills, and its other fields: no rules and MCP on unless said). A profile for an agent
 * not among `agents`, or two for one agent, is refused, named.
 */
export function resolveProfiles(
  agents: readonly string[],
  fallback: readonly string[] | ((id: string) => Omit<AgentProfile, "id">),
  given: readonly ProfileInput[] = [],
): AgentProfile[] {
  const seen = new Set<string>();
  for (const profile of given) {
    if (!agents.includes(profile.id)) throw new Error(`a profile was given for ${profile.id}, which is not one of the sandbox's agents`);
    if (seen.has(profile.id)) throw new Error(`two profiles were given for ${profile.id}`);
    seen.add(profile.id);
  }
  return agents.map((id) => {
    const base = typeof fallback === "function" ? fallback(id) : { skills: [...fallback], rules: [], mcp: true };
    const profile = given.find((candidate) => candidate.id === id);
    return profileOf(id, profile?.skills ?? base.skills, { rules: profile?.rules ?? base.rules, mcp: profile?.mcp ?? base.mcp });
  });
}
