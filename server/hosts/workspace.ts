import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { HostRecord } from "../../shared/hosts";
import type { WorkProject } from "../../shared/projects";
import { checkTarget, GUEST_PROFILES, GUEST_SOURCES, GUEST_WORKSPACES, isInside, overlaps, type GitDirMount, type HostMount, type MountInput, type WorkspaceMode } from "../../shared/workspace";
import type { RequestedMount } from "./mounts";
import type { HostPaths } from "./paths";
import type { SourceInfo } from "./staging";

/**
 * Runs git for a folder a VM may write (a direct-mode workspace), with its exit code and stderr:
 * only commands that run nothing the repository's config names (no `status`, whose clean filters
 * would run on this host what the VM configured), with fsmonitor off, and in the C locale: its
 * "not a git repository" is read from stderr, which gettext would translate.
 */
function probe(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("git", ["-c", "core.fsmonitor=false", ...args], { timeout: 60_000, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }, (error, stdout, stderr) => {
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
 * Refuses a repository the host's git is to read (`inspectSource` runs `git status`, whose clean
 * filters run what the repository's config says) that is, or is inside, the plugin's state, compared
 * canonical: its work folders are written by VMs. Paseo's home (its worktrees) and sbx's own state
 * are not, and one that holds the state (dotfiles at the home) is the user's own config: git does
 * not enter a repository nested in it.
 */
export function checkOutsideState(raw: string, paths: HostPaths): void {
  const real = canonicalPath(raw);
  const state = canonicalPath(paths.root);
  if (real === state || isInside(real, state)) {
    throw new Error(`${raw} ${real === state ? "is" : "is inside"} the plugin's state (${state}), whose work folders VMs write: no sandbox starts from it`);
  }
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
  const gitDir = await externalGitDir(root);
  if (gitDir !== null) await checkLinked(root, gitDir);
  return { root, branch: head.code === 0 && head.stdout ? head.stdout : null, uncommitted: 0, git: true, gitDir };
}

/**
 * The folder's `.git` file names the git folder to mount writable, and a VM that had the folder may
 * have pointed it at any repository. So the git folder must name this folder back, as git makes it
 * do, in files the folder does not hold: a worktree's `<common>/worktrees/<n>/gitdir` is its
 * `.git` file, a submodule's (or any other) git folder has `core.worktree` set to it.
 */
async function checkLinked(root: string, common: string): Promise<void> {
  const own = await probe(["-C", root, "rev-parse", "--absolute-git-dir"]);
  if (own.code !== 0 || !own.stdout) throw probeFailed(`find the git folder of ${root}`, own);
  const gitDir = canonicalPath(own.stdout);
  let back: string | null = null;
  if (gitDir !== common) {
    if (dirname(gitDir) === join(common, "worktrees")) {
      try {
        back = canonicalPath(resolve(gitDir, readFileSync(join(gitDir, "gitdir"), "utf8").trim()));
      } catch {
        back = null;
      }
    }
    if (back === join(root, ".git")) return;
  } else {
    const worktree = await probe(["config", "--file", join(common, "config"), "--get", "core.worktree"]);
    if (worktree.code === 0 && worktree.stdout && canonicalPath(resolve(common, worktree.stdout)) === root) return;
  }
  throw new Error(
    `${root}'s .git leads to ${gitDir}, which does not name ${root} back as its working tree: if you did not make this .git yourself, do not use this folder; only if it is a worktree of that repository you moved, run git worktree repair there`,
  );
}

export interface PlannedMounts {
  /** The extra folders, canonical and checked. */
  mounts: HostMount[];
  /** The workspace's external git folder to mount read-write at its own path: null when there is none, or an extra already does. */
  gitDir: string | null;
  /** The git folders of the extras that are worktrees, to mount at their own paths (none already mounted so). */
  extraGitDirs: GitDirMount[];
}

/**
 * The extras that are the top of a worktree (or submodule) whose git folder lies outside it, each
 * (canonical) with that git folder, which git in the VM needs at its own path. An extra git cannot
 * read, or whose git folder does not name it back (`checkLinked`), goes without: it is mounted as
 * before, git not working in it, and `planMounts` refuses what is wrong with the folder itself.
 */
export async function worktreeGitDirs(mounts: readonly MountInput[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const mount of mounts) {
    let real: string;
    try {
      real = realpathSync(mount.path);
    } catch {
      continue;
    }
    try {
      const info = await inspectFolder(real);
      if (info.git && info.root === real && info.gitDir) found.set(real, info.gitDir);
    } catch (error) {
      // Not mounting a git folder is what an extra got before: never a reason to refuse it.
      console.warn(`[paseo-sbx] ${real}: its worktree's git folder is not mounted: ${error instanceof Error ? error.message : error}`);
    }
  }
  return found;
}

/**
 * Checks the extra folders of a sandbox whose workspace folder is `primary` (canonical; in clone
 * mode the source the staging clone came from) and returns them as its record keeps them. Each is
 * a folder `checkFolder` accepts, apart from the workspace (neither it, inside it nor holding it:
 * in clone mode it would show the VM what the clone leaves out, such as `.env`) and from the other
 * extras (one inside another would be reached through it, whatever its read-only says). Its
 * path in the sandbox passes `checkTarget`, and is apart from the workspace's, the plugin's state
 * (where the Paseo runtime and the clones are mounted), the other extras' and the git folder.
 *
 * Work mode: `primary` is the work folder (inside the plugin's state, which no extra may overlap,
 * nor so the mirrors), no extra may overlap a repository of the project or its git folder
 * (`reserved`: the VM gets only the mirrors' clean copies of them), and no path in the sandbox may
 * overlap `/workspaces` or `/run/paseo-sbx/sources`.
 */
export function planMounts(input: {
  mode: WorkspaceMode;
  primary: string;
  gitDir: string | null;
  mounts: readonly MountInput[];
  paths: HostPaths;
  /** `worktreeGitDirs` of the mounts. */
  worktrees?: ReadonlyMap<string, string>;
  /** Work mode: host folders no extra (nor an extra's git folder) may overlap, with what each is (`projectFolders`). */
  reserved?: readonly ReservedFolder[];
}): PlannedMounts {
  const { mode, primary, gitDir, paths } = input;
  const reserved = input.reserved ?? [];
  const stateRoot = canonicalPath(paths.root);
  const planned: HostMount[] = [];
  const targets: { at: string; path: string }[] = [];
  for (const mount of input.mounts) {
    const real = checkFolder(mount.path, paths);
    const clash = reserved.find((folder) => overlaps(real, folder.path));
    if (clash) {
      const where = real === clash.path ? "is" : isInside(real, clash.path) ? "is inside" : "holds";
      throw new Error(`${mount.path} ${where} ${clash.what} ${clash.path}: the VM gets only the plugin's clean copy of it`);
    }
    if (overlaps(real, primary)) {
      const where = real === primary ? "is the workspace folder" : isInside(real, primary) ? "is inside the workspace folder" : "holds the workspace folder";
      const why = mode === "clone" ? "it would show the VM what the clone leaves out, such as .env" : "the VM already has it";
      throw new Error(`${mount.path} ${where} ${primary}: ${why}`);
    }
    // One extra inside another would be reached through it, read-only or not, and its path could be
    // swapped there for a symlink.
    const nested = planned.find((other) => overlaps(other.path, real));
    if (nested) throw new Error(nested.path === real ? `${mount.path} is listed twice` : `${mount.path} overlaps ${nested.path}, another extra folder: the VM would reach one through the other`);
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
    if (mode === "work") {
      const guest = [GUEST_WORKSPACES, GUEST_SOURCES].find((path) => overlaps(at, path));
      if (guest) throw new Error(`${mount.path}: its path in the sandbox ${at} overlaps ${guest}, where the work folder's repositories are`);
    }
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
    // One inside the other in the sandbox would hide part of the outer one.
    const other = targets.find((planned) => overlaps(planned.at, at));
    if (other) throw new Error(other.at === at ? `${mount.path} and ${other.path} cannot both be mounted at ${at}` : `${mount.path}: its path in the sandbox ${at} overlaps ${other.at}, where ${other.path} is mounted`);
    targets.push({ at, path: mount.path });
    planned.push({ path: real, target, readOnly: mount.readOnly ?? false });
  }
  const covered = gitDir !== null && planned.some((mount) => !mount.readOnly && mount.target === null && isInside(gitDir, mount.path));
  return { mounts: planned, gitDir: covered ? null : gitDir, extraGitDirs: plannedGitDirs(input, planned, targets, stateRoot) };
}

/** A host folder no extra may overlap (`planMounts`), and what it is, for the error. */
export interface ReservedFolder {
  path: string;
  what: string;
}

/** Work mode: the project's repositories and their git folders (`planMounts`'s `reserved`). */
export function projectFolders(project: Pick<WorkProject, "repos">): ReservedFolder[] {
  return project.repos.flatMap((repo) => [
    { path: repo.source, what: `the project's repository ${repo.name}` },
    ...(repo.gitDir === repo.source || isInside(repo.gitDir, repo.source) ? [] : [{ path: repo.gitDir, what: `the git folder of the project's repository ${repo.name}` }]),
  ]);
}

/**
 * The extras' worktree git folders (`planMounts`): one mount each, read-only when every extra that
 * needs it is, left out when the VM already has it at its own path, writable if needed (the
 * workspace in direct mode, its git folder, an extra holding it). In clone mode one inside the
 * workspace folder is left out too: the VM never reaches that repository, so git does not work in
 * that worktree. Any other overlap with what the VM mounts is refused, as for an extra.
 */
function plannedGitDirs(
  input: { mode: WorkspaceMode; primary: string; gitDir: string | null; paths: HostPaths; worktrees?: ReadonlyMap<string, string>; reserved?: readonly ReservedFolder[] },
  planned: readonly HostMount[],
  targets: readonly { at: string; path: string }[],
  stateRoot: string,
): GitDirMount[] {
  const { mode, primary, gitDir, paths, worktrees } = input;
  const dirs: GitDirMount[] = [];
  for (const mount of planned) {
    const dir = worktrees?.get(mount.path);
    if (!dir || dirs.some((other) => other.path === dir)) continue;
    const readOnly = planned.every((other) => worktrees!.get(other.path) !== dir || other.readOnly);
    if (dir === gitDir || (mode === "direct" && isInside(dir, primary))) continue;
    const holder = planned.find((other) => other.target === null && isInside(dir, other.path));
    if (holder && (!holder.readOnly || readOnly)) continue;
    // Inside an extra mounted read-only while a writable worktree needs it: left out, as before this
    // was mounted (git in that worktree cannot write), rather than refusing extras that were accepted.
    if (holder) {
      console.warn(`[paseo-sbx] ${mount.path}: its repository's git folder ${dir} stays read-only, inside the read-only extra ${holder.path}`);
      continue;
    }
    if (mode === "clone" && isInside(dir, primary)) continue;
    const why = (problem: string) => new Error(`${mount.path} is a worktree whose repository's git folder ${dir}, mounted with it, ${problem}`);
    try {
      checkFolder(dir, paths);
    } catch (error) {
      throw why(`cannot be mounted: ${error instanceof Error ? error.message : error}`);
    }
    const checked = checkTarget(dir);
    if ("error" in checked) throw why(`cannot be mounted at its own path, which ${checked.error}`);
    if (overlaps(dir, primary)) throw why(`holds the workspace folder ${primary}`);
    if (overlaps(dir, stateRoot)) throw why(`overlaps the plugin's state ${stateRoot}`);
    const clash = (input.reserved ?? []).find((folder) => overlaps(dir, folder.path));
    if (clash) throw why(`overlaps ${clash.what} ${clash.path}, which the VM gets only as the plugin's clean copy`);
    if (gitDir !== null && overlaps(dir, gitDir)) throw why(`overlaps the workspace's git folder ${gitDir}`);
    const other = targets.find((target) => overlaps(target.at, dir));
    if (other) throw why(`overlaps ${other.at}, where ${other.path} is mounted${planned.find((m) => (m.target ?? m.path) === other.at)?.readOnly ? " read-only" : ""}`);
    const nested = dirs.find((earlier) => overlaps(earlier.path, dir));
    if (nested) throw why(`overlaps ${nested.path}, another worktree's git folder`);
    dirs.push({ path: dir, readOnly });
  }
  return dirs;
}

/** A recorded extra as `planMounts` takes it again (Recreate). */
export function mountInputOf(mount: HostMount): MountInput {
  return { path: mount.path, ...(mount.target ? { target: mount.target } : {}), readOnly: mount.readOnly };
}

/** Work mode: each repository's mirror on this host, mounted read-only at `/run/paseo-sbx/sources/<name>.git`. */
export interface MirrorMount {
  name: string;
  path: string;
}

/**
 * `sbx create`'s workspace arguments: the workspace, the extras (`PATH[:TARGET][:ro]`), the git
 * folder, the Paseo runtime and the sandbox's profiles folder, read-only at `GUEST_PROFILES` (the VM
 * is made with `--skills off`; B's launch links each agent's skills there, `profileLinks`). Work
 * mode: the work folder (sbx's primary, at its own path) again at `/workspaces`, and the mirrors.
 */
export function workspaceArgs(primary: string, planned: PlannedMounts, runtime: string, profiles: string, mirrors?: readonly MirrorMount[]): string[] {
  return [
    primary,
    ...(mirrors ? [`${primary}:${GUEST_WORKSPACES}`, ...mirrors.map((mirror) => `${mirror.path}:${GUEST_SOURCES}/${mirror.name}.git:ro`)] : []),
    ...planned.mounts.map((mount) => [mount.path, ...(mount.target ? [mount.target] : []), ...(mount.readOnly ? ["ro"] : [])].join(":")),
    ...(planned.gitDir ? [planned.gitDir] : []),
    ...planned.extraGitDirs.map((dir) => (dir.readOnly ? `${dir.path}:ro` : dir.path)),
    `${runtime}:ro`,
    `${profiles}:${GUEST_PROFILES}:ro`,
  ];
}

/**
 * What `sbx inspect` must show (`mountProblems`): the Paseo runtime read-only, the profiles folder
 * read-only at `GUEST_PROFILES`, each extra, and in direct mode the workspace and the git folder,
 * writable at their own paths. In clone mode sbx's read-only mount of the source is its own. In work
 * mode the work folder, writable at its own path and at `/workspaces`, and each mirror, read-only.
 */
export function requestedMounts(mode: WorkspaceMode, primary: string, planned: PlannedMounts, runtime: string, profiles: string, mirrors: readonly MirrorMount[] = []): RequestedMount[] {
  return [
    ...(mode === "direct" ? [{ path: primary, target: null, readOnly: false }] : []),
    ...(mode === "work"
      ? [
          { path: primary, target: null, readOnly: false },
          { path: primary, target: GUEST_WORKSPACES, readOnly: false },
          ...mirrors.map((mirror) => ({ path: mirror.path, target: `${GUEST_SOURCES}/${mirror.name}.git`, readOnly: true })),
        ]
      : []),
    ...planned.mounts,
    ...(planned.gitDir ? [{ path: planned.gitDir, target: null, readOnly: false }] : []),
    ...planned.extraGitDirs.map((dir) => ({ path: dir.path, target: null, readOnly: dir.readOnly })),
    { path: runtime, target: null, readOnly: true },
    { path: profiles, target: GUEST_PROFILES, readOnly: true },
  ];
}

export interface MissingFolder {
  path: string;
  /** The line that says what it is and what is wrong with it. */
  problem: string;
  /** An extra folder: Recreate can leave it out (not so the workspace folder or the git folder). */
  extra: boolean;
}

/**
 * The folders a host's VM mounts from this host that are gone, no longer folders, unreadable or
 * leading elsewhere (each was recorded canonical: a path that resolves elsewhere now was swapped
 * for a symlink, which the VM can do through a writable extra holding it).
 */
export function missingFolders(
  record: Pick<HostRecord, "mode" | "source" | "mounts" | "gitDir"> & { extraGitDirs?: readonly GitDirMount[] } & Partial<Pick<HostRecord, "workFolder" | "project">>,
): MissingFolder[] {
  const folders: { path: string; what: string; extra: boolean }[] = [
    ...(record.mode === "direct" ? [{ path: record.source, what: "its workspace folder", extra: false }] : []),
    ...(record.mode === "work" && record.workFolder ? [{ path: record.workFolder, what: "its work folder", extra: false }] : []),
    ...(record.mode === "work" ? (record.project?.repos ?? []).map((repo) => ({ path: repo.mirror, what: `its copy of ${repo.name}`, extra: false })) : []),
    ...record.mounts.map((mount) => ({ path: mount.path, what: "an extra folder", extra: true })),
    ...(record.gitDir ? [{ path: record.gitDir, what: "its repository's git folder", extra: false }] : []),
    // Recreate, with the same extras, goes without it once it is gone (git then not working in that worktree).
    ...(record.extraGitDirs ?? []).map((dir) => ({ path: dir.path, what: "the git folder of an extra worktree, which Recreate leaves out once gone", extra: true })),
  ];
  return folders.flatMap(({ path, what, extra }) => {
    const wrong = folderProblem(path);
    return wrong ? [{ path, problem: `${path} (${what}) ${wrong}`, extra }] : [];
  });
}

/**
 * What the missing folders' error says: each, then the way out. Recreate can leave out extras only,
 * so with the workspace folder or the git folder among them the host is to be removed.
 * `put back` is the first way (as "put it back and Start it").
 */
export function missingMessage(missing: readonly MissingFolder[], putBack = "put it back"): string {
  const way = missing.every((folder) => folder.extra) ? "Recreate the host without it" : "remove the host";
  return `${missing.map((folder) => folder.problem).join("; ")}: ${putBack}, or ${way}`;
}

/** What is wrong with a recorded folder (see `missingFolders`), or null. */
export function folderProblem(path: string): string | null {
  try {
    if (!statSync(path).isDirectory()) return "is not a folder";
    const real = realpathSync(path);
    return real === path ? null : `now leads to ${real}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "is gone" : `cannot be read (${code ?? error})`;
  }
}
