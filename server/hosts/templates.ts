import { SBX_TOKEN_MIN, endpointPath, type AccessInput } from "../../shared/access";
import { catalogAgent, type CatalogAgent } from "../../shared/catalog";
import {
  SECRET_SERVICES,
  startingMix,
  type KubeSelection,
  type Template,
  type TemplateAccess,
  type TemplateView,
} from "../../shared/hosts";
import { profileOf, profilesOf, resolveProfiles, rulesUnion, skillsUnion, type AgentProfile, type ProfileInput } from "../../shared/profiles";
import type { MountInput, SourceMode } from "../../shared/workspace";
import { agentModes, planEndpoint } from "./access";
import { checkSecrets, mixOf } from "./agents";
import { CredentialsUnreadable, keptToken, readHostCredentials, type Credentials } from "./credentials";
import { registeredHostMcp } from "./mcp";
import type { HostPaths } from "./paths";
import { chooseMcp, isCreating, type CreateHostInput } from "./provision";
import { readRecord } from "./records";
import { checkRules, listRules, templateRules } from "./rules";
import type { SbxRunner } from "./sbx";
import { listHostSecrets } from "./secrets";
import { checkSkills, readLibrary } from "./skills";
import { listTemplates, newTemplateId, readTemplate, readTemplateCredentials, removeTemplate, templateNamed, templateSkills, writeTemplate } from "./template-store";
import { mountInputOf } from "./workspace";

/**
 * Templates (`shared/hosts.ts`): what they list, how a sandbox host or New sandbox's choices become
 * one, how one is edited, and what `hosts.create` makes of one. Their credentials' values are kept
 * apart (`credentials.ts`) and never leave this host's files; a view says only which are stored.
 */
export interface TemplateDeps {
  paths: HostPaths;
  run: SbxRunner;
  now?: () => number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An access entry that holds a token: its value is one of the template's credentials. */
function tokened(entry: TemplateAccess): boolean {
  return entry.mode === "endpoint" && entry.url !== null && (entry.token === "sbx" || entry.token === "host");
}

function agentName(id: string): string {
  return catalogAgent(id)?.displayName ?? id;
}

/** A template's credentials; none for one whose file cannot be read (logged: the view then says each is missing). */
function viewCredentials(paths: HostPaths, id: string): Credentials {
  try {
    return readTemplateCredentials(paths, id);
  } catch (error) {
    console.warn(`[paseo-sbx] template ${id}: ${message(error)}`);
    return { secrets: {}, endpoints: {} };
  }
}

/** What the list shows of a template: never a value, only whether each is stored, and what is gone from the library or the registry. */
export function templateView(paths: HostPaths, template: Template, library: readonly string[] | null, registry: readonly string[] | null): TemplateView {
  const credentials = viewCredentials(paths, template.id);
  return {
    ...template,
    credentials: [
      ...template.secrets.map((service) => ({ kind: "secret" as const, key: service, url: null, stored: service in credentials.secrets })),
      ...template.access.filter(tokened).map((entry) => ({
        kind: "token" as const,
        key: entry.id,
        url: entry.url,
        stored: keptToken(credentials, entry.id, entry.url!, entry.url) !== null,
      })),
    ],
    missingSkills: library ? templateSkills(template).filter((skill) => !library.includes(skill)) : null,
    missingMcp: registry ? template.mcp.filter((server) => !registry.includes(server)) : null,
    missingRules: missingRules(paths, templateRules(template)),
  };
}

/** The rules of a list the rules library no longer has. */
function missingRules(paths: HostPaths, rules: readonly string[]): string[] {
  if (rules.length === 0) return [];
  const library = new Set(listRules(paths));
  return rules.filter((rule) => !library.has(rule));
}

/** Every template, with what is gone from the library and the registry (each read once; null when sbx could not tell, with why). */
export async function listTemplateViews(deps: TemplateDeps): Promise<{ templates: TemplateView[]; error: string | null }> {
  const templates = listTemplates(deps.paths);
  const problems: string[] = [];
  let library: string[] | null = null;
  let registry: string[] | null = null;
  if (templates.length > 0) {
    try {
      library = (await readLibrary(deps.run)).skills;
    } catch (error) {
      problems.push(`the skills library: ${message(error)}`);
    }
    try {
      registry = await registeredHostMcp(deps.run);
    } catch (error) {
      problems.push(`the MCP servers: ${message(error)}`);
    }
  }
  return {
    templates: templates.map((template) => templateView(deps.paths, template, library, registry)),
    error: problems.length > 0 ? `could not read ${problems.join("; ")}` : null,
  };
}

function oneTemplate(paths: HostPaths, id: string): Template {
  const template = readTemplate(paths, id);
  if (!template) throw new Error(`no template ${id}`);
  return template;
}

/** A template's credentials, for a step that needs them: one that cannot be read refuses it. */
function neededCredentials(paths: HostPaths, template: Template): Credentials {
  try {
    return readTemplateCredentials(paths, template.id);
  } catch (error) {
    if (error instanceof CredentialsUnreadable) throw new Error(`the template "${template.name}"'s credentials cannot be read: ${error.message}`);
    throw error;
  }
}

/** Writes a template under a name: a name taken (ignoring case) by another needs `replace`, which overwrites that one. */
function store(
  deps: TemplateDeps,
  name: string,
  replace: boolean | undefined,
  body: Omit<Template, "id" | "name" | "createdAt" | "updatedAt">,
  credentials: Credentials,
): Template {
  const now = (deps.now ?? Date.now)();
  const existing = templateNamed(deps.paths, name);
  if (existing && !replace) throw new Error(`There is a template named "${existing.name}": replace it, or choose another name`);
  return writeTemplate(
    deps.paths,
    { ...body, id: existing?.id ?? newTemplateId(), name: name.trim(), createdAt: existing?.createdAt ?? now, updatedAt: now },
    credentials,
  );
}

/** An endpoint token as `planEndpoint` takes it, checked: one line of visible ASCII, sbx's minimum for an HTTPS one. */
function checkedToken(agent: string, path: "sbx" | "host", token: string): string {
  const value = token.trim();
  if (!value || !/^[\x21-\x7e]+$/.test(value)) throw new Error(`${agentName(agent)}'s endpoint token must be one line of visible ASCII characters, not empty`);
  if (path === "sbx" && value.length < SBX_TOKEN_MIN) throw new Error(`${agentName(agent)}'s endpoint token must have at least ${SBX_TOKEN_MIN} characters (sbx's minimum)`);
  return value;
}

/** A host with a VM it can make again: active, stopped or archived, registered, and not being made. */
function usableHost(paths: HostPaths, name: string) {
  const record = readRecord(paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  const usable = (record.state === "active" || record.state === "stopped" || record.state === "archived") && record.serverId !== null;
  if (!usable || isCreating(name)) throw new Error(`${name} has no usable VM (it is ${isCreating(name) ? "being made" : record.state}): only a working sandbox becomes a template`);
  return record;
}

export interface SaveFromHostInput {
  host: string;
  name: string;
  secrets?: { service: string; value: string }[];
  tokens?: Record<string, string>;
  replace?: boolean;
}

/**
 * Turns a sandbox host into a template (`templates.save-from-host`). Its access keeps what is not an
 * agent's default (an endpoint, the gateway, Claude's key): Codex's key or sign-in is left to sbx at
 * creation, as for a new sandbox. Values come from the host's credentials copy, the given ones
 * winning; one neither kept nor given is saved as missing.
 */
export async function saveTemplateFromHost(deps: TemplateDeps, input: SaveFromHostInput): Promise<TemplateView> {
  const record = usableHost(deps.paths, input.host);
  let copy: Credentials;
  try {
    copy = readHostCredentials(deps.paths, record.name);
  } catch (error) {
    if (error instanceof CredentialsUnreadable) throw new Error(`${record.name}'s credentials copy cannot be read: ${error.message}`);
    throw error;
  }
  const agents = startingMix(record);
  const access: TemplateAccess[] = record.access
    .filter((entry) => agents.includes(entry.id))
    .filter((entry) => entry.mode === "endpoint" || entry.mode === "gateway" || (entry.mode === "key" && entry.id === "claude"))
    .map(({ id, mode, url, auth, apiType, model, token }) => ({ id, mode, url, auth, apiType, model, token }));
  const endpoints: Credentials["endpoints"] = {};
  for (const [id, token] of Object.entries(input.tokens ?? {})) {
    const entry = access.find((candidate) => candidate.id === id && tokened(candidate));
    if (!entry) throw new Error(`${agentName(id)} has no endpoint token in ${record.name}`);
    endpoints[id] = { url: entry.url, token: checkedToken(id, endpointPath(new URL(entry.url!)), token) };
  }
  for (const entry of access.filter(tokened)) {
    if (endpoints[entry.id]) continue;
    const kept = keptToken(copy, entry.id, entry.url!, entry.url);
    if (kept) endpoints[entry.id] = { url: entry.url, token: kept };
  }
  const given = input.secrets ?? [];
  checkSecrets(given);
  const services = [...new Set([...(await listHostSecrets(deps.run, record.name)).sandbox, ...given.map((secret) => secret.service)])].sort();
  const secrets: Record<string, string> = {};
  for (const service of services) {
    const value = given.find((secret) => secret.service === service)?.value.trim() ?? copy.secrets[service];
    if (value) secrets[service] = value;
  }
  let profiles = profilesOf(record, agents);
  if (profiles === null) {
    let library: string[];
    try {
      library = (await readLibrary(deps.run)).skills;
    } catch (error) {
      throw new Error(`the skills library cannot be read, and ${record.name} sees all of it: ${message(error)}`);
    }
    profiles = agents.map((id) => profileOf(id, library));
  }
  const template = store(
    deps,
    input.name,
    input.replace,
    {
      from: record.name,
      agents,
      access,
      secrets: services,
      skills: skillsUnion(profiles),
      profiles,
      mcp: [...record.mcp],
      memoryMiB: record.memoryMiB,
      cpus: record.cpus || null,
      kubeAccess: record.kubeAccess,
      // A template holds no project: a work-folder host's is saved with the clone default.
      mode: record.mode === "work" ? "clone" : record.mode,
      mounts: record.mounts.map(mountInputOf),
    },
    { secrets, endpoints },
  );
  return (await listTemplateViews(deps)).templates.find((view) => view.id === template.id)!;
}

export interface SaveTemplateInput {
  name: string;
  fromTemplateId?: string;
  replace?: boolean;
  agents: string[];
  access?: Record<string, AccessInput>;
  secrets?: { service: string; value?: string }[];
  skills?: string[];
  profiles?: ProfileInput[];
  mcp?: string[];
  memoryMiB?: number | null;
  cpus?: number | null;
  kubeAccess?: { context: string; file: string } | null;
  mode?: SourceMode;
  mounts?: MountInput[];
}

/** Stands in for a token not given, only to check the rest of an endpoint (`planEndpoint`); never stored. */
const CHECK_ONLY_TOKEN = "check-only-token";

/**
 * Each agent's access as a template keeps it, checked as a creation would (the URL, its options, the
 * mode the agent offers), with the tokens: given, else the base template's for the same URL, else
 * none (missing, for an HTTPS endpoint, which needs one).
 */
function templateAccessOf(
  mix: readonly CatalogAgent[],
  input: Readonly<Record<string, AccessInput>> | undefined,
  base: Credentials | null,
): { access: TemplateAccess[]; endpoints: Credentials["endpoints"] } {
  const access: TemplateAccess[] = [];
  const endpoints: Credentials["endpoints"] = {};
  for (const [id, chosen] of Object.entries(input ?? {})) {
    const agent = mix.find((candidate) => candidate.id === id);
    if (!agent) throw new Error(`${id} is not one of this template's agents`);
    if (!agentModes(agent).includes(chosen.mode)) throw new Error(`${agent.displayName} cannot use ${chosen.mode} access`);
    if (chosen.mode !== "endpoint") {
      access.push({ id, mode: chosen.mode, url: null, auth: null, apiType: null, model: null, token: null });
      continue;
    }
    let url: string;
    try {
      url = new URL(chosen.url.trim()).toString();
    } catch {
      throw new Error(`${agent.displayName}'s endpoint is not a URL`);
    }
    const inherited = chosen.token === undefined && base ? keptToken(base, id, url) : null;
    const plan = planEndpoint(agent, chosen, inherited ?? CHECK_ONLY_TOKEN);
    const token = chosen.token !== undefined ? plan.token : inherited;
    if (token) endpoints[id] = { url, token };
    access.push({
      id,
      mode: "endpoint",
      url,
      auth: plan.auth,
      apiType: plan.apiType,
      model: plan.model,
      token: plan.path === "sbx" ? "sbx" : token ? "host" : "none",
    });
  }
  return { access, endpoints };
}

/** Saves New sandbox's choices as a template (`templates.save`). */
export async function saveTemplate(deps: TemplateDeps, input: SaveTemplateInput): Promise<TemplateView> {
  const mix = mixOf(input.agents);
  const base = input.fromTemplateId ? neededCredentials(deps.paths, oneTemplate(deps.paths, input.fromTemplateId)) : null;
  const { access, endpoints } = templateAccessOf(mix, input.access, base);
  const secrets: Record<string, string> = {};
  const services: string[] = [];
  for (const { service, value } of input.secrets ?? []) {
    if (!(SECRET_SERVICES as readonly string[]).includes(service)) throw new Error(`${service} is not a service sbx keeps secrets for`);
    if (services.includes(service)) throw new Error(`Two ${service} secrets were given`);
    services.push(service);
    if (value !== undefined) {
      checkSecrets([{ service, value }]);
      secrets[service] = value.trim();
    } else if (base?.secrets[service]) secrets[service] = base.secrets[service];
  }
  // Every agent's profile, written out: what a creation from it gives each agent.
  const profiles = resolveProfiles(mix.map((agent) => agent.id), input.skills ?? [], input.profiles);
  await checkSkills(deps.run, skillsUnion(profiles));
  checkRules(deps.paths, rulesUnion(profiles));
  const mcp = await chooseMcp(deps, "a template", input.mcp ?? [], async () => []);
  const template = store(
    deps,
    input.name,
    input.replace,
    {
      from: null,
      agents: mix.map((agent) => agent.id),
      access,
      secrets: services.sort(),
      skills: skillsUnion(profiles),
      profiles,
      mcp,
      memoryMiB: input.memoryMiB ?? null,
      cpus: input.cpus || null,
      kubeAccess: input.kubeAccess ?? null,
      mode: input.mode ?? "clone",
      mounts: input.mounts ?? [],
    },
    { secrets, endpoints },
  );
  return (await listTemplateViews(deps)).templates.find((view) => view.id === template.id)!;
}

export interface EditTemplateInput {
  id: string;
  name?: string;
  skills?: string[];
  profiles?: ProfileInput[];
  mcp?: string[];
  memoryMiB?: number | null;
  cpus?: number | null;
}

/**
 * Each agent's profile in a template: its own, else (a template made before profiles) the template's
 * skills, no rules, MCP on.
 */
export function templateProfiles(template: Pick<Template, "agents" | "skills" | "profiles">): AgentProfile[] {
  return template.agents.map((id) => {
    const own = template.profiles.find((profile) => profile.id === id);
    return own ? profileOf(id, own.skills, own) : profileOf(id, template.skills);
  });
}

/** A profile with the fields given in `input` over `base`. */
function overProfile(base: AgentProfile, input: ProfileInput | undefined, skills?: readonly string[]): AgentProfile {
  return profileOf(base.id, input?.skills ?? skills ?? base.skills, { rules: input?.rules ?? base.rules, mcp: input?.mcp ?? base.mcp });
}

/**
 * Renames a template and changes its skills (`skills` for every agent, `profiles` for some), MCP
 * servers and resources (`templates.edit`); its credentials stay as they are.
 */
export async function editTemplate(deps: TemplateDeps, input: EditTemplateInput): Promise<TemplateView> {
  const before = oneTemplate(deps.paths, input.id);
  // sbx first; then the template is read again and written with nothing awaited in between, so a
  // save or remove meanwhile is not undone.
  if (input.profiles) resolveProfiles(before.agents, [], input.profiles);
  const skills = input.skills !== undefined || input.profiles !== undefined ? await checkSkills(deps.run, [...(input.skills ?? []), ...(input.profiles ?? []).flatMap((profile) => profile.skills ?? [])]) : undefined;
  checkRules(deps.paths, (input.profiles ?? []).flatMap((profile) => profile.rules ?? []));
  const mcp = input.mcp !== undefined ? await chooseMcp(deps, "a template", input.mcp, async () => []) : undefined;
  const template = oneTemplate(deps.paths, input.id);
  const next: Template = { ...template, updatedAt: (deps.now ?? Date.now)() };
  if (input.name !== undefined) {
    const taken = templateNamed(deps.paths, input.name);
    if (taken && taken.id !== template.id) throw new Error(`There is a template named "${taken.name}": choose another name`);
    next.name = input.name.trim();
  }
  if (skills !== undefined) {
    // Again on the template as read now: a save meanwhile may have changed its agents.
    if (input.profiles) resolveProfiles(template.agents, [], input.profiles);
    const profiles = templateProfiles(template).map((profile) =>
      overProfile(
        profile,
        input.profiles?.find((given) => given.id === profile.id),
        input.skills,
      ),
    );
    next.profiles = profiles;
    next.skills = skillsUnion(profiles);
  }
  if (mcp !== undefined) next.mcp = mcp;
  if (input.memoryMiB !== undefined) next.memoryMiB = input.memoryMiB;
  if (input.cpus !== undefined) next.cpus = input.cpus || null;
  writeTemplate(deps.paths, next);
  return (await listTemplateViews(deps)).templates.find((view) => view.id === template.id)!;
}

export function deleteTemplate(paths: HostPaths, id: string): boolean {
  return removeTemplate(paths, id);
}

/** `hosts.create`'s input as the RPC takes it. */
export type CreateRpcInput = Omit<CreateHostInput, "template" | "kubeAccess"> & { template?: string; kubeAccess?: KubeSelection | null };

/**
 * `hosts.create` from a template: each field left out comes from it, `null` or `[]` clearing one;
 * access and secrets are merged by agent and by service, the given ones winning, and each value not
 * given comes from the template's credentials (a token only for the endpoint's own URL). Refused
 * before anything is made, named: a value the template lacks, a skill or MCP server it has that is
 * gone, and a Kubernetes context it pre-selects that was not selected again (a fresh ticket) or
 * cleared with null.
 */
export async function applyTemplate(deps: TemplateDeps, input: CreateRpcInput & { template: string }): Promise<CreateHostInput> {
  const template = oneTemplate(deps.paths, input.template);
  const named = `the template "${template.name}"`;
  const credentials = neededCredentials(deps.paths, template);
  const agents = input.agents ?? template.agents;
  const missing: string[] = [];

  const access: Record<string, AccessInput> = {};
  for (const entry of template.access) {
    if (!agents.includes(entry.id) || input.access?.[entry.id]) continue;
    if (entry.mode !== "endpoint" || !entry.url) {
      access[entry.id] = { mode: entry.mode } as AccessInput;
      continue;
    }
    const token = keptToken(credentials, entry.id, entry.url, entry.url);
    if (tokened(entry) && !token) missing.push(`${agentName(entry.id)}'s endpoint token`);
    access[entry.id] = {
      mode: "endpoint",
      url: entry.url,
      ...(entry.auth ? { auth: entry.auth } : {}),
      ...(entry.apiType ? { apiType: entry.apiType } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(token ? { token } : {}),
    };
  }
  for (const [id, chosen] of Object.entries(input.access ?? {})) {
    const token = chosen.mode === "endpoint" && chosen.token === undefined ? keptToken(credentials, id, chosen.url) : null;
    access[id] = token && chosen.mode === "endpoint" ? { ...chosen, token } : chosen;
  }

  const secrets: Record<string, string> = {};
  for (const service of template.secrets) if (credentials.secrets[service]) secrets[service] = credentials.secrets[service];
  // Null drops the template's secrets; a list is merged over them.
  const inherited = input.secrets === null ? [] : template.secrets;
  for (const service of Object.keys(secrets)) if (!inherited.includes(service)) delete secrets[service];
  for (const { service, value } of input.secrets ?? []) secrets[service] = value;
  for (const service of inherited) if (!(service in secrets)) missing.push(`the ${service} secret`);
  if (missing.length > 0) throw new Error(`${named} lacks ${missing.join(", ")}: give ${missing.length > 1 ? "them" : "it"} to create from it`);

  // Each agent's profile, field by field: given for it, else (skills) given for every agent, else the
  // template's for it, else (an agent the template does not have) every skill and rule the template
  // has, MCP on.
  if (input.profiles) resolveProfiles(agents, [], input.profiles);
  const own = templateProfiles(template);
  const fromTemplate = new Set<string>();
  const rulesFromTemplate = new Set<string>();
  const profiles = agents.map((id) => {
    const given = input.profiles?.find((profile) => profile.id === id);
    const base = own.find((profile) => profile.id === id) ?? profileOf(id, templateSkills(template), { rules: templateRules(template) });
    if (!given?.skills && !input.skills) for (const skill of base.skills) fromTemplate.add(skill);
    if (!given?.rules) for (const rule of base.rules) rulesFromTemplate.add(rule);
    return overProfile(base, given, input.skills);
  });
  const goneRules = missingRules(deps.paths, [...rulesFromTemplate]);
  if (goneRules.length > 0) throw new Error(`${named} has rules no longer in the rules library: ${goneRules.join(", ")}: edit it, or choose the rules`);
  if (fromTemplate.size > 0) {
    let library: string[];
    try {
      library = (await readLibrary(deps.run)).skills;
    } catch (error) {
      throw new Error(`the skills library cannot be read, so ${named}'s skills cannot be checked: ${message(error)}`);
    }
    const gone = [...fromTemplate].filter((skill) => !library.includes(skill));
    if (gone.length > 0) throw new Error(`${named} has skills no longer in the library: ${gone.join(", ")}: edit it, or choose the skills`);
  }
  let mcp = input.mcp;
  if (mcp === undefined && template.mcp.length > 0) {
    const registry = await registeredHostMcp(deps.run);
    const gone = template.mcp.filter((server) => !registry.includes(server));
    if (gone.length > 0) throw new Error(`${named} has MCP servers no longer registered: ${gone.join(", ")}: edit it, or choose the servers`);
  }
  mcp ??= template.mcp;

  if (input.kubeAccess === undefined && template.kubeAccess) {
    throw new Error(`${named} pre-selects the Kubernetes context ${template.kubeAccess.context}: select it again, or choose none`);
  }
  const { template: _id, ...rest } = input;
  return {
    ...rest,
    agents,
    access,
    secrets: Object.entries(secrets).map(([service, value]) => ({ service, value })),
    // Every agent's profile, written out; the sandbox's skills are all of theirs.
    skills: skillsUnion(profiles),
    profiles,
    mcp,
    memoryMiB: input.memoryMiB !== undefined ? input.memoryMiB : template.memoryMiB,
    cpus: input.cpus !== undefined ? input.cpus : template.cpus,
    kubeAccess: input.kubeAccess ?? null,
    // A template never has the work mode: one asked for (or a project given) is kept.
    mode: input.mode ?? (input.project ? "work" : template.mode),
    mounts: input.mounts ?? template.mounts,
    template: { id: template.id, name: template.name },
  };
}
