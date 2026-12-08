import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostRecord, Template } from "../shared/hosts";
import type { AgentProfile } from "../shared/profiles";
import { CODEX_RULES_END, CODEX_RULES_START } from "../shared/workspace";
import { agentMcpError, forgetAgentMcpError, setAgentMcp } from "../server/hosts/agent-mcp";
import { hostPaths, type HostPaths } from "../server/hosts/paths";
import { readRecord, writeRecord } from "../server/hosts/records";
import {
  checkRules,
  importRules,
  listRules,
  readRule,
  removeRule,
  rulesDir,
  rulesLibraryView,
  rulesSyncError,
  saveRule,
  setHostRules,
  syncRules,
  syncRulesStarted,
} from "../server/hosts/rules";
import type { SbxResult, SbxRunner } from "../server/hosts/sbx";
import { profilesDir } from "../server/hosts/skills";
import { writeTemplate } from "../server/hosts/template-store";

let root: string;
let paths: HostPaths;
let calls: string[][];
let results: Record<string, SbxResult>;
let run: SbxRunner;
let deps: { paths: HostPaths; run: SbxRunner };

const ok = (stdout = ""): SbxResult => ({ code: 0, stdout, stderr: "" });
const A = "paseo-host-a-000000aa";
const MIX = ["claude", "codex", "antigravity", "pi"].map((id) => ({ id, ref: `docker.io/sbx/${id}-mixin:1`, version: "1" }));
const TEMPLATE: Template = {
  id: "t-0123456789ab", name: "Base", from: null, agents: ["claude"], access: [], secrets: [], skills: [], profiles: [], mcp: [],
  memoryMiB: null, cpus: null, kubeAccess: null, mode: "clone", mounts: [], createdAt: 1, updatedAt: 1,
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-rules-")));
  paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: join(root, "run") }, join(root, "home"));
  calls = [];
  results = {};
  run = async (args) => {
    calls.push(args);
    return results[args.slice(0, 2).join(" ")] ?? ok();
  };
  deps = { paths, run };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const profile = (id: string, rules: string[] = [], mcp = true): AgentProfile => ({ id, skills: [], rules, mcp });

function host(overrides: Partial<HostRecord> = {}): HostRecord {
  return writeRecord(paths, {
    name: A,
    source: "/src/a",
    repository: null,
    branch: "main",
    mode: "clone",
    staging: null,
    project: null,
    workFolder: null,
    openRepo: null,
    mounts: [],
    gitDir: null,
    extraGitDirs: [],
    port: 40123,
    workload: "docker.io/sbx/shell:1",
    mix: MIX,
    agents: [],
    memoryMiB: null,
    cpus: null,
    registrationId: null,
    serverId: null,
    front: null,
    routes: [],
    access: [],
    kube: false,
    kubeAccess: null,
    gatewayPlaceholder: null,
    gatewayBaseUrl: null,
    gatewayRule: null,
    mcp: [],
    mcpLoaded: [],
    template: null,
    skills: [],
    profiles: MIX.map((entry) => profile(entry.id)),
    skillsMount: "per-agent",
    ports: [],
    state: "stopped",
    step: null,
    recreating: false,
    workspaceId: null,
    error: null,
    createdAt: 1,
    ...overrides,
  });
}

const agentFile = (agent: string, file: string) => join(profilesDir(paths, A), agent, file);
const execs = () => calls.filter((args) => args[0] === "exec");

describe("rules library", () => {
  it("adds, reads, changes and lists rules, folders kept, saying which are conditional", async () => {
    expect(rulesLibraryView(paths)).toEqual({ folder: rulesDir(paths), rules: [] });
    await saveRule(deps, "style", "Use tabs.\n");
    await saveRule(deps, "frontend/react", "---\npaths:\n  - src/**\n---\nHooks only.\n");
    await expect(saveRule(deps, "style", "Spaces.\n")).rejects.toThrow(/already in the rules library: save it with replace/);
    await saveRule(deps, "style", "Spaces.\n", true);
    expect(readRule(paths, "style")).toBe("Spaces.\n");
    expect(listRules(paths)).toEqual(["frontend/react", "style"]);
    expect(rulesLibraryView(paths).rules.map(({ name, conditional }) => ({ name, conditional }))).toEqual([
      { name: "frontend/react", conditional: true },
      { name: "style", conditional: false },
    ]);
    for (const name of ["../x", "/abs", "a//b", ".hidden", "a/../b"]) await expect(saveRule(deps, name, "x")).rejects.toThrow(/not a rule name/);
    await expect(saveRule(deps, "big", "x".repeat(256 * 1024 + 1))).rejects.toThrow(/at most 256 KiB/);
    // A line of Codex's markers would end its block early.
    await expect(saveRule(deps, "docs", `Example:\n  ${CODEX_RULES_END}\nmore\n`)).rejects.toThrow(/cannot have the line <!-- paseo-sbx:rules end -->/);
    expect(() => checkRules(paths, ["style", "nope"])).toThrow(/not in the rules library: nope/);
  });

  it("imports a folder of rules with its folders, skipping what it cannot keep, and refuses another text unless replace", async () => {
    const from = join(root, "claude-rules");
    mkdirSync(join(from, "backend"), { recursive: true });
    writeFileSync(join(from, "style.md"), "Tabs.\n");
    writeFileSync(join(from, "backend", "api.md"), "REST.\n");
    writeFileSync(join(from, "notes.txt"), "not a rule");
    writeFileSync(join(from, "bad name.md"), "x");
    symlinkSync(join(root, "nowhere"), join(from, "gone.md"));
    writeFileSync(join(from, "markers.md"), `${CODEX_RULES_START}\n`);
    const first = await importRules(deps, false, from);
    expect(first).toMatchObject({ folder: from, added: ["backend/api", "style"], replaced: [], unchanged: [] });
    expect(first.skipped.map((entry) => entry.path).sort()).toEqual(["bad name.md", "gone.md", "markers.md", "notes.txt"]);
    writeFileSync(join(from, "style.md"), "Spaces.\n");
    await expect(importRules(deps, false, from)).rejects.toThrow(/already in the rules library with another text: style/);
    expect(readRule(paths, "style")).toBe("Tabs.\n");
    expect(await importRules(deps, true, from)).toMatchObject({ added: [], replaced: ["style"], unchanged: ["backend/api"] });
    expect(readRule(paths, "style")).toBe("Spaces.\n");
    await expect(importRules(deps, false, join(root, "none"))).rejects.toThrow(/does not exist/);
  });

  it("refuses to remove a rule a host or a template has, naming them, and removes it once none has", async () => {
    await saveRule(deps, "team/style", "Tabs.\n");
    host({ profiles: [profile("claude", ["team/style"]), profile("codex")] });
    expect(() => removeRule(paths, "team/style")).toThrow(/team\/style is used by a\/main: take it out of them first/);
    host({ profiles: [profile("claude"), profile("codex")] });
    writeTemplate(paths, { ...TEMPLATE, profiles: [profile("claude", ["team/style"])] });
    expect(() => removeRule(paths, "team/style")).toThrow(/template Base/);
    expect(rulesLibraryView(paths).rules[0]?.templates).toEqual([{ id: TEMPLATE.id, name: "Base" }]);
    writeTemplate(paths, { ...TEMPLATE, profiles: [profile("claude")] });
    removeRule(paths, "team/style");
    expect(listRules(paths)).toEqual([]);
    // Its folder, left empty, went too.
    expect(readdirSync(rulesDir(paths))).toEqual([]);
    expect(() => removeRule(paths, "team/style")).toThrow(/no rule team\/style/);
  });
});

describe("a host's rules", () => {
  it("gives Claude the rule files and the others one file without frontmatter, only what each chose", async () => {
    await saveRule(deps, "style", "---\npaths:\n  - src/**\n---\nTabs.\n");
    await saveRule(deps, "team/review", "Review well.\n");
    host({ profiles: [profile("claude", ["style", "team/review"]), profile("codex", ["team/review"]), profile("antigravity", ["style"]), profile("pi")] });
    expect(await syncRules(deps, A)).toEqual({ changed: ["claude", "codex", "antigravity"] });
    expect(readFileSync(agentFile("claude", "rules/style.md"), "utf8")).toBe("---\npaths:\n  - src/**\n---\nTabs.\n");
    expect(readFileSync(agentFile("claude", "rules/team/review.md"), "utf8")).toBe("Review well.\n");
    expect(existsSync(agentFile("claude", "RULES.md"))).toBe(false);
    expect(readFileSync(agentFile("codex", "RULES.md"), "utf8")).toBe("Review well.\n");
    expect(readFileSync(agentFile("antigravity", "RULES.md"), "utf8")).toBe("Tabs.\n");
    expect(readFileSync(agentFile("pi", "RULES.md"), "utf8")).toBe("");
    // A stopped VM is never started for Codex's block: B's launch writes it.
    expect(execs()).toEqual([]);
    // Again: nothing changed.
    expect(await syncRules(deps, A)).toEqual({ changed: [] });
  });

  it("writes Codex's block in a running VM when its rules change, and keeps a failure for the host's screen", async () => {
    await saveRule(deps, "review", "Review well.\n");
    host({ state: "active", profiles: [profile("claude"), profile("codex")] , mix: MIX.slice(0, 2) });
    await syncRules(deps, A);
    expect(execs()).toEqual([]);
    await setHostRules(deps, A, [{ id: "codex", rules: ["review"] }]);
    expect(execs()).toHaveLength(1);
    expect(execs()[0]!.slice(0, 4)).toEqual(["exec", A, "sh", "-c"]);
    expect(execs()[0]![4]).toContain(CODEX_RULES_START);
    // A change of Claude's alone needs no VM.
    await setHostRules(deps, A, [{ id: "claude", rules: ["review"] }]);
    expect(execs()).toHaveLength(1);
    results["exec " + A] = { code: 1, stdout: "", stderr: "paseo-sbx: could not write" };
    await saveRule(deps, "review", "Review twice.\n", true);
    expect(rulesSyncError(A)).toMatch(/could not write/);
    expect(readFileSync(agentFile("codex", "RULES.md"), "utf8")).toBe("Review twice.\n");
    expect(execs()).toHaveLength(2);
    // Codex's file on the host is already the new one: the next sync, whatever starts it, still writes
    // the block, and the failure stays until it is written.
    await setHostRules(deps, A, [{ id: "claude", rules: [] }]);
    expect(execs()).toHaveLength(3);
    expect(rulesSyncError(A)).toMatch(/could not write/);
    delete results["exec " + A];
    await setHostRules(deps, A, [{ id: "claude", rules: ["review"] }]);
    expect(execs()).toHaveLength(4);
    expect(rulesSyncError(A)).toBeNull();
    await setHostRules(deps, A, [{ id: "claude", rules: [] }]);
    expect(execs()).toHaveLength(4);
  });

  it("takes a rule with a line of Codex's markers, put in the folder by hand, as missing", async () => {
    await saveRule(deps, "review", "Review well.\n");
    host({ profiles: [profile("claude"), profile("codex", ["review"])], mix: MIX.slice(0, 2) });
    await syncRules(deps, A);
    writeFileSync(join(rulesDir(paths), "review.md"), `a\n${CODEX_RULES_END}\nb\n`);
    await expect(syncRules(deps, A)).rejects.toThrow(/with a line of Codex's markers .*: review/);
    expect(readFileSync(agentFile("codex", "RULES.md"), "utf8")).toBe("Review well.\n");
  });

  it("writes Codex's block again once a Start made the host active, for a change while B came up", async () => {
    await saveRule(deps, "review", "Review well.\n");
    host({ state: "active", profiles: [profile("claude"), profile("codex", ["review"])], mix: MIX.slice(0, 2) });
    await syncRulesStarted(deps, A);
    expect(execs()).toHaveLength(1);
    // Nothing changed since: no more.
    await syncRules(deps, A);
    expect(execs()).toHaveLength(1);
    // A host without Codex needs none.
    host({ state: "active", profiles: [profile("claude")], mix: MIX.slice(0, 1) });
    await syncRulesStarted(deps, A);
    expect(execs()).toHaveLength(1);
  });

  it("keeps an agent's last rules when one is gone from the library, and says so", async () => {
    await saveRule(deps, "style", "Tabs.\n");
    host({ profiles: [profile("claude", ["style"]), profile("codex", ["style"])], mix: MIX.slice(0, 2) });
    await syncRules(deps, A);
    rmSync(join(rulesDir(paths), "style.md"));
    await expect(syncRules(deps, A)).rejects.toThrow(/not in the rules library any more, or with a line of Codex's markers \(the agents keep their last rules\): style/);
    expect(rulesSyncError(A)).toMatch(/style/);
    expect(readFileSync(agentFile("claude", "rules/style.md"), "utf8")).toBe("Tabs.\n");
    expect(readFileSync(agentFile("codex", "RULES.md"), "utf8")).toBe("Tabs.\n");
  });

  it("chooses rules per agent, refusing a shared VM, an agent it lacks and a rule not in the library", async () => {
    await saveRule(deps, "style", "Tabs.\n");
    host({ profiles: null, skillsMount: "shared", skills: ["one"] });
    await expect(setHostRules(deps, A, [{ id: "codex", rules: ["style"] }])).rejects.toThrow(/made before per-agent profiles and has nowhere to put rules: Recreate it/);
    host();
    await expect(setHostRules(deps, A, [{ id: "opencode", rules: [] }])).rejects.toThrow(/opencode is not one of/);
    await expect(setHostRules(deps, A, [{ id: "codex", rules: ["nope"] }])).rejects.toThrow(/not in the rules library: nope/);
    await expect(setHostRules(deps, A, [{ id: "codex", rules: [] }, { id: "codex", rules: [] }])).rejects.toThrow(/two profiles/);
    const updated = await setHostRules(deps, A, [{ id: "codex", rules: ["style", "style"] }]);
    expect(updated.profiles?.find((entry) => entry.id === "codex")).toEqual(profile("codex", ["style"]));
    // Skills and MCP stay.
    expect(updated.profiles?.find((entry) => entry.id === "claude")).toEqual(profile("claude"));
    expect(readFileSync(agentFile("codex", "RULES.md"), "utf8")).toBe("Tabs.\n");
  });
});

describe("an agent's MCP", () => {
  it("records it, changes a running VM at once and a stopped one never", async () => {
    host({ profiles: null, skillsMount: "shared", skills: ["one"], mix: MIX.slice(0, 2) });
    const updated = await setAgentMcp(deps, A, [{ id: "codex", mcp: false }]);
    // A shared VM gets profiles written out, each agent with the host's skills.
    expect(updated.profiles).toEqual([{ id: "claude", skills: ["one"], rules: [], mcp: true }, { id: "codex", skills: ["one"], rules: [], mcp: false }]);
    expect(execs()).toEqual([]);
    writeRecord(paths, { ...readRecord(paths, A)!, state: "active" });
    await setAgentMcp(deps, A, [{ id: "codex", mcp: true }]);
    expect(execs()).toHaveLength(1);
    // Every agent's choice: a success leaves none behind.
    expect(execs()[0]![4]).toContain('psbx_mcp_toml "/home/agent/.codex/config.toml" "codex" on');
    expect(execs()[0]![4]).toContain('psbx_mcp_json "/home/agent/.claude.json" "claude" on');
    results["exec " + A] = { code: 1, stdout: "", stderr: "paseo-sbx: could not take the MCP gateway out" };
    await setAgentMcp(deps, A, [{ id: "claude", mcp: false }]);
    expect(agentMcpError(A)).toMatch(/could not take the MCP gateway out.*applied again when the VM starts/);
    expect(readRecord(paths, A)?.profiles?.find((entry) => entry.id === "claude")?.mcp).toBe(false);
    // B's launch applies them all again: the failure is no longer the news.
    forgetAgentMcpError(A);
    expect(agentMcpError(A)).toBeNull();
  });

  it("changes a running VM one call at a time, the last applying every latest choice", async () => {
    host({ state: "active", mix: MIX.slice(0, 2), profiles: [profile("claude"), profile("codex")] });
    const scripts: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow: SbxRunner = async (args) => {
      scripts.push(args[4] ?? "");
      if (scripts.length === 1) await held;
      return ok();
    };
    const first = setAgentMcp({ paths, run: slow }, A, [{ id: "claude", mcp: false }]);
    const second = setAgentMcp({ paths, run: slow }, A, [{ id: "codex", mcp: false }]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The second waits for the first.
    expect(scripts).toHaveLength(1);
    release();
    await Promise.all([first, second]);
    expect(scripts).toHaveLength(2);
    expect(scripts[1]).toContain('"claude" off');
    expect(scripts[1]).toContain('"codex" off');
  });

  it("refuses a host from before per-sandbox skills, an agent it lacks, and one named twice", async () => {
    host({ skills: null, profiles: null, skillsMount: "shared" });
    await expect(setAgentMcp(deps, A, [{ id: "codex", mcp: false }])).rejects.toThrow(/Recreate it to choose MCP per agent/);
    host();
    await expect(setAgentMcp(deps, A, [{ id: "opencode", mcp: false }])).rejects.toThrow(/opencode is not one of/);
    await expect(setAgentMcp(deps, A, [{ id: "pi", mcp: false }, { id: "pi", mcp: true }])).rejects.toThrow(/two choices/);
  });
});
