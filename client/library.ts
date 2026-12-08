import { catalogAgent } from "../shared/catalog";
import type { HostRecord, TemplateView } from "../shared/hosts";
import { rulesUnion } from "../shared/profiles";
import { SKILL_NAME_PATTERN } from "../shared/skills";
import type { RecordedAccess } from "./agent-access";

/**
 * What Sandbox hosts' tabs (Sandboxes, Templates, Skills, MCP servers) and New sandbox say about
 * skills, MCP servers and templates. Apart from the screens, with no React Native, so it is tested.
 */

/** "1 skill", "3 skills". */
export function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/** "a", "a and b", "a, b and c". */
export function listLine(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** A host's agents by name; an old-base host has Claude only. */
export function agentNames(record: Pick<HostRecord, "workload" | "mix">): string[] {
  if (!record.workload) return ["Claude (old base)"];
  return record.mix.map((entry) => catalogAgent(entry.id)?.displayName ?? entry.id);
}

/**
 * A host's row in the Sandboxes list, after its state: mode (a work-folder host's with its project), agents, the template it came from, and
 * how many extra folders, skills, rules (when any) and MCP servers it has ("all library skills" for a host from before
 * per-sandbox skills).
 */
export function hostRowLine(
  record: Pick<HostRecord, "mode" | "workload" | "mix" | "template" | "mounts" | "skills" | "mcp"> & { profiles?: HostRecord["profiles"]; project?: HostRecord["project"] },
): string {
  const rules = rulesUnion(record.profiles ?? []).length;
  return [
    record.mode === "direct"
      ? "Direct"
      : record.mode === "work"
        ? `Work folder${record.project ? ` · ${record.project.name} (${count(record.project.repos.length, "repository", "repositories")})` : ""}`
        : "Clone",
    agentNames(record).join(", "),
    record.template ? `from ${record.template.name}` : null,
    record.mounts.length > 0 ? count(record.mounts.length, "extra folder") : null,
    record.skills === null ? "all library skills" : count(record.skills.length, "skill"),
    rules > 0 ? count(rules, "rule") : null,
    count(record.mcp.length, "MCP server"),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** `list` with `item` turned on or off, in the order of `order` (the library's or the registry's), each once. */
export function toggled(list: readonly string[], item: string, on: boolean, order: readonly string[] = []): string[] {
  const next = new Set(list);
  if (on) next.add(item);
  else next.delete(item);
  const rank = (name: string) => {
    const index = order.indexOf(name);
    return index === -1 ? order.length : index;
  };
  return [...next].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Skill names typed in Add skills (commas or spaces between them): the valid ones, and those that are not a skill name. */
export function parseSkillList(text: string): { skills: string[]; invalid: string[] } {
  const names = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  return { skills: names.filter((name) => SKILL_NAME_PATTERN.test(name)), invalid: names.filter((name) => !SKILL_NAME_PATTERN.test(name)) };
}

/** Why a repository typed in Add skills cannot go (null: it can). sbx takes GitHub `owner/repository` or a remote git URL, never a local path. */
export function repositoryProblem(text: string): string | null {
  const value = text.trim();
  if (!value) return "Enter a GitHub owner/repository or a git URL.";
  if (/^(\/|~|\.{1,2}\/|file:)/i.test(value)) return "sbx refuses local paths: give a GitHub owner/repository or a remote git URL.";
  if (/^[\w.-]+\/[\w.-]+$/.test(value)) return null;
  if (/^(https?|ssh|git):\/\/\S+$/i.test(value) || /^[\w.-]+@[\w.-]+:\S+$/.test(value)) return null;
  return "Use owner/repository (GitHub) or a git URL (https://…, git@…:…).";
}

/**
 * Who uses a skill or an MCP server: "Used by 2 sandboxes (api, web) and 1 template (base)", or that
 * none does. A null side is not known yet (still loading, or could not be listed): the line says so
 * instead of counting it as none.
 */
export function usersLine(hosts: readonly { title: string }[] | null, templates: readonly { name: string }[] | null): string {
  const parts = [
    hosts && hosts.length > 0 ? `${count(hosts.length, "sandbox", "sandboxes")} (${hosts.map((host) => host.title).join(", ")})` : null,
    templates && templates.length > 0 ? `${count(templates.length, "template")} (${templates.map((template) => template.name).join(", ")})` : null,
  ].filter((part): part is string => part !== null);
  const unknown = [hosts === null ? "sandboxes" : null, templates === null ? "templates" : null].filter((side): side is string => side !== null);
  if (unknown.length === 0) return parts.length > 0 ? `Used by ${parts.join(" and ")}` : "Not used by any sandbox or template";
  const notKnown = `use by ${listLine(unknown)} not known yet`;
  if (parts.length > 0) return `Used by ${parts.join(" and ")}; ${notKnown}`;
  if (unknown.length === 2) return `Usage not known yet (sandboxes and templates are loading or could not be listed)`;
  return `${hosts === null ? "No template uses it" : "No sandbox uses it"}; ${notKnown}`;
}

/** The hosts that are to have an MCP server, or still have it loaded, and the templates that have it. */
export function mcpUsers<H extends Pick<HostRecord, "name" | "mcp" | "mcpLoaded">, T extends Pick<TemplateView, "id" | "name" | "mcp">>(
  server: string,
  hosts: readonly H[],
  templates: readonly T[],
): { hosts: H[]; templates: T[] } {
  return {
    hosts: hosts.filter((host) => host.mcp.includes(server) || host.mcpLoaded.includes(server)),
    templates: templates.filter((template) => template.mcp.includes(server)),
  };
}

type TemplateCredential = TemplateView["credentials"][number];

/** A template's credential in words: "the github secret", "Claude Code's endpoint token". */
export function credentialLabel(credential: Pick<TemplateCredential, "kind" | "key">): string {
  if (credential.kind === "secret") return `the ${credential.key} secret`;
  return `${catalogAgent(credential.key)?.displayName ?? credential.key}'s endpoint token`;
}

/** What a template stores and lacks, in words (never a value). */
export function templateCredentialsLine(template: Pick<TemplateView, "credentials">): { stored: string[]; missing: string[] } {
  return {
    stored: template.credentials.filter((entry) => entry.stored).map(credentialLabel),
    missing: template.credentials.filter((entry) => !entry.stored).map(credentialLabel),
  };
}

/** A template's row: its agents, skills, MCP servers and resources. */
export function templateLine(
  template: Pick<TemplateView, "agents" | "skills" | "mcp" | "memoryMiB" | "cpus" | "mode" | "mounts" | "kubeAccess"> & { profiles?: TemplateView["profiles"] },
): string {
  const rules = rulesUnion(template.profiles ?? []).length;
  return [
    template.mode === "direct" ? "Direct" : "Clone",
    template.agents.map((id) => catalogAgent(id)?.displayName ?? id).join(", "),
    count(template.skills.length, "skill"),
    rules > 0 ? count(rules, "rule") : null,
    count(template.mcp.length, "MCP server"),
    template.mounts.length > 0 ? count(template.mounts.length, "extra folder") : null,
    template.memoryMiB !== null ? `${gibText(template.memoryMiB)} GiB` : null,
    template.cpus !== null ? count(template.cpus, "CPU") : null,
    template.kubeAccess ? `K8s: ${template.kubeAccess.context}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The template's access as the agent drawers start from it, each endpoint saying whether the template stores its token. */
export function templateRecorded(template: Pick<TemplateView, "access" | "credentials">): RecordedAccess[] {
  return template.access.map((entry) => ({
    ...entry,
    placeholder: null,
    rule: null,
    ...(entry.mode === "endpoint" && (entry.token === "sbx" || entry.token === "host")
      ? { stored: template.credentials.some((credential) => credential.kind === "token" && credential.key === entry.id && credential.stored) }
      : {}),
  }));
}

/** The services of the sandbox-only secrets a template stores. */
export function storedSecrets(template: Pick<TemplateView, "credentials">): string[] {
  return template.credentials.filter((entry) => entry.kind === "secret" && entry.stored).map((entry) => entry.key);
}

/** The services of the sandbox-only secrets a template lists without a value: a creation from it must give them (or drop its secrets). */
export function missingSecrets(template: Pick<TemplateView, "credentials">): string[] {
  return template.credentials.filter((entry) => entry.kind === "secret" && !entry.stored).map((entry) => entry.key);
}

/** MiB as the GiB field shows it: 2048 → "2", 1536 → "1.5"; empty for none. */
export function gibText(mib: number | null): string {
  if (mib === null) return "";
  return String(Math.round((mib / 1024) * 100) / 100);
}

/**
 * A memory or CPU field of New sandbox: `typed` as the user left it, `inherited` the text the template
 * filled in and `value` the template's own. Unchanged: the template's value; empty: none (sbx's
 * default); else a whole number of at least `min`, scaled (GiB to MiB). "invalid" when it is not.
 */
export function resourceValue(
  typed: string,
  { min, scale = 1, inherited = null }: { min: number; scale?: number; inherited?: { text: string; value: number | null } | null },
): number | null | "invalid" {
  const trimmed = typed.trim();
  if (inherited && trimmed === inherited.text) return inherited.value;
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const parsed = Number(trimmed);
  return parsed >= min ? parsed * scale : "invalid";
}

/** A template name as the server takes it (trimmed, 1 to 80 characters); null when it is not one. */
export function templateName(text: string): string | null {
  const name = text.trim();
  return name.length >= 1 && name.length <= 80 ? name : null;
}

/** The template already named so, ignoring case as the server does (it refuses the name unless replacing it), if any. */
export function sameName<T extends { name: string }>(templates: readonly T[], name: string): T | null {
  const wanted = name.trim().toLowerCase();
  return templates.find((template) => template.name.toLowerCase() === wanted) ?? null;
}

/** Stands in for an endpoint token not typed, only to check the rest of the endpoint before Save as template (the server does the same); never sent. */
const CHECK_ONLY_TOKEN = "check-only-token";

/** The drafts with every empty endpoint token filled with a stand-in: Save as template saves a missing token as missing, so only the rest is checked. */
export function checkOnlyTokens<D extends { mode: string; token: string }>(drafts: Readonly<Record<string, D>>): Record<string, D> {
  return Object.fromEntries(
    Object.entries(drafts).map(([id, draft]) => [id, draft.mode === "endpoint" && !draft.token.trim() ? { ...draft, token: CHECK_ONLY_TOKEN } : draft]),
  );
}

/**
 * The sandbox-only secrets a creation from a template sends: the keys typed on the agent cards, and
 * the values typed for the template's missing secrets (a card's key winning for the same service).
 */
export function templateSecrets(typed: readonly { service: string; value: string }[], values: Readonly<Record<string, string>>, missing: readonly string[]) {
  const secrets = [...typed];
  for (const service of missing) {
    const value = (values[service] ?? "").trim();
    if (value && !secrets.some((secret) => secret.service === service)) secrets.push({ service, value });
  }
  return secrets;
}

/** The template's missing secrets nothing typed covers yet: creation from it is refused until they are given. */
export function uncoveredSecrets(typed: readonly { service: string; value: string }[], values: Readonly<Record<string, string>>, missing: readonly string[]): string[] {
  const given = templateSecrets(typed, values, missing);
  return missing.filter((service) => !given.some((secret) => secret.service === service));
}

/** New sandbox's Kubernetes state, as `useSandboxKubernetes` gives it. */
export interface KubeFormState {
  /** Kubernetes is on in the plugin settings. */
  available: boolean;
  /** Its switch is on in the form. */
  enabled: boolean;
  /** The context chosen in the form, if any. */
  selected?: string | null;
}

/**
 * The Kubernetes words of New sandbox's summaries: the context chosen, that Create waits for one
 * (the switch is on, none chosen yet, as after picking a template that pre-selects one), or off.
 * Null when Kubernetes is off in the settings.
 */
export function kubeLabel(state: KubeFormState): { label: string; tone: "success" | "warning" | "neutral" } | null {
  if (!state.available) return null;
  if (state.selected) return { label: `K8s: ${state.selected}`, tone: "success" };
  if (state.enabled) return { label: "K8s: choose a context", tone: "warning" };
  return { label: "K8s: Off", tone: "neutral" };
}

/**
 * The Kubernetes context Save as template keeps: the one chosen in the form; else the template's own
 * (started from one) unless Kubernetes is available and switched off in the form, which drops it.
 * With Kubernetes off in the settings the form cannot change it, so the template's context stays.
 */
export function templateKubeAccess<T extends { context: string; file: string }>(
  state: KubeFormState,
  grant: { context: string; file: string } | null,
  templateKube: T | null,
): { context: string; file: string } | null {
  if (grant) return { context: grant.context, file: grant.file };
  if (!templateKube) return null;
  return !state.available || state.enabled ? templateKube : null;
}
