import { describe, expect, it } from "vitest";
import { accessProblem, blankDraft, endpointProblem, keptToken, type AccessDraft } from "../client/agent-access";
import { templateHasKey } from "../client/agent-credentials";
import {
  agentNames,
  checkOnlyTokens,
  count,
  credentialLabel,
  gibText,
  hostRowLine,
  kubeLabel,
  listLine,
  mcpUsers,
  missingSecrets,
  parseSkillList,
  repositoryProblem,
  resourceValue,
  sameName,
  storedSecrets,
  templateCredentialsLine,
  templateKubeAccess,
  templateLine,
  templateName,
  templateRecorded,
  templateSecrets,
  toggled,
  uncoveredSecrets,
  usersLine,
} from "../client/library";
import { catalogAgent, WORKLOAD } from "../shared/catalog";
import type { TemplateView } from "../shared/hosts";

const claude = catalogAgent("claude")!;
const codex = catalogAgent("codex")!;

function template(extra: Partial<TemplateView> = {}): TemplateView {
  return {
    id: "t-abcdef",
    name: "Base",
    from: null,
    agents: ["claude"],
    access: [],
    secrets: [],
    skills: [],
    profiles: [],
    mcp: [],
    memoryMiB: null,
    cpus: null,
    kubeAccess: null,
    mode: "clone",
    mounts: [],
    createdAt: 1,
    updatedAt: 1,
    credentials: [],
    missingSkills: [],
    missingRules: [],
    missingMcp: [],
    ...extra,
  };
}

const endpoint = (url: string, token = ""): AccessDraft => ({ ...blankDraft("endpoint"), url, token });

describe("library lines", () => {
  it("counts and lists", () => {
    expect(count(1, "skill")).toBe("1 skill");
    expect(count(2, "sandbox", "sandboxes")).toBe("2 sandboxes");
    expect(listLine([])).toBe("");
    expect(listLine(["a"])).toBe("a");
    expect(listLine(["a", "b", "c"])).toBe("a, b and c");
  });

  it("names a host's agents, Claude only for an old base", () => {
    expect(agentNames({ workload: null, mix: [] })).toEqual(["Claude (old base)"]);
    expect(agentNames({ workload: WORKLOAD.ref, mix: [{ id: "claude", ref: "r", version: "1" }, { id: "codex", ref: "r", version: "1" }] })).toEqual([
      claude.displayName,
      codex.displayName,
    ]);
  });

  it("says a host's mode, agents, template, folders, skills and MCP servers", () => {
    const row = {
      mode: "direct" as const,
      workload: WORKLOAD.ref,
      mix: [{ id: "claude", ref: "r", version: "1" }],
      template: { id: "t-abcdef", name: "Base" },
      mounts: [{ path: "/a", target: "/a", readOnly: false }, { path: "/b", target: "/b", readOnly: true }],
      skills: ["one"],
      mcp: [],
    };
    expect(hostRowLine(row)).toBe(`Direct · ${claude.displayName} · from Base · 2 extra folders · 1 skill · 0 MCP servers`);
    expect(hostRowLine({ ...row, mode: "clone", template: null, mounts: [], skills: null, mcp: ["exa"] })).toBe(
      `Clone · ${claude.displayName} · all library skills · 1 MCP server`,
    );
  });

  it("says who uses a skill or a server", () => {
    expect(usersLine([], [])).toBe("Not used by any sandbox or template");
    expect(usersLine([{ title: "api" }, { title: "web" }], [{ name: "Base" }])).toBe("Used by 2 sandboxes (api, web) and 1 template (Base)");
    expect(usersLine([], [{ name: "Base" }])).toBe("Used by 1 template (Base)");
  });

  it("says which side of a server's usage is not known yet, never 'not used' and 'not known' together", () => {
    expect(usersLine(null, null)).toBe("Usage not known yet (sandboxes and templates are loading or could not be listed)");
    expect(usersLine(null, [])).toBe("No template uses it; use by sandboxes not known yet");
    expect(usersLine([], null)).toBe("No sandbox uses it; use by templates not known yet");
    expect(usersLine(null, [{ name: "Base" }])).toBe("Used by 1 template (Base); use by sandboxes not known yet");
    expect(usersLine([{ title: "api" }], null)).toBe("Used by 1 sandbox (api); use by templates not known yet");
  });

  it("labels the Kubernetes summary by what Create waits for", () => {
    expect(kubeLabel({ available: false, enabled: false })).toBeNull();
    expect(kubeLabel({ available: true, enabled: false })).toEqual({ label: "K8s: Off", tone: "neutral" });
    expect(kubeLabel({ available: true, enabled: true, selected: null })).toEqual({ label: "K8s: choose a context", tone: "warning" });
    expect(kubeLabel({ available: true, enabled: true, selected: "dev" })).toEqual({ label: "K8s: dev", tone: "success" });
  });

  it("keeps or drops a template's Kubernetes context when saving the form as a template", () => {
    const kept = { context: "dev", file: "/k/config" };
    const grant = { context: "prod", file: "/k/other" };
    // A context granted on the form wins.
    expect(templateKubeAccess({ available: true, enabled: true }, grant, kept)).toEqual(grant);
    // The section switched off on the form: the template's context is dropped.
    expect(templateKubeAccess({ available: true, enabled: false }, null, kept)).toBeNull();
    // Switched on but no context granted yet: the template's is kept.
    expect(templateKubeAccess({ available: true, enabled: true }, null, kept)).toBe(kept);
    // Kubernetes off on this host: the form cannot say, so the template's is kept.
    expect(templateKubeAccess({ available: false, enabled: false }, null, kept)).toBe(kept);
    expect(templateKubeAccess({ available: true, enabled: true }, null, null)).toBeNull();
  });

  it("finds an MCP server's users: wanted or still loaded, and templates", () => {
    const hosts = [
      { name: "a", mcp: ["exa"], mcpLoaded: [] },
      { name: "b", mcp: [], mcpLoaded: ["exa"] },
      { name: "c", mcp: ["other"], mcpLoaded: ["other"] },
    ];
    const users = mcpUsers("exa", hosts, [template({ mcp: ["exa"] }), template({ id: "t-other1", mcp: [] })]);
    expect(users.hosts.map((host) => host.name)).toEqual(["a", "b"]);
    expect(users.templates.map((entry) => entry.id)).toEqual(["t-abcdef"]);
  });
});

describe("choosing", () => {
  it("toggles in the library's order, each once", () => {
    expect(toggled(["b"], "a", true, ["a", "b", "c"])).toEqual(["a", "b"]);
    expect(toggled(["a", "b"], "a", false, ["a", "b"])).toEqual(["b"]);
    expect(toggled(["a"], "a", true, ["a"])).toEqual(["a"]);
    expect(toggled(["gone"], "a", true, ["a"])).toEqual(["a", "gone"]);
  });

  it("parses skill names, keeping the invalid apart", () => {
    expect(parseSkillList(" one, two  three,,one ")).toEqual({ skills: ["one", "two", "three"], invalid: [] });
    expect(parseSkillList("ok ../bad")).toEqual({ skills: ["ok"], invalid: ["../bad"] });
    expect(parseSkillList("")).toEqual({ skills: [], invalid: [] });
  });

  it("takes owner/repository or a remote git URL, never a local path", () => {
    expect(repositoryProblem("owner/repo")).toBeNull();
    expect(repositoryProblem("https://github.com/owner/repo.git")).toBeNull();
    expect(repositoryProblem("git@github.com:owner/repo.git")).toBeNull();
    expect(repositoryProblem("")).toMatch(/Enter/);
    expect(repositoryProblem("/home/me/skills")).toMatch(/local paths/);
    expect(repositoryProblem("./skills")).toMatch(/local paths/);
    expect(repositoryProblem("file:///tmp/x")).toMatch(/local paths/);
    expect(repositoryProblem("just-a-word")).toMatch(/owner\/repository/);
  });
});

describe("templates", () => {
  const view = template({
    agents: ["claude", "codex"],
    access: [
      { id: "claude", mode: "endpoint", url: "https://api.example.com/", auth: "bearer", apiType: null, model: null, token: "sbx" },
      { id: "codex", mode: "endpoint", url: "http://10.0.0.2:8080/", auth: null, apiType: null, model: null, token: "host" },
    ],
    secrets: ["github", "anthropic"],
    skills: ["one", "two"],
    mcp: ["exa"],
    memoryMiB: 1536,
    cpus: 2,
    credentials: [
      { kind: "secret", key: "github", url: null, stored: true },
      { kind: "secret", key: "anthropic", url: null, stored: false },
      { kind: "token", key: "claude", url: "https://api.example.com/", stored: true },
      { kind: "token", key: "codex", url: "http://10.0.0.2:8080/", stored: false },
    ],
  });

  it("says what a template stores and lacks", () => {
    expect(credentialLabel({ kind: "secret", key: "github" })).toBe("the github secret");
    expect(credentialLabel({ kind: "token", key: "claude" })).toBe(`${claude.displayName}'s endpoint token`);
    expect(templateCredentialsLine(view)).toEqual({
      stored: ["the github secret", `${claude.displayName}'s endpoint token`],
      missing: ["the anthropic secret", `${codex.displayName}'s endpoint token`],
    });
    expect(storedSecrets(view)).toEqual(["github"]);
    expect(missingSecrets(view)).toEqual(["anthropic"]);
  });

  it("sums a template up", () => {
    expect(templateLine(view)).toBe(`Clone · ${claude.displayName}, ${codex.displayName} · 2 skills · 1 MCP server · 1.5 GiB · 2 CPUs`);
    expect(templateLine(template({ kubeAccess: { context: "dev", file: "/k" }, mode: "direct" }))).toBe(
      `Direct · ${claude.displayName} · 0 skills · 0 MCP servers · K8s: dev`,
    );
  });

  it("checks names as the server does", () => {
    expect(templateName("  Base ")).toBe("Base");
    expect(templateName("   ")).toBeNull();
    expect(templateName("x".repeat(81))).toBeNull();
    expect(sameName([view], " base ")?.id).toBe("t-abcdef");
    expect(sameName([view], "Other")).toBeNull();
  });

  it("lets an HTTPS endpoint go without a token only when the template stores one for the same URL", () => {
    const [claudeAccess, codexAccess] = templateRecorded(view);
    expect(claudeAccess.stored).toBe(true);
    expect(codexAccess.stored).toBe(false);
    expect(keptToken(endpoint("https://api.example.com"), claudeAccess)).toBe(true);
    expect(endpointProblem(claude, endpoint("https://api.example.com"), claudeAccess)).toBeNull();
    // Another URL: the stored token does not go with it.
    expect(endpointProblem(claude, endpoint("https://other.example.com"), claudeAccess)).toMatch(/Enter .*endpoint token: an HTTPS endpoint/);
    // A typed token is still checked.
    expect(endpointProblem(claude, endpoint("https://api.example.com", "short"), claudeAccess)).toMatch(/at least/);
    // A template lacking an HTTPS token says so.
    const lacking = { ...claudeAccess, stored: false };
    expect(endpointProblem(claude, endpoint("https://api.example.com"), lacking)).toMatch(/the template lacks it/);
    expect(accessProblem(["claude"], undefined, { claude: endpoint("https://api.example.com") }, [claudeAccess])).toBeNull();
    // So does one lacking an HTTP endpoint's token (the server refuses it too); another URL is the user's own.
    expect(endpointProblem(codex, endpoint("http://10.0.0.2:8080/"), codexAccess)).toMatch(/the template lacks it/);
    expect(endpointProblem(codex, endpoint("http://10.0.0.3:8080/"), codexAccess)).toBeNull();
    // A host record (no `stored`) still asks for an HTTPS token again.
    const { stored: _stored, ...record } = claudeAccess;
    expect(endpointProblem(claude, endpoint("https://api.example.com"), record)).toMatch(/sbx dropped it/);
  });

  it("knows a key the template stores for an agent's service", () => {
    expect(templateHasKey(claude, ["anthropic"])).toBe(true);
    expect(templateHasKey(claude, ["github"])).toBe(false);
  });
});

describe("resources", () => {
  it("shows MiB as GiB", () => {
    expect(gibText(null)).toBe("");
    expect(gibText(2048)).toBe("2");
    expect(gibText(1536)).toBe("1.5");
  });

  it("keeps the template's value while the field is unchanged", () => {
    const inherited = { text: "1.5", value: 1536 };
    expect(resourceValue("1.5", { min: 1, scale: 1024, inherited })).toBe(1536);
    expect(resourceValue("", { min: 1, scale: 1024, inherited })).toBeNull();
    expect(resourceValue("4", { min: 1, scale: 1024, inherited })).toBe(4096);
    expect(resourceValue("2.5", { min: 1, scale: 1024, inherited })).toBe("invalid");
    expect(resourceValue("0", { min: 1 })).toBe("invalid");
    expect(resourceValue("", { min: 1, inherited: { text: "", value: null } })).toBeNull();
  });
});

describe("creating from a template", () => {
  it("checks endpoints without their token for Save as template", () => {
    const drafts = { claude: endpoint("https://api.example.com"), codex: endpoint("https://b.example.com", "typed-token"), pi: { ...blankDraft("key") } };
    const checked = checkOnlyTokens(drafts);
    expect(checked.claude.token).toBe("check-only-token");
    expect(checked.codex.token).toBe("typed-token");
    expect(checked.pi.token).toBe("");
    expect(endpointProblem(claude, checked.claude)).toBeNull();
  });

  it("sends the cards' keys and the missing values, a card's key winning", () => {
    const typed = [{ service: "anthropic", value: "card-key" }];
    expect(templateSecrets(typed, { anthropic: "field", github: " gh " }, ["anthropic", "github"])).toEqual([
      { service: "anthropic", value: "card-key" },
      { service: "github", value: "gh" },
    ]);
    expect(uncoveredSecrets(typed, {}, ["anthropic", "github"])).toEqual(["github"]);
    expect(uncoveredSecrets([], { github: "  " }, ["github"])).toEqual(["github"]);
    expect(uncoveredSecrets(typed, { github: "x" }, ["anthropic", "github"])).toEqual([]);
  });
});
