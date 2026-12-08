import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { GUEST_SOURCES, GUEST_WORKSPACES } from "../../shared/workspace";
import { MIRROR_SANDBOX_REFS, workFetchCommand, type WorkRepo } from "../../shared/projects";
import { ensureSbxStateLink, type HostPaths } from "./paths";
import { hostSbxEnv, sbxOk, type SbxRunner } from "./sbx";
import { git, gitRun, networkRemotes, remotesInOrder, type RemoteUrl } from "./staging";
import { canonicalPath } from "./workspace";

/**
 * A work-folder sandbox's pieces on this host (`shared/workspace.ts`, mode `work`): its work folder,
 * which the VM writes (mounted at its own path, as sbx's primary, and again at `/workspaces`), the
 * script that clones each repository there from its mirror, and the fetch of the VM's branches into
 * the mirrors. The plugin never runs, reads as config or follows anything in the work folder: it
 * only makes it and removes it (`removeTree`).
 */

/** The remote a VM's clone has for its mirror (read-only): no copied remote may take its name. */
export const SOURCE_REMOTE = "paseo-source";

/** A remote name the clone script takes: what `git remote add` accepts, nothing an option or a line break could be read from. */
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export function workFolderOf(paths: HostPaths, vm: string): string {
  return join(paths.workDir, vm);
}

/** Where a repository is in the VM. */
export function guestRepo(name: string): string {
  return `${GUEST_WORKSPACES}/${name}`;
}

/** Where a repository's mirror is in the VM. */
export function guestMirror(name: string): string {
  return `${GUEST_SOURCES}/${name}.git`;
}

/** Makes a sandbox's (empty) work folder and returns its canonical path; one already there is refused. */
export function makeWorkFolder(paths: HostPaths, vm: string): string {
  mkdirSync(paths.workDir, { recursive: true, mode: 0o700 });
  const dir = workFolderOf(paths, vm);
  mkdirSync(dir);
  return canonicalPath(dir);
}

/**
 * Removes a folder a VM wrote, without following any link in it: the folders are first made
 * readable, writable and searchable by their owner (a VM can leave one at mode 000, which stops a
 * plain recursive removal partway), walking real folders only, then everything goes. A link is
 * removed, never its target. Gone already is fine. Asynchronous: a work folder with `node_modules`
 * holds many files, and the plugin's server keeps answering meanwhile.
 */
export async function removeTree(dir: string): Promise<void> {
  try {
    await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const pending = [dir];
  while (pending.length > 0) {
    const folder = pending.pop()!;
    const stat = await lstat(folder);
    if (!stat.isDirectory()) continue;
    if ((stat.mode & 0o700) !== 0o700) await chmod(folder, (stat.mode & 0o7777) | 0o700);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      // A Dirent is the entry itself: a link to a folder is a link here, and is not walked.
      if (entry.isDirectory()) pending.push(join(folder, entry.name));
    }
  }
  await rm(dir, { recursive: true, force: true });
}

/** Removes a sandbox's work folder (`removeTree`). */
export function removeWorkFolder(paths: HostPaths, vm: string): Promise<void> {
  return removeTree(workFolderOf(paths, vm));
}

/**
 * Clones one repository in the VM unless `/workspaces/<name>` is there in any form (a no-op on
 * every Start and Recreate after the first). Its values come on stdin, one per line: the name, the
 * base branch, the new branch (empty: none), the upstream remote (empty: none), then the remotes to
 * add, `url|push <remote> <url>`. The clone is made in a temporary folder (one left over is removed
 * first) with the mirror as `paseo-source`, gets the remotes, the base branch's upstream (the network
 * `origin`, or none, so a plain push never targets the read-only mirror) and the new branch, and only
 * then takes its name, in one rename: a half-made clone is never taken for a finished one.
 */
export const CLONE_SCRIPT = [
  "set -eu",
  "IFS= read -r name",
  "IFS= read -r base",
  "IFS= read -r new",
  "IFS= read -r upstream",
  `dest="${GUEST_WORKSPACES}/$name"`,
  'if [ -e "$dest" ] || [ -L "$dest" ]; then exit 0; fi',
  `tmp="${GUEST_WORKSPACES}/.paseo-tmp-$name"`,
  'rm -rf -- "$tmp"',
  `git clone --quiet --origin ${SOURCE_REMOTE} --branch "$base" -- "${GUEST_SOURCES}/$name.git" "$tmp"`,
  "while read -r kind remote url; do",
  '  case "$kind" in',
  '    url) if git -C "$tmp" config --get "remote.$remote.url" >/dev/null; then git -C "$tmp" remote set-url --add "$remote" "$url"; else git -C "$tmp" remote add "$remote" "$url"; fi ;;',
  '    push) git -C "$tmp" remote set-url --add --push "$remote" "$url" ;;',
  '    *) echo "paseo-sbx: unexpected remote line" >&2; exit 1 ;;',
  "  esac",
  "done",
  'if [ -n "$upstream" ]; then',
  '  git -C "$tmp" config "branch.$base.remote" "$upstream"',
  '  git -C "$tmp" config "branch.$base.merge" "refs/heads/$base"',
  "else",
  '  git -C "$tmp" branch --unset-upstream "$base"',
  "fi",
  'if [ -n "$new" ]; then git -C "$tmp" checkout --quiet -b "$new"; fi',
  'mv -- "$tmp" "$dest"',
].join("\n");

/** Names, one per line on stdin, whose `/workspaces/<name>/.git` is missing, printed back. */
export const CHECK_SCRIPT = `while IFS= read -r name; do [ -d "${GUEST_WORKSPACES}/$name/.git" ] || printf '%s\\n' "$name"; done`;

/**
 * The remotes a VM's clone may get: none named `paseo-source` (the mirror's), and none whose name or
 * URL the script could not take as one value (a space, a line break, a leading `-`). The others are
 * left out, logged.
 */
export function cloneRemotes(name: string, remotes: readonly RemoteUrl[]): RemoteUrl[] {
  return remotes.filter((remote) => {
    const fine = remote.name !== SOURCE_REMOTE && REMOTE_NAME.test(remote.name) && !/\s/.test(remote.url) && !remote.url.startsWith("-") && remote.url !== "";
    if (!fine) console.warn(`[paseo-sbx] ${name}: remote ${JSON.stringify(remote.name)} is not given to the VM's clone`);
    return fine;
  });
}

/** `CLONE_SCRIPT`'s stdin for one repository, its remotes read from its mirror (which the plugin wrote). */
export async function cloneInput(repo: Pick<WorkRepo, "name" | "base" | "newBranch" | "mirror">): Promise<string> {
  const remotes = remotesInOrder(cloneRemotes(repo.name, await networkRemotes(repo.mirror, true)));
  const upstream = remotes.some((remote) => remote.name === "origin" && !remote.push) ? "origin" : "";
  const lines = [repo.name, repo.base, repo.newBranch ?? "", upstream, ...remotes.map((remote) => `${remote.push ? "push" : "url"} ${remote.name} ${remote.url}`)];
  for (const line of lines) if (/[\n\r]/.test(line)) throw new Error(`${repo.name}: a value for the VM's clone has a line break`);
  return `${lines.join("\n")}\n`;
}

/**
 * Checks the VM's clones (`CHECK_SCRIPT`) and clones each repository missing there (`CLONE_SCRIPT`),
 * stopping at the first failure, then checks again that every `/workspaces/<name>` is a clone: a folder there that is not (left by the VM)
 * fails, named, rather than open B on it.
 */
export async function cloneWorkRepos(run: SbxRunner, vm: string, repos: readonly WorkRepo[], signal?: AbortSignal): Promise<void> {
  const check = async () =>
    (
      await sbxOk(run, ["exec", "-i", vm, "sh", "-c", CHECK_SCRIPT], "check the VM's clones", {
        input: `${repos.map((repo) => repo.name).join("\n")}\n`,
        timeoutMs: 120_000,
        signal,
      })
    )
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  // One exec when every clone is there (every Start after the first); one per missing one else.
  const absent = new Set(await check());
  if (absent.size === 0) return;
  for (const repo of repos) {
    if (!absent.has(repo.name)) continue;
    await sbxOk(run, ["exec", "-i", vm, "sh", "-c", CLONE_SCRIPT], `clone ${repo.name} in the VM`, { input: await cloneInput(repo), timeoutMs: 600_000, signal });
  }
  const missing = await check();
  if (missing.length > 0) {
    throw new Error(
      `${missing.map((name) => guestRepo(name)).join(", ")} ${missing.length > 1 ? "are not git clones" : "is not a git clone"} in the VM: move ${missing.length > 1 ? "them" : "it"} aside in the VM (it is kept in the work folder), then Start again`,
    );
  }
}

/** One argument of an `ext::` command, escaped by git's rules: `%%` for `%`, `% ` for a space. */
export function extEscape(value: string): string {
  return value.replace(/%/g, "%%").replace(/ /g, "% ");
}

/** The `ext::` URL that reads a VM's repository: the plugin's wrapper runs `sbx exec -i <vm> git-upload-pack /workspaces/<name>`. */
export function extUrl(wrapper: string, vm: string, name: string): string {
  return `ext::${[wrapper, "exec", "-i", vm, "git-upload-pack", guestRepo(name)].map(extEscape).join(" ")}`;
}

function shellSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The fixed wrapper git's `ext::` runs (`<root>/bin/sbx-ext`, outside every folder a VM mounts): sbx
 * against the sandbox-host instance, its arguments passed on as they are, never through a shell
 * that would read them. Written again each time, from the paths alone.
 */
export function writeExtWrapper(paths: HostPaths): string {
  const env = hostSbxEnv(paths, {});
  const dir = join(paths.root, "bin");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "sbx-ext");
  const vars = (["XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "DBUS_SESSION_BUS_ADDRESS"] as const).map((name) => `${name}=${shellSingle(env[name]!)}`);
  const text = ["#!/bin/sh", "# paseo-sbx: sbx on the sandbox-host instance, for git's ext:: transport (Fetch commits).", `export ${vars.join(" ")}`, 'exec sbx "$@"', ""].join("\n");
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o700 });
  chmodSync(tmp, 0o700);
  renameSync(tmp, file);
  return file;
}

/**
 * The host git for a fetch from a VM, configured like `vmGit`: no global or system config, no hooks,
 * every object checked (`transfer.fsckObjects`), and the `ext::` transport allowed for this command
 * only. The environment is the instance's (`hostSbxEnv`), without the caller's git variables.
 */
export function fetchCommand(paths: HostPaths, mirror: string, url: string): { args: string[]; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(hostSbxEnv(paths))) if (!name.startsWith("GIT_")) env[name] = value;
  return {
    args: [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "transfer.fsckObjects=true",
      "-c",
      "protocol.ext.allow=always",
      "-C",
      mirror,
      "fetch",
      "--quiet",
      "--prune",
      "--no-tags",
      "--no-write-fetch-head",
      url,
      `+refs/heads/*:${MIRROR_SANDBOX_REFS}/*`,
    ],
    env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  };
}

export interface FetchedRepo {
  name: string;
  mirror: string;
  /** The VM's branches now in the mirror (`refs/remotes/sandbox/<branch>`). */
  branches: string[];
  /** What brings them into the user's repository (`workFetchCommand`). */
  command: string;
}

/**
 * Brings every repository's branches from a running VM into its mirror, over `ext::` (`extUrl`): the
 * host's git runs only in the mirror, and only `git-upload-pack` in the VM reads the work folder.
 * A repository that fails does not stop the others: they are fetched, and then the failure is
 * thrown, naming each repository that failed and the ones fetched all the same. The whole fetch has
 * one time budget (a VM that stops answering holds the host's queue no longer than that): the
 * repositories not tried within it, or once cancelled, are named too.
 */
export async function fetchWorkCommits(
  paths: HostPaths,
  vm: string,
  repos: readonly WorkRepo[],
  signal?: AbortSignal,
  budgetMs = 600_000,
): Promise<FetchedRepo[]> {
  ensureSbxStateLink(paths);
  const wrapper = writeExtWrapper(paths);
  const deadline = Date.now() + budgetMs;
  const fetched: FetchedRepo[] = [];
  const failed: string[] = [];
  for (const [index, repo] of repos.entries()) {
    const left = deadline - Date.now();
    if (signal?.aborted || left <= 0) {
      const untried = repos.slice(index).map((item) => item.name).join(", ");
      failed.push(`${signal?.aborted ? "cancelled" : `out of time (${Math.round(budgetMs / 1000)} s)`}: ${untried} not fetched`);
      break;
    }
    const { args, env } = fetchCommand(paths, repo.mirror, extUrl(wrapper, vm, repo.name));
    const ran = await gitRun(args, left, signal, env);
    if (!ran.ok) {
      failed.push(`cannot fetch ${repo.name}'s branches from the VM (${guestRepo(repo.name)}): ${ran.said}`);
      continue;
    }
    const listed = await git(["-C", repo.mirror, "for-each-ref", "--format=%(refname)", `${MIRROR_SANDBOX_REFS}/`], 60_000, signal, env);
    if (listed === null) {
      failed.push(`cannot list the branches fetched into ${repo.mirror}`);
      continue;
    }
    const branches = listed
      .split("\n")
      .filter(Boolean)
      .map((ref) => ref.slice(`${MIRROR_SANDBOX_REFS}/`.length));
    fetched.push({ name: repo.name, mirror: repo.mirror, branches, command: workFetchCommand(repo.mirror, vm) });
  }
  if (failed.length > 0) {
    const done = fetched.length > 0 ? `; fetched all the same: ${fetched.map((repo) => `${repo.name} (${repo.command})`).join(", ")}` : "";
    throw new Error(`${failed.join("; ")}${done}`);
  }
  return fetched;
}
