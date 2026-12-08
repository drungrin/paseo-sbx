import { spawnSync } from "node:child_process";
import http, { type IncomingMessage } from "node:http";
import net from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessSummary, derivedAccess, endpointPath, tokenHeader, type AccessEntry } from "../shared/access";
import { hostRecordSchema, type HostRecord } from "../shared/hosts";
import { accessAvailability, accessEntries, modesOf, planEndpoint, resolveAccess, type AccessContext } from "../server/hosts/access";
import { baseUrlOf, guestProviders, piFiles, servicesOf } from "../server/hosts/agents";
import { daemonArgs, NOTICE_PREFIX } from "../server/hosts/daemon";
import { CredentialsUnreadable, frontToken, hostCredentialsFile, keepHostSecret, keptToken, readHostCredentials, redact, removeHostCredentials, writeHostCredentials } from "../server/hosts/credentials";
import { HostFront, injectionGate } from "../server/hosts/host-front";
import { injectionsOf } from "../server/hosts/kubernetes";
import { reconcileSandboxRules, sandboxRules } from "../server/hosts/network";
import { hostPaths, type HostPaths } from "../server/hosts/paths";
import { readRecord, upgradeRecord } from "../server/hosts/records";
import { catalogAgent } from "../shared/catalog";
import { mixOf } from "../server/hosts/agents";
import { frontRoutesLine, hostAgentsLine } from "../client/format";

const GATEWAY = { baseUrl: "http://127.0.0.1:8317/", token: "sk-gateway-real" };
const TOKEN = "fake-endpoint-token-0001";

function context(overrides: Partial<AccessContext> = {}): AccessContext & { signInsAsked: () => number } {
  let asked = 0;
  return {
    readGateway: () => GATEWAY,
    signIns: async () => {
      asked += 1;
      return [];
    },
    signInsAsked: () => asked,
    ...overrides,
  };
}

describe("access per agent", () => {
  it("gives an agent left out today's access: Claude the gateway when there is one, else its key", async () => {
    const { plan, gateway } = await resolveAccess(mixOf(["claude"]), undefined, context());
    expect(modesOf(plan)).toEqual({ claude: "gateway" });
    expect(gateway).toEqual(GATEWAY);
    expect(modesOf((await resolveAccess(mixOf(["claude"]), undefined, context({ readGateway: () => null }))).plan)).toEqual({ claude: "key" });
    // As before endpoints existed: unreadable Claude settings stop a host whose Claude takes the default.
    const broken = context({ readGateway: () => { throw new Error("settings.json is not valid JSON"); } });
    await expect(resolveAccess(mixOf(["claude"]), undefined, broken)).rejects.toThrow(/not valid JSON/);
    // Codex and the rest: their key (sbx then gives Codex the sign-in, if any), with no sign-in list asked.
    const quiet = context();
    expect(modesOf((await resolveAccess(mixOf(["codex", "antigravity"]), undefined, quiet)).plan)).toEqual({ codex: "key", antigravity: "key" });
    expect(quiet.signInsAsked()).toBe(0);
  });

  it("reads the Claude settings only for the gateway: a broken file no longer stops Claude's key or endpoint", async () => {
    const readGateway = vi.fn(() => {
      throw new Error("settings.json is not valid JSON");
    });
    const keyed = await resolveAccess(mixOf(["claude"]), { claude: { mode: "key" } }, context({ readGateway }));
    expect(modesOf(keyed.plan)).toEqual({ claude: "key" });
    const pointed = await resolveAccess(mixOf(["claude"]), { claude: { mode: "endpoint", url: "https://api.example.com", token: TOKEN } }, context({ readGateway }));
    expect(pointed.plan[0].mode).toBe("endpoint");
    expect(readGateway).not.toHaveBeenCalled();
    await expect(resolveAccess(mixOf(["claude"]), { claude: { mode: "gateway" } }, context({ readGateway: () => null }))).rejects.toThrow(/no gateway in the Claude settings/);
  });

  it("checks each mode against the agent and the instance's ChatGPT sign-in", async () => {
    const signed = context({ signIns: async () => ["openai"] });
    expect(modesOf((await resolveAccess(mixOf(["codex"]), { codex: { mode: "signin" } }, signed)).plan)).toEqual({ codex: "signin" });
    await expect(resolveAccess(mixOf(["codex"]), { codex: { mode: "key" } }, signed)).rejects.toThrow(/ChatGPT sign-in takes precedence over any key/);
    await expect(resolveAccess(mixOf(["codex"]), { codex: { mode: "signin" } }, context())).rejects.toThrow(/no ChatGPT sign-in/);
    // The gate (measured on sbx 0.55): a Codex endpoint wins over a global openai key or sign-in, so it is allowed next to either.
    expect(modesOf((await resolveAccess(mixOf(["codex"]), { codex: { mode: "endpoint", url: "https://api.example.com/v1", token: TOKEN } }, signed)).plan)).toEqual({ codex: "endpoint" });
    await expect(resolveAccess(mixOf(["pi"]), { pi: { mode: "gateway" } }, context())).rejects.toThrow(/Pi cannot use gateway access/);
    await expect(resolveAccess(mixOf(["pi"]), { codex: { mode: "key" } }, context())).rejects.toThrow(/codex is not one of this sandbox's agents/);
  });

  it("sends an HTTPS endpoint on a DNS name through sbx, and the rest through the host front", () => {
    const claude = catalogAgent("claude")!;
    const viaSbx = planEndpoint(claude, { mode: "endpoint", url: "https://API.example.com:8443/proxy", token: ` ${TOKEN} ` });
    expect(viaSbx).toMatchObject({ path: "sbx", token: TOKEN, auth: "bearer", header: "authorization", rule: "api.example.com:8443" });
    expect(viaSbx.placeholder).toMatch(/^sbx-cs-[0-9a-f]{32}$/);
    expect(planEndpoint(claude, { mode: "endpoint", url: "https://api.example.com", token: TOKEN }).rule).toBe("api.example.com:443");
    for (const url of ["http://api.example.com", "https://10.0.0.5", "http://127.0.0.1:4000", "https://localhost:8443", "http://host.docker.internal:4000", "https://[::1]:8443"]) {
      expect(endpointPath(new URL(url))).toBe("host");
    }
    // Through the front the token is optional (a local server without auth), and the front's own rule covers it.
    expect(planEndpoint(claude, { mode: "endpoint", url: "http://127.0.0.1:4000" })).toMatchObject({ path: "host", token: null, placeholder: null, rule: null });
  });

  it("refuses an endpoint sbx would refuse, or one missing what its agent needs", () => {
    const claude = catalogAgent("claude")!;
    const pi = catalogAgent("pi")!;
    const plan = (agent = claude, input: Record<string, unknown>) => () => planEndpoint(agent, { mode: "endpoint", url: "https://api.example.com", ...input } as never);
    expect(plan(claude, {})).toThrow(/needs its token/);
    expect(plan(claude, { token: "short" })).toThrow(/at least 8 characters/);
    expect(plan(claude, { token: "two\nlines-of-token" })).toThrow(/one line/);
    expect(plan(claude, { url: "http://127.0.0.1:4000", token: "\u201cabc12345\u201d" })).toThrow(/visible ASCII/);
    expect(plan(claude, { url: "https://user:pw@api.example.com", token: TOKEN })).toThrow(/carries a credential/);
    expect(plan(claude, { url: "https://api.example.com/?key=x", token: TOKEN })).toThrow(/no query/);
    expect(plan(claude, { url: "ftp://api.example.com", token: TOKEN })).toThrow(/http\(s\)/);
    expect(plan(claude, { url: "not a url", token: TOKEN })).toThrow(/not a URL/);
    expect(plan(claude, { token: TOKEN, apiType: "openai-completions" })).toThrow(/Only Pi/);
    expect(plan(pi, { token: TOKEN, auth: "api-key" })).toThrow(/Only Claude Code/);
    expect(plan(pi, { token: TOKEN, model: "m" })).toThrow(/API type/);
    expect(plan(pi, { token: TOKEN, apiType: "openai-completions" })).toThrow(/model id/);
    expect(plan(pi, { token: TOKEN, apiType: "openai-completions", model: "two words" })).toThrow(/one word/);
    expect(plan(pi, { token: TOKEN, apiType: "anthropic-messages", model: "m-1" })()).toMatchObject({ header: "x-api-key", model: "m-1" });
  });

  it("keeps a recorded endpoint on Recreate: an HTTPS one needs its token again, the front's keeps the one on this host", async () => {
    const recorded: AccessEntry[] = [
      { id: "claude", mode: "endpoint", url: "https://api.example.com/", auth: "api-key", apiType: null, model: "m", token: "sbx", placeholder: "sbx-cs-old", rule: "api.example.com:443" },
      { id: "codex", mode: "endpoint", url: "http://127.0.0.1:4000/v1", auth: null, apiType: null, model: null, token: "host", placeholder: null, rule: null },
    ];
    const stored = context({ recorded, storedToken: (id) => (id === "codex" ? "kept-host-token" : null) });
    await expect(resolveAccess(mixOf(["claude", "codex"]), undefined, stored)).rejects.toThrow(/Claude Code's endpoint token is not kept on this host/);
    // A copy kept on this host (`credentials.ts`) gives the HTTPS endpoint its token too, for that URL only.
    const copied = context({ recorded, storedToken: (id, url) => (url === "https://api.example.com/" ? `kept-${id}-token` : null) });
    const again = await resolveAccess(mixOf(["claude"]), undefined, copied);
    expect(again.plan[0].endpoint).toMatchObject({ path: "sbx", token: "kept-claude-token" });
    const { plan } = await resolveAccess(mixOf(["claude", "codex"]), { claude: { mode: "endpoint", url: "https://api.example.com/", token: TOKEN, auth: "api-key", model: "m" } }, stored);
    expect(plan.map(({ mode, endpoint }) => [mode, endpoint?.token])).toEqual([["endpoint", TOKEN], ["endpoint", "kept-host-token"]]);
    expect(plan[0].endpoint!.placeholder).not.toBe("sbx-cs-old");
    // Another URL does not take the old one's token; another mode drops the endpoint.
    const moved = await resolveAccess(mixOf(["codex"]), { codex: { mode: "endpoint", url: "http://127.0.0.1:5000/v1" } }, stored);
    expect(moved.plan[0].endpoint!.token).toBeNull();
    expect(modesOf((await resolveAccess(mixOf(["codex"]), { codex: { mode: "key" } }, stored)).plan)).toEqual({ codex: "key" });
  });

  it("keeps the front's token for the same endpoint written another way, and refuses one no longer stored", async () => {
    const recorded: AccessEntry[] = [{ id: "codex", mode: "endpoint", url: "http://127.0.0.1:4000/", auth: null, apiType: null, model: null, token: "host", placeholder: null, rule: null }];
    const stored = context({ recorded, storedToken: () => "kept-host-token" });
    const same = await resolveAccess(mixOf(["codex"]), { codex: { mode: "endpoint", url: " http://127.0.0.1:4000 " } }, stored);
    expect(same.plan[0].endpoint!.token).toBe("kept-host-token");
    const lost = context({ recorded, storedToken: () => null });
    await expect(resolveAccess(mixOf(["codex"]), undefined, lost)).rejects.toThrow(/no longer stored on this host: give it again/);
    await expect(resolveAccess(mixOf(["codex"]), { codex: { mode: "endpoint", url: "http://127.0.0.1:4000" } }, lost)).rejects.toThrow(/no longer stored/);
    const given = await resolveAccess(mixOf(["codex"]), { codex: { mode: "endpoint", url: "http://127.0.0.1:4000", token: TOKEN } }, lost);
    expect(given.plan[0].endpoint!.token).toBe(TOKEN);
  });

  it("records the mode B got and where each token lives, never a token", async () => {
    const { plan } = await resolveAccess(
      mixOf(["codex", "antigravity"]),
      { antigravity: { mode: "endpoint", url: "http://127.0.0.1:4000", token: TOKEN, model: "gemini-x" } },
      context(),
    );
    const entries = accessEntries(plan, { openai: "oauth" });
    expect(entries).toEqual([
      { id: "codex", mode: "signin", url: null, auth: null, apiType: null, model: null, token: null, placeholder: null, rule: null, derived: false },
      { id: "antigravity", mode: "endpoint", url: "http://127.0.0.1:4000/", auth: null, apiType: null, model: "gemini-x", token: "host", placeholder: null, rule: null, derived: false },
    ]);
    expect(JSON.stringify(entries)).not.toContain(TOKEN);
    expect(accessSummary(entries[1])).toBe("Endpoint · 127.0.0.1:4000 · token kept on this host · model gemini-x");
    expect(servicesOf(mixOf(["codex", "antigravity"]), modesOf(plan))).toEqual(["openai"]);
  });

  it("tells the cards which modes this instance offers, and each agent's default", () => {
    const agents = mixOf(["claude", "codex"]);
    expect(accessAvailability(agents, { present: false, error: null }, ["openai"])).toEqual([
      {
        id: "claude",
        modes: [
          { mode: "gateway", available: false, reason: "there is no gateway in the Claude settings on this host" },
          { mode: "endpoint", available: true, reason: null },
          { mode: "key", available: true, reason: null },
        ],
        defaultMode: "key",
      },
      {
        id: "codex",
        modes: [
          { mode: "signin", available: true, reason: null },
          { mode: "key", available: false, reason: "the instance's ChatGPT sign-in takes precedence over any key" },
          { mode: "endpoint", available: true, reason: null },
        ],
        defaultMode: "signin",
      },
    ]);
  });
});

describe("old records", () => {
  it("work out each agent's access from what they kept", () => {
    expect(derivedAccess({ workload: "w", mix: [{ id: "claude" }, { id: "codex" }], routes: [{ kind: "claude-gateway" }] }).map((entry) => [entry.id, entry.mode])).toEqual([
      ["claude", "gateway"],
      ["codex", "key"],
    ]);
    expect(derivedAccess({ workload: null, gatewayBaseUrl: "http://172.17.0.1:8317/" }).map((entry) => [entry.id, entry.mode])).toEqual([["claude", "gateway"]]);
    expect(derivedAccess({ workload: "w", mix: [{ id: "pi" }] }).map((entry) => entry.mode)).toEqual(["key"]);
    const old = { name: "paseo-host-app-0123abcd", state: "active", workload: "w", mix: [{ id: "claude", ref: "r", version: "1" }], routes: [{ name: "claude", kind: "claude-gateway" }] };
    expect((upgradeRecord(old) as { access: AccessEntry[] }).access.map((entry) => [entry.mode, entry.derived])).toEqual([["gateway", true]]);
    // A record that has it keeps it as written.
    expect((upgradeRecord({ ...old, access: [] }) as { access: unknown[] }).access).toEqual([]);
  });
});

describe("B's endpoints", () => {
  const entry = (id: string, fields: Partial<AccessEntry>): AccessEntry => ({ id, mode: "endpoint", url: "https://api.example.com/", auth: null, apiType: null, model: null, token: "sbx", placeholder: "sbx-cs-ph", rule: null, ...fields });
  const on = (ids: string[]) => ids.map((id) => ({ id, enabled: true, reason: null }));

  it("wires each agent's endpoint into B's providers", () => {
    const access = [
      entry("claude", { auth: "api-key", model: "claude-x" }),
      entry("antigravity", {}),
    ];
    const endpoints = { claude: { baseUrl: "https://api.example.com", token: "sbx-cs-ph" }, antigravity: { baseUrl: "http://host.docker.internal:41000/r/antigravity", token: "front-key" } };
    const providers = guestProviders(mixOf(["claude", "antigravity"]), on(["claude", "antigravity"]), access, endpoints);
    expect(providers.claude).toEqual({
      enabled: true,
      env: { ANTHROPIC_BASE_URL: "https://api.example.com", ANTHROPIC_API_KEY: "sbx-cs-ph" },
      models: [{ id: "claude-x", label: "claude-x", isDefault: true }],
    });
    expect(providers.antigravity).toEqual({ enabled: true, env: { GOOGLE_GEMINI_BASE_URL: "http://host.docker.internal:41000/r/antigravity", GEMINI_API_KEY: "front-key" } });
    // Bearer by default.
    expect(guestProviders(mixOf(["claude"]), on(["claude"]), [entry("claude", { auth: "bearer" })], endpoints).claude.env).toEqual({ ANTHROPIC_BASE_URL: "https://api.example.com", ANTHROPIC_AUTH_TOKEN: "sbx-cs-ph" });
  });

  it("makes Codex's endpoint a derived provider and turns the built-in Codex off", () => {
    const providers = guestProviders(mixOf(["codex"]), on(["codex"]), [entry("codex", { model: "gpt-x" })], { codex: { baseUrl: "https://api.example.com/v1", token: "sbx-cs-ph" } });
    expect(providers.codex).toEqual({ enabled: false });
    expect(providers["codex-endpoint"]).toEqual({
      enabled: true,
      extends: "codex",
      label: "Codex (endpoint)",
      env: { OPENAI_BASE_URL: "https://api.example.com/v1", OPENAI_API_KEY: "sbx-cs-ph" },
      models: [{ id: "gpt-x", label: "gpt-x", isDefault: true }],
    });
  });

  it("writes Pi's models.json provider and makes it Pi's default", () => {
    const access = [entry("pi", { apiType: "openai-completions", model: "m-1" })];
    const endpoints = { pi: { baseUrl: "https://api.example.com/v1", token: "sbx-cs-ph" } };
    expect(guestProviders(mixOf(["pi"]), on(["pi"]), access, endpoints).pi).toEqual({ enabled: true, models: [{ id: "paseo-sbx/m-1", label: "m-1", isDefault: true }] });
    const files = piFiles(access, endpoints)!;
    expect(files.settings).toEqual({ defaultProvider: "paseo-sbx", defaultModel: "m-1" });
    expect(files.models).toMatchObject({ providers: { "paseo-sbx": { baseUrl: "https://api.example.com/v1", api: "openai-completions", apiKey: "sbx-cs-ph", models: [{ id: "m-1" }] } } });
    expect(piFiles([], endpoints)).toBeNull();
  });

  it("sets Antigravity's modelProvider at every launch of B, only with its endpoint", () => {
    const record = hostRecordSchema.parse({ name: "paseo-host-app-0123abcd", source: "/s", branch: "main", staging: "/st", port: 1, registrationId: null, serverId: null, state: "active", error: null, createdAt: 1 });
    expect(daemonArgs(record, "/rt").at(-1)).not.toContain("modelProvider");
    const script = daemonArgs({ ...record, access: [entry("antigravity", {})] }, "/rt").at(-1)!;
    expect(script).toContain(`jq '.modelProvider = "gemini"'`);
    expect(script.indexOf("modelProvider")).toBeLessThan(script.indexOf("exec paseo daemon run"));
  });

  it("starts B with the VM user's login shell as SHELL, or bash, and 24-bit colour for its terminals", () => {
    const record = hostRecordSchema.parse({ name: "paseo-host-app-0123abcd", source: "/s", branch: "main", staging: "/st", port: 1, registrationId: null, serverId: null, state: "active", error: null, createdAt: 1, access: [] });
    const home = mkdtempSync(join(tmpdir(), "psbx-shell-"));
    try {
      const bin = join(home, ".local/bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "paseo"), '#!/bin/sh\n[ "$1 $2" = "daemon run" ] && echo "$SHELL $COLORTERM"\nexit 0\n', { mode: 0o755 });
      const run = () => spawnSync("sh", ["-c", daemonArgs(record, join(home, "rt")).at(-1)!], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" }).stdout.trim();
      writeFileSync(join(bin, "getent"), "#!/bin/sh\n[ \"$1 $2\" = \"passwd $(id -un)\" ] || exit 2\necho 'agent:x:1000:1000:agent:/home/agent:/bin/sh'\n", { mode: 0o755 });
      expect(run()).toBe("/bin/sh truecolor");
      // No entry, or a login shell that is not there: bash.
      writeFileSync(join(bin, "getent"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
      expect(run()).toBe("/bin/bash truecolor");
      writeFileSync(join(bin, "getent"), "#!/bin/sh\necho 'agent:x:1000:1000:agent:/home/agent:/nowhere/zsh'\n", { mode: 0o755 });
      expect(run()).toBe("/bin/bash truecolor");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports a failed modelProvider write as a notice and still starts B", () => {
    const record = hostRecordSchema.parse({ name: "paseo-host-app-0123abcd", source: "/s", branch: "main", staging: "/st", port: 1, registrationId: null, serverId: null, state: "active", error: null, createdAt: 1, access: [entry("antigravity", {})] });
    const home = mkdtempSync(join(tmpdir(), "psbx-agy-"));
    try {
      const bin = join(home, ".local/bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "jq"), "#!/bin/sh\necho 'jq: error' >&2\nexit 5\n", { mode: 0o755 });
      writeFileSync(join(bin, "paseo"), '#!/bin/sh\n[ "$1 $2" = "daemon run" ] && echo B-started\nexit 0\n', { mode: 0o755 });
      const ran = spawnSync("sh", ["-c", daemonArgs(record, join(home, "rt")).at(-1)!], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" });
      expect(ran.stdout.trim()).toBe("B-started");
      expect(ran.stderr).toContain(`${NOTICE_PREFIX}could not set Antigravity's modelProvider to gemini in ${home}/.gemini/antigravity-cli/settings.json (jq failed)`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("gives B an endpoint's URL without the slash a bare origin gets", () => {
    expect(baseUrlOf(new URL("https://api.example.com"))).toBe("https://api.example.com");
    expect(baseUrlOf(new URL("https://api.example.com/v1/"))).toBe("https://api.example.com/v1");
  });

  it("names each header an endpoint reads its token from", () => {
    expect(tokenHeader("claude", { auth: "bearer", apiType: null })).toBe("authorization");
    expect(tokenHeader("claude", { auth: "api-key", apiType: null })).toBe("x-api-key");
    expect(tokenHeader("antigravity", { auth: null, apiType: null })).toBe("x-goog-api-key");
    expect(tokenHeader("pi", { auth: null, apiType: "google-generative-ai" })).toBe("x-goog-api-key");
    expect(tokenHeader("pi", { auth: null, apiType: "openai-responses" })).toBe("authorization");
    expect(tokenHeader("codex", { auth: null, apiType: null })).toBe("authorization");
  });

  it("names the front's routes for its alert", () => {
    expect(frontRoutesLine({ routes: [{ name: "claude", kind: "claude-gateway" }, { name: "codex", kind: "endpoint" }] })).toBe("Claude's gateway and Codex's endpoint");
    expect(frontRoutesLine({ routes: [] })).toBe("The host front");
    const record = { workload: "w", mix: [{ id: "codex", ref: "r", version: "1" }], agents: on(["codex"]), access: [entry("codex", {})] };
    expect(hostAgentsLine(record)).toBe("Codex 1 · on · Endpoint · api.example.com · token hidden by sbx");
  });
});

describe("endpoint rules", () => {
  it("are the plugin's own: repository rules never remove them, even one the repository also lists", async () => {
    const listed = JSON.stringify({
      rules: [
        { scope: "sandbox:s", resource_type: "network", decision: "allow", resources: ["api.example.com:8443"] },
        { scope: "sandbox:s", resource_type: "network", decision: "allow", resources: ["old.example.com"] },
      ],
    });
    const plugin = { gateway: null, front: null, endpoints: ["api.example.com:8443"] };
    expect(sandboxRules(listed, "s", plugin)).toEqual([
      { resource: "api.example.com:8443", source: "endpoint" },
      { resource: "old.example.com", source: "repository" },
    ]);
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      return { code: 0, stdout: args[1] === "ls" ? listed : "", stderr: "" };
    };
    expect(await reconcileSandboxRules(run, "s", [], plugin)).toEqual({ added: [], removed: ["old.example.com"] });
    expect(calls.flat()).not.toContain("api.example.com:8443");
  });
});

describe("the front's endpoint routes", () => {
  let root: string;
  let paths: HostPaths;
  const closing: Array<() => unknown> = [];
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-endpoints-")));
    paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: root }, join(root, "home"));
  });
  afterEach(async () => {
    for (const close of closing.splice(0)) await close();
    rmSync(root, { recursive: true, force: true });
  });
  const NAME = "paseo-host-app-0123abcd";
  const KEY = "front-key-of-the-sandbox-0001";

  function listen(server: http.Server): Promise<number> {
    return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
  }
  function freePort(): Promise<number> {
    return new Promise((resolve) => {
      const server = net.createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address() as net.AddressInfo;
        server.close(() => resolve(port));
      });
    });
  }

  it("keeps a host's credentials in a file only this user reads, each token with its URL", () => {
    const url = "https://api.example.com/";
    writeHostCredentials(paths, NAME, { secrets: { github: "ghp-fake-0001" }, endpoints: { codex: { url, token: TOKEN } } });
    const file = hostCredentialsFile(paths, NAME);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(paths.root, "credentials")).mode & 0o777).toBe(0o700);
    const kept = readHostCredentials(paths, NAME);
    expect(keptToken(kept, "codex", "https://api.example.com")).toBe(TOKEN);
    // A token is reused only for the URL it was given for.
    expect(keptToken(kept, "codex", "https://other.example.com/")).toBeNull();
    expect(keptToken(kept, "pi", url)).toBeNull();
    expect(frontToken(paths, NAME, "codex", url)).toBe(TOKEN);
    keepHostSecret(paths, NAME, "openai", "sk-fake-0002");
    keepHostSecret(paths, NAME, "github", null);
    expect(readHostCredentials(paths, NAME)).toEqual({ secrets: { openai: "sk-fake-0002" }, endpoints: { codex: { url, token: TOKEN } } });
    removeHostCredentials(paths, NAME);
    expect(readHostCredentials(paths, NAME)).toEqual({ secrets: {}, endpoints: {} });
    writeHostCredentials(paths, NAME, { secrets: {}, endpoints: {} });
    expect(() => readFileSync(file)).toThrow();
  });

  it("reads the front's old token file as a copy, for the URL the record has, and drops it once the copy is written", () => {
    mkdirSync(join(paths.root, "endpoints"), { recursive: true });
    const legacy = join(paths.root, "endpoints", `${NAME}.json`);
    writeFileSync(legacy, JSON.stringify({ codex: TOKEN }));
    const kept = readHostCredentials(paths, NAME);
    expect(kept.endpoints).toEqual({ codex: { url: null, token: TOKEN } });
    expect(keptToken(kept, "codex", "http://127.0.0.1:4000/", "http://127.0.0.1:4000/")).toBe(TOKEN);
    expect(keptToken(kept, "codex", "http://127.0.0.1:5000/", "http://127.0.0.1:4000/")).toBeNull();
    writeHostCredentials(paths, NAME, kept);
    expect(() => readFileSync(legacy)).toThrow();
    expect(readHostCredentials(paths, NAME).endpoints.codex.token).toBe(TOKEN);
  });

  it("never takes a copy it cannot read for none kept", () => {
    mkdirSync(join(paths.root, "credentials"), { recursive: true });
    writeFileSync(hostCredentialsFile(paths, NAME), "{not json");
    expect(() => readHostCredentials(paths, NAME)).toThrow(CredentialsUnreadable);
    expect(frontToken(paths, NAME, "codex", "http://127.0.0.1:4000/")).toBeNull();
    writeFileSync(hostCredentialsFile(paths, NAME), JSON.stringify({ secrets: { github: 3 } }));
    expect(() => readHostCredentials(paths, NAME)).toThrow(/unexpected shape/);
  });

  it("redacts the values a command received from its output", () => {
    expect(redact("denied: sk-fake-0002 is invalid (sk-fake-0002)", ["sk-fake-0002", null])).toBe("denied: *** is invalid (***)");
    expect(redact("abc", ["ab"])).toBe("abc");
  });

  it("takes the key from x-goog-api-key and never forwards it", () => {
    const injection = { resolve: () => ({ url: new URL("http://e.example/"), headers: {} }) };
    const decided = injectionGate(
      { url: "/r/antigravity/v1beta/models/m:streamGenerateContent?alt=sse", headers: { host: "host.docker.internal:47000", "x-goog-api-key": KEY, "content-type": "application/json" } },
      47000,
      { token: KEY, secrets: [KEY], routes: new Map(), injections: new Map([["antigravity", injection]]) },
      "starting",
    );
    expect(decided).toMatchObject({ name: "antigravity", path: "/v1beta/models/m:streamGenerateContent?alt=sse", headers: { "content-type": "application/json" } });
  });

  it("forwards to the endpoint with its token in the protocol's header, Codex's /v1 not doubled", async () => {
    const seen: IncomingMessage[] = [];
    const endpoint = http.createServer((req, res) => {
      seen.push(req);
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const endpointPort = await listen(endpoint);
    closing.push(() => { endpoint.closeAllConnections(); endpoint.close(); });
    writeHostCredentials(paths, NAME, {
      secrets: {},
      endpoints: {
        codex: { url: `http://127.0.0.1:${endpointPort}/v1`, token: TOKEN },
        // Kept before the URL was (the front's old file): it counts for the recorded one.
        antigravity: { url: null, token: "goog-token-0001" },
      },
    });
    const record = hostRecordSchema.parse({
      name: NAME, source: "/s", branch: "main", staging: "/st", port: 1, registrationId: null, serverId: null, state: "active", error: null, createdAt: 1,
      routes: [{ name: "codex", kind: "endpoint" }, { name: "antigravity", kind: "endpoint" }, { name: "pi", kind: "endpoint" }, { name: "claude", kind: "endpoint" }],
      access: [
        { id: "codex", mode: "endpoint", url: `http://127.0.0.1:${endpointPort}/v1`, token: "host" },
        { id: "antigravity", mode: "endpoint", url: `http://127.0.0.1:${endpointPort}/gemini`, token: "host" },
        { id: "pi", mode: "endpoint", url: `http://127.0.0.1:${endpointPort}/`, apiType: "openai-completions", model: "m", token: "none" },
        { id: "claude", mode: "endpoint", url: `http://127.0.0.1:${endpointPort}/`, auth: "bearer", token: "host" },
      ],
    });
    const injections = injectionsOf(record, () => null, () => undefined, (id) => frontToken(paths, NAME, id, record.access.find((entry) => entry.id === id)?.url ?? null));
    expect(injections.get("claude")!.resolve()).toEqual({ error: "the claude endpoint's token is missing on this host: Recreate the host with it" });
    const port = await freePort();
    const front = new HostFront(port);
    await front.listen();
    closing.push(() => front.close());
    front.configure({ token: KEY, secrets: [KEY], routes: new Map(), injections });
    const ask = (path: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers: { host: `host.docker.internal:${port}`, ...headers } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        req.end("{}");
      });
    // Paseo gives Codex `<route>/v1`: the endpoint's own `/v1` is not added again.
    expect(await ask("/r/codex/v1/responses", { authorization: `Bearer ${KEY}` })).toBe(200);
    expect(await ask("/r/antigravity/v1beta/models/m:generateContent", { "x-goog-api-key": KEY })).toBe(200);
    expect(await ask("/r/pi/chat/completions", { authorization: `Bearer ${KEY}` })).toBe(200);
    expect(seen.map((req) => req.url)).toEqual(["/v1/responses", "/gemini/v1beta/models/m:generateContent", "/chat/completions"]);
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[1].headers["x-goog-api-key"]).toBe("goog-token-0001");
    expect(seen[1].headers.authorization).toBeUndefined();
    // No token: nothing added, and the front key never leaves.
    expect(seen[2].headers.authorization).toBeUndefined();
    for (const req of seen) expect(JSON.stringify(req.headers)).not.toContain(KEY);
  });
});

describe("records", () => {
  it("read an old record from disk with its access worked out", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-old-")));
    try {
      const paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: root }, join(root, "home"));
      const record: Partial<HostRecord> & Record<string, unknown> = {
        name: "paseo-host-app-0123abcd", source: "/s", branch: "main", staging: "/st", port: 1, registrationId: null, serverId: null, state: "active", error: null, createdAt: 1,
        workload: "w", mix: [{ id: "claude", ref: "r", version: "1" }, { id: "codex", ref: "r", version: "1" }],
      };
      mkdirSync(paths.recordsDir, { recursive: true });
      writeFileSync(join(paths.recordsDir, `${record.name}.json`), JSON.stringify(record));
      expect(readRecord(paths, record.name as string)!.access.map((entry) => [entry.id, entry.mode])).toEqual([["claude", "key"], ["codex", "key"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
