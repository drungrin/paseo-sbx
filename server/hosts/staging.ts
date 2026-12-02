import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

/** Runs git; null on any failure. Repository config cannot start a command (fsmonitor off). */
export function git(args: string[], timeoutMs = 120_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", ...args],
      { timeout: timeoutMs, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : stdout.trim()),
    );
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

/** A remote URL git reaches over the network, as opposed to a local path. */
export function isNetworkUrl(url: string): boolean {
  if (url.startsWith("file://")) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return true;
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  return colon > 0 && (slash === -1 || colon < slash);
}

/**
 * Clones the source into `dest` with tracked files only, on `branch`: untracked files such as
 * `.env` and uncommitted changes never reach the VM, which sees only this staging clone. The source's
 * network remotes are copied so sbx gives them to the clone in the VM; local-path remotes are not.
 */
export async function cloneStaging(source: SourceInfo, branch: string, dest: string): Promise<void> {
  if (existsSync(dest)) throw new Error(`${dest} already exists`);
  const cloned = await git(
    ["clone", "--quiet", "--no-local", "--no-hardlinks", "--template=", "--branch", branch, "--", source.root, dest],
    600_000,
  );
  if (cloned === null) throw new Error(`cannot clone ${source.root} on branch ${branch}`);
  const remotes = (await git(["-C", source.root, "config", "--get-regexp", "^remote\\..*\\.url$"])) ?? "";
  const network = remotes
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(" ");
      return { name: line.slice("remote.".length, space - ".url".length), url: line.slice(space + 1).trim() };
    })
    .filter((remote) => isNetworkUrl(remote.url));
  await git(["-C", dest, "remote", "remove", "origin"]);
  for (const remote of network) {
    if ((await git(["-C", dest, "remote", "add", remote.name, remote.url])) === null) {
      throw new Error(`cannot copy remote ${remote.name} to the staging clone`);
    }
  }
}
