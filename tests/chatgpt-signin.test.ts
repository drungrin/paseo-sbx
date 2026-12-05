import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  callbackOf,
  callbackQuery,
  cancelChatGptSignIn,
  CHATGPT_SIGN_IN_TIMEOUT_MS,
  chatGptSignInView,
  finishChatGptSignIn,
  sbxChatGptSpawner,
  signOutChatGpt,
  startChatGptSignIn,
} from "../server/hosts/chatgpt-signin";
import { hostPaths, type HostPaths } from "../server/hosts/paths";

/** A page as sbx 0.55 prints it, with a synthetic `state`. */
const page = (state = "st-1", redirect = "http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback") =>
  `https://auth.openai.com/oauth/authorize?client_id=app_x&code_challenge=cc&code_challenge_method=S256&redirect_uri=${redirect}&response_type=code&state=${state}`;
const PROMPT = `  warning: no keychain detected\n  Open this URL to sign in to Codex OAuth:\n${page()}\n`;

function fakeSbx() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(() => {
      child.emit("close", null);
      return true;
    }),
  });
  return child;
}

let root: string;
let paths: HostPaths;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-chatgpt-")));
  paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: mkdtempSync("/tmp/r") }, join(root, "home"));
});

afterEach(() => {
  cancelChatGptSignIn();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("ChatGPT sign-in", () => {
  it("reads sbx's listener and state from its page, and refuses a page it could not finish", () => {
    expect(callbackOf(page())).toEqual({ port: 1455, path: "/auth/callback", state: "st-1" });
    expect(callbackOf(page("st-1", "https%3A%2F%2Fevil.example%2Fcb"))).toBeNull();
    expect(callbackOf(page("st-1", "http%3A%2F%2Fother.example%3A1455%2Fcb"))).toBeNull();
    expect(callbackOf("https://auth.openai.com/oauth/authorize?state=x")).toBeNull();
  });

  it("takes only this sign-in's return address, and keeps only its query", () => {
    const expected = { port: 1455, path: "/auth/callback", state: "st-1" };
    expect(callbackQuery("  http://localhost:1455/auth/callback?code=c-1&scope=x&state=st-1 ", expected)).toBe("?code=c-1&scope=x&state=st-1");
    expect(callbackQuery("http://127.0.0.1:1455/auth/callback?error=access_denied&state=st-1", expected)).toBe("?error=access_denied&state=st-1");
    expect(() => callbackQuery("localhost:1455/auth/callback?code=c", expected)).toThrow(/address bar|return address/);
    expect(() => callbackQuery("http://evil.example:1455/auth/callback?code=c&state=st-1", expected)).toThrow(/not the sign-in's return address/);
    expect(() => callbackQuery("http://localhost:1456/auth/callback?code=c&state=st-1", expected)).toThrow(/not the sign-in's return address/);
    expect(() => callbackQuery("http://localhost:1455/other?code=c&state=st-1", expected)).toThrow(/not the sign-in's return address/);
    expect(() => callbackQuery("http://localhost:1455/auth/callback?code=c&state=old", expected)).toThrow(/another sign-in/);
    expect(() => callbackQuery("http://localhost:1455/auth/callback?state=st-1", expected)).toThrow(/no sign-in result/);
  });

  it("shows OpenAI's page, hands sbx the pasted query on loopback, and follows the sign-in to the end", async () => {
    const child = fakeSbx();
    const spawn = vi.fn(() => child as never);
    const starting = startChatGptSignIn(spawn);
    child.stdout.emit("data", Buffer.from(PROMPT));
    const view = await starting;
    expect(view).toMatchObject({ state: "waiting", url: page(), error: null });
    // One at a time.
    expect(await startChatGptSignIn(spawn)).toMatchObject({ id: view.id, state: "waiting" });
    expect(spawn).toHaveBeenCalledTimes(1);

    // A wrong address is refused before anything is sent, and the sign-in keeps waiting.
    const deliver = vi.fn(async () => {
      child.emit("close", 0);
    });
    await expect(finishChatGptSignIn("http://localhost:1455/auth/callback?code=c&state=old", deliver)).rejects.toThrow(/another sign-in/);
    expect(deliver).not.toHaveBeenCalled();
    expect(chatGptSignInView()).toMatchObject({ state: "waiting" });

    const done = await finishChatGptSignIn("http://localhost:1455/auth/callback?code=c-1&state=st-1", deliver);
    expect(deliver).toHaveBeenCalledWith("http://127.0.0.1:1455/auth/callback?code=c-1&state=st-1");
    expect(done).toMatchObject({ id: view.id, state: "done", error: null });
    await expect(finishChatGptSignIn("http://localhost:1455/auth/callback?code=c-1&state=st-1", deliver)).rejects.toThrow(/No ChatGPT sign-in is waiting/);
  });

  it("delivers the address to sbx's listener and reports sbx's error", async () => {
    // A stand-in for sbx's listener on a free loopback port, answering as sbx does.
    const hits: string[] = [];
    const server: Server = createServer((request, response) => {
      hits.push(request.url ?? "");
      response.statusCode = request.url?.includes("state=st-1") ? 200 : 400;
      response.end("Authorization received.");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const child = fakeSbx();
      const starting = startChatGptSignIn(() => child as never);
      child.stdout.emit("data", Buffer.from(`Open this URL to sign in to Codex OAuth:\n${page("st-1", `http%3A%2F%2Flocalhost%3A${port}%2Fauth%2Fcallback`)}\n`));
      await starting;
      const finishing = finishChatGptSignIn(`http://localhost:${port}/auth/callback?code=bogus&state=st-1`);
      await vi.waitFor(() => expect(hits).toEqual(["/auth/callback?code=bogus&state=st-1"]));
      child.stderr.emit("data", Buffer.from("error: start oauth flow: exchange oauth code for token: token request failed: status=401\n"));
      child.emit("close", 1);
      expect(await finishing).toMatchObject({ state: "failed", error: "start oauth flow: exchange oauth code for token: token request failed: status=401" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("cancels, ends a sign-in nobody finishes, and refuses a page it could not finish", async () => {
    const cancelled = fakeSbx();
    const waiting = startChatGptSignIn(() => cancelled as never);
    expect(cancelChatGptSignIn()).toBe(true);
    expect(await waiting).toMatchObject({ state: "cancelled" });
    expect(cancelled.kill).toHaveBeenCalled();
    expect(cancelChatGptSignIn()).toBe(false);

    vi.useFakeTimers();
    const slow = fakeSbx();
    const started = startChatGptSignIn(() => slow as never);
    slow.stdout.emit("data", Buffer.from(PROMPT));
    await started;
    vi.advanceTimersByTime(CHATGPT_SIGN_IN_TIMEOUT_MS);
    expect(chatGptSignInView()).toMatchObject({ state: "failed", error: expect.stringMatching(/within 15 minutes/) });
    expect(slow.kill).toHaveBeenCalled();
    vi.useRealTimers();

    const odd = fakeSbx();
    const refused = startChatGptSignIn(() => odd as never);
    odd.stdout.emit("data", Buffer.from(`Open this URL:\n${page("st-1", "https%3A%2F%2Fevil.example%2Fcb")}\n`));
    expect(await refused).toMatchObject({ state: "failed", error: expect.stringMatching(/does not know how to finish/) });
    expect(odd.kill).toHaveBeenCalled();
  });

  it("runs sbx secret set --oauth -f without a display, through the state link, and signs out globally", async () => {
    const script = join(root, "fake-sbx");
    const out = join(root, "sign-in-env");
    writeFileSync(script, `#!/bin/sh\necho "args=$*|display=\${DISPLAY-unset}|nobrowser=$SBX_NO_BROWSER_OPEN|state=$XDG_STATE_HOME" > "${out}"\n`, { mode: 0o755 });
    vi.stubEnv("DISPLAY", ":0");
    try {
      const child = sbxChatGptSpawner(paths, script)();
      await new Promise((resolve) => child.on("close", resolve));
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(out, "utf8").trim()).toBe(`args=secret set openai --oauth -f|display=unset|nobrowser=1|state=${paths.sbxStateLink}`);

    // Signs out only a sign-in: a global openai API key is left alone.
    const listing = (secret: string) => JSON.stringify({ secrets: [{ type: "service", name: "openai", scope: "global", secret }] });
    const sbxWith = (secret: string, calls: string[][], rm = 0) => async (args: string[]) => {
      calls.push(args);
      if (args[1] === "ls") return { code: 0, stdout: listing(secret), stderr: "" };
      return { code: rm, stdout: "", stderr: rm ? "error: boom" : "" };
    };
    const calls: string[][] = [];
    await signOutChatGpt(sbxWith("(oauth configured)", calls));
    expect(calls).toEqual([["secret", "ls", "--json"], ["secret", "rm", "openai", "-f"]]);
    const keyCalls: string[][] = [];
    await expect(signOutChatGpt(sbxWith("(stored)", keyCalls))).rejects.toThrow(/no ChatGPT sign-in/);
    expect(keyCalls).toEqual([["secret", "ls", "--json"]]);
    await expect(signOutChatGpt(sbxWith("(oauth configured)", [], 1))).rejects.toThrow();
  });

  it("waits for the whole page when the pipe splits it, and forgets an old failure on sign-out", async () => {
    const child = fakeSbx();
    const starting = startChatGptSignIn(() => child as never);
    const cut = PROMPT.indexOf("&state=") + 4;
    child.stdout.emit("data", Buffer.from(PROMPT.slice(0, cut)));
    expect(chatGptSignInView()).toMatchObject({ state: "waiting", url: null });
    child.stdout.emit("data", Buffer.from(PROMPT.slice(cut)));
    expect(await starting).toMatchObject({ state: "waiting", url: page() });

    child.stderr.emit("data", Buffer.from("error: start oauth flow: boom\n"));
    child.emit("close", 1);
    expect(chatGptSignInView()).toMatchObject({ state: "failed" });
    await signOutChatGpt(async (args) => ({
      code: 0,
      stdout: args[1] === "ls" ? JSON.stringify({ secrets: [{ type: "service", name: "openai", secret: "(oauth configured)" }] }) : "",
      stderr: "",
    }));
    expect(chatGptSignInView()).toBeNull();
  });
});
