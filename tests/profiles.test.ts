import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GUEST_DISPLACED, profileLinks } from "../server/hosts/daemon";
import { profilesOf, resolveProfiles, skillsUnion } from "../shared/profiles";
import { AGENT_SKILL_LINKS, GUEST_HOME, GUEST_PROFILES } from "../shared/workspace";

describe("agent profiles", () => {
  it("joins the skills, reads a host's profiles and resolves the ones given", () => {
    expect(skillsUnion([{ skills: ["a", "b"] }, { skills: ["b", "c"] }, { skills: [] }])).toEqual(["a", "b", "c"]);
    expect(profilesOf({ profiles: [{ id: "codex", skills: ["a"] }], skills: ["a", "b"] }, ["claude", "codex"])).toEqual([{ id: "codex", skills: ["a"] }]);
    // A host made before profiles: every agent sees the host's skills; before per-sandbox skills, the whole library.
    expect(profilesOf({ profiles: null, skills: ["a"] }, ["claude", "codex"])).toEqual([{ id: "claude", skills: ["a"] }, { id: "codex", skills: ["a"] }]);
    expect(profilesOf({ profiles: null, skills: null }, ["claude"])).toBeNull();
    expect(resolveProfiles(["claude", "codex"], ["a", "a"], [{ id: "codex", skills: [] }])).toEqual([{ id: "claude", skills: ["a"] }, { id: "codex", skills: [] }]);
    expect(() => resolveProfiles(["claude"], [], [{ id: "pi", skills: [] }])).toThrow(/pi, which is not one of the sandbox's agents/);
    expect(() => resolveProfiles(["claude"], [], [{ id: "claude", skills: [] }, { id: "claude", skills: ["a"] }])).toThrow(/two profiles were given for claude/);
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
    expect(profileLinks({ skillsMount: "per-agent", mix: MIX }).filter((line) => line.startsWith("psbx_link "))).toHaveLength(4);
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
