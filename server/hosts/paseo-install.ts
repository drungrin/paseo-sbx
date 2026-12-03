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

/** Relative to the install root: what B runs. */
export const PASEO_CLI = join("lib", "node_modules", "@getpaseo", "cli", "bin", "paseo");

/**
 * This daemon's Paseo install: the node prefix whose `bin/node` runs it and that holds
 * `@getpaseo/cli`, copied into `paths.paseoRuntime` (`syncPaseoRuntime`), which every VM mounts
 * read-only. A daemon run by the desktop app's bundled runtime has no such prefix; it needs
 * `npm install -g @getpaseo/cli`.
 */
export function findPaseoInstall(execPath: string = process.execPath): string {
  const root = dirname(dirname(realpathSync(execPath)));
  if (!existsSync(join(root, "bin", "node")) || !existsSync(join(root, PASEO_CLI))) {
    throw new Error(
      `no Paseo CLI install next to ${execPath}: sandbox hosts run the daemon's own install, which needs @getpaseo/cli installed with npm for this node`,
    );
  }
  return root;
}

interface RuntimeStamp {
  source: string;
  cli: string;
  node: string;
}

function stampOf(installRoot: string): RuntimeStamp {
  const pkg = JSON.parse(readFileSync(join(installRoot, "lib", "node_modules", "@getpaseo", "cli", "package.json"), "utf8")) as {
    version?: string;
  };
  const node = statSync(join(installRoot, "bin", "node"));
  return { source: installRoot, cli: pkg.version ?? "unknown", node: `${node.size}:${Math.round(node.mtimeMs)}` };
}

/**
 * Keeps `paths.paseoRuntime`, the directory every VM mounts read-only for B, a copy of this daemon's
 * Paseo install (node and `@getpaseo/cli`). A copy, not a link: sbx pins a mount's resolved
 * target when it creates the VM, so a link re-pointed later never reaches existing VMs, and an
 * install removed by a node switch would leave them without Paseo. The copy is refreshed when the
 * install changes (path, Paseo version or node binary), by swapping its folders inside the
 * directory, so every VM sees the new version the next time B starts. Returns the directory.
 */
export function syncPaseoRuntime(paths: HostPaths, installRoot: string): Promise<{ dir: string; changed: boolean }> {
  // One sync at a time: plugin start and a creation may both find the copy out of date.
  const run = syncing.then(() => syncNow(paths, installRoot));
  syncing = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

let syncing: Promise<void> = Promise.resolve();

async function syncNow(paths: HostPaths, installRoot: string): Promise<{ dir: string; changed: boolean }> {
  const dir = paths.paseoRuntime;
  mkdirSync(dirname(dir), { recursive: true });
  // The first layout was a link to the install.
  if (lstatExists(dir) && lstatSync(dir).isSymbolicLink()) unlinkSync(dir);
  mkdirSync(dir, { recursive: true });
  const stamp = stampOf(installRoot);
  const stampFile = join(dir, ".stamp.json");
  const current = existsSync(stampFile) ? readFileSync(stampFile, "utf8") : null;
  if (current === JSON.stringify(stamp)) return { dir, changed: false };

  // Leftovers of a copy that a previous process did not finish (its own pid) or clean up.
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".next-") || entry.startsWith(".old-")) await rm(join(dir, entry), { recursive: true, force: true });
  }
  const next = join(dir, `.next-${process.pid}`);
  try {
    await copyInto(installRoot, next, dir);
  } finally {
    await rm(next, { recursive: true, force: true });
  }
  writeFileSync(stampFile, JSON.stringify(stamp));
  // Hundreds of MB of node_modules: removed without blocking the plugin's process.
  for (const leftover of [join(dir, ".old-bin"), join(dir, ".old-lib")]) await rm(leftover, { recursive: true, force: true });
  return { dir, changed: true };
}

/** Copies the install into `next`, then swaps its folders into `dir`. */
async function copyInto(installRoot: string, next: string, dir: string): Promise<void> {
  mkdirSync(join(next, "bin"), { recursive: true });
  await cp(join(installRoot, "bin", "node"), join(next, "bin", "node"), { preserveTimestamps: true });
  symlinkSync(join("..", PASEO_CLI), join(next, "bin", "paseo"));
  await cp(join(installRoot, "lib", "node_modules", "@getpaseo", "cli"), join(next, "lib", "node_modules", "@getpaseo", "cli"), {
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
