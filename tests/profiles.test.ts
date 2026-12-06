import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentMcpLines, execScript, GUEST_DISPLACED, GUEST_MCP_KEPT, profileLinks } from "../server/hosts/daemon";
import { profileOf, profilesOf, resolveProfiles, rulesUnion, skillsUnion } from "../shared/profiles";
import { concatRules, isConditional, stripFrontmatter } from "../shared/rules";
import { AGENT_RULE_LINKS, AGENT_SKILL_LINKS, CODEX_AGENTS_FILE, CODEX_RULES_END, CODEX_RULES_START, GUEST_HOME, GUEST_PROFILES } from "../shared/workspace";

describe("agent profiles", () => {
  it("joins the skills, reads a host's profiles and resolves the ones given", () => {
    expect(skillsUnion([{ skills: ["a", "b"] }, { skills: ["b", "c"] }, { skills: [] }])).toEqual(["a", "b", "c"]);
    expect(profilesOf({ profiles: [{ id: "codex", skills: ["a"], rules: [], mcp: true }], skills: ["a", "b"] }, ["claude", "codex"])).toEqual([{ id: "codex", skills: ["a"], rules: [], mcp: true }]);
    // A host made before profiles: every agent sees the host's skills; before per-sandbox skills, the whole library.
    expect(profilesOf({ profiles: null, skills: ["a"] }, ["claude", "codex"])).toEqual([{ id: "claude", skills: ["a"], rules: [], mcp: true }, { id: "codex", skills: ["a"], rules: [], mcp: true }]);
    expect(profilesOf({ profiles: null, skills: null }, ["claude"])).toBeNull();
    expect(resolveProfiles(["claude", "codex"], ["a", "a"], [{ id: "codex", skills: [], rules: [], mcp: true }])).toEqual([{ id: "claude", skills: ["a"], rules: [], mcp: true }, { id: "codex", skills: [], rules: [], mcp: true }]);
    expect(() => resolveProfiles(["claude"], [], [{ id: "pi", skills: [], rules: [], mcp: true }])).toThrow(/pi, which is not one of the sandbox's agents/);
    expect(() => resolveProfiles(["claude"], [], [{ id: "claude", skills: [], rules: [], mcp: true }, { id: "claude", skills: ["a"], rules: [], mcp: true }])).toThrow(/two profiles were given for claude/);
  });
});

describe("B's launch linking each agent's skills", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-links-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const MIX = ["claude", "codex", "antigravity", "pi", "opencode"].map((id) => ({ id, ref: "r", version: "1" }));
  /** Runs the launch's lines with the VM's home moved under `root`, returning its notices. */
  const launch = () => {
    const lines = profileLinks({ skillsMount: "per-agent", mix: MIX }).map((line) => line.replaceAll(GUEST_HOME, join(root, "home")));
    // Joined as daemonArgs joins the launch.
    return execFileSync("sh", ["-c", `{ ${lines.join("; ")}; } 2>&1`], { encoding: "utf8" });
  };
  const home = (path: string) => path.replace(GUEST_HOME, join(root, "home"));

  it("does nothing on a shared VM or for an agent without a skills folder", () => {
    expect(profileLinks({ skillsMount: "shared", mix: MIX })).toEqual([]);
    expect(profileLinks({ skillsMount: "per-agent", mix: [{ id: "opencode", ref: "r", version: "1" }] })).toEqual([]);
    // Four skills folders and Claude's rules folder; Antigravity's and Pi's rules files; Codex's block.
    const lines = profileLinks({ skillsMount: "per-agent", mix: MIX });
    expect(lines.filter((line) => line.startsWith("psbx_link "))).toHaveLength(5);
    expect(lines.filter((line) => line.startsWith("psbx_flink "))).toHaveLength(2);
    expect(lines).toContain("psbx_codex_rules");
  });

  it("links every agent's folder, replaces an empty one, moves one with skills aside, and does it again without change", () => {
    mkdirSync(home(AGENT_SKILL_LINKS.claude!), { recursive: true });
    mkdirSync(join(home(AGENT_SKILL_LINKS.antigravity!), "own"), { recursive: true });
    mkdirSync(join(home(`${GUEST_HOME}/.codex/skills`), ".system"), { recursive: true });
    mkdirSync(home(`${GUEST_HOME}/.pi/agent`), { recursive: true });
    writeFileSync(home(AGENT_SKILL_LINKS.pi!), "a file");
    const notices = launch();
    for (const id of ["claude", "codex", "antigravity"]) {
      const link = home(AGENT_SKILL_LINKS[id]!);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(home(`${GUEST_PROFILES}/${id}/skills`));
    }
    // Codex keeps its own .system beside the link.
    expect(readdirSync(home(`${GUEST_HOME}/.codex/skills`)).sort()).toEqual([".system", "paseo-sbx"]);
    expect(readdirSync(home(`${GUEST_DISPLACED}/antigravity`))).toEqual(["own"]);
    expect(notices).toMatch(/skills had skills of its own: moved to .*displaced\/antigravity, so that antigravity gets only its profile's/);
    expect(notices).toMatch(/\.pi\/agent\/skills is not a folder: left as it is, so pi gets none/);
    expect(lstatSync(home(AGENT_SKILL_LINKS.pi!)).isFile()).toBe(true);
    // Start again: the links stay, nothing is moved again.
    expect(launch()).not.toMatch(/moved to/);
    expect(readlinkSync(home(AGENT_SKILL_LINKS.claude!))).toBe(home(`${GUEST_PROFILES}/claude/skills`));
    expect(existsSync(home(`${GUEST_DISPLACED}/claude`))).toBe(false);
  });

  it("points a link that goes elsewhere at the profile, and leaves skills alone when a folder already moved aside is in the way", () => {
    mkdirSync(home(`${GUEST_HOME}/.claude`), { recursive: true });
    symlinkSync(join(root, "elsewhere"), home(AGENT_SKILL_LINKS.claude!));
    mkdirSync(join(home(`${GUEST_DISPLACED}/antigravity`), "older"), { recursive: true });
    mkdirSync(join(home(AGENT_SKILL_LINKS.antigravity!), "own"), { recursive: true });
    const notices = launch();
    expect(readlinkSync(home(AGENT_SKILL_LINKS.claude!))).toBe(home(`${GUEST_PROFILES}/claude/skills`));
    expect(notices).toMatch(/config\/skills has skills of its own that could not be moved: antigravity gets them, not its profile's/);
    expect(readdirSync(home(AGENT_SKILL_LINKS.antigravity!))).toEqual(["own"]);
    expect(readdirSync(home(`${GUEST_DISPLACED}/antigravity`))).toEqual(["older"]);
  });
});

describe("profiles with rules and MCP", () => {
  it("fills rules and MCP in, field by field, and joins the rules", () => {
    expect(profileOf("codex", ["a", "a"])).toEqual({ id: "codex", skills: ["a"], rules: [], mcp: true });
    expect(rulesUnion([{ rules: ["x", "y"] }, { rules: ["y"] }, {}])).toEqual(["x", "y"]);
    expect(resolveProfiles(["claude", "codex"], ["a"], [{ id: "codex", rules: ["r"], mcp: false }])).toEqual([
      { id: "claude", skills: ["a"], rules: [], mcp: true },
      { id: "codex", skills: ["a"], rules: ["r"], mcp: false },
    ]);
  });

  it("strips the frontmatter for agents that do not read it, says which rules are conditional, and joins them", () => {
    const conditional = "---\npaths:\n  - src/**\n---\nUse tabs.\n";
    expect(isConditional(conditional)).toBe(true);
    expect(isConditional("---\ndescription: x\n---\nText")).toBe(false);
    expect(isConditional("No frontmatter")).toBe(false);
    expect(stripFrontmatter(conditional)).toBe("Use tabs.\n");
    expect(concatRules([{ name: "a", text: conditional }, { name: "b", text: "\n" }, { name: "c", text: "Be brief." }])).toBe("Use tabs.\n\nBe brief.\n");
    expect(concatRules([])).toBe("");
    // An empty frontmatter ends at its own second line, not at a later rule in the text.
    expect(stripFrontmatter("---\n---\nRule A\n\n---\nRule B\n")).toBe("Rule A\n\n---\nRule B\n");
    expect(isConditional("---\n---\npaths: x\n")).toBe(false);
  });
});

describe("B's launch with rules and MCP", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-rules-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const home = (path: string) => path.replace(GUEST_HOME, join(root, "home"));
  /** Runs launch lines with the VM's home under `root`; returns the notices and the exit code of `execScript`. */
  const run = (lines: string[]) => {
    try {
      return { out: execFileSync("sh", ["-c", `{ ${execScript(lines.map((line) => line.replaceAll(GUEST_HOME, join(root, "home"))))}; } 2>&1`], { encoding: "utf8" }), code: 0 };
    } catch (error) {
      const failed = error as { stdout: string; status: number };
      return { out: failed.stdout, code: failed.status };
    }
  };
  const MIX = ["claude", "codex", "antigravity", "pi"].map((id) => ({ id, ref: "r", version: "1" }));

  it("links Claude's rules folder and the rules files, moving a file of the agent's own aside", () => {
    mkdirSync(home(`${GUEST_HOME}/.gemini`), { recursive: true });
    writeFileSync(home(AGENT_RULE_LINKS.antigravity!.path), "my own rules");
    mkdirSync(home(`${GUEST_HOME}/.pi/agent`), { recursive: true });
    writeFileSync(home(AGENT_RULE_LINKS.pi!.path), "");
    const { out, code } = run(profileLinks({ skillsMount: "per-agent", mix: MIX }));
    expect(code).toBe(1);
    expect(out).toMatch(/GEMINI\.md had rules of its own: moved to .*displaced\/antigravity-GEMINI\.md, so that antigravity gets only its profile's/);
    expect(readlinkSync(home(AGENT_RULE_LINKS.claude!.path))).toBe(home(`${GUEST_PROFILES}/claude/rules`));
    expect(readlinkSync(home(AGENT_RULE_LINKS.antigravity!.path))).toBe(home(`${GUEST_PROFILES}/antigravity/RULES.md`));
    expect(readlinkSync(home(AGENT_RULE_LINKS.pi!.path))).toBe(home(`${GUEST_PROFILES}/pi/RULES.md`));
    expect(readFileSync(home(`${GUEST_DISPLACED}/antigravity-GEMINI.md`), "utf8")).toBe("my own rules");
    // Again: nothing moves, nothing fails.
    expect(run(profileLinks({ skillsMount: "per-agent", mix: MIX }))).toEqual({ out: "", code: 0 });
  });

  it("writes Codex's rules in a block after sbx's guidance, again on every run, and takes it out when it has none", () => {
    const agents = home(CODEX_AGENTS_FILE);
    const rules = home(`${GUEST_PROFILES}/codex/RULES.md`);
    mkdirSync(join(agents, ".."), { recursive: true });
    mkdirSync(join(rules, ".."), { recursive: true });
    const guidance = "<!-- sbx:guidance start -->\nsbx says\n<!-- sbx:guidance end -->";
    writeFileSync(agents, guidance);
    writeFileSync(rules, "Rule one.\n");
    const codex = profileLinks({ skillsMount: "per-agent", mix: [{ id: "codex", ref: "r", version: "1" }] });
    expect(run(codex)).toEqual({ out: "", code: 0 });
    expect(readFileSync(agents, "utf8")).toBe(`${guidance}\n${CODEX_RULES_START}\nRule one.\n${CODEX_RULES_END}\n`);
    writeFileSync(rules, "Rule two.\n");
    run(codex);
    run(codex);
    expect(readFileSync(agents, "utf8")).toBe(`${guidance}\n${CODEX_RULES_START}\nRule two.\n${CODEX_RULES_END}\n`);
    writeFileSync(rules, "");
    run(codex);
    expect(readFileSync(agents, "utf8")).toBe(`${guidance}\n`);
    // A start marker left without its end (edited in the VM) keeps what follows it.
    const orphan = `${guidance}\n${CODEX_RULES_START}\nold rule\nmy notes\n`;
    writeFileSync(agents, orphan);
    writeFileSync(rules, "Rule three.\n");
    run(codex);
    run(codex);
    expect(readFileSync(agents, "utf8")).toBe(`${orphan}${CODEX_RULES_START}\nRule three.\n${CODEX_RULES_END}\n`);
  });

  it("takes the MCP gateway out for an agent that is off, keeps it, and puts it back when it is on again", () => {
    const claude = home(`${GUEST_HOME}/.claude.json`);
    const codex = home(`${GUEST_HOME}/.codex/config.toml`);
    const pi = home(`${GUEST_HOME}/.pi/agent/mcp.json`);
    mkdirSync(join(codex, ".."), { recursive: true });
    mkdirSync(join(pi, ".."), { recursive: true });
    const gateway = { type: "http", url: "http://mcp-gateway.docker.internal/mcp", headers: { Authorization: "Bearer proxy-managed" } };
    writeFileSync(claude, JSON.stringify({ theme: "dark", mcpServers: { "mcp-gateway": gateway, mine: { url: "x" } } }));
    writeFileSync(pi, JSON.stringify({ mcpServers: { "mcp-gateway": gateway } }));
    const toml = 'model = "m"\n\n[mcp_servers.mcp-gateway]\nurl = "http://mcp-gateway.docker.internal/mcp"\nhttp_headers = { Authorization = "Bearer proxy-managed" }\n\n[mcp_servers.mine]\ncommand = "x"\n';
    writeFileSync(codex, toml);
    const mix = MIX;
    const off = (ids: string[]) => mix.map((entry) => ({ id: entry.id, skills: [], rules: [], mcp: !ids.includes(entry.id) }));
    expect(agentMcpLines({ mix, profiles: null })).toEqual([]);
    expect(run(agentMcpLines({ mix, profiles: off(["claude", "codex", "pi"]) }))).toEqual({ out: "", code: 0 });
    expect(JSON.parse(readFileSync(claude, "utf8"))).toEqual({ theme: "dark", mcpServers: { mine: { url: "x" } } });
    expect(JSON.parse(readFileSync(pi, "utf8"))).toEqual({ mcpServers: {} });
    expect(readFileSync(codex, "utf8")).toBe('model = "m"\n\n[mcp_servers.mine]\ncommand = "x"\n');
    expect(readdirSync(home(GUEST_MCP_KEPT)).sort()).toEqual(["claude.json", "codex.toml", "pi.json"]);
    // sbx puts Claude's back at a VM start; the launch takes it out again.
    writeFileSync(claude, JSON.stringify({ theme: "dark", mcpServers: { "mcp-gateway": gateway, mine: { url: "x" } } }));
    expect(run(agentMcpLines({ mix, profiles: off(["claude", "codex", "pi"]) })).code).toBe(0);
    expect(JSON.parse(readFileSync(claude, "utf8")).mcpServers).toEqual({ mine: { url: "x" } });
    // On again: the kept entries go back, the files keep their mode.
    const mode = statSync(claude).mode & 0o777;
    expect(run(agentMcpLines({ mix, profiles: off([]) }))).toEqual({ out: "", code: 0 });
    expect(JSON.parse(readFileSync(claude, "utf8")).mcpServers).toEqual({ mine: { url: "x" }, "mcp-gateway": gateway });
    expect(JSON.parse(readFileSync(pi, "utf8")).mcpServers).toEqual({ "mcp-gateway": gateway });
    expect(readFileSync(codex, "utf8")).toContain("[mcp_servers.mcp-gateway]\nurl = ");
    expect(statSync(claude).mode & 0o777).toBe(mode);
    expect(readdirSync(home(GUEST_MCP_KEPT))).toEqual([]);
    // sbx appends the table after a blank line at every start: taking it out leaves no blank line behind.
    const sbxStart = () => writeFileSync(codex, `${readFileSync(codex, "utf8").replace(/\[mcp_servers\.mcp-gateway\][^[]*/, "")}\n[mcp_servers.mcp-gateway]\nurl = "u"\n`);
    sbxStart();
    expect(run(agentMcpLines({ mix, profiles: off(["codex"]) })).code).toBe(0);
    const dropped = readFileSync(codex, "utf8");
    expect(dropped).toBe('model = "m"\n\n[mcp_servers.mine]\ncommand = "x"\n');
    sbxStart();
    expect(run(agentMcpLines({ mix, profiles: off(["codex"]) })).code).toBe(0);
    expect(readFileSync(codex, "utf8")).toBe(dropped);
  });

  it("fails, said, when an MCP file cannot be read", () => {
    const claude = home(`${GUEST_HOME}/.claude.json`);
    mkdirSync(join(claude, ".."), { recursive: true });
    writeFileSync(claude, "not json");
    const { out, code } = run(agentMcpLines({ mix: [{ id: "claude", ref: "r", version: "1" }], profiles: [{ id: "claude", skills: [], rules: [], mcp: false }] }));
    expect(code).toBe(1);
    expect(out).toMatch(/could not take the MCP gateway out of .*\.claude\.json: claude still gets the sandbox's MCP servers/);
  });
});
