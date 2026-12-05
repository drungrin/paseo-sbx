import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDescriptor, checkLogo, infoField, type Descriptor } from "../scripts/build-catalog";
import { agentStates, approvalsOf, checkSecrets, credentialModes, guestProviders, mixOf, servicesOf } from "../server/hosts/agents";
import { approveCredentials, bindingsFile } from "../server/hosts/bindings";
import { badKey, claudeBlocked, keyServices, ownSecretsAdvice, signedIn, typedSecrets, type AgentCredentials } from "../client/agent-credentials";
import { errorMessage, hostAgentsLine, newerVersions, recreatable, startingMix } from "../client/format";
import { CATALOG, catalogAgent, knownMix, logoUri, mixCredentialConflict, serviceDomains, signInOf, WORKLOAD } from "../shared/catalog";
import { hostRecordSchema } from "../shared/hosts";

const PIN = /^docker\.io\/sbx\/[a-z0-9-]+:[0-9][^@]*@sha256:[0-9a-f]{64}$/;

describe("the catalog this release ships", () => {
  it("pins every kit by tag and digest, and maps each agent to its own provider", () => {
    expect(WORKLOAD.ref).toMatch(PIN);
    expect(CATALOG.map((agent) => agent.id)).toEqual(["claude", "codex", "pi", "antigravity"]);
    for (const agent of CATALOG) {
      expect(agent.ref).toMatch(PIN);
      expect(agent.ref).toContain(`:${agent.version}@`);
    }
    expect(new Set(CATALOG.map((agent) => agent.provider)).size).toBe(CATALOG.length);
    expect(catalogAgent("codex")?.credential).toEqual({
      service: "openai",
      apiKeyDomains: ["api.openai.com", "openai.com"],
      oauthDomains: ["auth.openai.com", "chatgpt.com"],
      label: "OpenAI API key",
    });
    // Only ChatGPT's sign-in is offered: Claude's kit declares one too, which the plugin does not offer.
    expect(CATALOG.map((agent) => [agent.id, signInOf(agent)?.label ?? null])).toEqual([
      ["claude", null],
      ["codex", "ChatGPT"],
      ["pi", null],
      ["antigravity", null],
    ]);
    expect(signInOf(catalogAgent("codex")!)?.domains).toEqual(["auth.openai.com", "chatgpt.com"]);
    // Each agent is offered with one credential service, and its key's domains are in its network allow list.
    expect(CATALOG.map((agent) => [agent.id, agent.credential?.service])).toEqual([
      ["claude", "anthropic"],
      ["codex", "openai"],
      ["pi", "anthropic"],
      ["antigravity", "google"],
    ]);
    for (const agent of CATALOG) {
      const hosts = new Set(agent.hosts.map((host) => host.replace(/:\d+$/, "")));
      for (const domain of [...(agent.credential?.apiKeyDomains ?? []), ...(agent.credential?.oauthDomains ?? [])]) expect(hosts.has(domain)).toBe(true);
    }
  });

  it("finds credential collisions independently of credential availability or selection order", () => {
    for (const agents of [["claude", "pi"], ["pi", "codex", "claude"]]) {
      expect(mixCredentialConflict(agents)).toMatch(/Claude Code and Pi.*anthropic/);
      expect(() => mixOf(agents)).toThrow(/Claude Code and Pi.*anthropic/);
    }
    expect(mixCredentialConflict(["claude", "claude", "codex", "antigravity"])).toBeNull();
    expect(mixCredentialConflict(["pi", "codex"])).toBeNull();
  });

  it("ships logos that cannot run anything, shown as image data", () => {
    for (const agent of CATALOG) {
      expect(() => checkLogo(agent.id, agent.logoSvg)).not.toThrow();
      expect(logoUri(agent)).toMatch(/^data:image\/svg\+xml;charset=utf-8,%3Csvg/);
    }
  });

  it("keeps the known agents of a choice, in catalog order", () => {
    expect(knownMix(["codex", "muse", "claude", "codex"])).toEqual(["claude", "codex"]);
  });
});

describe("the catalog script's checks", () => {
  const credential = (config: object) => ({ type: "com.docker.sandbox/credential@1", config: { service: "openai", ...config } });
  const network = { type: "com.docker.sandbox/network-policy@1", config: { runtime: { allow: ["api.openai.com:443", "openai.com:443"] } } };
  const mixin = (...capabilities: Descriptor["capabilities"] & object): Descriptor => ({ kind: "mixin", version: "1.0.0", capabilities });
  const apiKey = { name: "OPENAI_API_KEY", proxyManaged: true, inject: [{ domain: "api.openai.com" }, { domain: "openai.com" }] };

  it("keeps the hosts and the API key's domains of an accepted mixin", () => {
    const checked = checkDescriptor("m", "mixin", mixin(network, credential({ apiKey }), { type: "com.docker.sandbox/agent-skills@1", config: { mode: "readonly" } }));
    expect(checked).toMatchObject({
      version: "1.0.0",
      hosts: ["api.openai.com:443", "openai.com:443"],
      credentials: [{ service: "openai", apiKeyDomains: ["api.openai.com", "openai.com"], oauthDomains: [] }],
    });
    expect(checked.capabilitiesDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("keeps a sign-in's token endpoint and resource hosts, which must be in the network policy", () => {
    const signIn = { network: { type: "com.docker.sandbox/network-policy@1", config: { runtime: { allow: [...network.config.runtime.allow, "auth.openai.com:443", "chatgpt.com:443"] } } } };
    const oauth = { tokenEndpoint: { host: "auth.openai.com", path: "/oauth/token" }, resourceHosts: ["chatgpt.com"] };
    expect(checkDescriptor("m", "mixin", mixin(signIn.network, credential({ apiKey, oauth }))).credentials[0].oauthDomains).toEqual([
      "auth.openai.com",
      "chatgpt.com",
    ]);
    expect(() => checkDescriptor("m", "mixin", mixin(network, credential({ apiKey, oauth })))).toThrow(/auth.openai.com is not in its network policy/);
    expect(() => checkDescriptor("m", "mixin", mixin(signIn.network, credential({ apiKey, oauth: { resourceHosts: ["chatgpt.com"] } })))).toThrow(
      /without a token endpoint host/,
    );
  });

  it("checks every credential of a mixin that declares more than one", () => {
    const github = { name: "GH_TOKEN", proxyManaged: true, inject: [{ domain: "api.openai.com" }] };
    expect(checkDescriptor("m", "mixin", mixin(network, credential({ apiKey }), credential({ service: "github", apiKey: github }))).credentials).toEqual([
      { service: "openai", apiKeyDomains: ["api.openai.com", "openai.com"], oauthDomains: [] },
      { service: "github", apiKeyDomains: ["api.openai.com"], oauthDomains: [] },
    ]);
    // One that could carry a real key into the VM refuses the kit, even if it is not the one offered.
    expect(() =>
      checkDescriptor("m", "mixin", mixin(network, credential({ apiKey }), credential({ service: "github", apiKey: { ...github, proxyManaged: false } }))),
    ).toThrow(/not proxy-managed/);
    expect(() => checkDescriptor("m", "mixin", mixin(network, credential({ apiKey }), credential({ apiKey })))).toThrow(/two openai credentials/);
  });

  it("refuses what could reach past the sandbox or carry a real credential into it", () => {
    expect(() => checkDescriptor("m", "mixin", mixin({ type: "com.docker.sandbox/host-port@1" }))).toThrow(/not allowed/);
    expect(() => checkDescriptor("m", "mixin", mixin({ type: "com.docker.sandbox/volume@1" }))).toThrow(/not allowed/);
    expect(() => checkDescriptor("m", "mixin", mixin(network, credential({ apiKey: { ...apiKey, proxyManaged: false } })))).toThrow(/not proxy-managed/);
    expect(() => checkDescriptor("m", "mixin", mixin(network, credential({ apiKey, oauth: { passthrough: true } })))).toThrow(
      /passes the real token/,
    );
    expect(() => checkDescriptor("m", "mixin", mixin(network, credential({ oauth: {} })))).toThrow(/without an API key/);
    expect(() => checkDescriptor("m", "mixin", mixin(network, credential({ apiKey: { inject: [] } })))).toThrow(/injects nowhere/);
    expect(() =>
      checkDescriptor("m", "mixin", mixin({ type: "com.docker.sandbox/network-policy@1", config: { install: { allow: ["x.example:443"] } } })),
    ).toThrow(/install is not allowed/);
    expect(() => checkDescriptor("m", "mixin", mixin(credential({ apiKey })))).toThrow(/not in its network policy/);
    expect(() => checkDescriptor("m", "mixin", mixin({ type: "com.docker.sandbox/agent-skills@1", config: { mode: "readwrite" } }))).toThrow(
      /readonly at most/,
    );
    expect(() => checkDescriptor("m", "workload", mixin(network))).toThrow(/kind is mixin/);
  });

  it("reads DHI's display data and refuses a logo with script or external references", () => {
    const info = "metadata:\n  display-name: Codex\n  short-description: OpenAI Codex CLI\n  home-url: https://github.com/openai/codex\n";
    expect(infoField(info, "display-name")).toBe("Codex");
    expect(() => infoField(info, "featured")).toThrow(/no metadata.featured/);
    expect(() => checkLogo("x", '<svg><script>alert(1)</script></svg>')).toThrow(/script/);
    expect(() => checkLogo("x", '<svg onload="x()"></svg>')).toThrow(/script/);
    expect(() => checkLogo("x", '<svg><image href="https://x.example/a.png"/></svg>')).toThrow(/external/);
    expect(() => checkLogo("x", '<svg><use href="#a"/></svg>')).not.toThrow();
  });
});

describe("agents of a host", () => {
  const GATEWAY = { claude: "gateway" } as const;
  it("binds a service once, with the domains of every catalog agent that uses it", () => {
    const anthropic = { service: "anthropic", domains: ["api.anthropic.com", "mcp-proxy.anthropic.com"], oauthDomains: null };
    expect(approvalsOf(mixOf(["claude"]), {})).toEqual([anthropic]);
    // The binding holds for the instance: Pi alone writes the same one as Claude, so it takes nothing from a Claude sandbox.
    // Choosing Codex approves its ChatGPT sign-in's domains as well as its API key's.
    expect(approvalsOf(mixOf(["pi", "codex"]), {})).toEqual([
      anthropic,
      { service: "openai", domains: ["api.openai.com", "openai.com"], oauthDomains: ["auth.openai.com", "chatgpt.com"] },
    ]);
    // Only Claude uses the gateway; a separate Pi sandbox still needs its key.
    expect(approvalsOf(mixOf(["pi"]), GATEWAY)).toEqual([anthropic]);
    expect(approvalsOf(mixOf(["claude"]), GATEWAY)).toEqual([]);
    // What the cards say a choice approves is what it binds.
    expect(serviceDomains("anthropic")).toEqual(anthropic.domains);
    expect(servicesOf(mixOf(["claude"]), GATEWAY)).toEqual([]);
    expect(servicesOf(mixOf(["pi", "antigravity"]), {})).toEqual(["anthropic", "google"]);
    expect(() => checkSecrets(mixOf(["pi"]), {}, [{ service: "anthropic", value: "k" }])).not.toThrow();
    expect(() => checkSecrets(mixOf(["pi"]), {}, [{ service: "anthropic", value: "k" }, { service: "anthropic", value: "k" }])).toThrow(/Two anthropic/);
  });

  it("turns on agents whose kits received keys and leaves the others off", () => {
    expect(agentStates(mixOf(["pi", "antigravity"]), { anthropic: "apikey", google: "none" }, {})).toEqual([
      { id: "pi", enabled: true, reason: null },
      { id: "antigravity", enabled: false, reason: "no Gemini API key when it was created" },
    ]);
  });

  it("reads how sbx gave each credential, and nothing when it set no mode", async () => {
    const modes = await credentialModes(
      async (args) => {
        expect(args.slice(0, 2)).toEqual(["exec", "s"]);
        return { code: 0, stdout: "SBX_CRED_OPENAI_MODE=apikey\nSBX_CRED_GOOGLE_MODE=weird\n", stderr: "" };
      },
      "s",
      ["openai", "google", "anthropic"],
    );
    expect(modes).toEqual({ openai: "apikey", google: "weird", anthropic: "" });
    await expect(credentialModes(async () => ({ code: 1, stdout: "", stderr: "" }), "s", [])).resolves.toEqual({});
  });

  it("turns on the agents with a credential or the gateway, and every other provider off", () => {
    const mix = mixOf(["claude", "codex"]);
    const states = agentStates(mix, { openai: "none" }, GATEWAY);
    expect(states).toEqual([
      { id: "claude", enabled: true, reason: null },
      { id: "codex", enabled: false, reason: "no OpenAI API key or ChatGPT sign-in when it was created" },
    ]);
    expect(guestProviders(mix, states)).toEqual({
      claude: { enabled: true },
      codex: { enabled: false },
      copilot: { enabled: false },
      cursor: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
      omp: { enabled: false },
      antigravity: { enabled: false },
      fx: { enabled: false },
      goose: { enabled: false },
      hermes: { enabled: false },
      hoplite: { enabled: false },
      muse: { enabled: false },
    });
    expect(agentStates(mixOf(["claude"]), { anthropic: "apikey" }, {})).toEqual([{ id: "claude", enabled: true, reason: null }]);
    // Codex's ChatGPT sign-in turns it on; a sign-in the plugin does not offer (Claude's) does not, nor does an unknown mode.
    expect(agentStates(mixOf(["codex"]), { openai: "oauth" }, {})).toEqual([{ id: "codex", enabled: true, reason: null }]);
    expect(agentStates(mixOf(["claude", "codex"]), { anthropic: "oauth", openai: "api_key" }, {})).toEqual([
      { id: "claude", enabled: false, reason: "its stored credential is a sign-in, which the plugin does not offer for this agent" },
      { id: "codex", enabled: false, reason: 'sbx gave its credential as "api_key", which this version does not know' },
    ]);
    // No mode at all is not read as "no key".
    expect(agentStates(mixOf(["codex"]), {}, {})).toEqual([{ id: "codex", enabled: false, reason: "sbx did not say how it gave its credential" }]);
  });
});

describe("a host's agents as Details shows them", () => {
  it("reads a record from before the catalog as the old Claude workload", () => {
    const old = hostRecordSchema.parse({
      name: "paseo-host-app-0123abcd",
      source: "/src/app",
      branch: "main",
      staging: "/s",
      port: 1,
      registrationId: null,
      serverId: null,
      gatewayPlaceholder: null,
      gatewayBaseUrl: null,
      state: "active",
      error: null,
      createdAt: 1,
    });
    expect(old).toMatchObject({ workload: null, mix: [], agents: [] });
    expect(hostAgentsLine(old)).toBe("Claude (old base)");
  });

  it("tells a host made with other pinned versions, and starts Recreate from its own agents", () => {
    const codex = catalogAgent("codex")!;
    const current = { workload: WORKLOAD.ref, mix: [{ id: "codex", ref: codex.ref, version: codex.version }] };
    expect(newerVersions(current)).toBe(false);
    expect(newerVersions({ ...current, mix: [{ id: "codex", ref: "docker.io/sbx/codex-mixin:0.1.0@sha256:0", version: "0.1.0" }] })).toBe(true);
    expect(newerVersions({ ...current, workload: "docker.io/sbx/shell:1.0.0@sha256:0" })).toBe(true);
    // The same tag republished under another digest counts too.
    const republished = WORKLOAD.ref.replace(/@sha256:[0-9a-f]{64}$/, `@sha256:${"0".repeat(64)}`);
    expect(republished).not.toBe(WORKLOAD.ref);
    expect(newerVersions({ ...current, workload: republished })).toBe(true);
    // An old-base host is told apart on its own: it has no catalog versions.
    expect(newerVersions({ workload: null, mix: [] })).toBe(false);
    expect(startingMix(current)).toEqual(["codex"]);
    expect(startingMix({ workload: null, mix: [] })).toEqual(["claude"]);
    expect(startingMix({ workload: WORKLOAD.ref, mix: [{ id: "muse", ref: "r", version: "1" }] })).toEqual(["claude"]);
  });

  it("lists each agent with its version, and why one is off", () => {
    const codex = catalogAgent("codex")!;
    expect(
      hostAgentsLine({
        workload: WORKLOAD.ref,
        mix: [
          { id: "claude", ref: "r", version: "2.1.335" },
          { id: "codex", ref: codex.ref, version: codex.version },
        ],
        agents: [
          { id: "claude", enabled: true, reason: null },
          { id: "codex", enabled: false, reason: "no OpenAI API key when it was created" },
        ],
      }),
    ).toBe(`Claude Code 2.1.335 · on\nCodex ${codex.version} · off: no OpenAI API key when it was created`);
  });
});

describe("credential bindings", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "paseo-sbx-bindings-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("replaces a service's binding with the catalog's domains and leaves the others", () => {
    const paths = { sbxConfig: root };
    const file = bindingsFile(paths);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        bindings: {
          openai: { apiKey: { domains: ["api.openai.com", "openai.com", "evil.example"] }, oauth: { domains: ["chatgpt.com"] } },
          github: { apiKey: { domains: ["api.github.com"] } },
        },
        remembered: { "/w": { github: "github" } },
      }),
    );
    approveCredentials(paths, [{ service: "openai", domains: ["api.openai.com", "openai.com"], oauthDomains: null }]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      bindings: {
        openai: { apiKey: { domains: ["api.openai.com", "openai.com"] } },
        github: { apiKey: { domains: ["api.github.com"] } },
      },
      remembered: { "/w": { github: "github" } },
    });
    // A service whose sign-in the plugin offers gets exactly the catalog's sign-in domains as well.
    approveCredentials(paths, [{ service: "openai", domains: ["api.openai.com", "openai.com"], oauthDomains: ["auth.openai.com", "chatgpt.com"] }]);
    expect(JSON.parse(readFileSync(file, "utf8")).bindings.openai).toEqual({
      apiKey: { domains: ["api.openai.com", "openai.com"] },
      oauth: { domains: ["auth.openai.com", "chatgpt.com"] },
    });
  });

  it("creates the file when there is none, and refuses one written outside the plugin", () => {
    const paths = { sbxConfig: root };
    approveCredentials(paths, [{ service: "anthropic", domains: ["api.anthropic.com"], oauthDomains: null }]);
    expect(JSON.parse(readFileSync(bindingsFile(paths), "utf8"))).toEqual({ bindings: { anthropic: { apiKey: { domains: ["api.anthropic.com"] } } } });
    writeFileSync(bindingsFile(paths), "bindings:\n  github:\n    apiKey:\n      domains: [api.github.com]\n");
    expect(() => approveCredentials(paths, [{ service: "openai", domains: ["api.openai.com"], oauthDomains: null }])).toThrow(/changed outside the plugin/);
    writeFileSync(bindingsFile(paths), JSON.stringify({ bindings: ["github"] }));
    expect(() => approveCredentials(paths, [{ service: "openai", domains: ["api.openai.com"], oauthDomains: null }])).toThrow(/bindings that are not an object/);
    // Nothing to approve: the file is not even read.
    expect(() => approveCredentials(paths, [])).not.toThrow();
  });
});

describe("error messages on screen", () => {
  it("shows a handler's own message, without the client's request details", () => {
    const rpc = Object.assign(new Error("Request failed: That address belongs to another sign-in requestType=plugin.rpc.invoke.request code=handler_error"), {
      userMessage: "Request failed: That address belongs to another sign-in",
    });
    expect(errorMessage(rpc)).toBe("That address belongs to another sign-in");
    expect(errorMessage(new Error("plain"))).toBe("plain");
    expect(errorMessage("text")).toBe("text");
  });
});

describe("the agent cards' credential rules", () => {
  const listed = (gateway: boolean, gatewayError: string | null = null): AgentCredentials => ({ gateway, gatewayError, global: [], globalError: null } as AgentCredentials);
  const both = ["claude", "codex"];

  it("asks for Claude's key only without a gateway, also when the stored keys could not be checked", () => {
    const rows: [AgentCredentials | undefined, readonly string[], string[]][] = [
      [undefined, both, ["anthropic", "openai"]],
      ["failed", both, ["anthropic", "openai"]],
      [listed(true), both, ["openai"]],
      [listed(false), both, ["anthropic", "openai"]],
      [listed(true), ["claude"], []],
      [listed(false), ["codex"], ["openai"]],
      [listed(false), ["pi"], ["anthropic"]],
      [listed(true), ["pi", "antigravity"], ["anthropic", "google"]],
    ];
    for (const [credentials, mix, services] of rows) expect(keyServices(mix, credentials)).toEqual(services);
  });

  it("holds Create while Claude is chosen and its settings cannot be read", () => {
    expect(claudeBlocked(["claude"], listed(false, "settings.json is not valid JSON"))).toBe(true);
    expect(claudeBlocked(["codex"], listed(false, "settings.json is not valid JSON"))).toBe(false);
    expect(claudeBlocked(both, listed(true))).toBe(false);
    expect(claudeBlocked(both, "failed")).toBe(false);
    expect(claudeBlocked(both, undefined)).toBe(false);
  });

  it("asks for no OpenAI key once ChatGPT is signed in, since sbx would give the sign-in instead", () => {
    const signed: AgentCredentials = { gateway: false, gatewayError: null, global: ["openai"], signIns: ["openai"] };
    expect(signedIn(catalogAgent("codex")!, signed)).toBe(true);
    expect(signedIn(catalogAgent("codex")!, listed(false))).toBe(false);
    expect(signedIn(catalogAgent("codex")!, "failed")).toBe(false);
    expect(keyServices(["codex"], signed)).toEqual([]);
    expect(typedSecrets(["codex"], signed, { codex: "test-o" })).toEqual([]);
    expect(badKey(["codex"], signed, { codex: "test-o\nmore" })).toBe(false);
    // Only the sign-in's own service: Claude's card still asks for an Anthropic key.
    expect(keyServices(["claude"], { gateway: false, gatewayError: null, global: ["openai"], signIns: ["openai", "anthropic"] })).toEqual(["anthropic"]);
  });

  it("does not carry a typed key from one agent card to another that uses the same service", () => {
    const keys = { claude: "test-claude" };
    expect(typedSecrets(["claude"], listed(false), keys)).toEqual([{ service: "anthropic", value: "test-claude" }]);
    expect(typedSecrets(["pi"], listed(false), keys)).toEqual([]);
    expect(badKey(["pi"], listed(false), { claude: "test-claude\nmore" })).toBe(false);
    expect(typedSecrets(["pi"], listed(false), { ...keys, pi: "test-pi" })).toEqual([{ service: "anthropic", value: "test-pi" }]);
  });

  it("sends the chosen agents' typed keys only, and holds a key with a line break", () => {
    const keys = { codex: " test-o \n", claude: "test-a", pi: "other" };
    expect(typedSecrets(["claude"], listed(true), keys)).toEqual([]);
    expect(typedSecrets(both, listed(false), { codex: " test-o ", claude: "" })).toEqual([{ service: "openai", value: "test-o" }]);
    expect(badKey(both, listed(false), { codex: "test-o\nmore" })).toBe(true);
    expect(badKey(["claude"], listed(false), { codex: "test-o\nmore" })).toBe(false);
    expect(badKey(both, listed(false), keys)).toBe(false);
  });
});

describe("Recreate on the client", () => {
  const credentials = (gateway: boolean): AgentCredentials => ({ gateway, gatewayError: null, global: [] });

  it("says which of a host's own secrets go on a chosen agent's card, and which in Secrets", () => {
    const own = ["openai", "anthropic", "github"];
    const rows: Array<[string[], AgentCredentials, string[], string[]]> = [
      [["claude", "codex"], credentials(true), ["openai"], ["anthropic", "github"]],
      [["claude", "codex"], credentials(false), ["openai", "anthropic"], ["github"]],
      [["claude"], credentials(true), [], ["openai", "anthropic", "github"]],
    ];
    for (const [mix, known, onCards, others] of rows) expect(ownSecretsAdvice(own, mix, known)).toEqual({ onCards, others });
  });

  it("applies to a host not being created, and to a failed one only when Recreate failed it", () => {
    expect(recreatable({ state: "active", recreating: false })).toBe(true);
    expect(recreatable({ state: "stopped", recreating: false })).toBe(true);
    expect(recreatable({ state: "provisioning", recreating: true })).toBe(false);
    expect(recreatable({ state: "failed", recreating: true })).toBe(true);
    expect(recreatable({ state: "failed", recreating: false })).toBe(false);
  });
});
