import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

/**
 * Where the sandbox-host model keeps its state. It has its own sbx instance, apart from the user's
 * `sbx` and from the old model's instance: sbx keeps sandboxes and images under XDG_STATE_HOME,
 * settings under XDG_CONFIG_HOME and network policies under XDG_CACHE_HOME
 * (`sandboxes/sandboxes/policykit/governor.db`), so all three are separate. Secrets and the Docker
 * sign-in are kept apart too: sbx runs without the session bus, so it uses its file store under
 * `sbxConfig` instead of the user's OS keyring (`hostSbxEnv`).
 */
export interface HostPaths {
  root: string;
  sbxState: string;
  /**
   * The path sbx is given as XDG_STATE_HOME: a short link to `sbxState` in the user's runtime
   * folder. sbx 0.54 binds containerd's socket under it and, when that socket's path would pass
   * 104 characters, binds it through one link per user (`~/.sbx/run/d`) instead, shared by every
   * instance with a long path: the plugin's start-up would then stop and restart another
   * instance's VMs. See `ensureSbxStateLink`.
   */
  sbxStateLink: string;
  sbxConfig: string;
  sbxCache: string;
  /** Host-side staging clones, one per sandbox. */
  stagingDir: string;
  /** Work mode: each sandbox's work folder (`work/<vm>`), which its VM writes. */
  workDir: string;
  /** Work mode: each sandbox's bare copies of its repositories (`mirrors/<vm>/<name>.git`), read-only to its VM. */
  mirrorsDir: string;
  /** One JSON record per sandbox host. */
  recordsDir: string;
  /**
   * Copy of this daemon's @getpaseo/cli with the pinned Node.js (`NodeRuntime`), kept by `syncPaseoRuntime` and
   * mounted read-only in every VM. Its name ends without a digit: sbx 0.54 mounts
   * `<path ending in .0>:ro` writable.
   */
  paseoRuntime: string;
  locksDir: string;
  /** A D-Bus address with nothing behind it: sbx then finds no keyring and keeps its own files. */
  noBus: string;
  /** The user's home on this host. */
  home: string;
  /** This Paseo's home (`PASEO_HOME`, else `~/.paseo`): its config and the hosts' passwords. */
  paseoHome: string;
  /** The folders of the user's own sbx (state, config with its secrets, cache, sockets). */
  userSbx: string[];
}

export function hostPaths(env: NodeJS.ProcessEnv = process.env, home = homedir()): HostPaths {
  const root = join(env.XDG_STATE_HOME || join(home, ".local", "state"), "paseo-sbx", "hosts");
  const sbxState = join(root, "sbx", "state");
  const runtimeDir = env.XDG_RUNTIME_DIR || join("/run/user", String(userInfo().uid));
  const id = createHash("sha256").update(sbxState).digest("hex").slice(0, 8);
  return {
    root,
    sbxState,
    sbxStateLink: join(runtimeDir, `psbx-${id}`),
    sbxConfig: join(root, "sbx", "config"),
    sbxCache: join(root, "sbx", "cache"),
    stagingDir: join(root, "staging"),
    workDir: join(root, "work"),
    mirrorsDir: join(root, "mirrors"),
    recordsDir: join(root, "records"),
    paseoRuntime: join(root, "paseo-runtime"),
    locksDir: join(root, "locks"),
    noBus: join(root, "no-bus"),
    home,
    paseoHome: env.PASEO_HOME || join(home, ".paseo"),
    userSbx: [
      join(env.XDG_STATE_HOME || join(home, ".local", "state"), "sandboxes"),
      join(env.XDG_CONFIG_HOME || join(home, ".config"), "sandboxes"),
      join(env.XDG_CONFIG_HOME || join(home, ".config"), "com.docker.sandboxes"),
      join(env.XDG_CACHE_HOME || join(home, ".cache"), "sandboxes"),
      join(home, ".sbx"),
    ],
  };
}

/** The longest socket sbx 0.54 binds under XDG_STATE_HOME, and the length past which it does not. */
const CONTAINERD_SOCKET = "/sandboxes/sandboxes/sandboxd/containerd/containerd.sock.ttrpc";
const MAX_SOCKET_PATH = 104;

const prepared = new Set<string>();

/**
 * Makes `sbxStateLink` point at `sbxState` (the runtime folder is emptied at logout, so it is made
 * again whenever missing) and keeps the instance's config folder, where sbx keeps its secrets and
 * Docker sign-in, private. Refuses, before sbx runs, a link whose sockets sbx would not bind in
 * place, and a path there that is not the plugin's link.
 */
export function ensureSbxStateLink(paths: HostPaths): void {
  const link = paths.sbxStateLink;
  if ((link + CONTAINERD_SOCKET).length > MAX_SOCKET_PATH) {
    throw new Error(
      `the sandbox instance's state link ${link} is too long: sbx would share sockets with other instances (set XDG_RUNTIME_DIR to a shorter folder)`,
    );
  }
  if (!prepared.has(paths.root)) {
    mkdirSync(paths.sbxState, { recursive: true });
    mkdirSync(paths.sbxConfig, { recursive: true, mode: 0o700 });
    chmodSync(paths.sbxConfig, 0o700);
    prepared.add(paths.root);
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = linkTarget(link);
    if (current === paths.sbxState) return;
    if (current !== null) rmSync(link);
    if (!existsSync(join(link, ".."))) {
      throw new Error(
        `no runtime folder for the sandbox instance's state link ${link} (set XDG_RUNTIME_DIR to a short folder only you can write to)`,
      );
    }
    try {
      symlinkSync(paths.sbxState, link);
      return;
    } catch (error) {
      // Another call made it meanwhile: check it again.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`could not point ${link} at the sandbox instance's state`);
}

function linkTarget(link: string): string | null {
  try {
    return readlinkSync(link);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "EINVAL") throw new Error(`${link} exists and is not the sandbox instance's state link; remove it`);
    throw error;
  }
}
