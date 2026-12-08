import { createServer } from "node:net";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { catalogAgent, WORKLOAD, type CatalogAgent } from "../../shared/catalog";
import type { AccessInput } from "../../shared/access";
import { hostTitle, type MountInput, type WorkspaceMode } from "../../shared/workspace";
import type { WorkProject, WorkRepo } from "../../shared/projects";
import type { KubeSelection } from "../../shared/hosts";
import { CANCELLING, CAPTURING_COMMITS, startingMix, type HostRecord } from "../../shared/hosts";
import { MCP_NAME_PATTERN } from "../../shared/mcp";
import { profileOf, profilesOf, resolveProfiles, rulesUnion, skillsUnion, type AgentProfile, type ProfileInput } from "../../shared/profiles";
import { accessEntries, modesOf, resolveAccess, type AgentAccess } from "./access";
import { agentStates, approvalsOf, baseUrlOf, checkSecrets, credentialModes, guestProviders, mixOf, piFiles, servicesOf, type GuestEndpoint } from "./agents";
import { approveCredentials } from "./bindings";
import { GUEST_PORT, prepareGuest, readGuestPassword, withLastExit, type HostDaemons } from "./daemon";
import { pluginRulesOf, type Gateway } from "./gateway";
import { requireConfirmedDownloads } from "./downloads";
import { ensureKubectlKit } from "./kube-kit";
import { CredentialsUnreadable, keptToken, readHostCredentials, removeHostCredentials, writeHostCredentials, type Credentials } from "./credentials";
import { CLAUDE_GATEWAY_ROUTE, frontRouteUrl, installFront, removeFrontKey, writeFrontKey, type HostFronts, type PreparedKubeAccess } from "./kubernetes";
import { ensureInstance, instanceReady } from "./instance";
import { requireSbxVersion } from "./sbx-version";
import { applyHostMcp, mcpSettled, registeredHostMcp, staticMcp } from "./mcp";
import { agentSkillsDir, checkSkills, profilesDir, readLibrary, removeSkillsDir, syncSkills } from "./skills";
import { checkRules, syncRules, syncRulesStarted } from "./rules";
import { applyRepositoryRules, hostRules } from "./network";
import { listedSandbox, publishedPorts, reservedPorts, restorePorts, withPort } from "./dashboard";
import { inspectedMounts, mountProblems } from "./mounts";
import { canonicalPath, checkFolder, checkOutsideState, folderProblem, inspectFolder, missingFolders, missingMessage, mountInputOf, planMounts, projectFolders, requestedMounts, workspaceArgs, worktreeGitDirs, type PlannedMounts } from "./workspace";
import { makeMirror, mirrorPath, removeMirrors } from "./mirrors";
import { hasBranch, readProject } from "./projects";
import { cloneWorkRepos, fetchWorkCommits, guestRepo, makeWorkFolder, removeWorkFolder, workFolderOf, type FetchedRepo } from "./work-folder";
import { syncPaseoRuntime } from "./paseo-install";
import type { NodeRuntime } from "./node-runtime";
import { ensureSbxStateLink, type HostPaths } from "./paths";
import { hostName, listRecords, readRecord, removeRecord, updateRecord, writeRecord } from "./records";
import { repositoriesOf, repositoryKey, repositoryOf } from "./repository";
import { HostSbxError, hostSbxEnv, sbxOk, type SbxRunner } from "./sbx";
import { listHostSecrets, removeCustomSecret, removeHostSecret, setCustomSecret, setHostSecret } from "./secrets";
import { checkBranchName, cloneStaging, git, inspectSource, saveSandboxCommits, startBranch, type SourceInfo } from "./staging";

export type HostsApi = PluginHandlerContext["paseo"]["hosts"];

export interface HostDeps {
  paths: HostPaths;
  run: SbxRunner;
  daemons: HostDaemons;
  /** This daemon's `@getpaseo/cli` package (throws when there is none to mount). */
  paseoInstall: () => string;
  /** The pinned Node.js that runs Paseo in the VMs, downloaded once the user agreed. */
  node: NodeRuntime;
  readGateway: () => Gateway | null;
  freePort: () => Promise<number>;
  waitHealthy: (port: number) => Promise<void>;
  /** A repository's network rules (plugin settings), by repository key (`repositoryKey`). */
  networkRules: (repository: string) => Promise<string[]>;
  /** A repository's MCP pre-selection for its next sandbox (plugin settings, `hostMcp`), by repository key. */
  mcpServers: (repository: string) => Promise<string[]>;
  /** The hosts' fronts (Host gateway, Kubernetes); `daemons` starts and stops them with B. */
  fronts: HostFronts;
  now?: () => number;
  /** How long a new registration may take to come online. */
  onlineTimeoutMs?: number;
}

export interface CreateHostInput {
  /** Clone and direct modes. */
  source?: string;
  /** Clone when omitted (work with a `project`). */
  mode?: WorkspaceMode;
  /** Clone mode only. */
  branch?: string;
  /** Clone and work modes (work: cut in every repository). */
  newBranch?: string;
  /** Work mode: the project's id (`projects.list`). */
  project?: string;
  /** Work mode: base branches by repository name; one left out gets the project's. */
  branches?: Record<string, string>;
  /** Work mode: the repository B opens; the project's first when omitted. */
  openRepo?: string;
  /** Extra folders mounted directly in the VM. */
  mounts?: MountInput[];
  /** Null or omitted: sbx's default. */
  memoryMiB?: number | null;
  /** 0, null or omitted: sbx's default. */
  cpus?: number | null;
  /** Catalog ids of its agents; Claude when omitted. */
  agents?: string[];
  /** Null or omitted: no Kubernetes. */
  kubeAccess?: KubeSelection | null;
  /** Secrets for this sandbox only, stored before its VM is created. */
  secrets?: { service: string; value: string }[] | null;
  /** How each agent reaches its model, by catalog id (`shared/access.ts`); an agent left out gets the default. */
  access?: Record<string, AccessInput>;
  /** Its MCP servers (registered names); omitted: the repository's pre-selection, registered ones only. */
  mcp?: string[];
  /** Its skills from the library, every agent's unless `profiles` says otherwise; omitted: every skill the library has now. */
  skills?: string[];
  /** Some agents' profiles (`shared/profiles.ts`): a field left out gets `skills`, no rules, MCP on. */
  profiles?: ProfileInput[];
  /** The template it is made from, already applied to the rest (`templates.ts`): only recorded. */
  template?: { id: string; name: string };
  /** The images the user agreed to download (`downloads.ts`); one it would download and is not here refuses the creation. */
  confirmedDownloads?: string[];
}

/** Creations running in this process, by sandbox name; Cancel aborts one. */
const creating = new Map<string, AbortController>();

export function isCreating(name: string): boolean {
  return creating.has(name);
}

/** Aborts a running creation; false when none runs under that name. */
export function cancelCreation(name: string): boolean {
  const controller = creating.get(name);
  if (!controller) return false;
  controller.abort();
  return true;
}

class Cancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "Cancelled";
  }
}

/** Rejects as soon as `signal` aborts, whatever `work` is still doing. */
function abortable<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  if (signal.aborted) {
    // Already started: its failure, once nothing awaits it, would end the plugin's process.
    work.catch(() => {});
    return Promise.reject(new Cancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export interface CreatedHost {
  record: HostRecord;
  /** Tracked files with uncommitted changes in the source (work mode: in all of them), left out of the sandbox (0 in direct mode, which has them). */
  uncommitted: number;
}

/** What a creation needs to know before it starts: the source, its repository and the sandbox's name. */
export interface PreparedHost {
  source: SourceInfo;
  mode: WorkspaceMode;
  /** Direct mode: the workspace's external git folder (a worktree's), checked like an extra folder. */
  gitDir: string | null;
  /** The extra folders, checked, and the git folder to mount. */
  folders: PlannedMounts;
  /** The settings key of the source's repository, shared by all its worktrees. */
  repository: string;
  name: string;
  /** Its agents, from the catalog. */
  mix: CatalogAgent[];
  /** The Host gateway it gets: only with Claude in gateway mode, read once. */
  gateway: Gateway | null;
  /** Each agent's access (`resolveAccess`), endpoint tokens included: never recorded. */
  access: AgentAccess[];
  /** The MCP servers it is to have, resolved once (`chooseMcp`). */
  mcp: string[];
  /** Each agent's skills, resolved once (`chooseSkills`, `resolveProfiles`). */
  profiles: AgentProfile[];
  /** Work mode: its project as the record is to keep it, the repository B opens and its work folder; null in the other modes. */
  work: PreparedWork | null;
}

export interface PreparedWork {
  project: WorkProject;
  openRepo: string;
  /** Its work folder on this host, canonical (made with the mirrors). */
  folder: string;
}

/** A repository's git folder (a worktree's common one), canonical. */
async function commonGitDir(root: string): Promise<string> {
  const common = await git(["-C", root, "rev-parse", "--git-common-dir"]);
  if (!common) throw new Error(`cannot find the git folder of ${root}`);
  return canonicalPath(resolve(root, common));
}

/**
 * Work mode, before anything is made: the project, every repository (a git repository or worktree
 * still), its base branch (the one given, else the project's; a local branch there) and the new
 * branch (a valid name, not a base, free in every repository), and the repository B opens. Each
 * repository as the record keeps it, with its mirror's path.
 */
async function prepareWork(input: CreateHostInput, paths: HostPaths): Promise<{ name: string; work: PreparedWork; source: SourceInfo }> {
  if (input.source) throw new Error("a work-folder sandbox takes a project, not a source folder");
  if (input.branch) throw new Error("a work-folder sandbox takes each repository's base branch in branches, not branch");
  if (!input.project) throw new Error("a work-folder sandbox needs a project");
  const project = readProject(paths, input.project);
  if (!project) throw new Error(`no project ${input.project}`);
  const unknown = Object.keys(input.branches ?? {}).filter((repo) => !project.repos.some((own) => own.name === repo));
  if (unknown.length > 0) throw new Error(`${project.name} has no repository ${unknown.join(", ")}`);
  const openRepo = input.openRepo ?? project.repos[0].name;
  if (!project.repos.some((repo) => repo.name === openRepo)) throw new Error(`${project.name} has no repository ${openRepo} to open`);
  if (input.newBranch) await checkBranchName(input.newBranch);
  // `hostName` keeps a path's last part: a project's `/` must not cut its name.
  const name = hostName(project.name.replace(/\//g, "-"));
  const repos: WorkRepo[] = [];
  let uncommitted = 0;
  for (const repo of project.repos) {
    const failed = (error: unknown) => new Error(`${repo.name}: ${message(error)}`);
    try {
      checkOutsideState(repo.path, paths);
    } catch (error) {
      throw failed(error);
    }
    const info = await inspectSource(repo.path).catch((error: unknown) => {
      throw failed(error);
    });
    const base = input.branches?.[repo.name] ?? repo.branch;
    await checkBranchName(base).catch((error: unknown) => {
      throw failed(error);
    });
    if (!(await hasBranch(info.root, base))) throw new Error(`${repo.name}: ${info.root} has no branch ${base}`);
    if (input.newBranch === base) throw new Error(`${repo.name}: ${base} is its base branch: give the new branch another name`);
    if (input.newBranch && (await hasBranch(info.root, input.newBranch))) {
      throw new Error(`${repo.name}: ${info.root} already has a branch ${input.newBranch}: give the new branch another name`);
    }
    repos.push({
      name: repo.name,
      source: info.root,
      gitDir: await commonGitDir(info.root),
      repository: await repositoryKey(info.root),
      base,
      newBranch: input.newBranch ?? null,
      mirror: canonicalPath(mirrorPath(paths, name, repo.name)),
    });
    uncommitted += info.uncommitted;
  }
  const open = repos.find((repo) => repo.name === openRepo)!;
  return {
    name,
    work: { project: { id: project.id, name: project.name, repos }, openRepo, folder: canonicalPath(workFolderOf(paths, name)) },
    source: { root: open.source, branch: open.newBranch ?? open.base, uncommitted },
  };
}

/** The instance's global sign-ins, for the access checks (`resolveAccess`). */
function signInsOf(run: SbxRunner): () => Promise<readonly string[]> {
  return async () => (await listHostSecrets(run, "")).signIns;
}

/**
 * Reads the source, checks the agents, their access and the secrets asked for (the Claude settings
 * are read only for Claude's gateway, or its default: settings it cannot read then stop only a host
 * with Claude), checks the folders the VM is to get (`planMounts`; in direct mode the workspace
 * folder too) and names the sandbox, so the caller knows the name before creation starts.
 */
export async function prepareHost(input: CreateHostInput, deps: Pick<HostDeps, "readGateway" | "run" | "paths" | "mcpServers">): Promise<PreparedHost> {
  const mix = mixOf(input.agents);
  const mode = input.mode ?? (input.project ? "work" : "clone");
  if (mode === "direct" && (input.branch || input.newBranch)) {
    throw new Error("a direct-mode sandbox works on whatever is checked out in the folder: choose no branch");
  }
  if (mode !== "work" && (input.project || input.branches || input.openRepo)) {
    throw new Error("a project, its branches and the repository to open are for a work-folder sandbox: choose the work mode");
  }
  const { plan, gateway } = await resolveAccess(mix, input.access, { readGateway: deps.readGateway, signIns: signInsOf(deps.run) });
  checkSecrets(input.secrets ?? []);
  let source: SourceInfo;
  let gitDir: string | null = null;
  let work: PreparedWork | null = null;
  let named: string | null = null;
  if (mode === "work") {
    ({ source, work, name: named } = await prepareWork(input, deps.paths));
  } else if (!input.source) {
    throw new Error("choose the repository or folder the sandbox works on");
  } else if (mode === "direct") {
    const folder = await inspectFolder(input.source);
    checkFolder(folder.root, deps.paths);
    source = { root: folder.root, branch: folder.branch, uncommitted: 0 };
    gitDir = folder.gitDir && checkFolder(folder.gitDir, deps.paths);
  } else {
    checkOutsideState(input.source, deps.paths);
    source = await inspectSource(input.source);
  }
  const mounts = input.mounts ?? [];
  const folders = planMounts({
    mode,
    primary: work ? work.folder : source.root,
    gitDir,
    mounts,
    paths: deps.paths,
    worktrees: await worktreeGitDirs(mounts),
    ...(work ? { reserved: projectFolders(work.project) } : {}),
  });
  if (input.newBranch && mode === "clone") {
    await checkBranchName(input.newBranch);
    // The clone has the base as its only local branch: a new branch of the same name cannot be cut.
    if (input.newBranch === (input.branch ?? source.branch)) {
      throw new Error(`${input.newBranch} is the base branch: give the new branch another name`);
    }
  }
  const repository = work ? work.project.repos.find((repo) => repo.name === work!.openRepo)!.repository : await repositoryKey(source.root);
  const name = named ?? hostName(source.root);
  // Its MCP servers and skills are read from sbx: not from one older than the plugin's minimum.
  await requireSbxVersion(deps.run);
  const mcp = await chooseMcp(deps, name, input.mcp ?? null, () => deps.mcpServers(repository));
  const skills = await chooseSkills(deps.run, input.skills ?? null);
  const profiles = resolveProfiles(mix.map((agent) => agent.id), skills, input.profiles);
  // The given profiles' skills, checked against the library as the sandbox's are.
  if (input.profiles?.length) await checkSkills(deps.run, skillsUnion(input.profiles));
  checkRules(deps.paths, rulesUnion(profiles));
  return { source, mode, gitDir, folders, repository, name, mix, gateway, access: plan, mcp, profiles, work };
}

/**
 * The MCP servers a new or recreated sandbox is to have, resolved once: the ones given, each of them
 * registered (else refused, named); without them, the fallback (the repository's pre-selection)
 * filtered to the registered ones. A registry sbx cannot list refuses given servers, and keeps the
 * whole pre-selection: the catch-up after creation tries them and shows why.
 */
export async function chooseMcp(
  deps: Pick<HostDeps, "run">,
  name: string,
  given: readonly string[] | null,
  fallback: () => Promise<readonly string[]>,
): Promise<string[]> {
  if (given) {
    const wanted = [...new Set(given)];
    for (const server of wanted) if (!MCP_NAME_PATTERN.test(server)) throw new Error(`not an MCP server name: ${JSON.stringify(server)}`);
    if (wanted.length === 0) return [];
    const known = new Set(await registeredHostMcp(deps.run));
    const unknown = wanted.filter((server) => !known.has(server));
    if (unknown.length > 0) throw new Error(`MCP servers not registered: ${unknown.join(", ")}`);
    return wanted;
  }
  const preselected = [...new Set(await fallback())];
  if (preselected.length === 0) return [];
  try {
    const known = new Set(await registeredHostMcp(deps.run));
    return preselected.filter((server) => known.has(server));
  } catch (error) {
    console.warn(`[paseo-sbx] ${name}: listing the sandbox hosts' MCP servers: ${message(error)}`);
    return preselected;
  }
}

/**
 * A new sandbox's skills: the ones given, each in the library (else refused, named); without them,
 * every skill the library has now, as sandboxes saw before they had their own. A library sbx cannot
 * read then refuses the creation, with why, rather than make a sandbox with none.
 */
async function chooseSkills(run: SbxRunner, given: readonly string[] | null): Promise<string[]> {
  if (given) return checkSkills(run, given);
  try {
    return (await readLibrary(run)).skills;
  } catch (error) {
    throw new Error(`the skills library cannot be read, so the sandbox would get none of its skills: ${message(error)}`);
  }
}

export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

/**
 * A free loopback port for a new host's B that no other sandbox host holds (`reservedPorts`): a
 * stopped host's ports are free on the system, but its Start needs them back.
 */
async function unreservedPort(deps: Pick<HostDeps, "paths" | "freePort">): Promise<number> {
  const reserved = reservedPorts(listRecords(deps.paths));
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await deps.freePort();
    if (!reserved.has(port)) return port;
  }
  throw new Error("no free port that no sandbox host holds: try again");
}

export function hostLabel(source: string, branch: string | null): string {
  return `sbx · ${hostTitle(source, branch)}`;
}

export function hostConnection(port: number, password: string): string {
  return `ws://127.0.0.1:${port}?password=${encodeURIComponent(password)}`;
}

async function waitOnline(hosts: HostsApi, registrationId: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "unknown";
  while (Date.now() < deadline) {
    const directory = await hosts.list();
    const host = directory.hosts.find((entry) => entry.registrationId === registrationId);
    last = host ? `${host.status}${host.error ? `: ${typeof host.error === "string" ? host.error : JSON.stringify(host.error)}` : ""}` : "missing";
    if (host?.status === "online" && host.serverId) return host.serverId;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`the sandbox host did not come online (${last})`);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Removes the VM; its sandbox-scoped network rules (its host front's included) go with it. Gone is fine: sbx
 * 0.54 then exits 1 with `sandbox '<name>' not found`, matched with the name so that no other
 * "not found" passes for it.
 */
export async function removeSandbox(run: SbxRunner, name: string): Promise<void> {
  const removed = await run(["rm", "-f", name], { timeoutMs: 180_000 });
  if (removed.code !== 0 && !`${removed.stderr}\n${removed.stdout}`.includes(`sandbox '${name}' not found`)) {
    throw new HostSbxError(`sbx rm ${name}`, removed);
  }
}

/**
 * Removes a sandbox's own secrets of these services, and its endpoints' custom secrets by
 * placeholder; each is tried, and the ones that failed are reported together. `sbx rm` removes them
 * with the VM, but not those of a VM that never existed.
 */
async function removeSandboxSecrets(run: SbxRunner, name: string, services: readonly string[], placeholders: readonly string[] = []): Promise<void> {
  const failed: string[] = [];
  for (const service of new Set(services)) {
    await removeHostSecret(run, name, service).catch((error: unknown) => failed.push(message(error)));
  }
  for (const placeholder of new Set(placeholders)) {
    await removeCustomSecret(run, name, placeholder).catch((error: unknown) => failed.push(message(error)));
  }
  if (failed.length > 0) throw new Error(`removing its secrets: ${failed.join("; ")}`);
}

/** Removes a sandbox's endpoint rules; one already gone is what was wanted. */
async function removeEndpointRules(run: SbxRunner, name: string, rules: readonly string[]): Promise<void> {
  for (const rule of new Set(rules)) {
    const result = await run(["policy", "rm", "network", "--sandbox", name, "--resource", rule, "-f"]);
    if (result.code !== 0 && !/not found|no (matching )?rule|does not exist/i.test(result.stderr + result.stdout)) {
      throw new HostSbxError(`sbx policy rm ${rule}`, result);
    }
  }
}

/** Removes A's registration of a sandbox host if it is still there (the user may have removed it). */
async function removeRegistration(hosts: HostsApi, registrationId: string): Promise<void> {
  const directory = await hosts.list();
  if (directory.hosts.some((host) => host.registrationId === registrationId)) await hosts.remove(registrationId);
}

/** A mix as the record keeps it: each agent's catalog id, pinned reference and version. */
function mixRecord(mix: readonly CatalogAgent[]): HostRecord["mix"] {
  return mix.map((agent) => ({ id: agent.id, ref: agent.ref, version: agent.version }));
}

/**
 * A sandbox's fixed MCP set at `sbx create`: the servers its record wants that sbx knows (`sbx create`
 * refuses an unknown name); one it does not is tried after creation (`catchUp`), which shows why. A
 * registry sbx cannot list does not cost the creation either: the catch-up tries them all.
 */
async function fixedMcpSet(deps: HostDeps, name: string, wanted: readonly string[]): Promise<string[]> {
  if (wanted.length === 0) return [];
  const known = new Set(
    await registeredHostMcp(deps.run).catch((error: unknown) => {
      console.warn(`[paseo-sbx] ${name}: listing the sandbox hosts' MCP servers: ${message(error)}`);
      return [] as string[];
    }),
  );
  return [...new Set(wanted)].filter((server) => known.has(server));
}

/** What `buildSandbox` needs: the record is written, its staging clone (clone mode) is ready. */
interface SandboxBuild {
  name: string;
  /** Its repositories' keys (`repositoriesOf`): their network rules. */
  repositories: readonly string[];
  mode: WorkspaceMode;
  /** The workspace folder sbx gets: the staging clone in clone mode, the source folder in direct mode, the work folder in work mode. */
  primary: string;
  /** Work mode: the repositories to clone in the VM from their mirrors, and the one B opens. */
  work: { repos: readonly WorkRepo[]; openRepo: string } | null;
  /** The extra folders and the git folder (`planMounts`). */
  folders: PlannedMounts;
  port: number;
  /** A's label for the host, and its workspace's title. */
  label: string;
  title: string;
  mix: readonly CatalogAgent[];
  gateway: Gateway | null;
  /** Each agent's access, endpoint tokens included. */
  access: readonly AgentAccess[];
  secrets: readonly { service: string; value: string }[];
  memoryMiB: number | null;
  cpus: number | null;
  /** With explicit Kubernetes access. */
  kube: { access: PreparedKubeAccess } | null;
  /** The front's port a Recreate keeps, else null (a new one, if the host gets a front). */
  frontPort: number | null;
  paseoRuntime: string;
  signal: AbortSignal;
  /** Each piece made pushes how to take it away again. */
  undo: Array<() => Promise<void>>;
  step(label: string): void;
}

/**
 * Makes a sandbox host's VM from its staging clone (clone mode) or over its folder (direct mode),
 * with its extra folders, and brings it up: its own secrets, the bindings, the VM with its agents'
 * kits, the gateway (with Claude), the repository's network rules, B with its agents on or off, B
 * registered here, and the workspace opened on B. Returns the workspace and the rules applied, for
 * `catchUp`. Work mode: the VM is made over the work folder (again at `/workspaces`) with the mirrors,
 * each repository missing there is cloned before B starts (`cloneWorkRepos`), the network rules are
 * every repository's, and B opens `/workspaces/<openRepo>`.
 */
async function buildSandbox(deps: HostDeps, hosts: HostsApi, build: SandboxBuild): Promise<{ workspaceId: string; rules: string[] }> {
  const { name, primary, port, mix, gateway, signal, undo, step } = build;
  const mirrors = build.work?.repos.map((repo) => ({ name: repo.name, path: repo.mirror }));
  const modes = modesOf(build.access);
  const viaSbx = build.access.filter((entry) => entry.endpoint?.path === "sbx");
  const viaFront = build.access.filter((entry) => entry.endpoint?.path === "host");
  // Recorded first: Remove finds the custom secrets by their placeholders even if this stops midway,
  // and the endpoints' rules are the plugin's (`pluginRulesOf`) when the repository's are applied.
  // Unmarked until B is up (`derived: false` then): sbx may yet give an agent its sign-in for the key.
  updateRecord(deps.paths, name, { access: accessEntries(build.access, {}).map(({ derived: _derived, ...entry }) => entry) });
  // Before the VM: the mixins' install hooks read how each credential is given once, at create.
  if (build.secrets.length > 0) {
    step("Storing the sandbox's secrets");
    // sbx keeps a secret for a sandbox that does not exist yet; `sbx rm` drops it with the VM.
    undo.push(() => removeSandboxSecrets(deps.run, name, build.secrets.map((secret) => secret.service)));
    for (const { service, value } of build.secrets) await setHostSecret(deps.run, name, service, value);
  }
  if (viaSbx.length > 0) {
    step("Storing the agents' endpoint tokens");
    // Before the VM, so that it starts with their placeholders; removed by placeholder even if it never comes to exist.
    const placeholders = viaSbx.map((entry) => entry.endpoint!.placeholder!);
    undo.push(() => removeSandboxSecrets(deps.run, name, [], placeholders));
    for (const { endpoint } of viaSbx) await setCustomSecret(deps.run, name, endpoint!.url.hostname, endpoint!.placeholder!, endpoint!.token!);
  }

  // Its profiles folder, mounted read-only at `GUEST_PROFILES`, each agent's skills linked from there
  // by B's launch: the VM is made without sbx's store (`--skills off`). The folders must exist for the
  // mount and the links; the copies follow as soon as the library is free (a running `sbx skills add`
  // may hold it for minutes), live in the VM.
  const profiles = profilesDir(deps.paths, name);
  for (const agent of mix) mkdirSync(agentSkillsDir(deps.paths, name, agent.id), { recursive: true, mode: 0o700 });
  mkdirSync(profiles, { recursive: true, mode: 0o700 });
  void syncSkills(deps, name).catch((error: unknown) => {
    console.warn(`[paseo-sbx] ${name}: refreshing its skills: ${message(error)}`);
  });
  // Its agents' rules, before B's launch links them: plugin files only, written at once.
  await syncRules(deps, name).catch((error: unknown) => {
    console.warn(`[paseo-sbx] ${name}: writing its agents' rules: ${message(error)}`);
  });

  step("Creating the VM");
  // PROVISIONAL: choosing an agent approves its credential's domains (`bindings.ts`).
  approveCredentials(deps.paths, approvalsOf(mix, modes));
  // Its gateway goes with the VM.
  undo.push(async () => {
    await removeSandbox(deps.run, name);
    updateRecord(deps.paths, name, { mcpLoaded: [] });
  });
  const fixed = await fixedMcpSet(deps, name, readRecord(deps.paths, name)?.mcp ?? []);
  const create = ["create", ...(build.mode === "clone" ? ["--clone"] : []), "--name", name, "--static-mcp", staticMcp(fixed), "--skills", "off", "--no-progress"];
  if (build.memoryMiB) create.push("--memory", `${build.memoryMiB}m`);
  if (build.cpus) create.push("--cpus", String(build.cpus));
  for (const agent of mix) create.push("--kit", agent.ref);
  if (build.kube) create.push("--kit", ensureKubectlKit(deps.paths.root));
  create.push("-p", `127.0.0.1:${port}:${GUEST_PORT}`, WORKLOAD.ref, ...workspaceArgs(primary, build.folders, build.paseoRuntime, profiles, mirrors));
  await sbxOk(deps.run, create, "sbx create", { timeoutMs: 1_200_000, signal });
  updateRecord(deps.paths, name, { mcpLoaded: fixed });

  step("Checking the VM's mounts");
  const problems = mountProblems(
    inspectedMounts(await sbxOk(deps.run, ["inspect", name, "--json"], "sbx inspect")),
    requestedMounts(build.mode, primary, build.folders, build.paseoRuntime, profiles, mirrors),
  );
  if (problems.length > 0) throw new Error(`sbx mounted the sandbox differently than asked: ${problems.join("; ")}`);

  if (build.work) {
    step("Cloning the repositories in the VM");
    await cloneWorkRepos(deps.run, name, build.work.repos, signal);
  }

  if (viaSbx.length > 0) {
    step("Letting the VM reach its agents' endpoints");
    const rules = [...new Set(viaSbx.map((entry) => entry.endpoint!.rule!))];
    // `sbx rm` drops them with the VM; removed here too, in case it is not removed.
    undo.push(() => removeEndpointRules(deps.run, name, rules));
    for (const rule of rules) await sbxOk(deps.run, ["policy", "allow", "network", "--sandbox", name, rule], `sbx policy allow ${rule}`);
  }
  // The front key, for B's endpoints through the front.
  let frontKey: string | null = null;
  let frontPort: number | null = null;
  if (gateway || build.kube || viaFront.length > 0) {
    const reach = [gateway ? "the Host gateway" : null, viaFront.length > 0 ? "its agents' endpoints" : null, build.kube ? (gateway || viaFront.length > 0 ? "Kubernetes" : "this host's Kubernetes") : null].filter(Boolean);
    step(`Letting the VM reach ${reach.length > 1 ? `${reach.slice(0, -1).join(", ")} and ${reach.at(-1)}` : reach[0]}`);
    // Its endpoints' tokens are in the host's credentials copy, written before this build (`credentialsOf`).
    undo.push(async () => removeFrontKey(deps.paths, name));
    const { front, key } = await installFront(deps.run, deps.paths, name, build.frontPort ?? (await unreservedPort(deps)));
    await writeFrontKey(deps.run, name, key);
    frontKey = key;
    frontPort = front.port;
    updateRecord(deps.paths, name, {
      front,
      routes: [
        ...(gateway ? [{ name: CLAUDE_GATEWAY_ROUTE, kind: "claude-gateway" as const }] : []),
        ...viaFront.map(({ agent }) => ({ name: agent.id, kind: "endpoint" as const })),
      ],
      kube: build.kube !== null,
      ...(build.kube ? { kubeBinding: build.kube.access.bind(key) } : {}),
    });
  }
  // A rule sbx refuses does not cost the creation: it stays with the host's network screen and
  // is tried again with the next change, as on any host.
  const rules = await hostRules(build.repositories, deps.networkRules);
  if (rules.length > 0) {
    step(build.repositories.length > 1 ? "Opening the repositories' network rules" : "Opening the repository's network rules");
    await applyRepositoryRules(deps.run, name, rules, pluginRulesOf(readRecord(deps.paths, name)!)).catch((error: unknown) => {
      console.warn(`[paseo-sbx] ${name}: applying its repository's network rules: ${message(error)}`);
    });
  }

  step("Starting Paseo in the VM");
  // An agent whose credential sbx did not give at create stays off: it would offer a sign-in in the VM.
  const services = servicesOf(mix, modes);
  const given = await credentialModes(deps.run, name, services);
  const agents = agentStates(mix, given, modes);
  const access = accessEntries(build.access, given);
  const record = updateRecord(deps.paths, name, { agents, access });
  const endpoints: Record<string, GuestEndpoint> = {};
  for (const { agent, endpoint } of build.access) {
    if (endpoint?.path === "sbx") endpoints[agent.id] = { baseUrl: baseUrlOf(endpoint.url), token: endpoint.placeholder! };
    else if (endpoint && frontKey && frontPort !== null) endpoints[agent.id] = { baseUrl: frontRouteUrl(frontPort, agent.id), token: frontKey };
  }
  await prepareGuest(deps.run, name, guestProviders(mix, agents, access, endpoints), piFiles(access, endpoints));
  undo.push(async () => deps.daemons.stop(name));
  deps.daemons.start(record);
  await abortable(signal, deps.waitHealthy(port)).catch((error: unknown) => {
    throw withLastExit(error, deps.daemons.lastExit(name));
  });

  step("Connecting it to this Paseo");
  const password = await readGuestPassword(deps.run, name);
  const registration = await hosts.add({
    connection: hostConnection(port, password),
    label: build.label,
    metadata: { "paseo-sbx.sandbox": name, "paseo-sbx.untrusted": "true" },
    sourceKey: name,
  });
  undo.push(async () => {
    await removeRegistration(hosts, registration.registrationId);
    updateRecord(deps.paths, name, { registrationId: null, serverId: null });
  });
  updateRecord(deps.paths, name, { registrationId: registration.registrationId });
  const serverId = await abortable(signal, waitOnline(hosts, registration.registrationId, deps.onlineTimeoutMs ?? 60_000));
  updateRecord(deps.paths, name, { serverId });

  step("Opening the workspace");
  const b = await hosts.client(serverId);
  try {
    const path = build.work ? guestRepo(build.work.openRepo) : primary;
    const workspace = await abortable(signal, b.workspaces.create({ source: { kind: "directory", path }, title: build.title }));
    return { workspaceId: workspace.id, rules };
  } finally {
    await b.dispose().catch(() => undefined);
  }
}

/**
 * Rules changed while a host was being made: from the active record on, a change reaches it like any
 * host (`reconcileNetwork`); one made before is caught up here. Its MCP servers that were not in its
 * fixed set (sbx did not know them then) are loaded now. A failure stays with the host's screens and
 * is retried; the host is done.
 */
async function catchUp(deps: HostDeps, name: string, repositories: readonly string[], rules: readonly string[]): Promise<void> {
  try {
    const latest = await hostRules(repositories, deps.networkRules);
    if (latest.join("\n") !== rules.join("\n")) {
      const record = readRecord(deps.paths, name);
      if (record) await applyRepositoryRules(deps.run, name, latest, pluginRulesOf(record));
    }
  } catch (error) {
    console.warn(`[paseo-sbx] ${name}: applying its repository's network rules: ${message(error)}`);
  }
  try {
    const record = readRecord(deps.paths, name);
    if (record && !mcpSettled(record)) await applyHostMcp(deps.run, deps.paths, name);
  } catch (error) {
    console.warn(`[paseo-sbx] ${name}: applying its MCP servers: ${message(error)}`);
  }
}

/**
 * The Paseo copy the VMs mount, on the pinned Node.js: downloaded first when it is not here, which
 * the caller's confirmation already covered (`requireConfirmedDownloads`).
 */
export async function runtimeWithNode(deps: Pick<HostDeps, "paths" | "paseoInstall" | "node">): Promise<{ dir: string; changed: boolean }> {
  const cli = deps.paseoInstall();
  const node = await deps.node.ensure();
  return syncPaseoRuntime(deps.paths, cli, { path: node, version: deps.node.build().version });
}

/**
 * Creates a sandbox host for a repository: in clone mode a staging clone (tracked files and history)
 * on the base branch or a new branch cut from it and a clone-mode VM; in direct mode a VM over the
 * folder itself, read-write. Both in the deny-by-default instance, with the extra folders, a copy of
 * this daemon's `@getpaseo/cli` on the pinned Node.js (`syncPaseoRuntime`) mounted read-only, each agent's skills folder (its
 * profile) and its MCP servers (given, or the repository's pre-selection) as its fixed set, the host front's key and network rule, B started with a fresh home and
 * password, B registered here, and a workspace opened on B for the workspace folder. The record
 * shows the current step. A failed or cancelled step undoes the earlier ones and drops the record;
 * if part of the undo fails, the record stays as failed so Remove can finish it. The source folder
 * of a direct-mode host is never removed.
 */
export async function createHost(
  deps: HostDeps,
  hosts: HostsApi,
  input: CreateHostInput,
  prepared?: PreparedHost,
): Promise<CreatedHost> {
  const now = deps.now ?? Date.now;
  const { source, mode, gitDir, folders, repository, name, mix, gateway, access: plan, mcp, profiles, work } = prepared ?? (await prepareHost(input, deps));
  const base = mode === "clone" ? (input.branch ?? source.branch) : null;
  if (mode === "clone" && !base) throw new Error(`${source.root} is on a detached HEAD: choose a branch`);
  const branch = mode === "clone" ? (input.newBranch ?? base) : source.branch;
  const access = input.kubeAccess ? await deps.fronts.validateAccess(input.kubeAccess) : null;
  await requireSbxVersion(deps.run);
  await requireConfirmedDownloads(deps.run, deps.node, mix, access !== null, input.confirmedDownloads, "Nothing was created");
  // Each creation gets a new name (random suffix): two of the same repository, on the same branch
  // or not, are two sandboxes, by design.
  const controller = new AbortController();
  const signal = controller.signal;
  creating.set(name, controller);
  try {
    // Plugin start may still be securing the instance (`applyInstanceSettings`); Cancel ends the wait.
    await abortable(signal, instanceReady()).catch((error: unknown) => {
      throw error instanceof Cancelled ? new Error("Cancelled: nothing was created yet") : error;
    });
    await ensureInstance(deps.run);
    const paseoRuntime = (await abortable(signal, runtimeWithNode(deps))).dir;
    // The clone keeps the repository's name, which B shows as the project's.
    const hostDir = join(deps.paths.stagingDir, name);
    const staging = mode === "clone" ? join(hostDir, basename(source.root)) : null;
    const port = await unreservedPort(deps);
    const kube = access ? { access } : null;
    let record = writeRecord(deps.paths, {
      name,
      source: source.root,
      repository,
      branch,
      mode,
      staging,
      project: work?.project ?? null,
      workFolder: work?.folder ?? null,
      openRepo: work?.openRepo ?? null,
      mounts: folders.mounts,
      gitDir,
      extraGitDirs: folders.extraGitDirs,
      port,
      workload: WORKLOAD.ref,
      mix: mixRecord(mix),
      agents: [],
      memoryMiB: input.memoryMiB ?? null,
      cpus: input.cpus || null,
      registrationId: null,
      serverId: null,
      gatewayPlaceholder: null,
      gatewayBaseUrl: null,
      gatewayRule: null,
      front: null,
      routes: [],
      access: [],
      kube: false,
      kubeAccess: access?.access ?? null,
      mcp,
      mcpLoaded: [],
      skills: skillsUnion(profiles),
      profiles,
      skillsMount: "per-agent",
      template: input.template ?? null,
      ports: [],
      state: "provisioning",
      step: mode === "clone" ? "Cloning the repository" : mode === "work" ? "Copying the repositories" : "Preparing the sandbox",
      recreating: false,
      workspaceId: null,
      error: null,
      createdAt: now(),
    });
    const step = (label: string) => {
      if (signal.aborted) throw new Cancelled();
      record = updateRecord(deps.paths, name, { step: label });
    };
    const undo: Array<() => Promise<void>> = [];
    try {
      // Its credentials' copy, before anything reads it (the front, when B starts); only this undo
      // and Remove take it away.
      undo.push(async () => removeHostCredentials(deps.paths, name));
      writeHostCredentials(deps.paths, name, credentialsOf(input.secrets ?? [], plan));
      undo.push(async () => removeSkillsDir(deps.paths, name));
      if (staging !== null && base !== null) {
        // Cancel kills git; the folder is removed only once git has let go of it.
        const clone = cloneStaging(source, base, staging, signal);
        undo.push(async () => {
          await clone.catch(() => undefined);
          rmSync(hostDir, { recursive: true, force: true });
        });
        await abortable(signal, clone);
        if (input.newBranch) await startBranch(staging, input.newBranch);
      }
      if (work) {
        // Its work folder and mirrors go the way Remove takes them, once git has let go of them and
        // only once the VM is gone (removed again here: nothing if the build's undo removed it, or
        // never made it), never under a VM that still mounts them.
        makeWorkFolder(deps.paths, name);
        let copying: Promise<unknown> = Promise.resolve();
        undo.push(async () => {
          await copying.catch(() => undefined);
          await removeSandbox(deps.run, name).catch((error: unknown) => {
            throw new Error(`its work folder and mirrors are kept, as the VM was not removed (${message(error)})`);
          });
          await removeWorkFolder(deps.paths, name);
          await removeMirrors(deps.paths, name);
        });
        copying = (async () => {
          for (const repo of work.project.repos) await makeMirror(repo.name, repo.source, repo.gitDir, repo.mirror, signal);
        })();
        await abortable(signal, copying);
      }

      const repositories = work ? [...new Set(work.project.repos.map((repo) => repo.repository))] : [repository];
      const built = await buildSandbox(deps, hosts, {
        name,
        repositories,
        mode,
        primary: work ? work.folder : (staging ?? source.root),
        work: work ? { repos: work.project.repos, openRepo: work.openRepo } : null,
        folders,
        port,
        label: hostLabel(source.root, branch),
        title: hostTitle(source.root, branch),
        mix,
        gateway,
        access: plan,
        secrets: input.secrets ?? [],
        memoryMiB: input.memoryMiB ?? null,
        cpus: input.cpus || null,
        kube,
        frontPort: null,
        paseoRuntime,
        signal,
        undo,
        step,
      });
      if (signal.aborted) throw new Cancelled();
      record = updateRecord(deps.paths, name, { workspaceId: built.workspaceId, state: "active", step: null });
      await catchUp(deps, name, repositories, built.rules);
      return { record: readRecord(deps.paths, name) ?? record, uncommitted: mode === "direct" ? 0 : source.uncommitted };
    } catch (caught) {
      if (signal.aborted) {
        // The screen shows this while the undo runs (removing the VM can take a while).
        try {
          updateRecord(deps.paths, name, { step: CANCELLING });
        } catch {
          // the undo below reports what it cannot do
        }
      }
      if (signal.aborted && !(caught instanceof Cancelled)) {
        // A step that cannot be interrupted may have failed on its own: keep its cause in the log.
        console.warn(`[paseo-sbx] ${name}: failed while being cancelled: ${message(caught)}`);
      }
      const left: string[] = [];
      for (const undoStep of undo.reverse()) {
        await undoStep().catch((cleanup: unknown) => {
          left.push(message(cleanup));
          console.warn(`[paseo-sbx] ${name}: undoing a failed creation: ${message(cleanup)}`);
        });
      }
      const notUndone = left.length > 0 ? `not undone: ${left.join("; ")}` : null;
      const error = signal.aborted
        ? new Error(notUndone ? `Cancelled; ${notUndone}` : "Cancelled: everything created for it was removed")
        : caught;
      try {
        if (!notUndone) removeRecord(deps.paths, name);
        else if (signal.aborted) updateRecord(deps.paths, name, { state: "failed", step: null, error: message(error) });
        else updateRecord(deps.paths, name, { state: "failed", step: null, error: `${message(error)}; ${notUndone}` });
      } catch (recording) {
        // The creation's own error is what the user needs; this one only goes to the log.
        console.warn(`[paseo-sbx] ${name}: recording a failed creation: ${message(recording)}`);
      }
      throw error;
    }
  } finally {
    creating.delete(name);
  }
}

/**
 * Removes a sandbox host: B, its registration, the VM (with its network rules and secrets), its
 * front key and the endpoint tokens kept here, the staging clone, and in work mode (once the VM is
 * gone) its work folder (`removeTree`: no link in it followed) and its mirrors. Nothing is fetched
 * first: commits neither pushed nor fetched (`hosts.fetch-commits`) go with it. A VM never made leaves its own and
 * its endpoints' secrets in sbx: removed by service and by placeholder. If the VM cannot be removed, the record stays as failed and Remove can run again.
 */
export async function removeHost(deps: HostDeps, hosts: HostsApi, name: string): Promise<void> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  // A creation still running owns its pieces and undoes them itself if it fails or is cancelled.
  // A provisioning record no creation owns (one whose failure could not be recorded, or left by
  // the plugin's previous process) is removed like a failed one.
  if (isCreating(name)) throw new Error(`sandbox host ${name} is still being created: cancel it first`);
  // Failed before the first destructive step: if the plugin stops midway, its next start does not
  // bring B back for a half-removed host, and another Remove finishes it.
  updateRecord(deps.paths, name, { state: "failed", error: "removing it", recreating: false });
  deps.daemons.stop(name);
  try {
    if (record.registrationId) {
      await removeRegistration(hosts, record.registrationId);
      updateRecord(deps.paths, name, { registrationId: null });
    }
    await removeSandbox(deps.run, name);
    // Keys typed for it on New sandbox workspace, if its VM never came to exist.
    const services = [...new Set(record.mix.flatMap((entry) => catalogAgent(entry.id)?.credential?.service ?? []))];
    const placeholders = record.access.flatMap((entry) => (entry.placeholder ? [entry.placeholder] : []));
    if (!record.serverId) await removeSandboxSecrets(deps.run, name, services, placeholders);
    // The host's own folder under staging: it holds the clone (or is the clone, for hosts created
    // before the clone kept the repository's name).
    rmSync(join(deps.paths.stagingDir, name), { recursive: true, force: true });
    await removeWorkFolder(deps.paths, name);
    await removeMirrors(deps.paths, name);
    removeFrontKey(deps.paths, name);
    removeHostCredentials(deps.paths, name);
    removeSkillsDir(deps.paths, name);
  } catch (error) {
    updateRecord(deps.paths, name, { state: "failed", error: `removing it: ${message(error)}` });
    throw error;
  }
  removeRecord(deps.paths, name);
}

/**
 * A recreated host's skills: the ones given (each in the library), else its recorded ones. A host
 * made before per-sandbox skills (`skills: null`) sees the whole library now, so it gets every skill
 * the library has; a library that cannot be read refuses the Recreate rather than give it none.
 */
async function recreatedSkills(run: SbxRunner, record: HostRecord, given: readonly string[] | null): Promise<string[]> {
  if (given) return checkSkills(run, given);
  if (record.skills !== null) return record.skills;
  try {
    return (await readLibrary(run)).skills;
  } catch (error) {
    throw new Error(`the skills library cannot be read, and this host sees all of it now: nothing was changed (${message(error)})`);
  }
}

/** The credentials a VM is made with: its own service secrets and each endpoint's token, with the URL it was given for. */
export function credentialsOf(secrets: readonly { service: string; value: string }[], plan: readonly AgentAccess[]): Credentials {
  return {
    secrets: Object.fromEntries(secrets.map(({ service, value }) => [service, value.trim()])),
    endpoints: Object.fromEntries(
      plan.flatMap(({ agent, endpoint }) => (endpoint?.token ? [[agent.id, { url: endpoint.url.toString(), token: endpoint.token }]] : [])),
    ),
  };
}

/** The host's copy as it is now, else as Recreate read it (it was readable then). */
function currentCopy(paths: HostPaths, name: string, read: Credentials): Credentials {
  try {
    return readHostCredentials(paths, name);
  } catch {
    return read;
  }
}

/**
 * The secrets a recreated VM gets: the ones kept in the host's copy, with those given winning. A
 * secret sbx has for the host (`listed`) that is neither kept nor given (set before the plugin kept
 * a copy) refuses the Recreate before anything changes, named.
 */
export function recreatedSecrets(
  name: string,
  copy: Credentials,
  listed: readonly string[],
  given: readonly { service: string; value: string }[],
): { service: string; value: string }[] {
  const values: Record<string, string> = { ...copy.secrets };
  for (const { service, value } of given) values[service] = value.trim();
  const missing = listed.filter((service) => !(service in values));
  if (missing.length > 0) {
    const them = missing.length > 1 ? "them" : "it";
    throw new Error(
      `${name}'s own ${missing.join(", ")} secret${missing.length > 1 ? "s are" : " is"} not kept on this host (set before the plugin kept a copy): give ${them} again, or remove ${them} in its Secrets tab first`,
    );
  }
  return Object.entries(values).map(([service, value]) => ({ service, value }));
}

export interface RecreateHostInput {
  /** Catalog ids of its agents from now on; at least one. */
  agents: string[];
  kubeAccess?: (KubeSelection & { keep?: boolean }) | null;
  /** Its own secrets: the ones kept in its credentials copy, with these winning. */
  secrets?: { service: string; value: string }[];
  /** As at creation; an agent left out keeps its recorded endpoint (`resolveAccess`). */
  access?: Record<string, AccessInput>;
  /** Its extra folders from now on; omitted keeps the recorded ones. Checked again either way. */
  mounts?: MountInput[];
  /** Its MCP servers from now on (registered names); omitted keeps the recorded ones. */
  mcp?: string[];
  /** Every agent's skills from now on, unless `profiles` says otherwise; omitted, each keeps its own (a host from before per-sandbox skills gets every library skill). */
  skills?: string[];
  /** Some agents' profiles from now on: their `skills`, `rules` and `mcp`, or `like` another agent's as recorded (`recreatedProfiles`). */
  profiles?: { id: string; skills?: string[]; rules?: string[]; mcp?: boolean; like?: string }[];
  /** As at creation: refused before anything changes if it would download an image not here. */
  confirmedDownloads?: string[];
}

/**
 * Checks a Recreate's profiles before anything changes: each for one of the new agents, once, with
 * skills or `like` one of the recorded agents.
 */
function checkRecreatedProfiles(given: RecreateHostInput["profiles"], agents: readonly string[], recorded: readonly string[]): void {
  const seen = new Set<string>();
  for (const profile of given ?? []) {
    if (!agents.includes(profile.id)) throw new Error(`a profile was given for ${profile.id}, which is not one of the agents asked for`);
    if (seen.has(profile.id)) throw new Error(`two profiles were given for ${profile.id}`);
    seen.add(profile.id);
    const own = profile.skills !== undefined || profile.rules !== undefined || profile.mcp !== undefined;
    if (!own && profile.like === undefined) throw new Error(`${profile.id}'s profile needs skills, rules or MCP, or another agent to be like`);
    if (own && profile.like !== undefined) throw new Error(`${profile.id}'s profile has its own choices and another agent to be like: give one of them`);
    if (profile.like !== undefined && !recorded.includes(profile.like)) throw new Error(`${profile.id} cannot be like ${profile.like}, which the sandbox does not have`);
  }
}

/**
 * Each agent's profile after a Recreate, field by field: the one given (its skills, rules and MCP,
 * else the recorded profile of the agent it is `like`), else (skills) `skills` when given for every
 * agent, else its own recorded one, else (an agent added) every skill and rule the sandbox has, MCP
 * on. A removed agent's profile goes with it.
 */
export function recreatedProfiles(
  agents: readonly string[],
  recorded: readonly AgentProfile[],
  sandbox: readonly string[],
  input: Pick<RecreateHostInput, "skills" | "profiles">,
): AgentProfile[] {
  return agents.map((id) => {
    const given = input.profiles?.find((profile) => profile.id === id);
    const like = given?.like !== undefined ? recorded.find((profile) => profile.id === given.like) : undefined;
    const own = recorded.find((profile) => profile.id === id);
    return profileOf(id, given?.skills ?? like?.skills ?? input.skills ?? own?.skills ?? sandbox, {
      rules: given?.rules ?? like?.rules ?? own?.rules ?? rulesUnion(recorded),
      mcp: given?.mcp ?? like?.mcp ?? own?.mcp ?? true,
    });
  });
}

/**
 * Recreate: builds a sandbox host's VM again with these agents, at the catalog's versions, keeping
 * its name, record, port, repository, branch, workspace mode and staging clone, with its extra
 * folders as given (or as recorded), checked again before anything changes: a folder that is gone
 * is refused then, named. An old-base host moves to the `shell` workload with it. It is not Remove
 * plus Create:
 *
 * 1. B stops, and in clone mode the VM's commits come into the staging clone (`saveSandboxCommits`).
 *    If that fails, B is started again as it was and nothing has changed. A direct-mode VM has
 *    nothing to save: its work is in the folder; nor has a work-folder one, whose work (commits,
 *    uncommitted changes, untracked files) is in its work folder, never touched here.
 * 2. B's registration and the VM go (with the VM: uncommitted work in clone mode, B's agents and
 *    their history, the host's own secrets and its sandbox-scoped rules).
 * 3. The VM is made again from the staging clone (clone mode), over the folder (direct mode) or
 *    over the work folder and its mirrors (work mode) (`buildSandbox`), with the same resources,
 *    and the ports the record keeps are published again.
 *
 * Past step 1, a failure (or Cancel) takes away what the new build made and leaves the record
 * failed, with the staging clone, the folder or the work folder as they were: Recreate again, or
 * Remove.
 */
export async function recreateHost(deps: HostDeps, hosts: HostsApi, name: string, input: RecreateHostInput): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if (isCreating(name) || record.state === "provisioning") throw new Error(`sandbox host ${name} is being created: wait for it, or cancel it`);
  // A failed creation or Remove is finished with Remove: Recreate would bring back a host its user
  // was removing, or build one whose clone never reached its branch.
  if (record.state === "failed" && !record.recreating) throw new Error(`sandbox host ${name} failed while being created or removed: remove it`);
  // The folders it is to get, before anything changes.
  let folders: PlannedMounts;
  const mounts = input.mounts ?? record.mounts.map(mountInputOf);
  if (record.mode === "direct") {
    // What the folder says about itself is the VM's to change (its `.git` too): its top and git
    // folder are the ones found at creation, checked again here as folders.
    // Both were canonical when recorded: one that resolves elsewhere now was swapped for a
    // symlink (the VM can, through an extra holding the git folder), and is not mounted.
    for (const [path, what] of [[record.source, "the workspace folder"], ...(record.gitDir ? [[record.gitDir, "the repository's git folder"]] : [])]) {
      const problem = folderProblem(path);
      if (problem) throw new Error(`${what} ${path} ${problem}: put it back, or remove the host`);
      checkFolder(path, deps.paths);
    }
    folders = planMounts({ mode: "direct", primary: record.source, gitDir: record.gitDir, mounts, paths: deps.paths, worktrees: await worktreeGitDirs(mounts) });
  } else if (record.mode === "work") {
    // Its work folder and mirrors as they are: the new VM is made over them, and the clones there
    // are kept. Its repositories are the ones it was made with.
    if (!record.project || !record.workFolder || !record.openRepo) throw new Error(`${name} has no project recorded: nothing to build from, remove the host`);
    for (const [path, what] of [[record.workFolder, "its work folder"], ...record.project.repos.map((repo) => [repo.mirror, `its copy of ${repo.name}`])]) {
      const problem = folderProblem(path);
      if (problem) throw new Error(`${what} ${path} ${problem}: nothing to build from, remove the host`);
    }
    folders = planMounts({
      mode: "work",
      primary: record.workFolder,
      gitDir: null,
      mounts,
      paths: deps.paths,
      worktrees: await worktreeGitDirs(mounts),
      reserved: projectFolders(record.project),
    });
  } else {
    if (!record.staging || !existsSync(record.staging)) {
      throw new Error(`the staging clone ${record.staging ?? ""} is gone: nothing to build from, remove the host`);
    }
    folders = planMounts({ mode: "clone", primary: record.source, gitDir: null, mounts, paths: deps.paths, worktrees: await worktreeGitDirs(mounts) });
  }
  const primary = record.mode === "direct" ? record.source : record.mode === "work" ? record.workFolder! : record.staging!;
  const mix = mixOf(input.agents);
  // Before anything changes: what the build needs from the host's credentials copy, or given again.
  let copy: Credentials;
  try {
    copy = readHostCredentials(deps.paths, name);
  } catch (error) {
    if (!(error instanceof CredentialsUnreadable)) throw error;
    throw new Error(`Nothing was changed: ${error.message}. Fix or remove that file, then Recreate again with the host's secrets and endpoint tokens`);
  }
  const { plan, gateway } = await resolveAccess(mix, input.access, {
    readGateway: deps.readGateway,
    signIns: signInsOf(deps.run),
    recorded: record.access,
    storedToken: (id, url) => keptToken(copy, id, url, record.access.find((entry) => entry.id === id)?.url ?? null),
  });
  const viaFront = plan.some((entry) => entry.endpoint?.path === "host");
  const selected = input.kubeAccess === undefined ? (record.kubeAccess ? record : null) : input.kubeAccess;
  const access = selected ? await deps.fronts.validateAccess(selected, input.kubeAccess?.keep ? record : undefined) : null;
  await requireSbxVersion(deps.run);
  await requireConfirmedDownloads(deps.run, deps.node, mix, access !== null, input.confirmedDownloads, "Nothing was changed");
  await instanceReady();
  await ensureInstance(deps.run);
  const paseoRuntime = (await runtimeWithNode(deps)).dir;
  const repository = await repositoryOf(deps.paths, record);
  const repositories = await repositoriesOf(deps.paths, record);
  // New servers or skills given are checked as at creation; a host from before per-sandbox skills
  // gets every library skill. Otherwise it keeps its own, read once it is marked provisioning below.
  const givenMcp = input.mcp ? await chooseMcp(deps, name, input.mcp, async () => []) : null;
  const givenSkills = input.skills || record.skills === null ? await recreatedSkills(deps.run, record, input.skills ?? null) : null;
  checkRecreatedProfiles(input.profiles, mix.map((agent) => agent.id), startingMix(record));
  const givenProfileSkills = skillsUnion(input.profiles ?? []);
  if (givenProfileSkills.length > 0) await checkSkills(deps.run, givenProfileSkills);
  checkRules(deps.paths, rulesUnion(input.profiles ?? []));
  // Its own secrets: kept in the copy, or given; one sbx has that is neither is refused here.
  const secrets = recreatedSecrets(name, copy, (await listHostSecrets(deps.run, name)).sandbox, input.secrets ?? []);
  checkSecrets(secrets);

  // As a creation from here: its steps show, Cancel applies, and Remove is refused until it ends.
  const controller = new AbortController();
  const signal = controller.signal;
  creating.set(name, controller);
  try {
    // 1. Its commits, while nothing is lost yet.
    const listed = await listedSandbox(deps.run, name);
    updateRecord(deps.paths, name, { state: "provisioning", step: CAPTURING_COMMITS, recreating: true });
    // As they are now: a change made in its MCP or Skills tab while Recreate got ready counts, and none
    // is taken from here on (they refuse a host being made).
    const kept = readRecord(deps.paths, name) ?? record;
    const mcp = givenMcp ?? kept.mcp;
    const profiles = recreatedProfiles(
      mix.map((agent) => agent.id),
      profilesOf(kept, startingMix(kept)) ?? [],
      givenSkills ?? kept.skills ?? [],
      { skills: givenSkills ?? undefined, profiles: input.profiles },
    );
    deps.daemons.stop(name);
    if (listed && record.mode === "clone" && record.staging) {
      // sbx serves a VM's git only while it runs: a stopped one is started for it (`sbx exec`).
      const started = listed.status !== "running";
      try {
        if (started) await sbxOk(deps.run, ["exec", name, "true"], "start the VM to read its commits", { timeoutMs: 180_000, signal });
        ensureSbxStateLink(deps.paths);
        await saveSandboxCommits(record.staging, name, hostSbxEnv(deps.paths), signal);
        if (signal.aborted) throw new Cancelled();
      } catch (error) {
        // Back as it was: the host's state, its B if it ran, its VM stopped if it was.
        updateRecord(deps.paths, name, { state: record.state, step: null, recreating: record.recreating });
        if (record.state === "active") deps.daemons.start(record);
        else if (started) {
          await sbxOk(deps.run, ["stop", name], "sbx stop", { timeoutMs: 120_000 }).catch((stopping: unknown) => {
            console.warn(`[paseo-sbx] ${name}: stopping the VM again: ${message(stopping)}`);
          });
        }
        throw new Error(signal.aborted ? "Recreate was cancelled: nothing was changed" : `Nothing was changed: ${message(error)}`);
      }
    }

    // 2 and 3.
    const memoryMiB = record.memoryMiB ?? listed?.memoryMiB ?? null;
    const cpus = record.cpus ?? listed?.cpus ?? null;
    let current = updateRecord(deps.paths, name, { step: "Removing the old VM", error: null, repository, memoryMiB, cpus });
    const step = (label: string) => {
      if (signal.aborted) throw new Cancelled();
      current = updateRecord(deps.paths, name, { step: label });
    };
    const undo: Array<() => Promise<void>> = [];
    try {
      if (record.registrationId) await removeRegistration(hosts, record.registrationId);
      await removeSandbox(deps.run, name);
      // The old VM had the old key; the new one gets a new key, a host with no front none.
      removeFrontKey(deps.paths, name);
      // The new VM's values join the copy before it is built (the front reads its tokens when B
      // starts); nothing else it held is dropped until the new VM is up, so Recreate again with the
      // same choices still has it. An agent's token for an endpoint URL the new VM replaces is
      // replaced here (the record takes the new URL as the build starts).
      const planned = credentialsOf(secrets, plan);
      // A token kept before its URL was (the front's old file) is given the URL the record had, and
      // one for a URL the plan replaces goes: never kept for the new URL.
      const held = currentCopy(deps.paths, name, copy);
      const kept = Object.entries(held.endpoints).flatMap(([id, entry]) => {
        const url = entry.url ?? record.access.find((recorded) => recorded.id === id)?.url ?? null;
        const replacing = plan.find((access) => access.agent.id === id)?.endpoint?.url.toString() ?? null;
        return url && (replacing === null || url === replacing) ? [[id, { url, token: entry.token }] as const] : [];
      });
      writeHostCredentials(deps.paths, name, { secrets: { ...held.secrets, ...planned.secrets }, endpoints: { ...Object.fromEntries(kept), ...planned.endpoints } });
      current = updateRecord(deps.paths, name, {
        registrationId: null,
        serverId: null,
        workspaceId: null,
        gatewayPlaceholder: null,
        gatewayBaseUrl: null,
        gatewayRule: null,
        // Its front's port stays held while the VM is made again: no other host takes it meanwhile.
        front: gateway || access || viaFront ? record.front : null,
        routes: [],
        kube: false,
        kubeAccess: access?.access ?? null,
        kubeBinding: undefined,
        workload: WORKLOAD.ref,
        mix: mixRecord(mix),
        agents: [],
        // Its gateway went with the old VM.
        mcp,
        mcpLoaded: [],
        // Every rebuilt VM gets per-agent skills.
        skills: skillsUnion(profiles),
        profiles,
        skillsMount: "per-agent",
        mounts: folders.mounts,
        extraGitDirs: folders.extraGitDirs,
      });
      const built = await buildSandbox(deps, hosts, {
        name,
        repositories,
        mode: record.mode,
        primary,
        work: record.mode === "work" ? { repos: record.project!.repos, openRepo: record.openRepo! } : null,
        folders,
        port: record.port,
        label: hostLabel(record.source, record.branch),
        title: hostTitle(record.source, record.branch),
        mix,
        gateway,
        access: plan,
        secrets,
        memoryMiB,
        cpus,
        kube: access ? { access } : null,
        frontPort: gateway || access || viaFront ? (record.front?.port ?? null) : null,
        paseoRuntime,
        signal,
        undo,
        step,
      });
      if (signal.aborted) throw new Cancelled();
      // Up: the copy now holds exactly the new VM's tokens, and every secret it was given (its
      // Secrets tab refuses a host being made).
      try {
        writeHostCredentials(deps.paths, name, { secrets: { ...currentCopy(deps.paths, name, copy).secrets, ...planned.secrets }, endpoints: planned.endpoints });
      } catch (trimming) {
        // The copy written before the build still holds every value the new VM uses.
        console.warn(`[paseo-sbx] ${name}: trimming its credentials copy after Recreate: ${message(trimming)}`);
      }
      // The ports the record keeps: sbx made the VM without them. One that cannot be published is
      // dropped, with why; the host is up.
      let error: string | null = null;
      try {
        const restored = await restorePorts(deps.run, readRecord(deps.paths, name) ?? current);
        if (restored.lost.length > 0) {
          let ports = (readRecord(deps.paths, name) ?? current).ports;
          for (const lost of restored.lost) ports = withPort(ports, lost, false);
          updateRecord(deps.paths, name, { ports });
          error = `ports not published again: ${restored.problems.join("; ")}`;
        }
      } catch (caught) {
        error = `ports not published again: ${message(caught)}`;
      }
      current = updateRecord(deps.paths, name, { workspaceId: built.workspaceId, state: "active", step: null, error, recreating: false });
      await catchUp(deps, name, repositories, built.rules);
      return readRecord(deps.paths, name) ?? current;
    } catch (caught) {
      if (signal.aborted) {
        try {
          updateRecord(deps.paths, name, { step: CANCELLING });
        } catch {
          // the undo below reports what it cannot do
        }
      }
      const left: string[] = [];
      for (const undoStep of undo.reverse()) {
        await undoStep().catch((cleanup: unknown) => {
          left.push(message(cleanup));
          console.warn(`[paseo-sbx] ${name}: undoing a failed Recreate: ${message(cleanup)}`);
        });
      }
      const why = signal.aborted ? "Recreate was cancelled" : `Recreate failed: ${message(caught)}`;
      const kept = record.mode === "clone" ? "The VM's commits are in the staging clone" : record.mode === "work" ? "The work is in the work folder" : "The work is in the folder";
      const error = `${why}${left.length > 0 ? `; not undone: ${left.join("; ")}` : ""}. ${kept}: Recreate again, or Remove.`;
      try {
        updateRecord(deps.paths, name, { state: "failed", step: null, error });
      } catch (recording) {
        console.warn(`[paseo-sbx] ${name}: recording a failed Recreate: ${message(recording)}`);
      }
      throw new Error(error);
    }
  } finally {
    creating.delete(name);
  }
}

/**
 * Starts a sandbox host's B (and its VM, which `sbx exec` starts) and re-enables its registration.
 * Every folder its VM mounts from this host must still be there. An archived host also has its workspace opened again (B brings back the archived one, with
 * its agents' history; seen with Paseo 0.18.2), since none is left open. Only a complete
 * host starts: one whose creation or removal failed is removed and created again. If this Start
 * brought the host up and a step fails, it is taken down again (B, the VM, the registration) and
 * keeps its stopped or archived state (an active one becomes stopped), with the error; a B that was
 * already running is left as it was.
 */
export async function startHost(deps: HostDeps, hosts: HostsApi, name: string): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  const startable = record.state === "active" || record.state === "stopped" || record.state === "archived";
  if (!startable || !record.registrationId || !record.serverId) {
    throw new Error(`sandbox host ${name} is ${record.state}${record.registrationId ? "" : " and not registered"}: remove it and create it again`);
  }
  // A folder the VM mounts is gone: said now, rather than a VM without it or a B that never answers.
  const missing = missingFolders(record);
  if (missing.length > 0) {
    throw new Error(`cannot start ${name}: ${missingMessage(missing)}`);
  }
  // No VM starts with an sbx older than the plugin's minimum, nor before plugin start has secured
  // the instance (`applyInstanceSettings`).
  await requireSbxVersion(deps.run);
  await instanceReady();
  // Its skills as the library has them now (changes made while the plugin was down), live in the VM
  // once the library is free: neither a failure nor a library change under way keeps it down.
  void refreshHostSkills(deps, record);
  const wasRunning = deps.daemons.isRunning(name);
  const registrationId = record.registrationId;
  let workspaceId = record.workspaceId;
  try {
    // Work mode: a clone missing in the VM is made again from its mirror before B opens it (`sbx exec` starts the VM).
    if (record.mode === "work" && record.project) await cloneWorkRepos(deps.run, name, record.project.repos);
    deps.daemons.start(record);
    await deps.waitHealthy(record.port).catch((error: unknown) => {
      throw withLastExit(error, deps.daemons.lastExit(name));
    });
    await hosts.update(registrationId, { enabled: true });
    if (record.state === "archived") {
      await waitOnline(hosts, record.registrationId, deps.onlineTimeoutMs ?? 60_000);
      const b = await hosts.client(record.serverId);
      try {
        workspaceId = (await b.workspaces.open({ cwd: workspaceCwd(record) })).id;
      } finally {
        await b.dispose().catch(() => undefined);
      }
    }
  } catch (error) {
    if (!wasRunning) {
      // `sbx exec` started the VM and B in it: the host goes back down, and an active one whose B
      // was not running is stopped now (Start is offered for it).
      const down = await takeDown(deps, hosts, name, registrationId);
      if (!down.vmStopped) deps.daemons.start(record);
      updateRecord(deps.paths, name, {
        // A VM that would not stop is still running: it stays active, B supervised, so Stop and
        // the observer can try again.
        state: !down.vmStopped ? "active" : record.state === "active" ? "stopped" : record.state,
        error: [`starting it: ${message(error)}`, ...down.left].join("; "),
      });
    }
    throw error;
  }
  // sbx publishes a stopped VM's ports again when it starts; one it did not (something else took the
  // port meanwhile) is published here, and one that cannot be is dropped, with why. The host is up.
  let error: string | null = null;
  try {
    const restored = await restorePorts(deps.run, readRecord(deps.paths, name) ?? record);
    if (restored.lost.length > 0) {
      let ports = (readRecord(deps.paths, name) ?? record).ports;
      for (const lost of restored.lost) ports = withPort(ports, lost, false);
      updateRecord(deps.paths, name, { ports });
      error = `ports not published again: ${restored.problems.join("; ")}`;
    }
  } catch (caught) {
    console.warn(`[paseo-sbx] ${name}: publishing its ports again: ${message(caught)}`);
    error = `ports not checked after Start: ${message(caught)}`;
  }
  const active = updateRecord(deps.paths, name, { state: "active", workspaceId, error });
  // A change of Codex's rules while B was coming up (after its launch wrote the block) reaches it now.
  void syncRulesStarted(deps, name).catch(() => undefined);
  return active;
}

/** The folder B opens as a host's workspace: in work mode `/workspaces/<openRepo>`, else the staging clone or the folder. */
export function workspaceCwd(record: Pick<HostRecord, "mode" | "openRepo" | "staging" | "source">): string {
  if (record.mode === "work" && record.openRepo) return guestRepo(record.openRepo);
  return record.staging ?? record.source;
}

/**
 * Work mode: brings the VM's branches of every repository into its mirrors (`fetchWorkCommits`). Only
 * on an active host whose VM runs, and it never starts one: a stopped host is refused (Start comes
 * first, with its B watched). The caller runs it in the host's operation queue.
 */
export async function fetchHostCommits(deps: Pick<HostDeps, "paths" | "run">, name: string, signal?: AbortSignal): Promise<FetchedRepo[]> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if (record.mode !== "work" || !record.project) throw new Error(`${name} is not a work-folder sandbox: only those have commits to fetch into their copies`);
  if (isCreating(name) || record.state !== "active") throw new Error(`sandbox host ${name} is ${record.state}: start it first`);
  const listed = await listedSandbox(deps.run, name);
  if (listed?.status !== "running") throw new Error(`${name}'s VM is not running: start it first`);
  return fetchWorkCommits(deps.paths, name, record.project.repos, signal);
}

/**
 * Stops B and the VM and, once the VM is down, disables the registration; returns what it could not
 * do and whether the VM stopped.
 */
async function takeDown(
  deps: HostDeps,
  hosts: HostsApi,
  name: string,
  registrationId: string | null,
): Promise<{ left: string[]; vmStopped: boolean }> {
  const left: string[] = [];
  deps.daemons.stop(name);
  try {
    await sbxOk(deps.run, ["stop", name], "sbx stop", { timeoutMs: 120_000 });
  } catch (error) {
    left.push(`stopping the VM: ${message(error)}`);
    return { left, vmStopped: false };
  }
  if (registrationId) {
    try {
      await hosts.update(registrationId, { enabled: false });
    } catch (error) {
      left.push(`disabling its registration: ${message(error)}`);
    }
  }
  return { left, vmStopped: true };
}

/**
 * Stops a sandbox host: B, the VM (`sbx stop`; disks, clone and B's history stay) and its
 * registration, disabled so the app does not keep trying it. `archived` marks one whose workspaces
 * were all archived, which Start opens again.
 */
export async function stopHost(deps: HostDeps, hosts: HostsApi, name: string, to: "stopped" | "archived" = "stopped"): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if (record.state !== "active" && !(record.state === "stopped" && to === "archived")) {
    throw new Error(`sandbox host ${name} is ${record.state}: only a running one stops`);
  }
  // What is published now (here, or with sbx by hand) is kept for it while stopped. A list sbx
  // cannot give (or a VM already down, which lists none) leaves the record's as it was.
  if (record.state === "active") {
    try {
      const ports = await publishedPorts(deps.run, record);
      if (ports) updateRecord(deps.paths, name, { ports });
    } catch (error) {
      console.warn(`[paseo-sbx] ${name}: listing its published ports: ${message(error)}`);
    }
  }
  // B first: its supervisor would start the VM again once `sbx stop` ended its session.
  deps.daemons.stop(name);
  try {
    await sbxOk(deps.run, ["stop", name], "sbx stop", { timeoutMs: 120_000 });
  } catch (error) {
    // Still running: B is supervised again and the record says why it did not stop.
    if (record.state === "active") deps.daemons.start(record);
    updateRecord(deps.paths, name, { error: `stopping the VM: ${message(error)}` });
    throw error;
  }
  let stopped = updateRecord(deps.paths, name, { state: to, workspaceId: to === "archived" ? null : record.workspaceId, error: null });
  if (record.registrationId) {
    try {
      await hosts.update(record.registrationId, { enabled: false });
    } catch (error) {
      stopped = updateRecord(deps.paths, name, { error: `disabling its registration: ${message(error)}` });
    }
  }
  return stopped;
}

/** Refreshes a host's skills folders, each agent's or the shared one (its VM sees them live); a failure is logged and kept for its screen. Never rejects. */
export async function refreshHostSkills(deps: Pick<HostDeps, "paths" | "run">, record: HostRecord): Promise<void> {
  // Its rules too: they live beside its skills, in its profiles folder.
  const rules = syncRules(deps, record.name).catch((error: unknown) => {
    console.warn(`[paseo-sbx] ${record.name}: refreshing its rules: ${message(error)}`);
  });
  if (record.skills !== null) {
    await syncSkills(deps, record.name).catch((error: unknown) => {
      console.warn(`[paseo-sbx] ${record.name}: refreshing its skills: ${message(error)}`);
    });
  }
  await rules;
}

/** At plugin start, without `paseo`: B daemons of active sandbox hosts run again. */
export function resumeHosts(deps: Pick<HostDeps, "daemons">, records: readonly HostRecord[]): void {
  for (const record of records) {
    if (record.state === "active") deps.daemons.start(record);
  }
}
