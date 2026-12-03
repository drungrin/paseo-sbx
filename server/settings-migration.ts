import { REPO_KEYS, sandboxSettingsSchema } from "../shared/settings";

const KEPT = new Set(Object.keys(sandboxSettingsSchema.shape));
const REPO_KEPT = new Set<string>(REPO_KEYS);

/**
 * Version 4 keeps only what sandbox hosts use, and the Kubernetes and additional-CLI settings
 * waiting for their own change. Every other setting of the old model goes (routing, resources,
 * mounts, variables, templates, MCP choices, GSD Path, alerts), and a repository left with nothing
 * goes too. Earlier steps only reshaped settings that this one drops, so it serves every version.
 */
export async function migrateSettings(values: unknown, fromVersion: number): Promise<unknown> {
  if (fromVersion >= 4 || values === null || typeof values !== "object") return values;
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
