import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { HostPaths } from "./paths";
import { copyRemotes, git, networkRemotes } from "./staging";
import { cloneRemotes, removeTree } from "./work-folder";
import { canonicalPath } from "./workspace";

/**
 * A work-folder sandbox's mirrors: one bare, clean copy of each repository of its project
 * (`mirrors/<vm>/<name>.git`), mounted read-only in the VM, which clones it at `/workspaces/<name>`;
 * the VM's branches come back into it (`fetchWorkCommits`). The user's repository is never mounted:
 * its untracked files (`.env`) and its `.git/config` would reach the VM.
 */

export function mirrorsOf(paths: HostPaths, vm: string): string {
  return join(paths.mirrorsDir, vm);
}

export function mirrorPath(paths: HostPaths, vm: string, name: string): string {
  return join(mirrorsOf(paths, vm), `${name}.git`);
}

/**
 * Makes a mirror of the repository whose git folder is `gitDir` (a worktree's common one: a worktree
 * itself cannot be cloned in the VM, its `.git` names a host path) at `dest`, and returns its
 * canonical path. Bare, every local branch and tag, no hardlinks into the user's repository, no
 * template (no hooks), made by a git without the user's global or system config. The source's
 * network remotes are copied without credentials (`networkRemotes`), local-path ones are not, and
 * none the VM's clone could not take (`cloneRemotes`).
 */
export async function makeMirror(name: string, source: string, gitDir: string, dest: string, signal?: AbortSignal): Promise<string> {
  if (existsSync(dest)) throw new Error(`${dest} already exists`);
  mkdirSync(join(dest, ".."), { recursive: true, mode: 0o700 });
  const isolated = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const cloned = await git(["clone", "--quiet", "--bare", "--no-local", "--no-hardlinks", "--template=", "--", gitDir, dest], 600_000, signal, isolated);
  if (cloned === null) throw new Error(`cannot copy ${source} for the sandbox`);
  const remotes = cloneRemotes(name, await networkRemotes(source));
  if ((await git(["-C", dest, "remote", "remove", "origin"], 60_000, undefined, isolated)) === null) throw new Error(`cannot drop the source path from the copy of ${source}`);
  await copyRemotes(dest, remotes, `the copy of ${source}`);
  return canonicalPath(dest);
}

/** Removes a sandbox's mirrors (`removeTree`); none is fine. */
export function removeMirrors(paths: HostPaths, vm: string): Promise<void> {
  return removeTree(mirrorsOf(paths, vm));
}
