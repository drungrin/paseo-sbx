import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHostSkillsRpc, type HostRecord, type Template } from "../shared/hosts";
import type { AgentProfile } from "../shared/profiles";
import { removeTemplate, writeTemplate } from "../server/hosts/template-store";

const TEMPLATE: Template = {
  id: "t-0123456789ab", name: "Base", from: null, agents: ["claude"], access: [], secrets: [], skills: [], profiles: [], mcp: [],
  memoryMiB: null, cpus: null, kubeAccess: null, mode: "clone", mounts: [], createdAt: 1, updatedAt: 1,
};
import { hostPaths, type HostPaths } from "../server/hosts/paths";
import { readRecord, writeRecord } from "../server/hosts/records";
import type { SbxResult, SbxRunner } from "../server/hosts/sbx";
import {
  addSkills,
  agentSkillsDir,
  importSkills,
  libraryView,
  readLibrary,
  removeSkill,
  profilesDir,
  removeSkillsDir,
  setHostSkills,
  skillsDir,
  skillsSyncError,
  SkillsFormatError,
  syncSkills,
  updateSkills,
} from "../server/hosts/skills";

let root: string;
let paths: HostPaths;
let store: string;
let library: string[];
let calls: string[][];
let results: Record<string, SbxResult>;
let run: SbxRunner;

const ok = (stdout = ""): SbxResult => ({ code: 0, stdout, stderr: "" });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-skills-")));
  paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: join(root, "run") }, join(root, "home"));
  store = join(root, "store");
  mkdirSync(store, { recursive: true });
  library = [];
  calls = [];
  results = {};
  run = async (args) => {
    calls.push(args);
    if (args[0] === "skills" && args[1] === "ls") return results["skills ls"] ?? ok(JSON.stringify({ store, skills: library }));
    return results[args.slice(0, 2).join(" ")] ?? ok();
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function skill(name: string, files: Record<string, string> = { "SKILL.md": `# ${name}\n` }): void {
  const dir = join(store, name);
  rmSync(dir, { recursive: true, force: true });
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), body);
  }
  if (!library.includes(name)) library.push(name);
}

function host(name: string, overrides: Partial<HostRecord> = {}): HostRecord {
  return writeRecord(paths, {
    name,
    source: `/src/${name.split("-")[2]}`,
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
    workload: null,
    mix: [],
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
    profiles: null,
    skillsMount: "shared",
    ports: [],
    state: "active",
    step: null,
    recreating: false,
    workspaceId: null,
    error: null,
    createdAt: 1,
    ...overrides,
  });
}

function copies(name: string): string[] {
  const dir = skillsDir(paths, name);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

const A = "paseo-host-a-000000aa";
const B = "paseo-host-b-000000bb";

describe("skills library", () => {
  it("reads sbx's store and list, and says when sbx's output does not fit", async () => {
    skill("one");
    expect(await readLibrary(run)).toEqual({ store, skills: ["one"] });
    results["skills ls"] = ok("one\ntwo\n");
    await expect(readLibrary(run)).rejects.toThrow(SkillsFormatError);
    results["skills ls"] = ok(JSON.stringify({ skills: ["one"] }));
    await expect(readLibrary(run)).rejects.toThrow(/unexpected shape \(store/);
  });

  it("lists each skill with the hosts that chose it, and the error instead of a list it cannot read", async () => {
    skill("one");
    skill("two");
    host(A, { skills: ["one"] });
    host(B, { skills: null });
    const template = writeTemplate(paths, { ...TEMPLATE, skills: ["two"] });
    expect(await libraryView({ paths, run })).toEqual({
      store,
      skills: [
        { name: "one", hosts: [{ name: A, title: "a/main" }], templates: [] },
        { name: "two", hosts: [], templates: [{ id: template.id, name: "Base" }] },
      ],
      error: null,
    });
    results["skills ls"] = { code: 1, stdout: "", stderr: "unknown command" };
    expect(await libraryView({ paths, run })).toMatchObject({ store: null, skills: [], error: expect.stringMatching(/unknown command/) });
  });

  it("adds from a repository with sbx's own flags, never an option as the repository, then refreshes the hosts that have them", async () => {
    skill("one", { "SKILL.md": "v1" });
    host(A, { skills: ["one"] });
    host(B, { skills: ["two"] });
    await syncSkills({ paths, run }, A);
    skill("one", { "SKILL.md": "v2" });
    await addSkills({ paths, run }, { repository: " owner/repo ", skills: ["one"], replace: true });
    expect(calls).toContainEqual(["skills", "add", "--no-input", "--force", "--skill", "one", "--", "owner/repo"]);
    expect(readFileSync(join(skillsDir(paths, A), "one", "SKILL.md"), "utf8")).toBe("v2");
    // B does not have it: its folder is not touched.
    expect(existsSync(skillsDir(paths, B))).toBe(false);
    await expect(addSkills({ paths, run }, { repository: "--upload-pack=x" })).rejects.toThrow(/owner\/repository/);
    await expect(addSkills({ paths, run }, { repository: "a b" })).rejects.toThrow(/one line/);
  });

  it("imports and updates through sbx, refreshing every copy after an import and the named ones after an update", async () => {
    skill("one", { "SKILL.md": "v1" });
    host(A, { skills: ["one"] });
    await importSkills({ paths, run });
    expect(calls).toContainEqual(["skills", "import", "--no-input"]);
    // sbx 0.55 with --no-input, for a skill already in the store.
    results["skills import"] = { code: 1, stdout: "", stderr: "error: prompts are disabled by --no-input; run without --no-input to answer the prompt" };
    await expect(importSkills({ paths, run })).rejects.toThrow(/already in the library: do it again with replace/);
    delete results["skills import"];
    expect(readFileSync(join(skillsDir(paths, A), "one", "SKILL.md"), "utf8")).toBe("v1");
    skill("one", { "SKILL.md": "v2" });
    await updateSkills({ paths, run }, ["one"]);
    expect(calls).toContainEqual(["skills", "update", "--no-input", "one"]);
    expect(readFileSync(join(skillsDir(paths, A), "one", "SKILL.md"), "utf8")).toBe("v2");
  });

  it("refuses to remove a skill a host has chosen, naming it", async () => {
    skill("one");
    host(A, { skills: ["one"] });
    await expect(removeSkill({ paths, run }, "one")).rejects.toThrow(/one is chosen for a\/main \(paseo-host-a-000000aa\): drop it there first/);
    expect(calls.some((args) => args[1] === "rm")).toBe(false);
    // A host whose skills cannot change says what to do instead.
    host(A, { skills: ["one"], state: "failed" });
    await expect(removeSkill({ paths, run }, "one")).rejects.toThrow(/which is failed: remove or recreate it/);
    host(A, { skills: [] });
    // A template that has it counts too.
    const template = writeTemplate(paths, { ...TEMPLATE, skills: ["one"] });
    await expect(removeSkill({ paths, run }, "one")).rejects.toThrow(/one is chosen for the template "Base": drop it there first/);
    removeTemplate(paths, template.id);
    await removeSkill({ paths, run }, "one");
    expect(calls).toContainEqual(["skills", "rm", "--no-input", "--force", "one"]);
    await expect(removeSkill({ paths, run }, "../x")).rejects.toThrow(/not a skill name/);
  });

  it("makes a host's copies only between the library's changes, never while sbx rewrites the store", async () => {
    skill("one");
    host(A, { skills: ["one"] });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const base = run;
    run = async (args, options) => {
      if (args[1] === "update") {
        calls.push(args);
        await held;
        return ok();
      }
      return base(args, options);
    };
    const updating = updateSkills({ paths, run }, []);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const syncing = syncSkills({ paths, run }, A);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The sync waits: no read of the store while the update runs.
    expect(calls.map((args) => args.slice(0, 2).join(" "))).toEqual(["skills update"]);
    release();
    await Promise.all([updating, syncing]);
    expect(copies(A)).toEqual(["one"]);
  });
});

describe("a host's skills folder", () => {
  it("copies the chosen skills, drops the others, and copies again only what changed", async () => {
    skill("one", { "SKILL.md": "one", "bin/run.sh": "#!/bin/sh\n" });
    chmodSync(join(store, "one", "bin", "run.sh"), 0o755);
    skill("two");
    host(A, { skills: ["one", "two"] });
    expect(await syncSkills({ paths, run }, A)).toEqual({ copied: ["one", "two"], removed: [] });
    expect(copies(A)).toEqual(["one", "two"]);
    expect(statSync(join(skillsDir(paths, A), "one", "bin", "run.sh")).mode & 0o777).toBe(0o755);
    expect(statSync(join(skillsDir(paths, A), "one", "SKILL.md")).mode & 0o777).toBe(0o644);
    expect(statSync(skillsDir(paths, A)).mode & 0o777).toBe(0o700);
    expect(await syncSkills({ paths, run }, A)).toEqual({ copied: [], removed: [] });
    skill("two", { "SKILL.md": "changed" });
    host(A, { skills: ["two"] });
    expect(await syncSkills({ paths, run }, A)).toEqual({ copied: ["two"], removed: ["one"] });
    expect(copies(A)).toEqual(["two"]);
    // Nothing is left where copies are made.
    expect(readdirSync(join(paths.root, "skills-work"))).toEqual([]);
  });

  it("never leaves a partial copy in the mounted folder: a copy that fails keeps the last one whole", async () => {
    skill("one", { "SKILL.md": "v1", "ref.md": "r1" });
    host(A, { skills: ["one"] });
    await syncSkills({ paths, run }, A);
    skill("one", { "SKILL.md": "v2", "ref.md": "r2" });
    // The new copy cannot be written where copies are made: one written in the mounted folder would get through.
    const work = join(paths.root, "skills-work");
    chmodSync(work, 0o500);
    try {
      await expect(syncSkills({ paths, run }, A)).rejects.toThrow(/EACCES|permission/);
    } finally {
      chmodSync(work, 0o700);
    }
    expect(readdirSync(join(skillsDir(paths, A), "one")).sort()).toEqual(["SKILL.md", "ref.md"]);
    expect(readFileSync(join(skillsDir(paths, A), "one", "SKILL.md"), "utf8")).toBe("v1");
    expect(copies(A)).toEqual(["one"]);
    expect(readdirSync(join(paths.root, "skills-work"))).toEqual([]);
    expect(skillsSyncError(A)).toMatch(/EACCES|permission/);
  });

  it("keeps the last copy of a skill the library lost, and says so", async () => {
    skill("one");
    host(A, { skills: ["one"] });
    await syncSkills({ paths, run }, A);
    library = [];
    await expect(syncSkills({ paths, run }, A)).rejects.toThrow(/not in the skills library any more.*one/);
    expect(copies(A)).toEqual(["one"]);
    expect(skillsSyncError(A)).toMatch(/one/);
    library = ["one"];
    await syncSkills({ paths, run }, A);
    expect(skillsSyncError(A)).toBeNull();
  });

  it("refreshes one host's folder one change at a time, each from the record as it is then", async () => {
    skill("one");
    skill("two");
    host(A, { skills: ["one"] });
    const first = syncSkills({ paths, run }, A);
    host(A, { skills: ["two"] });
    const second = syncSkills({ paths, run }, A);
    await Promise.all([first, second]);
    expect(copies(A)).toEqual(["two"]);
  });

  it("chooses a host's skills from the library only, live, and refuses a host from before per-sandbox skills", async () => {
    skill("one");
    skill("two");
    host(A, { skills: ["one"] });
    await syncSkills({ paths, run }, A);
    await expect(setHostSkills({ paths, run }, A, ["two", "nope"])).rejects.toThrow(/not in the skills library: nope/);
    expect(readRecord(paths, A)?.skills).toEqual(["one"]);
    expect((await setHostSkills({ paths, run }, A, ["two", "two"])).skills).toEqual(["two"]);
    expect(copies(A)).toEqual(["two"]);
    host(B, { skills: null });
    await expect(setHostSkills({ paths, run }, B, ["one"])).rejects.toThrow(/Recreate it to choose its skills/);
    host(B, { skills: [], state: "provisioning" });
    await expect(setHostSkills({ paths, run }, B, ["one"])).rejects.toThrow(/provisioning/);
  });

  it("does nothing for a host from before per-sandbox skills, and its folder goes with Remove", async () => {
    host(A, { skills: null });
    expect(await syncSkills({ paths, run }, A)).toEqual({ copied: [], removed: [] });
    expect(existsSync(skillsDir(paths, A))).toBe(false);
    expect(calls).toEqual([]);
    host(B, { skills: [] });
    await syncSkills({ paths, run }, B);
    expect(existsSync(skillsDir(paths, B))).toBe(true);
    removeSkillsDir(paths, B);
    expect(existsSync(skillsDir(paths, B))).toBe(false);
  });
});

describe("a per-agent host's skills folders", () => {
  it("takes each agent's skills alone: rules and MCP have their own calls", () => {
    expect(setHostSkillsRpc.input.safeParse({ name: "h", profiles: [{ id: "claude", skills: [] }] }).success).toBe(true);
    expect(setHostSkillsRpc.input.safeParse({ name: "h", profiles: [{ id: "claude", rules: ["style"] }] }).success).toBe(false);
  });

  const MIX = [
    { id: "claude", ref: "docker.io/sbx/claude-mixin:1", version: "1" },
    { id: "codex", ref: "docker.io/sbx/codex-mixin:1", version: "1" },
  ];
  const perAgent = (profiles: AgentProfile[], overrides: Partial<HostRecord> = {}) =>
    host(A, { workload: "docker.io/sbx/shell:1", mix: MIX, skillsMount: "per-agent", profiles, skills: [...new Set(profiles.flatMap((p) => p.skills))], ...overrides });
  const agentCopies = (agent: string) => {
    const dir = agentSkillsDir(paths, A, agent);
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };

  it("copies each agent's skills into its own folder, nothing into the shared one, and drops an agent's folder with its profile", async () => {
    skill("one");
    skill("two");
    perAgent([
      { id: "claude", skills: ["one", "two"], rules: [], mcp: true },
      { id: "codex", skills: [], rules: [], mcp: true },
    ]);
    // A shared folder left by the Recreate that made it per-agent goes.
    mkdirSync(join(skillsDir(paths, A), "one"), { recursive: true });
    expect(await syncSkills({ paths, run }, A)).toEqual({ copied: ["claude: one", "claude: two"], removed: [] });
    expect(agentCopies("claude")).toEqual(["one", "two"]);
    expect(agentCopies("codex")).toEqual([]);
    expect(existsSync(agentSkillsDir(paths, A, "codex"))).toBe(true);
    expect(existsSync(skillsDir(paths, A))).toBe(false);
    expect(statSync(profilesDir(paths, A)).mode & 0o777).toBe(0o700);
    perAgent([{ id: "codex", skills: ["two"], rules: [], mcp: true }], { mix: [MIX[1]!] });
    expect(await syncSkills({ paths, run }, A)).toEqual({ copied: ["codex: two"], removed: ["claude/"] });
    expect(readdirSync(profilesDir(paths, A))).toEqual(["codex"]);
    expect(agentCopies("codex")).toEqual(["two"]);
    removeSkillsDir(paths, A);
    expect(existsSync(profilesDir(paths, A))).toBe(false);
  });

  it("chooses skills for every agent or for some, refusing an agent the host does not have", async () => {
    skill("one");
    skill("two");
    perAgent([
      { id: "claude", skills: ["one"], rules: [], mcp: true },
      { id: "codex", skills: ["one"], rules: [], mcp: true },
    ]);
    const some = await setHostSkills({ paths, run }, A, { profiles: [{ id: "codex", skills: [], rules: [], mcp: true }] });
    expect(some).toMatchObject({ skills: ["one"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }, { id: "codex", skills: [], rules: [], mcp: true }] });
    expect(agentCopies("codex")).toEqual([]);
    const every = await setHostSkills({ paths, run }, A, { skills: ["two"], profiles: [{ id: "claude", skills: ["one", "two"], rules: [], mcp: true }] });
    expect(every).toMatchObject({ skills: ["one", "two"], profiles: [{ id: "claude", skills: ["one", "two"], rules: [], mcp: true }, { id: "codex", skills: ["two"], rules: [], mcp: true }] });
    expect(agentCopies("claude")).toEqual(["one", "two"]);
    expect(agentCopies("codex")).toEqual(["two"]);
    await expect(setHostSkills({ paths, run }, A, { profiles: [{ id: "pi", skills: [], rules: [], mcp: true }] })).rejects.toThrow(/pi is not one of/);
    await expect(setHostSkills({ paths, run }, A, { profiles: [{ id: "codex", skills: ["nope"], rules: [], mcp: true }] })).rejects.toThrow(/not in the skills library: nope/);
    await expect(setHostSkills({ paths, run }, A, { profiles: [{ id: "codex", skills: [], rules: [], mcp: true }, { id: "codex", skills: ["one"], rules: [], mcp: true }] })).rejects.toThrow(/two profiles/);
    expect(readRecord(paths, A)?.profiles).toEqual([{ id: "claude", skills: ["one", "two"], rules: [], mcp: true }, { id: "codex", skills: ["two"], rules: [], mcp: true }]);
  });

  it("gives a shared VM the same skills for every agent, and refuses one agent's own there", async () => {
    skill("one");
    host(A, { workload: "docker.io/sbx/shell:1", mix: MIX, skills: [] });
    await expect(setHostSkills({ paths, run }, A, { profiles: [{ id: "codex", skills: ["one"], rules: [], mcp: true }] })).rejects.toThrow(/Recreate it to choose per agent/);
    expect(await setHostSkills({ paths, run }, A, { skills: ["one"] })).toMatchObject({ skills: ["one"], profiles: null, skillsMount: "shared" });
    expect(copies(A)).toEqual(["one"]);
    expect(existsSync(profilesDir(paths, A))).toBe(false);
  });

  it("counts a skill in an agent's profile or a template's as used", async () => {
    skill("one");
    perAgent([
      { id: "claude", skills: [], rules: [], mcp: true },
      { id: "codex", skills: ["one"], rules: [], mcp: true },
    ]);
    await expect(removeSkill({ paths, run }, "one")).rejects.toThrow(/one is chosen for a\/main/);
    perAgent([{ id: "claude", skills: [], rules: [], mcp: true }, { id: "codex", skills: [], rules: [], mcp: true }]);
    const template = writeTemplate(paths, { ...TEMPLATE, profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }] });
    await expect(removeSkill({ paths, run }, "one")).rejects.toThrow(/the template "Base"/);
    expect((await libraryView({ paths, run })).skills).toEqual([{ name: "one", hosts: [], templates: [{ id: template.id, name: "Base" }] }]);
  });
});
