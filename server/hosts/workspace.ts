import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { HostRecord } from "../../shared/hosts";
import { checkTarget, isInside, overlaps, type HostMount, type MountInput, type WorkspaceMode } from "../../shared/workspace";
import type { RequestedMount } from "./mounts";
import type { HostPaths } from "./paths";
import type { SourceInfo } from "./staging";

/**
 * Runs git for a folder a VM may write (a direct-mode workspace), with its exit code and stderr:
 * only commands that run nothing the repository's config names (no `status`, whose clean filters
 * would run on this host what the VM configured), with fsmonitor off.
 */
function probe(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("git", ["-c", "core.fsmonitor=false", ...args], { timeout: 60_000, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException).code === "number" ? Number((error as NodeJS.ErrnoException).code) : -1) : 0;
      resolve({ code, stdout: stdout.trim(), stderr: `${stderr}`.trim() || (error && code === -1 ? error.message : "") });
    });
  });
}

function probeFailed(what: string, result: { code: number; stderr: string }): Error {
  return new Error(`cannot ${what}: ${result.stderr || `git exited with ${result.code}`}`);
}

/** A path's canonical form, even when it does not exist (yet): its nearest existing folder resolved. */
export function canonicalPath(path: string): string {
  let head = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...rest);
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      rest.unshift(basename(head));
      head = parent;
    }
  }
}

/** The folders no VM may reach, canonical: they hold what keeps the sandboxes apart. */
function forbiddenRoots(paths: HostPaths): { path: string; what: string }[] {
  return [
    { path: paths.root, what: "the plugin's state (sandbox records, keys and tokens)" },
    { path: paths.paseoHome, what: "Paseo's home (its config and the hosts' passwords)" },
    ...paths.userSbx.map((path) => ({ path, what: "sbx's own state" })),
  ].map((root) => ({ ...root, path: canonicalPath(root.path) }));
}

/**
 * Checks a folder a VM is to get (an extra folder, or the workspace in direct mode) and returns its
 * canonical path: an existing folder with no colon (sbx's `PATH:TARGET:ro` syntax) or NUL, not `/`
 * nor the home itself, and neither inside nor holding the plugin's state, Paseo's home or sbx's
 * own state, compared canonical to canonical so that no symlink gets around it.
 */
export function checkFolder(raw: string, paths: HostPaths): string {
  if (raw.includes("\0") || raw.includes(":")) throw new Error(`${raw}: a folder to mount cannot have a colon or a NUL byte`);
  if (!isAbsolute(raw)) throw new Error(`${raw} is not an absolute path`);
  let real: string;
  try {
    real = realpathSync(raw);
  } catch {
    throw new Error(`${raw} does not exist`);
  }
  if (!statSync(real).isDirectory()) throw new Error(`${raw} is not a folder`);
  if (real.includes(":")) throw new Error(`${raw} leads to ${real}: a folder to mount cannot have a colon`);
  if (real === "/") throw new Error(`${raw} is the root folder: choose a folder inside it`);
  if (real === canonicalPath(paths.home)) throw new Error(`${raw} is your home folder: choose a folder inside it`);
  for (const root of forbiddenRoots(paths)) {
    if (overlaps(real, root.path)) {
      const where = real === root.path ? "is" : isInside(real, root.path) ? "is inside" : "holds";
      throw new Error(`${raw} ${where} ${root.what} (${root.path}): no sandbox may reach it`);
    }
  }
  return real;
}

/**
 * The git folder a repository's working tree needs that lies outside it (a non-main worktree's, a
 * submodule's): its `.git` file points there, and git in the VM fails unless it is mounted too.
 * Null when the git folder is inside the working tree, or git cannot tell.
 */
export async function externalGitDir(root: string): Promise<string | null> {
  const common = await probe(["-C", root, "rev-parse", "--git-common-dir"]);
  if (common.code !== 0 || !common.stdout) throw probeFailed(`find the git folder of ${root}`, common);
  const dir = canonicalPath(resolve(root, common.stdout));
  return isInside(dir, root) ? null : dir;
}

export interface FolderInfo extends SourceInfo {
  /** A git repository (or a folder inside one, `root` then being its top). */
  git: boolean;
  /** `externalGitDir` of a repository. */
  gitDir: string | null;
}

/**
 * The workspace folder of a direct-mode sandbox: the top of the repository it is in (as for clone
 * mode), or the folder itself outside git. A repository with no commit or on a detached HEAD is
 * fine here: nothing is cloned. Uncommitted changes are not counted (0): the VM sees them, and
 * counting them (`git status`) would run the repository's filters, which a VM that had the folder
 * may have set. A git that fails for another reason than "not a git repository" (ownership, a
 * timeout) is an error, not a folder outside git.
 */
export async function inspectFolder(source: string): Promise<FolderInfo> {
  if (!isAbsolute(source) || !existsSync(source)) throw new Error(`${source} is not an existing absolute path`);
  const real = realpathSync(source);
  if (!statSync(real).isDirectory()) throw new Error(`${source} is not a folder`);
  const inside = await probe(["-C", real, "rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 && !/not a git repository/i.test(inside.stderr)) throw probeFailed(`tell whether ${source} is in a git repository`, inside);
  if (inside.stdout !== "true") return { root: real, branch: null, uncommitted: 0, git: false, gitDir: null };
  const top = await probe(["-C", real, "rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !top.stdout) throw probeFailed(`find the top of ${source}`, top);
  const root = realpathSync(top.stdout);
  const head = await probe(["-C", root, "symbolic-ref", "--short", "-q", "HEAD"]);
  return { root, branch: head.code === 0 && head.stdout ? head.stdout : null, uncommitted: 0, git: true, gitDir: await externalGitDir(root) };
}

export interface PlannedMounts {
  /** The extra folders, canonical and checked. */
  mounts: HostMount[];
  /** The workspace's external git folder to mount read-write at its own path: null when there is none, or an extra already does. */
  gitDir: string | null;
}

/**
 * Checks the extra folders of a sandbox whose workspace folder is `primary` (canonical; in clone
 * mode the source the staging clone came from) and returns them as its record keeps them. Each is
 * a folder `checkFolder` accepts, apart from the workspace (neither it, inside it nor holding it:
 * in clone mode it would show the VM what the clone leaves out, such as `.env`), listed once. Its
 * path in the sandbox passes `checkTarget`, and is apart from the workspace's, the plugin's state
 * (where the Paseo runtime and the clones are mounted), the other extras' and the git folder.
 */
export function planMounts(input: {
  mode: WorkspaceMode;
  primary: string;
  gitDir: string | null;
  mounts: readonly MountInput[];
  paths: HostPaths;
}): PlannedMounts {
  const { mode, primary, gitDir, paths } = input;
  const stateRoot = canonicalPath(paths.root);
  const planned: HostMount[] = [];
  const targets = new Map<string, string>();
  for (const mount of input.mounts) {
    const real = checkFolder(mount.path, paths);
    if (overlaps(real, primary)) {
      const where = real === primary ? "is the workspace folder" : isInside(real, primary) ? "is inside the workspace folder" : "holds the workspace folder";
      const why = mode === "clone" ? "it would show the VM what the clone leaves out, such as .env" : "the VM already has it";
      throw new Error(`${mount.path} ${where} ${primary}: ${why}`);
    }
    if (planned.some((other) => other.path === real)) throw new Error(`${mount.path} is listed twice`);
    let target: string | null = null;
    if (mount.target !== undefined) {
      const checked = checkTarget(mount.target);
      if ("error" in checked) throw new Error(`${mount.path}: its path in the sandbox ${mount.target} ${checked.error}`);
      target = checked.target === real ? null : checked.target;
    } else {
      const checked = checkTarget(real);
      if ("error" in checked) throw new Error(`${mount.path} cannot be mounted at its own path, which ${checked.error}: give it another path in the sandbox`);
    }
    const at = target ?? real;
    if (overlaps(at, primary)) throw new Error(`${mount.path}: its path in the sandbox ${at} overlaps the workspace folder ${primary}`);
    if (overlaps(at, stateRoot)) {
      throw new Error(`${mount.path}: its path in the sandbox ${at} overlaps the plugin's state ${stateRoot}, where the Paseo runtime and the clones are mounted`);
    }
    // The git folder itself (or a folder in it) is mounted read-write at its own path anyway: as an
    // extra, only that way, which then covers it.
    if (gitDir !== null && isInside(real, gitDir) && !(real === gitDir && target === null && !(mount.readOnly ?? false))) {
      throw new Error(`${mount.path} is ${real === gitDir ? "" : "inside "}the repository's git folder ${gitDir}, which the worktree needs mounted writable at its own path: leave it out`);
    }
    // An extra at its own path holding the git folder covers it (below); any other overlap hides or splits it.
    const covers = gitDir !== null && target === null && isInside(gitDir, real);
    if (gitDir !== null && !covers && overlaps(at, gitDir)) {
      throw new Error(`${mount.path}: its path in the sandbox ${at} overlaps the repository's git folder ${gitDir}, which the worktree needs`);
    }
    const other = targets.get(at);
    if (other !== undefined) throw new Error(`${mount.path} and ${other} cannot both be mounted at ${at}`);
    targets.set(at, mount.path);
    planned.push({ path: real, target, readOnly: mount.readOnly ?? false });
  }
  const covered = gitDir !== null && planned.some((mount) => !mount.readOnly && mount.target === null && isInside(gitDir, mount.path));
  return { mounts: planned, gitDir: covered ? null : gitDir };
}

/** A recorded extra as `planMounts` takes it again (Recreate). */
export function mountInputOf(mount: HostMount): MountInput {
  return { path: mount.path, ...(mount.target ? { target: mount.target } : {}), readOnly: mount.readOnly };
}

/** `sbx create`'s workspace arguments: the workspace, the extras (`PATH[:TARGET][:ro]`), the git folder and the Paseo runtime. */
export function workspaceArgs(primary: string, planned: PlannedMounts, runtime: string): string[] {
  return [
    primary,
    ...planned.mounts.map((mount) => [mount.path, ...(mount.target ? [mount.target] : []), ...(mount.readOnly ? ["ro"] : [])].join(":")),
    ...(planned.gitDir ? [planned.gitDir] : []),
    `${runtime}:ro`,
  ];
}

/**
 * What `sbx inspect` must show (`mountProblems`): the Paseo runtime read-only, each extra, and in
 * direct mode the workspace and the git folder, writable at their own paths. In clone mode sbx's
 * read-only mount of the source is its own.
 */
export function requestedMounts(mode: WorkspaceMode, primary: string, planned: PlannedMounts, runtime: string): RequestedMount[] {
  return [
    ...(mode === "direct" ? [{ path: primary, target: null, readOnly: false }] : []),
    ...planned.mounts,
    ...(planned.gitDir ? [{ path: planned.gitDir, target: null, readOnly: false }] : []),
    { path: runtime, target: null, readOnly: true },
  ];
}

/** The folders a host's VM mounts from this host that are gone (or no longer folders), each with what it is. */
export function missingFolders(record: Pick<HostRecord, "mode" | "source" | "mounts" | "gitDir">): string[] {
  const folders: [string, string][] = [
    ...(record.mode === "direct" ? [[record.source, "its workspace folder"] as [string, string]] : []),
    ...record.mounts.map((mount): [string, string] => [mount.path, "an extra folder"]),
    ...(record.gitDir ? [[record.gitDir, "its repository's git folder"] as [string, string]] : []),
  ];
  return folders.filter(([path]) => !isFolder(path)).map(([path, what]) => `${path} (${what}) is gone`);
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
