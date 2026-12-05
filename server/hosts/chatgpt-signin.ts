import { spawn, type ChildProcess } from "node:child_process";
import type { ChatGptSignInView } from "../../shared/hosts";
import { loginEnv } from "./docker-signin";
import { ensureSbxStateLink, type HostPaths } from "./paths";
import { sbxOk, type SbxRunner } from "./sbx";
import { listHostSecrets } from "./secrets";

/**
 * The sandbox instance's ChatGPT sign-in for Codex: `sbx secret set openai --oauth` prints OpenAI's
 * sign-in page and waits for the browser to come back to `http://localhost:1455/auth/callback`. The
 * plugin's host usually has no browser, so the browser that signed in fails to load that address
 * (it points at its own machine): the person pastes it here, and the plugin delivers its query to
 * sbx's own listener, on this host's loopback. A browser on this host reaches sbx by itself.
 *
 * sbx 0.55 stores a sign-in for the whole instance only, and it takes precedence over any OpenAI
 * API key, a sandbox's own included. `-f` replaces a stored global key without the prompt sbx would
 * need a terminal for; sbx keeps that key until the sign-in completes. One sign-in at a time; the
 * tokens stay with sbx.
 */

/** OpenAI's sign-in requests expire; one nobody finishes is given up after this. */
export const CHATGPT_SIGN_IN_TIMEOUT_MS = 15 * 60_000;

/** How long Finish waits for sbx to exchange the code and exit; past it, the status poll shows the outcome. */
const FINISH_WAIT_MS = 20_000;

/** The trailing space waits for the whole line: a pipe can split the page across chunks. */
const PAGE = /(https:\/\/auth\.openai\.com\/oauth\/authorize\?\S+)\s/;

export type SignInSpawner = () => ChildProcess;

export function sbxChatGptSpawner(paths: HostPaths, command = "sbx"): SignInSpawner {
  return () => {
    ensureSbxStateLink(paths);
    return spawn(command, ["secret", "set", "openai", "--oauth", "-f"], { env: loginEnv(paths), stdio: ["ignore", "pipe", "pipe"] });
  };
}

interface Flow {
  view: ChatGptSignInView;
  child: ChildProcess | null;
  timer: NodeJS.Timeout | null;
  /** sbx's listener and the `state` it expects, from the page's `redirect_uri`. */
  callback: { port: number; path: string; state: string } | null;
  /** Resolved with the view once the flow ends, however it ends. */
  ended: Promise<ChatGptSignInView>;
  settle: (view: ChatGptSignInView) => void;
  show: () => void;
}

let current: Flow | null = null;
let sequence = 0;

/** The sign-in under way or the last one's outcome, if any. */
export function chatGptSignInView(): ChatGptSignInView | null {
  return current ? { ...current.view } : null;
}

/** sbx's listener and expected `state`, from the page it printed; null if the page is not as expected. */
export function callbackOf(page: string): Flow["callback"] {
  let url: URL;
  try {
    url = new URL(page);
  } catch {
    return null;
  }
  const state = url.searchParams.get("state");
  const redirect = url.searchParams.get("redirect_uri");
  if (!state || !redirect) return null;
  let target: URL;
  try {
    target = new URL(redirect);
  } catch {
    return null;
  }
  const port = Number(target.port);
  if (target.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(target.hostname) || !Number.isInteger(port) || port <= 0) return null;
  return { port, path: target.pathname, state };
}

/**
 * Starts the sign-in, or returns the one still waiting. Resolves once sbx has shown its page (or
 * ended without it).
 */
export function startChatGptSignIn(spawnSignIn: SignInSpawner): Promise<ChatGptSignInView> {
  if (current?.view.state === "waiting") return Promise.resolve({ ...current.view });
  sequence += 1;
  let settle: (view: ChatGptSignInView) => void = () => undefined;
  const ended = new Promise<ChatGptSignInView>((resolve) => {
    settle = resolve;
  });
  const flow: Flow = {
    view: { id: `chatgpt-${sequence}`, state: "waiting", url: null, error: null },
    child: null,
    timer: null,
    callback: null,
    ended,
    settle,
    show: () => undefined,
  };
  current = flow;
  return new Promise((resolve) => {
    let output = "";
    let shown = false;
    flow.show = () => {
      if (shown) return;
      shown = true;
      resolve({ ...flow.view });
    };
    const end = (state: ChatGptSignInView["state"], error: string | null) => {
      if (flow.view.state !== "waiting") return;
      flow.view = { ...flow.view, state, error };
      if (flow.timer) clearTimeout(flow.timer);
      flow.timer = null;
      flow.child = null;
      flow.show();
      flow.settle({ ...flow.view });
    };
    let child: ChildProcess;
    try {
      child = spawnSignIn();
    } catch (error) {
      end("failed", error instanceof Error ? error.message : String(error));
      return;
    }
    flow.child = child;
    const read = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-8000);
      if (flow.view.url !== null) return;
      const page = PAGE.exec(output)?.[1];
      if (!page) return;
      const callback = callbackOf(page);
      if (!callback) {
        end("failed", "sbx printed a sign-in page this plugin does not know how to finish");
        child.kill();
        return;
      }
      flow.callback = callback;
      flow.view = { ...flow.view, url: page };
      flow.show();
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.on("error", (error) => end("failed", `could not run sbx secret set (${error.message})`));
    // `close`, not `exit`: sbx's last error line may still be on its way through the pipe.
    child.on("close", (code) => {
      if (code === 0) end("done", null);
      else end("failed", lastError(output) ?? `sbx secret set exited (code ${code ?? "signal"})`);
    });
    flow.timer = setTimeout(() => {
      end("failed", `nobody finished the sign-in within ${CHATGPT_SIGN_IN_TIMEOUT_MS / 60_000} minutes; start again`);
      child.kill();
    }, CHATGPT_SIGN_IN_TIMEOUT_MS);
  });
}

/**
 * The query to hand sbx's listener, from the address the browser ended on: it must be sbx's
 * callback for this sign-in (same port, path and `state`), with OpenAI's `code` or `error`.
 */
export function callbackQuery(address: string, expected: NonNullable<Flow["callback"]>): string {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    throw new Error("Paste the whole address from the browser's address bar, starting with http://localhost:1455");
  }
  const port = Number(url.port || (url.protocol === "http:" ? 80 : 0));
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname) || port !== expected.port || url.pathname !== expected.path) {
    throw new Error(`That is not the sign-in's return address: paste the one the browser shows after you sign in, starting with http://localhost:${expected.port}${expected.path}`);
  }
  if (url.searchParams.get("state") !== expected.state) {
    throw new Error("That address belongs to another sign-in: open the link shown here, sign in, and paste the address that sign-in ends on");
  }
  if (!url.searchParams.get("code") && !url.searchParams.get("error")) {
    throw new Error("That address has no sign-in result in it: paste it whole, including everything after the ?");
  }
  return url.search;
}

/**
 * Finishes the waiting sign-in with the address the browser ended on, and resolves once sbx has
 * taken it (or the wait runs out, with the sign-in still waiting). A wrong address leaves it waiting.
 */
export async function finishChatGptSignIn(address: string, deliver: (url: string) => Promise<void> = deliverCallback): Promise<ChatGptSignInView> {
  const flow = current;
  if (!flow || flow.view.state !== "waiting") throw new Error("No ChatGPT sign-in is waiting: start it again");
  if (!flow.callback) throw new Error("sbx has not shown its sign-in page yet: wait for the link");
  const query = callbackQuery(address, flow.callback);
  // Only the query comes from the paste: the target is sbx's own listener on this host's loopback.
  await deliver(`http://127.0.0.1:${flow.callback.port}${flow.callback.path}${query}`);
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), FINISH_WAIT_MS);
  });
  const view = await Promise.race([flow.ended, waited]);
  clearTimeout(timer);
  return view ?? { ...flow.view };
}

async function deliverCallback(url: string): Promise<void> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15_000);
  let status: number;
  try {
    const response = await fetch(url, { signal: abort.signal, redirect: "manual" });
    status = response.status;
    await response.body?.cancel();
  } catch (error) {
    throw new Error(`could not hand the address to sbx (${error instanceof Error ? error.message : String(error)})`);
  } finally {
    clearTimeout(timer);
  }
  if (status >= 400) throw new Error(`sbx refused the address (HTTP ${status}): copy it again from the browser`);
}

/** Stops the sign-in under way, if any; a global key stored before is kept. */
export function cancelChatGptSignIn(): boolean {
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
  flow.settle({ ...flow.view });
  return true;
}

/**
 * Removes the instance's ChatGPT sign-in (its global `openai` credential), and refuses when that
 * credential is an API key: a screen that has not caught up must not delete a key. Sandboxes
 * created afterwards use an OpenAI API key again; Codex stops working in running ones created
 * with the sign-in. The last sign-in attempt is forgotten, so an old failure does not show again.
 */
export async function signOutChatGpt(run: SbxRunner): Promise<void> {
  if (current?.view.state === "waiting") throw new Error("A ChatGPT sign-in is under way: cancel it first");
  const { signIns } = await listHostSecrets(run, "");
  if (!signIns.includes("openai")) throw new Error("The instance has no ChatGPT sign-in: its global openai credential, if any, is an API key");
  await sbxOk(run, ["secret", "rm", "openai", "-f"], "sbx secret rm openai");
  // A sign-in another screen started meanwhile is kept.
  if (chatGptSignInView()?.state !== "waiting") current = null;
}

/** sbx's own `error: ...` line, without the page it printed before. */
function lastError(output: string): string | null {
  const line = output
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("error:"))
    .pop();
  return line ? line.slice("error:".length).trim() : null;
}
