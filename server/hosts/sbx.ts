import { execFile } from "node:child_process";
import type { HostPaths } from "./paths";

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

/**
 * The daemon's environment without credentials, pointed at the sandbox-host instance. Nothing in it
 * reaches a VM: sbx starts guests with their own environment, and B gets only what the launcher
 * passes with `-e`.
 */
export function hostSbxEnv(paths: HostPaths, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (!CREDENTIAL_NAME.test(name)) env[name] = value;
  }
  return {
    ...env,
    XDG_STATE_HOME: paths.sbxState,
    XDG_CONFIG_HOME: paths.sbxConfig,
    XDG_CACHE_HOME: paths.sbxCache,
  };
}

export function sbxRunner(paths: HostPaths, command = "sbx"): SbxRunner {
  return (args, options = {}) =>
    new Promise((resolve) => {
      const timeoutMs = options.timeoutMs ?? 60_000;
      const child = execFile(
        command,
        args,
        { env: hostSbxEnv(paths), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", signal: options.signal },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : error.code ? 127 : 1;
          // Killed by the timeout: say so, or a partial "Pulling image..." reads like sbx's own error.
          const timedOut = error !== null && error.killed && error.code == null;
          const message = stderr || (error?.message ?? "");
          resolve({ code, stdout: stdout ?? "", stderr: timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s; ${message}` : message });
        },
      );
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
