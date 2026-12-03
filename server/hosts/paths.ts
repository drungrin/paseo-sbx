import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where the sandbox-host model keeps its state. It has its own sbx instance, apart from the user's
 * `sbx` and from the old model's instance: sbx keeps sandboxes and images under XDG_STATE_HOME,
 * settings under XDG_CONFIG_HOME and network policies under XDG_CACHE_HOME
 * (`sandboxes/sandboxes/policykit/governor.db`), so all three are separate. Secrets stay in the OS
 * keyring, shared with the user's `sbx`.
 */
export interface HostPaths {
  root: string;
  sbxState: string;
  sbxConfig: string;
  sbxCache: string;
  /** Host-side staging clones, one per sandbox. */
  stagingDir: string;
  /** One JSON record per sandbox host. */
  recordsDir: string;
  /**
   * Copy of this daemon's Paseo install (node + @getpaseo/cli), kept by `syncPaseoRuntime` and
   * mounted read-only in every VM. Its name ends without a digit: sbx 0.54 mounts
   * `<path ending in .0>:ro` writable.
   */
  paseoRuntime: string;
  locksDir: string;
}

export function hostPaths(env: NodeJS.ProcessEnv = process.env, home = homedir()): HostPaths {
  const root = join(env.XDG_STATE_HOME || join(home, ".local", "state"), "paseo-sbx", "hosts");
  return {
    root,
    sbxState: join(root, "sbx", "state"),
    sbxConfig: join(root, "sbx", "config"),
    sbxCache: join(root, "sbx", "cache"),
    stagingDir: join(root, "staging"),
    recordsDir: join(root, "records"),
    paseoRuntime: join(root, "paseo-runtime"),
    locksDir: join(root, "locks"),
  };
}
