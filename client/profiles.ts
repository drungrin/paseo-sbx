import { catalogAgent } from "../shared/catalog";
import type { TemplateView } from "../shared/hosts";
import { rulesUnion, skillsUnion, type AgentProfile } from "../shared/profiles";
import { count } from "./library";

/**
 * What the screens say and send about each agent's profile (its skills, its rules, MCP on or off):
 * the matrices of a sandbox's Skills and Rules tabs, New sandbox and the template editor, the summary
 * per agent, and an added agent's starting profile at Recreate. Apart from the screens, with no React
 * Native, so it is tested. The plugin knows no roles: a profile is only a choice per agent.
 */

/** What a profile holds, apart from its agent. */
export type ProfileFields = Omit<AgentProfile, "id">;

/** The field a matrix edits. */
export type ProfileList = "skills" | "rules";

/** Said wherever a profile is summed up: the plugin delivers the profile, never the repository's own files. */
export const REPOSITORY_FILES_NOTE =
  "A profile is what the plugin gives each agent. The repositories' own files (AGENTS.md, CLAUDE.md, .mcp.json, .claude/rules, .agents/skills…) still load for every agent.";

/** Said wherever a profile is changed: agents read skills, rules and MCP when a session starts. */
export const NEXT_SESSION_NOTE = "Changes reach each agent's next session; a session already running keeps what it started with.";

/** An agent's name as the catalog has it. */
export function agentLabel(id: string): string {
  return catalogAgent(id)?.displayName ?? id;
}

/** "Codex: 0 skills, 0 rules, MCP off": literal counts, never a role. */
export function profileSummary(profile: AgentProfile): string {
  return `${agentLabel(profile.id)}: ${count(profile.skills.length, "skill")}, ${count(profile.rules.length, "rule")}, MCP ${profile.mcp ? "on" : "off"}`;
}

/** `list` with `item` on or off, in the order of `order` (the library's), each once. */
function toggle(list: readonly string[], item: string, on: boolean, order: readonly string[]): string[] {
  const next = new Set(list);
  if (on) next.add(item);
  else next.delete(item);
  const rank = (name: string) => {
    const index = order.indexOf(name);
    return index === -1 ? order.length : index;
  };
  return [...next].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** The profiles with one cell of a matrix changed: `item` on or off in `agent`'s `field`. */
export function cellToggled(profiles: readonly AgentProfile[], agent: string, field: ProfileList, item: string, on: boolean, order: readonly string[]): AgentProfile[] {
  return profiles.map((profile) => (profile.id === agent ? { ...profile, [field]: toggle(profile[field], item, on, order) } : profile));
}

/** The profiles with a whole column set: every name of `names` on for `agent` ("All"), or none ("None"; items no longer listed go too). */
export function columnSet(profiles: readonly AgentProfile[], agent: string, field: ProfileList, names: readonly string[], on: boolean): AgentProfile[] {
  return profiles.map((profile) => (profile.id === agent ? { ...profile, [field]: on ? [...names] : [] } : profile));
}

/** The profiles with `agent`'s MCP on or off. */
export function mcpSet(profiles: readonly AgentProfile[], agent: string, on: boolean): AgentProfile[] {
  return profiles.map((profile) => (profile.id === agent ? { ...profile, mcp: on } : profile));
}

/**
 * One profile per agent of `mix`, in its order: the one in `profiles` for it, else `fallback` (an
 * agent just added to the form). An agent no longer in the mix drops its profile.
 */
export function profilesForMix(mix: readonly string[], profiles: readonly AgentProfile[], fallback: (id: string) => ProfileFields): AgentProfile[] {
  return mix.map((id) => {
    const found = profiles.find((profile) => profile.id === id);
    return found ? { ...found } : { id, ...fallback(id) };
  });
}

/**
 * A template's profile for an agent it does not have one for (a template made before profiles, or an
 * agent added to the form): every skill and rule the template has, MCP on, as the server does.
 */
export function templateFallback(template: Pick<TemplateView, "skills" | "profiles">): ProfileFields {
  return { skills: [...template.skills], rules: rulesUnion(template.profiles), mcp: true };
}

/** The template's profiles for `mix`, each agent it lacks with `templateFallback`. */
export function templateProfiles(template: Pick<TemplateView, "skills" | "profiles">, mix: readonly string[]): AgentProfile[] {
  return profilesForMix(mix, template.profiles, () => templateFallback(template));
}

/** Every skill and every rule of the profiles, each once: the sandbox's or template's whole set. */
export function unions(profiles: readonly AgentProfile[]): { skills: string[]; rules: string[] } {
  return { skills: skillsUnion(profiles), rules: rulesUnion(profiles) };
}

/** Whether two profile lists hold the same choices, agent by agent (order of agents and items ignored). */
export function sameProfiles(a: readonly AgentProfile[], b: readonly AgentProfile[]): boolean {
  if (a.length !== b.length) return false;
  const key = (profile: AgentProfile) => `${profile.id}|${[...profile.skills].sort().join(",")}|${[...profile.rules].sort().join(",")}|${profile.mcp}`;
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.every((entry, index) => entry === right[index]);
}

/**
 * The matrix cell a change is applying (`agent:item`), shown as such: one agent, one item turned on
 * or off; null for anything wider (All, None).
 */
export function changingCell(
  before: readonly AgentProfile[],
  changes: readonly ({ id: string } & Partial<Record<ProfileList, string[]>>)[] | undefined,
  field: ProfileList,
): string | null {
  const change = changes?.length === 1 ? changes[0] : undefined;
  const next = change?.[field];
  if (!change || !next) return null;
  const was = before.find((profile) => profile.id === change.id)?.[field] ?? [];
  const differ = [...next.filter((name) => !was.includes(name)), ...was.filter((name) => !next.includes(name))];
  return differ.length === 1 ? `${change.id}:${differ[0]}` : null;
}

/** Items chosen in some profile that are not in `names` (gone from the library), each once. */
export function goneItems(profiles: readonly AgentProfile[], field: ProfileList, names: readonly string[]): string[] {
  return [...new Set(profiles.flatMap((profile) => profile[field]))].filter((name) => !names.includes(name));
}

/**
 * How an agent added at Recreate starts:
 * - `everything`: every skill and rule the sandbox has, MCP on (what the server gives an agent left out);
 * - `clean`: no skills, no rules, MCP off;
 * - `like:<agent>`: that agent's profile as recorded.
 */
export type StartingChoice = "everything" | "clean" | `like:${string}`;

/** The `hosts.recreate` profile for an added agent, or nothing (left out: the server's "everything"). */
export function startingProfile(id: string, choice: StartingChoice): { id: string; skills?: string[]; rules?: string[]; mcp?: boolean; like?: string } | null {
  if (choice === "everything") return null;
  if (choice === "clean") return { id, skills: [], rules: [], mcp: false };
  return { id, like: choice.slice("like:".length) };
}

/** The choices offered for an added agent: everything, clean, and like each agent the sandbox has now. */
export function startingChoices(recorded: readonly string[]): { value: StartingChoice; label: string; description: string }[] {
  return [
    { value: "everything", label: "Everything", description: "Every skill and rule this sandbox has, MCP on" },
    { value: "clean", label: "Clean", description: "No skills, no rules, MCP off" },
    ...recorded.map((id) => ({ value: `like:${id}` as StartingChoice, label: `Like ${agentLabel(id)}`, description: `${agentLabel(id)}'s skills, rules and MCP as they are now` })),
  ];
}
