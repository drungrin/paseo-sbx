import { spawn, type ChildProcess } from "node:child_process";
import type { DockerSignInView } from "../../shared/hosts";
import { ensureSbxStateLink, type HostPaths } from "./paths";
import { hostSbxEnv } from "./sbx";

/**
 * The sandbox instance's own Docker sign-in (it does not use the user's keyring, so the user's own
 * `sbx login` does not count). `sbx login` without a display runs Docker's device flow: it prints a
 * page and a one-time code, then waits until someone confirms the code on that page, from any
 * device. The plugin runs it, shows the page and the code, and follows it to the end. One at a
 * time; nothing of it is written anywhere, and the token stays with sbx.
 */

/** Docker's device codes expire; a sign-in nobody finishes is given up after this. */
export const SIGN_IN_TIMEOUT_MS = 15 * 60_000;

const CODE = /device confirmation code is:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/;
const URL_LINE = /Open this URL to sign in:\s*(https:\/\/\S+)/;

export type LoginSpawner = () => ChildProcess;

/** Names that would let sbx open a browser on this host instead of printing the page and code. */
const BROWSER_NAMES = ["DISPLAY", "WAYLAND_DISPLAY", "BROWSER"];

/** `hostSbxEnv` without a display or browser, and sbx told not to open one. */
export function loginEnv(paths: HostPaths, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = hostSbxEnv(paths, base);
  for (const name of BROWSER_NAMES) delete env[name];
  return { ...env, SBX_NO_BROWSER_OPEN: "1" };
}

export function sbxLoginSpawner(paths: HostPaths, command = "sbx"): LoginSpawner {
  return () => {
    ensureSbxStateLink(paths);
    return spawn(command, ["login"], { env: loginEnv(paths), stdio: ["ignore", "pipe", "pipe"] });
  };
}

interface Flow {
  view: DockerSignInView;
  child: ChildProcess | null;
  timer: NodeJS.Timeout | null;
  /** Settles `startDockerSignIn`'s promise, once. */
  show: () => void;
  ended: (state: DockerSignInView["state"]) => void;
}

let current: Flow | null = null;
let sequence = 0;

/** The sign-in under way or the last one's outcome, if any. */
export function dockerSignInView(): DockerSignInView | null {
  return current ? { ...current.view } : null;
}

/**
 * Starts `sbx login`, or returns the one still waiting. Resolves once sbx has shown its page and
 * code (or ended without them). `onEnded` runs once, with how it ended.
 */
export function startDockerSignIn(
  spawnLogin: LoginSpawner,
  onEnded: (state: DockerSignInView["state"]) => void,
): Promise<DockerSignInView> {
  if (current?.view.state === "waiting") return Promise.resolve({ ...current.view });
  sequence += 1;
  const flow: Flow = {
    view: { id: `docker-${sequence}`, state: "waiting", url: null, code: null, error: null },
    child: null,
    timer: null,
    show: () => undefined,
    ended: onEnded,
  };
  current = flow;
  return new Promise((resolve) => {
    let output = "";
    let shown = false;
    const show = () => {
      if (shown) return;
      shown = true;
      resolve({ ...flow.view });
    };
    flow.show = show;
    const end = (state: DockerSignInView["state"], error: string | null) => {
      if (flow.view.state !== "waiting") return;
      flow.view = { ...flow.view, state, error };
      if (flow.timer) clearTimeout(flow.timer);
      flow.timer = null;
      flow.child = null;
      show();
      onEnded(state);
    };
    let child: ChildProcess;
    try {
      child = spawnLogin();
    } catch (error) {
      end("failed", error instanceof Error ? error.message : String(error));
      return;
    }
    flow.child = child;
    const read = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-4000);
      const code = CODE.exec(output)?.[1] ?? null;
      const url = URL_LINE.exec(output)?.[1] ?? null;
      if (code && url && flow.view.code === null) {
        flow.view = { ...flow.view, code, url };
        show();
      }
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.on("error", (error) => end("failed", `could not run sbx login (${error.message})`));
    // `close`, not `exit`: sbx's last error line may still be on its way through the pipe.
    child.on("close", (code) => {
      if (code === 0) end("done", null);
      else end("failed", lastError(output) ?? `sbx login exited (code ${code ?? "signal"})`);
    });
    flow.timer = setTimeout(() => {
      end("failed", `nobody confirmed the code within ${SIGN_IN_TIMEOUT_MS / 60_000} minutes; start again`);
      child.kill();
    }, SIGN_IN_TIMEOUT_MS);
  });
}

/**
 * Stops the sign-in under way, if any. The plugin's unload passes `notify` false: its hosts are
 * being stopped, and nothing may bring them up again.
 */
export function cancelDockerSignIn(notify = true): boolean {
  const flow = current;
  if (!flow || flow.view.state !== "waiting") return false;
  // Cancelled first: the exit that the kill brings is then not taken for a failure.
  flow.view = { ...flow.view, state: "cancelled" };
  if (flow.timer) clearTimeout(flow.timer);
  flow.timer = null;
  const child = flow.child;
  flow.child = null;
  child?.kill();
  flow.show();
  if (notify) flow.ended("cancelled");
  return true;
}

/** sbx's own `error: ...` line, without the code or page it printed before. */
function lastError(output: string): string | null {
  const line = output
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("error:"))
    .pop();
  return line ? line.slice("error:".length).trim() : null;
}
