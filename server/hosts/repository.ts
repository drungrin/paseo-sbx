import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { HostRecord } from "../../shared/hosts";
import type { HostPaths } from "./paths";
import { updateRecord } from "./records";
import { git } from "./staging";

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The settings key of the repository a path belongs to: `git:<canonical git common dir>`, which
 * every worktree of a repository shares (each submodule has its own), or `dir:<canonical path>`
 * when git cannot tell (the path is gone, or not a repository). The same key the old model used
 * for its per-repository settings (`repos`).
 */
export async function repositoryKey(path: string): Promise<string> {
  // Relative to `path` for a main worktree; `--path-format=absolute` would need git 2.31.
  const common = await git(["-C", path, "rev-parse", "--git-common-dir"]);
  return common ? `git:${canonical(resolve(path, common))}` : `dir:${canonical(path)}`;
}

const resolved = new Map<string, string>();

/**
 * A sandbox host's repository key: the one recorded at creation, else worked out from its source
 * (hosts created before it was recorded). A `git:` key found that way is written to the record, so
 * the host keeps it once its worktree is gone; a `dir:` one (the source is gone) is kept for this
 * process. Throws when git cannot tell while the source is still there, so a reconcile skips the
 * host this round rather than apply another key's rules to it.
 */
export async function repositoryOf(paths: HostPaths, record: Pick<HostRecord, "name" | "repository" | "source">): Promise<string> {
  if (record.repository) return record.repository;
  const known = resolved.get(record.source);
  if (known) return known;
  const key = await repositoryKey(record.source);
  if (key.startsWith("git:")) {
    try {
      updateRecord(paths, record.name, { repository: key });
    } catch {
      // Removed meanwhile: nothing to keep it on.
    }
  } else if (existsSync(record.source)) {
    throw new Error(`git could not tell the repository of ${record.source}: try again`);
  }
  resolved.set(record.source, key);
  return key;
}

/**
 * Every repository key whose network rules a host gets: each repository of a work-folder host's
 * project (recorded at creation), else its one (`repositoryOf`).
 */
export async function repositoriesOf(paths: HostPaths, record: Pick<HostRecord, "name" | "repository" | "source" | "project">): Promise<string[]> {
  if (record.project) return [...new Set(record.project.repos.map((repo) => repo.repository))];
  return [await repositoryOf(paths, record)];
}
