import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { killOnAbort } from "./sbx";

/**
 * Runs git; null on any failure. fsmonitor is off, so the repository's config cannot start a
 * hook through it; `status` still runs the clean filters the repository's config defines, as the
 * user's own git does there.
 */
export async function git(args: string[], timeoutMs = 120_000, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<string | null> {
  const ran = await gitRun(args, timeoutMs, signal, env);
  return ran.ok ? ran.stdout : null;
}

/**
 * `git`, with what it said on a failure: the first line of its stderr, where the cause comes before
 * git's own advice (a transport's own message, then "fatal: Could not read from remote repository."),
 * or the failure itself.
 */
export function gitRun(
  args: string[],
  timeoutMs = 120_000,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: true; stdout: string } | { ok: false; said: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      ["-c", "core.fsmonitor=false", ...args],
      { timeout: timeoutMs, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) },
      (error, stdout, stderr) => {
        release();
        if (!error) return resolve({ ok: true, stdout: stdout.trim() });
        const first = `${stderr ?? ""}`.split("\n").map((line) => line.trim()).find(Boolean);
        resolve({ ok: false, said: (first ?? error.message).slice(0, 300) });
      },
    );
    // Calls back once git has exited, so a cancelled clone has let go of its folder.
    const release = killOnAbort(child, signal);
  });
}

export interface SourceInfo {
  /** Top of the repository or worktree. */
  root: string;
  /** Branch checked out there, or null when detached. */
  branch: string | null;
  /** Tracked files with uncommitted changes: they stay out of the sandbox. */
  uncommitted: number;
}

export async function inspectSource(source: string): Promise<SourceInfo> {
  if (!isAbsolute(source) || !existsSync(source)) throw new Error(`${source} is not an existing absolute path`);
  const real = realpathSync(source);
  if ((await git(["-C", real, "rev-parse", "--is-inside-work-tree"])) !== "true") {
    throw new Error(`${source} is not a git repository: sandboxes start from a clone of one`);
  }
  const root = await git(["-C", real, "rev-parse", "--show-toplevel"]);
  if (!root) throw new Error(`cannot find the top of ${source}`);
  const branch = (await git(["-C", root, "symbolic-ref", "--short", "-q", "HEAD"])) || null;
  const status = (await git(["-C", root, "status", "--porcelain=v1", "--untracked-files=no"])) ?? "";
  return { root, branch, uncommitted: status === "" ? 0 : status.split("\n").length };
}

/** Local branches of a repository, most recently committed first. */
export async function listBranches(root: string): Promise<string[]> {
  const out = await git(["-C", root, "for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads/"]);
  return out ? out.split("\n").filter(Boolean) : [];
}

/** Throws unless `name` is a valid new branch name. */
export async function checkBranchName(name: string): Promise<void> {
  // `--branch` expands `@{-N}` from some reflog: only a name that comes back unchanged is one.
  if (name.startsWith("-") || (await git(["check-ref-format", "--branch", name])) !== name) {
    throw new Error(`${name} is not a valid branch name`);
  }
}

/** Cuts `name` from the staging clone's current branch and checks it out. */
export async function startBranch(dest: string, name: string): Promise<void> {
  if ((await git(["-C", dest, "checkout", "-q", "-b", name])) === null) {
    throw new Error(`cannot create branch ${name} in the sandbox's clone`);
  }
}

/** A remote URL git reaches over the network, as opposed to a local path. */
export function isNetworkUrl(url: string): boolean {
  if (url.startsWith("file://")) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return true;
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  return colon > 0 && (slash === -1 || colon < slash);
}

/**
 * A network remote's URL as the VM may see it: without a password, and without the user part of
 * an http(s) URL, where it is usually a token (`https://<token>@github.com/...`). scp-like URLs
 * (`git@host:path`) carry only a user name.
 */
export function remoteUrlForVm(url: string): string {
  if (!url.includes("://")) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`cannot read remote URL ${url.replace(/\/\/[^/@]*@/, "//***@")}`);
  }
  parsed.password = "";
  if (parsed.protocol === "http:" || parsed.protocol === "https:") parsed.username = "";
  return parsed.toString();
}

/**
 * Clones the source into `dest` on `branch`. The clone has the tracked files and the history: only
 * `branch` and the tags have refs, but the objects of the source's other branches stay in the clone's pack (a
 * determined agent can read them). Untracked files such as `.env` and uncommitted changes never reach the VM, which
 * sees only this staging clone. The source's network remotes are copied (their URLs and push URLs),
 * without credentials in their URLs, so sbx gives them to the clone in the VM; local-path remotes
 * are not.
 */
export async function cloneStaging(source: SourceInfo, branch: string, dest: string, signal?: AbortSignal): Promise<void> {
  if (existsSync(dest)) throw new Error(`${dest} already exists`);
  const cloned = await git(
    // `--origin` so a clone.defaultRemoteName of the user's cannot hide the source path from the removal below.
    ["clone", "--quiet", "--no-local", "--no-hardlinks", "--template=", "--origin", "origin", "--branch", branch, "--", source.root, dest],
    600_000,
    signal,
  );
  if (cloned === null) throw new Error(`cannot clone ${source.root} on branch ${branch}`);
  const network = await networkRemotes(source.root);
  if ((await git(["-C", dest, "remote", "remove", "origin"])) === null) throw new Error(`cannot drop the source path from the staging clone`);
  await copyRemotes(dest, network, "the staging clone");
}

/** A remote's URL or push URL, as `networkRemotes` reads it. */
export interface RemoteUrl {
  name: string;
  push: boolean;
  url: string;
}

/**
 * A repository's network remotes (URLs and push URLs, in its config's order), without credentials
 * (`remoteUrlForVm`); local-path remotes are left out. `local`: its own config file only (a mirror's,
 * which the plugin wrote), not the user's global one.
 */
export async function networkRemotes(repository: string, local = false): Promise<RemoteUrl[]> {
  const remotes = (await git(["-C", repository, "config", ...(local ? ["--local"] : []), "--get-regexp", "^remote\\..*\\.(url|pushurl)$"])) ?? "";
  return remotes
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(" ");
      const key = line.slice(0, space);
      const push = key.endsWith(".pushurl");
      return { name: key.slice("remote.".length, key.length - (push ? ".pushurl" : ".url").length), push, url: line.slice(space + 1).trim() };
    })
    .filter((remote) => isNetworkUrl(remote.url))
    .map((remote) => ({ ...remote, url: remoteUrlForVm(remote.url) }));
}

/**
 * The remotes in the order to add them: a remote may have several URLs and push URLs, so URLs first
 * (the first adds the remote, the others join it), then push URLs. A push URL whose remote has no
 * network URL is dropped with it.
 */
export function remotesInOrder(network: readonly RemoteUrl[]): RemoteUrl[] {
  const named = new Set(network.filter((remote) => !remote.push).map((remote) => remote.name));
  return [...network.filter((remote) => !remote.push), ...network.filter((remote) => remote.push && named.has(remote.name))];
}

/** Adds the remotes (`remotesInOrder`) to the repository at `dest`, `what` naming it in errors. */
export async function copyRemotes(dest: string, network: readonly RemoteUrl[], what: string): Promise<void> {
  const added = new Set<string>();
  for (const remote of remotesInOrder(network)) {
    const args = remote.push
      ? ["remote", "set-url", "--add", "--push", remote.name, remote.url]
      : added.has(remote.name)
        ? ["remote", "set-url", "--add", remote.name, remote.url]
        : ["remote", "add", remote.name, remote.url];
    if ((await git(["-C", dest, ...args])) === null) {
      throw new Error(`cannot copy remote ${remote.name} to ${what}`);
    }
    added.add(remote.name);
  }
}

const NO_REF = "0".repeat(40);

/**
 * git for content that came from a VM: no global or system config (the user's aliases, hooks and
 * filters stay out), no hooks, no fsmonitor. The repository's own config is the staging clone's,
 * which the plugin and sbx write and the VM cannot change (it sees the clone read-only).
 */
function vmGit(env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const isolated = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return (args: string[], timeoutMs?: number, input?: string) =>
    input === undefined ? git(["-c", "core.hooksPath=/dev/null", ...args], timeoutMs, signal, isolated) : gitInput(["-c", "core.hooksPath=/dev/null", ...args], input, isolated, signal);
}

/** git with `input` on stdin; null on any failure. */
function gitInput(args: string[], input: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile("git", ["-c", "core.fsmonitor=false", ...args], { timeout: 120_000, encoding: "utf8", env }, (error, stdout) => {
      release();
      resolve(error ? null : stdout.trim());
    });
    const release = killOnAbort(child, signal);
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

/**
 * Brings the commits of a sandbox's VM into its staging clone before the VM goes: fetches every
 * branch of the VM from the remote sbx added (`sandbox-<name>`; `env` points sbx at its instance),
 * then moves each local branch forward to the VM's, or creates it. Refs only: nothing is checked
 * out, so no file from the VM is written on this host. The branches move in one transaction: a
 * branch the VM moved apart from the clone's, or any failure, leaves them all where they were.
 * Returns the branches moved or created.
 */
export async function saveSandboxCommits(staging: string, sandbox: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string[]> {
  const run = vmGit(env, signal);
  const remote = `sandbox-${sandbox}`;
  const fetched = await run(["-C", staging, "fetch", "--quiet", "--prune", "--no-tags", "--no-write-fetch-head", remote, `+refs/heads/*:refs/remotes/${remote}/*`], 600_000);
  if (fetched === null) throw new Error(`cannot fetch the VM's commits (git fetch ${remote} in ${staging})`);
  const listed = await run(["-C", staging, "for-each-ref", "--format=%(objectname) %(refname)", `refs/remotes/${remote}/`]);
  if (listed === null) throw new Error(`cannot list the VM's branches fetched from ${remote} in ${staging}`);
  const moves: { branch: string; from: string; to: string }[] = [];
  const apart: string[] = [];
  for (const line of listed.split("\n").filter(Boolean)) {
    const [to, ref] = line.split(" ");
    const branch = ref.slice(`refs/remotes/${remote}/`.length);
    if (branch === "HEAD") continue;
    // Nothing printed: no such branch here (`--verify -q` fails quietly). The transaction below
    // checks each branch's old value, so a misread one stops it rather than moving anything.
    const from = (await run(["-C", staging, "rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`])) || NO_REF;
    if (from === to) continue;
    if (from === NO_REF || (await run(["-C", staging, "merge-base", "--is-ancestor", from, to])) !== null) {
      moves.push({ branch, from, to });
    } else if ((await run(["-C", staging, "merge-base", "--is-ancestor", to, from])) === null) {
      apart.push(branch);
    }
  }
  if (apart.length > 0) {
    throw new Error(`the VM's ${apart.join(", ")} moved apart from the staging clone's: bring them together in the VM, then try again`);
  }
  if (moves.length === 0) return [];
  const transaction = ["start", ...moves.map(({ branch, from, to }) => `update refs/heads/${branch} ${to} ${from}`), "prepare", "commit", ""].join("\n");
  if ((await run(["-C", staging, "update-ref", "--stdin"], 120_000, transaction)) === null) {
    throw new Error(`cannot move ${moves.map((move) => move.branch).join(", ")} in the staging clone to the VM's commits`);
  }
  return moves.map((move) => move.branch);
}
