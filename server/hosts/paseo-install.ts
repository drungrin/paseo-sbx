import { cp, rm } from "node:fs/promises";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { HostPaths } from "./paths";

/** Relative to the copy: what B runs. */
export const PASEO_CLI = join("lib", "node_modules", "@getpaseo", "cli", "bin", "paseo");

/**
 * This daemon's `@getpaseo/cli`, copied into `paths.paseoRuntime` (`syncPaseoRuntime`), which every VM
 * mounts read-only: the package that holds the script this process runs (the daemon's plugin process
 * lives inside it), so an npm prefix apart from node's (a system `/usr/bin/node` with
 * `npm config prefix ~/.npm-global`) works too; failing that, the CLI next to node. A daemon run by
 * the desktop app's bundled runtime has neither; it needs `npm install -g @getpaseo/cli`. The VMs
 * run it on their own Node.js (`NodeRuntime`), not on this daemon's node.
 */
export function findPaseoInstall(execPath: string = process.execPath, entry: string | null = process.argv[1] ?? null): string {
  const besideNode = join(dirname(dirname(realpathSync(execPath))), "lib", "node_modules");
  const cli = (entry ? cliAbove(entry) : null) ?? cliPackage(join(besideNode, "@getpaseo", "cli"));
  if (!cli) {
    throw new Error(
      `no Paseo CLI install found for ${execPath} (looked above ${entry ?? "no script"} and in ${besideNode}): sandbox hosts run the daemon's own install, which needs the daemon started from @getpaseo/cli installed with npm`,
    );
  }
  return cli;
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

/** The VMs' Node.js for the copy: its binary and pinned version. */
export interface RuntimeNode {
  path: string;
  version: string;
}

interface RuntimeStamp {
  cli: string;
  cliVersion: string;
  node: string;
}

function readStamp(file: string): RuntimeStamp | null {
  try {
    const stamp = JSON.parse(readFileSync(file, "utf8")) as Partial<RuntimeStamp>;
    return typeof stamp.node === "string" ? (stamp as RuntimeStamp) : null;
  } catch {
    return null;
  }
}

/**
 * Keeps `paths.paseoRuntime`, the directory every VM mounts read-only for B, a copy of this daemon's
 * `@getpaseo/cli` with the VMs' Node.js beside it. A copy, not a link: sbx pins a mount's resolved
 * target when it creates the VM, so a link re-pointed later never reaches existing VMs, and an
 * install removed by a node switch would leave them without Paseo. The copy is refreshed when the CLI
 * (path or version) or the Node.js changes, by swapping its folders inside the directory, so every
 * VM sees the new version the next time B starts. With no `node` (the pinned Node.js not downloaded
 * yet, as at plugin start after an upgrade), the copy keeps the node it has: hosts made before keep
 * the node they ran on until a creation or Recreate downloads the pinned one, with the user's say.
 * Returns the directory.
 */
export function syncPaseoRuntime(paths: HostPaths, cli: string, node: RuntimeNode | null): Promise<{ dir: string; changed: boolean }> {
  // One sync at a time: plugin start and a creation may both find the copy out of date.
  const run = syncing.then(() => syncNow(paths, cli, node));
  syncing = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

let syncing: Promise<void> = Promise.resolve();

async function syncNow(paths: HostPaths, cli: string, node: RuntimeNode | null): Promise<{ dir: string; changed: boolean }> {
  const dir = paths.paseoRuntime;
  mkdirSync(dirname(dir), { recursive: true });
  // The first layout was a link to the install.
  if (lstatExists(dir) && lstatSync(dir).isSymbolicLink()) unlinkSync(dir);
  mkdirSync(dir, { recursive: true });
  const stampFile = join(dir, ".stamp.json");
  const before = readStamp(stampFile);
  const kept = join(dir, "bin", "node");
  if (!node && !existsSync(kept)) {
    throw new Error("the Node.js that runs Paseo in the VMs is not downloaded yet: a creation or Recreate downloads it once you confirm");
  }
  const pkg = JSON.parse(readFileSync(join(cli, "package.json"), "utf8")) as { version?: string };
  const stamp: RuntimeStamp = { cli, cliVersion: pkg.version ?? "unknown", node: node ? `nodejs ${node.version}` : (before?.node ?? "kept") };
  if (before && JSON.stringify(before) === JSON.stringify(stamp)) return { dir, changed: false };

  // Leftovers of a copy that a previous process did not finish (its own pid) or clean up.
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".next-") || entry.startsWith(".old-")) await rm(join(dir, entry), { recursive: true, force: true });
  }
  const next = join(dir, `.next-${process.pid}`);
  try {
    await copyInto(cli, node?.path ?? kept, next, dir);
  } finally {
    await rm(next, { recursive: true, force: true });
  }
  writeFileSync(stampFile, JSON.stringify(stamp));
  // Hundreds of MB of node_modules: removed without blocking the plugin's process.
  for (const leftover of [join(dir, ".old-bin"), join(dir, ".old-lib")]) await rm(leftover, { recursive: true, force: true });
  return { dir, changed: true };
}

/** Copies node and the CLI into `next`, then swaps its folders into `dir`. */
async function copyInto(cli: string, node: string, next: string, dir: string): Promise<void> {
  mkdirSync(join(next, "bin"), { recursive: true });
  await cp(node, join(next, "bin", "node"), { preserveTimestamps: true });
  symlinkSync(join("..", PASEO_CLI), join(next, "bin", "paseo"));
  await cp(cli, join(next, "lib", "node_modules", "@getpaseo", "cli"), {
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
