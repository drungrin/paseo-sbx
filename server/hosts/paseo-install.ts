import { cp, rm } from "node:fs/promises";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { HostPaths } from "./paths";

/** Relative to the copy: what B runs. */
export const PASEO_CLI = join("lib", "node_modules", "@getpaseo", "cli", "bin", "paseo");

/** This daemon's Paseo install: the node binary that runs it and the `@getpaseo/cli` package it runs from. */
export interface PaseoInstall {
  node: string;
  cli: string;
}

/**
 * This daemon's Paseo install, copied into `paths.paseoRuntime` (`syncPaseoRuntime`), which every VM
 * mounts read-only. The node binary is the one running this process. The CLI is the `@getpaseo/cli`
 * package that holds the script this process runs (the daemon's plugin process lives inside it), so
 * an npm prefix apart from node's (a system `/usr/bin/node` with `npm config prefix ~/.npm-global`)
 * works too; failing that, the CLI next to node. A daemon run by the desktop app's bundled runtime
 * has neither; it needs `npm install -g @getpaseo/cli`.
 */
export function findPaseoInstall(execPath: string = process.execPath, entry: string | undefined = process.argv[1]): PaseoInstall {
  const node = realpathSync(execPath);
  const cli = (entry && cliAbove(entry)) ?? cliPackage(join(dirname(dirname(node)), "lib", "node_modules", "@getpaseo", "cli"));
  if (!cli) {
    throw new Error(
      `no Paseo CLI install found for ${execPath}: sandbox hosts run the daemon's own install, which needs the daemon started from @getpaseo/cli installed with npm`,
    );
  }
  return { node, cli };
}

/** The `@getpaseo/cli` package folder holding `path`, if any. */
function cliAbove(path: string): string | null {
  let dir: string;
  try {
    dir = dirname(realpathSync(path));
  } catch {
    return null;
  }
  for (;;) {
    const found = cliPackage(dir);
    if (found) return found;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `dir` when it is the `@getpaseo/cli` package with its `bin/paseo`. */
function cliPackage(dir: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string };
    return pkg.name === "@getpaseo/cli" && existsSync(join(dir, "bin", "paseo")) ? dir : null;
  } catch {
    return null;
  }
}

interface RuntimeStamp {
  source: string;
  cli: string;
  node: string;
}

function stampOf(install: PaseoInstall): RuntimeStamp {
  const pkg = JSON.parse(readFileSync(join(install.cli, "package.json"), "utf8")) as { version?: string };
  const node = statSync(install.node);
  return { source: `${install.node}:${install.cli}`, cli: pkg.version ?? "unknown", node: `${node.size}:${Math.round(node.mtimeMs)}` };
}

/**
 * Keeps `paths.paseoRuntime`, the directory every VM mounts read-only for B, a copy of this daemon's
 * Paseo install (node and `@getpaseo/cli`). A copy, not a link: sbx pins a mount's resolved
 * target when it creates the VM, so a link re-pointed later never reaches existing VMs, and an
 * install removed by a node switch would leave them without Paseo. The copy is refreshed when the
 * install changes (path, Paseo version or node binary), by swapping its folders inside the
 * directory, so every VM sees the new version the next time B starts. Returns the directory.
 */
export function syncPaseoRuntime(paths: HostPaths, install: PaseoInstall): Promise<{ dir: string; changed: boolean }> {
  // One sync at a time: plugin start and a creation may both find the copy out of date.
  const run = syncing.then(() => syncNow(paths, install));
  syncing = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

let syncing: Promise<void> = Promise.resolve();

async function syncNow(paths: HostPaths, install: PaseoInstall): Promise<{ dir: string; changed: boolean }> {
  const dir = paths.paseoRuntime;
  mkdirSync(dirname(dir), { recursive: true });
  // The first layout was a link to the install.
  if (lstatExists(dir) && lstatSync(dir).isSymbolicLink()) unlinkSync(dir);
  mkdirSync(dir, { recursive: true });
  const stamp = stampOf(install);
  const stampFile = join(dir, ".stamp.json");
  const current = existsSync(stampFile) ? readFileSync(stampFile, "utf8") : null;
  if (current === JSON.stringify(stamp)) return { dir, changed: false };

  // Leftovers of a copy that a previous process did not finish (its own pid) or clean up.
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".next-") || entry.startsWith(".old-")) await rm(join(dir, entry), { recursive: true, force: true });
  }
  const next = join(dir, `.next-${process.pid}`);
  try {
    await copyInto(install, next, dir);
  } finally {
    await rm(next, { recursive: true, force: true });
  }
  writeFileSync(stampFile, JSON.stringify(stamp));
  // Hundreds of MB of node_modules: removed without blocking the plugin's process.
  for (const leftover of [join(dir, ".old-bin"), join(dir, ".old-lib")]) await rm(leftover, { recursive: true, force: true });
  return { dir, changed: true };
}

/** Copies the install into `next`, then swaps its folders into `dir`. */
async function copyInto(install: PaseoInstall, next: string, dir: string): Promise<void> {
  mkdirSync(join(next, "bin"), { recursive: true });
  await cp(install.node, join(next, "bin", "node"), { preserveTimestamps: true });
  symlinkSync(join("..", PASEO_CLI), join(next, "bin", "paseo"));
  await cp(install.cli, join(next, "lib", "node_modules", "@getpaseo", "cli"), {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
  });
  for (const entry of ["bin", "lib"]) {
    const old = join(dir, `.old-${entry}`);
    await rm(old, { recursive: true, force: true });
    if (existsSync(join(dir, entry))) renameSync(join(dir, entry), old);
    renameSync(join(next, entry), join(dir, entry));
  }
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
