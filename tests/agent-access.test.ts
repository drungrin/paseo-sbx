import { describe, expect, it } from "vitest";
import { secretServiceOrder } from "../client/agent-credentials";
import {
  accessPayload,
  accessProblem,
  blankDraft,
  chosenMode,
  chosenModes,
  draftSummary,
  endpointProblem,
  modeChoices,
  preloadDrafts,
  withoutTokens,
  type AccessDraft,
} from "../client/agent-access";
import { badKey, keyServices, lostSignIns, typedSecrets, type AgentCredentials } from "../client/agent-credentials";
import { hostAgentsLine } from "../client/format";
import { templateRecorded } from "../client/library";
import { accessEntrySchema, derivedAccess, type AccessEntry, type AccessMode } from "../shared/access";
import { catalogAgent, WORKLOAD } from "../shared/catalog";

const claude = catalogAgent("claude")!;
const codex = catalogAgent("codex")!;
const pi = catalogAgent("pi")!;
const antigravity = catalogAgent("antigravity")!;

type Listed = Exclude<AgentCredentials, "failed">;
function credentials(agents: Listed["agents"], extra: Partial<Listed> = {}): AgentCredentials {
  return { gateway: false, gatewayError: null, global: [], signIns: [], agents, ...extra };
}
const mode = (m: AccessMode, available = true, reason: string | null = null) => ({ mode: m, available, reason });
/** As the server lists them with a gateway and no ChatGPT sign-in. */
const instance = credentials([
  { id: "claude", modes: [mode("gateway"), mode("endpoint"), mode("key")], defaultMode: "gateway" },
  { id: "codex", modes: [mode("signin", false, "the instance has no ChatGPT sign-in"), mode("key"), mode("endpoint")], defaultMode: "key" },
  { id: "pi", modes: [mode("key"), mode("endpoint")], defaultMode: "key" },
  { id: "antigravity", modes: [mode("key"), mode("endpoint")], defaultMode: "key" },
]);
const endpoint = (patch: Partial<AccessDraft>): AccessDraft => ({ ...blankDraft("endpoint"), ...patch });

describe("the access modes on an agent card", () => {
  it("offers the server's modes with their reasons, and a key or an endpoint when they could not be listed", () => {
    expect(modeChoices(codex, instance)).toEqual([
      mode("signin", false, "the instance has no ChatGPT sign-in"),
      mode("key"),
      mode("endpoint"),
    ]);
    expect(modeChoices(claude, undefined)).toEqual([]);
    expect(modeChoices(claude, "failed").map((choice) => [choice.mode, choice.available])).toEqual([
      ["gateway", false],
      ["endpoint", true],
      ["key", true],
    ]);
  });

  it("takes the draft's mode when the instance offers it, else the instance's default", () => {
    expect(chosenMode(claude, instance, undefined)).toBe("gateway");
    expect(chosenMode(claude, instance, endpoint({}))).toBe("endpoint");
    expect(chosenMode(codex, instance, blankDraft("signin"))).toBe("key");
    expect(chosenMode(claude, undefined, endpoint({}))).toBeNull();
    expect(chosenMode(claude, "failed", undefined)).toBe("key");
    // Claude while its settings cannot be read: no default, until another mode is chosen.
    const broken = credentials([{ id: "claude", modes: [mode("gateway", false, "unreadable"), mode("endpoint"), mode("key")], defaultMode: null }], {
      gatewayError: "settings.json is not valid JSON",
    });
    expect(chosenMode(claude, broken, undefined)).toBeNull();
    expect(accessProblem(["claude"], broken, {})).toMatch(/gateway settings cannot be read: choose an API key or an endpoint/);
    expect(accessProblem(["claude"], broken, { claude: blankDraft("key") })).toBeNull();
  });

  it("asks for a key only on a card in key mode", () => {
    const drafts = { claude: endpoint({ url: "https://api.example.com", token: "test-token-1" }) };
    const modes = chosenModes(["claude", "codex"], instance, drafts);
    expect(modes).toEqual({ claude: "endpoint", codex: "key" });
    expect(keyServices(["claude", "codex"], modes)).toEqual(["openai"]);
    const keys = { claude: "test-a", codex: "test-o" };
    expect(typedSecrets(["claude", "codex"], keys, modes)).toEqual([{ service: "openai", value: "test-o" }]);
    expect(badKey(["claude"], { claude: "a\nb" }, modes)).toBe(false);
    expect(keyServices(["claude"], { claude: "key" })).toEqual(["anthropic"]);
  });
});

describe("an endpoint on an agent card", () => {
  it("holds Create with the server's reasons", () => {
    const rows: Array<[typeof claude, Partial<AccessDraft>, RegExp | null]> = [
      [claude, {}, /Enter Claude Code's endpoint URL/],
      [claude, { url: "api.example.com" }, /is not a URL/],
      [claude, { url: "ftp://api.example.com" }, /http\(s\) URL/],
      [claude, { url: "https://user:pw@api.example.com", token: "test-token-1" }, /carries a credential/],
      [claude, { url: "https://api.example.com/?key=1", token: "test-token-1" }, /no query or fragment/],
      [claude, { url: "https://api.example.com" }, /Enter Claude Code's endpoint token: an HTTPS endpoint/],
      [claude, { url: "https://api.example.com", token: "short" }, /at least 8 characters/],
      [claude, { url: "https://api.example.com", token: "test token 1" }, /visible ASCII/],
      [claude, { url: "https://api.example.com", token: "test-token-1" }, null],
      [claude, { url: "https://api.example.com:8443/v1", token: "test-token-1", model: "two words" }, /one word/],
      // HTTP, IP or loopback: the host front; the token is optional and any length.
      [claude, { url: "http://127.0.0.1:28741" }, null],
      [codex, { url: "http://host.docker.internal:28741/v1", token: "t" }, null],
      [codex, { url: "https://10.0.0.5/v1", token: "t" }, null],
      [pi, { url: "https://api.example.com", token: "test-token-1" }, /Choose Pi's API type/],
      [pi, { url: "https://api.example.com", token: "test-token-1", apiType: "anthropic-messages" }, /Enter Pi's model id/],
      [pi, { url: "https://api.example.com", token: "test-token-1", apiType: "anthropic-messages", model: "m-1" }, null],
      [antigravity, { url: "http://localhost:9000" }, null],
    ];
    for (const [agent, patch, expected] of rows) {
      const problem = endpointProblem(agent, endpoint(patch));
      if (expected) expect(problem, JSON.stringify(patch)).toMatch(expected);
      else expect(problem, JSON.stringify(patch)).toBeNull();
    }
  });

  it("shows where its token will live, as Details will", () => {
    expect(draftSummary(claude, endpoint({ url: "https://api.example.com/v1", token: "test-token-1" }))).toBe("Endpoint · api.example.com · token hidden by sbx");
    expect(draftSummary(codex, endpoint({ url: "http://127.0.0.1:28741/v1", token: "t" }))).toBe("Endpoint · 127.0.0.1:28741 · token kept on this host");
    expect(draftSummary(pi, endpoint({ url: "http://localhost:1", model: "m-1" }))).toBe("Endpoint · localhost:1 · no token · model m-1");
  });

  it("sends each chosen agent's mode, and an endpoint's fields trimmed", () => {
    const drafts = {
      claude: endpoint({ url: " https://api.example.com ", token: " test-token-1 ", auth: "api-key", model: "" }),
      codex: endpoint({ url: "http://127.0.0.1:28741/v1", token: "" }),
      pi: endpoint({ url: "https://api.example.com", token: "test-token-1", apiType: "openai-completions", model: " m-1 " }),
    };
    expect(accessPayload(["claude", "codex", "pi"], instance, drafts)).toEqual({
      claude: { mode: "endpoint", url: "https://api.example.com", token: "test-token-1", auth: "api-key" },
      codex: { mode: "endpoint", url: "http://127.0.0.1:28741/v1" },
      pi: { mode: "endpoint", url: "https://api.example.com", token: "test-token-1", apiType: "openai-completions", model: "m-1" },
    });
    expect(accessPayload(["claude", "antigravity"], instance, {})).toEqual({ claude: { mode: "gateway" }, antigravity: { mode: "key" } });
    // Not chosen yet (the credentials still load): left to the server's default.
    expect(accessPayload(["claude"], undefined, drafts)).toEqual({});
    // The instance's modes could not be checked: only what a draft asks for goes, the rest is the server's default.
    expect(accessPayload(["claude", "codex"], "failed", {})).toEqual({});
    expect(accessPayload(["claude", "codex"], "failed", { claude: blankDraft("gateway"), codex: blankDraft("signin") })).toEqual({});
    expect(accessPayload(["claude", "codex"], "failed", { claude: drafts.claude })).toEqual({
      claude: { mode: "endpoint", url: "https://api.example.com", token: "test-token-1", auth: "api-key" },
    });
    expect(withoutTokens(drafts).claude).toMatchObject({ url: " https://api.example.com ", token: "" });
  });
});

describe("Recreate's access", () => {
  const recorded = [
    accessEntrySchema.parse({ id: "claude", mode: "endpoint", url: "https://api.example.com/", auth: "api-key", token: "sbx", placeholder: "sbx-cs-0", rule: "api.example.com:443" }),
    accessEntrySchema.parse({ id: "codex", mode: "endpoint", url: "http://127.0.0.1:28741/v1", model: "m-1", token: "host" }),
    accessEntrySchema.parse({ id: "antigravity", mode: "key" }),
  ];

  it("starts from the recorded access, without any token", () => {
    expect(preloadDrafts(recorded)).toEqual({
      claude: { mode: "endpoint", url: "https://api.example.com/", token: "", auth: "api-key", apiType: null, model: "" },
      codex: { mode: "endpoint", url: "http://127.0.0.1:28741/v1", token: "", auth: "bearer", apiType: null, model: "m-1" },
      antigravity: blankDraft("key"),
    });
  });

  it("asks an HTTPS endpoint's token again, and reuses one kept on this host for the same URL", () => {
    const drafts = preloadDrafts(recorded);
    expect(accessProblem(["claude", "codex"], instance, drafts, recorded)).toMatch(/Enter Claude Code's endpoint token again/);
    const typed = { ...drafts, claude: { ...drafts.claude!, token: "test-token-1" } };
    expect(accessProblem(["claude", "codex"], instance, typed, recorded)).toBeNull();
    expect(draftSummary(codex, drafts.codex!, recorded[1])).toBe("Endpoint · 127.0.0.1:28741 · token kept on this host · model m-1");
    expect(draftSummary(codex, { ...drafts.codex!, url: "http://127.0.0.1:28742/v1" }, recorded[1])).toMatch(/no token/);
    expect(accessPayload(["codex"], instance, drafts).codex).toEqual({ mode: "endpoint", url: "http://127.0.0.1:28741/v1", model: "m-1" });
    // The same URL written another way is the same endpoint, as the server compares them.
    const other = { ...drafts, claude: typed.claude, codex: { ...drafts.codex!, url: "HTTP://127.0.0.1:28741/v1" } };
    expect(accessProblem(["claude", "codex"], instance, other, recorded)).toBeNull();
    expect(draftSummary(codex, other.codex, recorded[1])).toBe("Endpoint · 127.0.0.1:28741 · token kept on this host · model m-1");
  });

  it("tells in Details that an old Codex record's API key may be the ChatGPT sign-in, and only an old one's", () => {
    const line = (access: AccessEntry) =>
      hostAgentsLine({
        workload: WORKLOAD.ref,
        mix: [{ id: "codex", ref: codex.ref, version: codex.version }],
        agents: [{ id: "codex", enabled: true, reason: null }],
        access: [access],
      });
    const [old] = derivedAccess({ workload: WORKLOAD.ref, mix: [{ id: "codex" }] });
    expect(line(old!)).toBe(`Codex ${codex.version} · on · API key (or the ChatGPT sign-in, if recorded before endpoints)`);
    // Kept unmarked by an earlier release (a Start rewrote it): still told.
    expect(line(accessEntrySchema.parse({ id: "codex", mode: "key" }))).toMatch(/or the ChatGPT sign-in/);
    // Written by this release: what B was given.
    expect(line(accessEntrySchema.parse({ id: "codex", mode: "key", derived: false }))).toBe(`Codex ${codex.version} · on · API key`);
  });

  it("sends no Codex key when the instance's sign-ins are unknown: an old record's key may be the sign-in", () => {
    const drafts = preloadDrafts(derivedAccess({ workload: WORKLOAD.ref, mix: [{ id: "codex" }, { id: "pi" }] }));
    expect(accessPayload(["codex", "pi"], "failed", drafts)).toEqual({ pi: { mode: "key" } });
    expect(accessPayload(["codex", "pi"], { ...(instance as Listed), signIns: null }, drafts)).toEqual({ pi: { mode: "key" } });
    // Known and without the sign-in, the key goes as chosen.
    expect(accessPayload(["codex"], instance, drafts)).toEqual({ codex: { mode: "key" } });
    // Over a recorded endpoint, which the server's default would keep, the key chosen goes.
    const endpointRecord = [accessEntrySchema.parse({ id: "codex", mode: "endpoint", url: "http://127.0.0.1:4000/v1", token: "host" })];
    const keyed = { codex: blankDraft("key") };
    expect(accessPayload(["codex"], "failed", keyed, endpointRecord)).toEqual({ codex: { mode: "key" } });
    expect(accessPayload(["codex"], { ...(instance as Listed), signIns: null }, keyed, endpointRecord)).toEqual({ codex: { mode: "key" } });
    // So over a template's endpoint or sign-in, which the server would fill in for an agent left out.
    const template = (mode: "endpoint" | "signin") => ({
      access: [{ id: "codex", mode, url: mode === "endpoint" ? "http://127.0.0.1:4000/v1" : null, auth: null, apiType: null, model: null, token: mode === "endpoint" ? ("host" as const) : null }],
      credentials: [],
    });
    expect(accessPayload(["codex"], "failed", keyed, templateRecorded(template("endpoint")))).toEqual({ codex: { mode: "key" } });
    expect(accessPayload(["codex"], "failed", keyed, templateRecorded(template("signin")))).toEqual({ codex: { mode: "key" } });
  });
});

describe("a sign-in gone from the instance", () => {
  const access = [accessEntrySchema.parse({ id: "codex", mode: "signin" }), accessEntrySchema.parse({ id: "claude", mode: "gateway" })];

  it("names an agent recorded with the sign-in once the instance has none, and nothing while unknown", () => {
    expect(lostSignIns(access, instance)).toEqual([{ name: "Codex", label: "ChatGPT" }]);
    expect(lostSignIns(access, credentials([], { signIns: ["openai"] }))).toEqual([]);
    expect(lostSignIns([accessEntrySchema.parse({ id: "codex", mode: "key" })], instance)).toEqual([]);
    expect(lostSignIns(access, credentials([], { signIns: null }))).toEqual([]);
    expect(lostSignIns(access, "failed")).toEqual([]);
    expect(lostSignIns(access, undefined)).toEqual([]);
  });
});

describe("secretServiceOrder", () => {
  const all = ["github", "anthropic", "openai", "google"] as const;
  const service = (id: string) => ({ claude: "anthropic", codex: "openai", pi: "anthropic" })[id];

  it("puts the services of the agents that take a key first, the first of them preferred", () => {
    const { order, preferred } = secretServiceOrder(all, [{ id: "codex" }, { id: "claude" }], [], service);
    expect(order).toEqual(["openai", "anthropic", "github", "google"]);
    expect(preferred).toBe("openai");
  });

  it("skips agents on a sign-in or an endpoint, and keeps each service once", () => {
    const { order, preferred } = secretServiceOrder(
      all,
      [{ id: "claude" }, { id: "codex" }, { id: "pi" }],
      [
        { id: "claude", mode: "gateway" as const },
        { id: "codex", mode: "endpoint" as const },
        { id: "pi", mode: "key" as const },
      ],
      service,
    );
    expect(order).toEqual(["anthropic", "github", "openai", "google"]);
    expect(preferred).toBe("anthropic");
  });

  it("prefers nothing when no agent takes a key", () => {
    expect(secretServiceOrder(all, [], [], service)).toEqual({ order: [...all], preferred: null });
  });
});
