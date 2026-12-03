import { isRepositoryKey } from "../shared/hosts";
import { REPO_KEYS, sandboxSettingsSchema } from "../shared/settings";
import { repositoryKey } from "./hosts/repository";

const KEPT = new Set(Object.keys(sandboxSettingsSchema.shape));
const REPO_KEPT = new Set<string>(REPO_KEYS);

/**
 * Version 4 keeps only what sandbox hosts use, and the Kubernetes and additional-CLI settings
 * waiting for their own change. Every other setting of the old model goes (routing, resources,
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

export async function migrateSettings(values: unknown, fromVersion: number): Promise<unknown> {
  if (fromVersion >= 5 || values === null || typeof values !== "object") return values;
  const version4 = fromVersion >= 4 ? (values as Record<string, unknown>) : toVersion4(values);
  // MCP servers are kept sorted (`useRepositoryMcp`); network rules keep their order.
  return toVersion5(version4, new Set(["hostMcp"]));
}
