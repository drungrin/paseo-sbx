import { execFile, type ChildProcess } from "node:child_process";
import { ensureSbxStateLink, type HostPaths } from "./paths";

export interface SbxResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  timeoutMs?: number;
  /** Goes to stdin: values that must not appear on a command line. */
  input?: string;
  /** Kills sbx when aborted (a cancelled creation). */
  signal?: AbortSignal;
}

/** Runs sbx against the sandbox-host instance. Never throws for a non-zero exit. */
export type SbxRunner = (args: string[], options?: RunOptions) => Promise<SbxResult>;

const CREDENTIAL_NAME = /(TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY|ACCESS_KEY|PRIVATE_KEY)/i;

/** The user's SSH agent: sbx would forward it into the VMs. */
const AGENT_NAMES = new Set(["SSH_AUTH_SOCK", "SSH_AGENT_PID"]);

/**
 * The daemon's environment without credentials, pointed at the sandbox-host instance. Nothing in it
 * reaches a VM: sbx starts guests with their own environment, and B gets only what the launcher
 * passes with `-e`. The session bus is replaced by an address with nothing behind it, so sbx (and
 * the sandboxd it starts) never reaches the user's OS keyring: the user's global secrets and Docker
 * sign-in stay out, and the instance keeps its own in files under its config folder.
 */
export function hostSbxEnv(paths: HostPaths, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (!CREDENTIAL_NAME.test(name) && !AGENT_NAMES.has(name)) env[name] = value;
  }
  return {
    ...env,
    XDG_STATE_HOME: paths.sbxStateLink,
    XDG_CONFIG_HOME: paths.sbxConfig,
    XDG_CACHE_HOME: paths.sbxCache,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${paths.noBus}`,
  };
}

/**
 * Kills `child` when `signal` aborts; returns the cleanup. Not execFile's own `signal` option: on
 * abort that calls back at once, while the process may still be writing (git into the folder the
 * undo is about to delete, sbx into the VM it is about to remove). A plain kill calls back when
 * the process has exited.
 */
export function killOnAbort(child: ChildProcess, signal?: AbortSignal): () => void {
  if (!signal) return () => undefined;
  const kill = () => child.kill();
  if (signal.aborted) kill();
  else signal.addEventListener("abort", kill, { once: true });
  return () => signal.removeEventListener("abort", kill);
}

export function sbxRunner(paths: HostPaths, command = "sbx"): SbxRunner {
  return (args, options = {}) =>
    new Promise((resolve) => {
      const timeoutMs = options.timeoutMs ?? 60_000;
      try {
        ensureSbxStateLink(paths);
      } catch (error) {
        resolve({ code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
        return;
      }
      const child = execFile(
        command,
        args,
        { env: hostSbxEnv(paths), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
        (error, stdout, stderr) => {
          release();
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : error.code ? 127 : 1;
          // Killed by the timeout: say so, or a partial "Pulling image..." reads like sbx's own error.
          const killed = error !== null && error.killed && error.code == null;
          const message = stderr || (error?.message ?? "");
          const why = options.signal?.aborted
            ? "cancelled"
            : killed
              ? `timed out after ${Math.round(timeoutMs / 1000)} s`
              : null;
          resolve({ code, stdout: stdout ?? "", stderr: why && error !== null ? `${why}; ${message}` : message });
        },
      );
      const release = killOnAbort(child, options.signal);
      if (options.input !== undefined) {
        // sbx may exit (or never start) before reading stdin; its exit code comes in the callback.
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(options.input);
      }
    });
}

export class HostSbxError extends Error {
  constructor(
    readonly operation: string,
    readonly result: SbxResult,
  ) {
    super(`${operation} failed (exit ${result.code}): ${(result.stderr || result.stdout).trim()}`);
    this.name = "HostSbxError";
  }
}

export async function sbxOk(run: SbxRunner, args: string[], operation: string, options?: RunOptions): Promise<string> {
  const result = await run(args, options);
  if (result.code !== 0) throw new HostSbxError(operation, result);
  return result.stdout;
}
