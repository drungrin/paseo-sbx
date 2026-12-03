import { realpathSync } from "node:fs";
import type { HostRecord } from "../../shared/hosts";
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
  const common = await git(["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common ? `git:${canonical(common)}` : `dir:${canonical(path)}`;
}

const resolved = new Map<string, string>();

/**
 * A sandbox host's repository key: the one recorded at creation, else worked out once from its
 * source (hosts created before it was recorded) and kept for this process.
 */
export async function repositoryOf(record: Pick<HostRecord, "repository" | "source">): Promise<string> {
  if (record.repository) return record.repository;
  const known = resolved.get(record.source);
  if (known) return known;
  const key = await repositoryKey(record.source);
  resolved.set(record.source, key);
  return key;
}
