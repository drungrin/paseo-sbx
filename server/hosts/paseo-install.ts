import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostPaths } from "./paths";

/** Relative to the install root: what B runs. */
export const PASEO_CLI = join("lib", "node_modules", "@getpaseo", "cli", "bin", "paseo");

/**
 * This daemon's Paseo install: the node prefix whose `bin/node` runs it and that holds
 * `@getpaseo/cli`. Every VM mounts it read-only through `paths.paseoLink`, which is pointed at the
 * current install when a sandbox host is created; Start and plugin start do not re-point it yet,
 * so after a node switch an existing B runs the install it was created with. A daemon run
 * by the desktop app's bundled runtime has no such prefix; it needs `npm install -g @getpaseo/cli`.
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

/** Points `paths.paseoLink` at the install, replacing a link to an older one. */
export function ensurePaseoLink(paths: HostPaths, installRoot: string): string {
  mkdirSync(dirname(paths.paseoLink), { recursive: true });
  let current: string | null = null;
  try {
    if (lstatSync(paths.paseoLink).isSymbolicLink()) current = readlinkSync(paths.paseoLink);
    else throw new Error(`${paths.paseoLink} exists and is not a link`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (current !== installRoot) {
    if (current !== null) unlinkSync(paths.paseoLink);
    symlinkSync(installRoot, paths.paseoLink);
  }
  return paths.paseoLink;
}
