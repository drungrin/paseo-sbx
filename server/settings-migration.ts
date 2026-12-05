import { isRepositoryKey } from "../shared/hosts";
import { sandboxSettingsSchema } from "../shared/settings";
import { repositoryKey } from "./hosts/repository";

// What version 4 kept: today's settings, the additional CLIs that version 6 turns into agents, and
// the Kubernetes switch and kubeconfig that version 8 keeps.
const OLD_KUBE = ["kube", "kubeconfig"];
const KEPT = new Set([...Object.keys(sandboxSettingsSchema.shape), ...OLD_KUBE, "cliTools", "repos"]);
const REPO_KEPT = new Set(["cliTools", "cliScope"]);

/**
 * Version 4 keeps only what sandbox hosts use, and the Kubernetes and additional-CLI settings that
 * later versions convert. Every other setting of the old model goes (routing, resources,
 * mounts, variables, templates, MCP choices, GSD Path, alerts), and a repository left with nothing
 * goes too. Earlier steps only reshaped settings that this one drops, so it serves every version.
 */
function toVersion4(values: object): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (KEPT.has(key) && key !== "repos") kept[key] = value;
  }
  const repos = (values as { repos?: unknown }).repos;
  if (repos !== null && typeof repos === "object") {
    const next: Record<string, Record<string, unknown>> = {};
    for (const [key, repo] of Object.entries(repos)) {
      if (repo === null || typeof repo !== "object") continue;
      const fields = Object.fromEntries(Object.entries(repo).filter(([name]) => REPO_KEPT.has(name)));
      if (Object.keys(fields).length > 0) next[key] = fields;
    }
    kept.repos = next;
  }
  return kept;
}

/**
 * Version 5 keys a repository's network rules and MCP servers by the repository (`repositoryKey`)
 * instead of the path a host was created from, so every worktree of it shares one list. The lists
 * of worktrees of the same repository are merged, none of their entries lost.
 */
async function toVersion5(values: Record<string, unknown>, sorted: ReadonlySet<string>): Promise<Record<string, unknown>> {
  const next = { ...values };
  for (const field of ["hostNetwork", "hostMcp"]) {
    const byPath = values[field];
    if (byPath === null || typeof byPath !== "object") continue;
    const byRepository: Record<string, unknown[]> = {};
    for (const [path, list] of Object.entries(byPath)) {
      if (!Array.isArray(list)) continue;
      const key = isRepositoryKey(path) ? path : await repositoryKey(path);
      const merged = [...new Set([...(byRepository[key] ?? []), ...list])];
      byRepository[key] = sorted.has(field) ? merged.sort() : merged;
    }
    next[field] = byRepository;
  }
  return next;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The agents an old additional-CLI choice stands for: Claude, as every old sandbox had, and Codex if it was on. */
function mixOf(codex: boolean): string[] {
  return codex ? ["claude", "codex"] : ["claude"];
}

/**
 * Version 6 turns the additional CLIs into the agents a new sandbox host gets: the global choice
 * into `hostAgentsDefault`, a repository's own into `hostAgents` under its key. Of the old CLIs only
 * Codex is in the catalog; the others, and where a CLI kept its credential (`scope`, `cliScope`),
 * go. A repository left with nothing goes too.
 */
function toVersion6(values: Record<string, unknown>): Record<string, unknown> {
  const { cliTools, ...next } = values;
  if (isObject(cliTools) && Array.isArray(cliTools.enabled)) next.hostAgentsDefault = mixOf(cliTools.enabled.includes("codex"));
  if (isObject(values.repos)) {
    const agents: Record<string, unknown> = isObject(values.hostAgents) ? { ...values.hostAgents } : {};
    const repos: Record<string, unknown> = {};
    for (const [key, repo] of Object.entries(values.repos)) {
      if (!isObject(repo)) continue;
      const { cliTools: tools, cliScope: _scope, ...kept } = repo;
      if (isObject(tools) && typeof tools.codex === "boolean" && !(key in agents)) agents[key] = mixOf(tools.codex);
      if (Object.keys(kept).length > 0) repos[key] = kept;
    }
    next.repos = repos;
    if (Object.keys(agents).length > 0) next.hostAgents = agents;
  }
  return next;
}

/** Keep the master switch and path, but never turn a v7 repository/global choice into a grant. */
function toVersion8(values: Record<string, unknown>): Record<string, unknown> {
  const { kube, kubeconfig, kubeContexts: _contexts, repos: _repos, hostKubernetes: _repositoryAccess, kubernetes, ...next } = values;
  if (kubernetes === undefined && kube === undefined && kubeconfig === undefined) return next;
  const old = isObject(kubernetes) ? kubernetes : { enabled: kube, kubeconfig };
  return {
    ...next,
    kubernetes: { enabled: old.enabled === true, kubeconfig: typeof old.kubeconfig === "string" ? old.kubeconfig : "" },
  };
}

export async function migrateSettings(values: unknown, fromVersion: number): Promise<unknown> {
  if (fromVersion >= 8 || values === null || typeof values !== "object") return values;
  const version4 = fromVersion >= 4 ? (values as Record<string, unknown>) : toVersion4(values);
  // hostMcp (a repository's pre-selection) is kept sorted, as `useSetHostMcp` saves it; network rules keep their order.
  const version5 = fromVersion >= 5 ? version4 : await toVersion5(version4, new Set(["hostMcp"]));
  const version6 = fromVersion >= 6 ? version5 : toVersion6(version5);
  return toVersion8(version6);
}
