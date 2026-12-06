import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostRecordSchema, type HostRecord, type Template } from "../shared/hosts";
import { templateCredentialsFile, writeHostCredentials } from "../server/hosts/credentials";
import { removeHostMcp } from "../server/hosts/mcp";
import { hostPaths, type HostPaths } from "../server/hosts/paths";
import { writeRecord } from "../server/hosts/records";
import type { SbxResult, SbxRunner } from "../server/hosts/sbx";
import { readTemplate, readTemplateCredentials, writeTemplate } from "../server/hosts/template-store";
import { applyTemplate, deleteTemplate, editTemplate, listTemplateViews, saveTemplate, saveTemplateFromHost, type TemplateDeps } from "../server/hosts/templates";
import { saveRule } from "../server/hosts/rules";

let root: string;
let paths: HostPaths;
let library: string[];
let registry: string[];
let sbxSecrets: { name: string; scope: string }[];
let calls: string[][];
let run: SbxRunner;
let deps: TemplateDeps;

const ok = (stdout = ""): SbxResult => ({ code: 0, stdout, stderr: "" });
const NAME = "paseo-host-app-0123abcd";
const HTTPS = "https://api.example.com/v1";
const TOKEN = "tok-fake-endpoint-0001";
const KEY = "ghp-fake-secret-0001";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-templates-")));
  paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: join(root, "run") }, join(root, "home"));
  library = ["one", "two"];
  registry = ["deepwiki", "exa"];
  sbxSecrets = [];
  calls = [];
  run = async (args) => {
    calls.push(args);
    if (args[0] === "skills" && args[1] === "ls") return ok(JSON.stringify({ store: join(root, "store"), skills: library }));
    if (args[0] === "mcp" && args[1] === "ls") return ok(JSON.stringify(registry.map((name) => ({ name, status: "ready" }))));
    if (args[0] === "secret" && args[1] === "ls") return ok(JSON.stringify({ secrets: sbxSecrets.map((secret) => ({ ...secret, type: "service", secret: "sk-****" })) }));
    return ok();
  };
  let now = 1000;
  deps = { paths, run, now: () => now++ };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function host(overrides: Partial<HostRecord> = {}): HostRecord {
  return writeRecord(
    paths,
    hostRecordSchema.parse({
      name: NAME,
      source: "/src/app",
      branch: "main",
      staging: "/st",
      port: 40123,
      registrationId: "hst_1",
      serverId: "srv_b",
      state: "active",
      error: null,
      createdAt: 1,
      workload: "docker.io/sbx/shell:1@sha256:0",
      mix: [
        { id: "claude", ref: "r", version: "1" },
        { id: "codex", ref: "r", version: "1" },
      ],
      access: [
        { id: "claude", mode: "endpoint", url: HTTPS, auth: "api-key", model: "m", token: "sbx", placeholder: "sbx-cs-old", rule: "api.example.com:443" },
        { id: "codex", mode: "signin" },
      ],
      mcp: ["exa"],
      skills: ["one"],
      memoryMiB: 4096,
      cpus: 2,
      mode: "direct",
      mounts: [{ path: "/data/libs", target: null, readOnly: true }],
      ...overrides,
    }),
  );
}

const template = (overrides: Partial<Template> = {}): Template => ({
  id: "t-0123456789ab",
  name: "Base",
  from: null,
  agents: ["claude", "codex"],
  access: [{ id: "claude", mode: "endpoint", url: HTTPS, auth: "api-key", apiType: null, model: "m", token: "sbx" }],
  secrets: ["github"],
  skills: ["one"],
  profiles: [],
  mcp: ["exa"],
  memoryMiB: 4096,
  cpus: 2,
  kubeAccess: null,
  mode: "clone",
  mounts: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const credentials = { secrets: { github: KEY }, endpoints: { claude: { url: HTTPS, token: TOKEN } } };

describe("turning a sandbox host into a template", () => {
  it("takes its agents, access, secrets, skills, MCP, resources, mode and folders, with the values of its copy", async () => {
    host();
    writeHostCredentials(paths, NAME, credentials);
    sbxSecrets = [{ name: "github", scope: NAME }, { name: "openai", scope: "global" }];
    const view = await saveTemplateFromHost(deps, { host: NAME, name: " Base " });
    expect(view).toMatchObject({
      name: "Base",
      from: NAME,
      agents: ["claude", "codex"],
      // Codex's sign-in is left to sbx at creation, as for a new sandbox.
      access: [{ id: "claude", mode: "endpoint", url: HTTPS, auth: "api-key", model: "m", token: "sbx" }],
      secrets: ["github"],
      skills: ["one"],
      mcp: ["exa"],
      memoryMiB: 4096,
      cpus: 2,
      mode: "direct",
      mounts: [{ path: "/data/libs", readOnly: true }],
      credentials: [
        { kind: "secret", key: "github", url: null, stored: true },
        { kind: "token", key: "claude", url: HTTPS, stored: true },
      ],
      missingSkills: [],
      missingMcp: [],
    });
    expect(readTemplateCredentials(paths, view.id)).toEqual(credentials);
    const file = templateCredentialsFile(paths, view.id);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Never a value outside the credentials file.
    expect(JSON.stringify(view)).not.toContain(TOKEN);
    expect(JSON.stringify(view)).not.toContain(KEY);
    expect(readFileSync(join(paths.root, "templates", `${view.id}.json`), "utf8")).not.toContain(TOKEN);
  });

  it("lists a value its copy lacks as missing, takes it when given, and needs replace for a name taken", async () => {
    host({ skills: null, workload: null, mix: [], access: [] });
    sbxSecrets = [{ name: "github", scope: NAME }];
    // An old-base host: Claude; one from before per-sandbox skills: the library's skills now.
    const first = await saveTemplateFromHost(deps, { host: NAME, name: "Old" });
    expect(first).toMatchObject({ agents: ["claude"], skills: ["one", "two"], credentials: [{ kind: "secret", key: "github", stored: false }] });
    await expect(saveTemplateFromHost(deps, { host: NAME, name: "old" })).rejects.toThrow(/There is a template named "Old": replace it/);
    const replaced = await saveTemplateFromHost(deps, { host: NAME, name: "old", replace: true, secrets: [{ service: "github", value: KEY }] });
    expect(replaced.id).toBe(first.id);
    expect(replaced.createdAt).toBe(first.createdAt);
    expect(replaced.credentials).toEqual([{ kind: "secret", key: "github", url: null, stored: true }]);
    expect(readdirSync(join(paths.root, "templates"))).toHaveLength(1);
  });

  it("asks a missing endpoint token once, and refuses a host without a usable VM", async () => {
    host();
    const view = await saveTemplateFromHost(deps, { host: NAME, name: "Base" });
    expect(view.credentials).toEqual([{ kind: "token", key: "claude", url: HTTPS, stored: false }]);
    await expect(saveTemplateFromHost(deps, { host: NAME, name: "Base", replace: true, tokens: { claude: "short" } })).rejects.toThrow(/at least 8/);
    await expect(saveTemplateFromHost(deps, { host: NAME, name: "Base", replace: true, tokens: { codex: TOKEN } })).rejects.toThrow(/Codex has no endpoint token/);
    const given = await saveTemplateFromHost(deps, { host: NAME, name: "Base", replace: true, tokens: { claude: TOKEN } });
    expect(given.credentials).toEqual([{ kind: "token", key: "claude", url: HTTPS, stored: true }]);
    host({ state: "failed" });
    await expect(saveTemplateFromHost(deps, { host: NAME, name: "Other" })).rejects.toThrow(/no usable VM \(it is failed\)/);
    host({ serverId: null });
    await expect(saveTemplateFromHost(deps, { host: NAME, name: "Other" })).rejects.toThrow(/no usable VM/);
  });
});

describe("saving New sandbox's choices", () => {
  it("copies unchanged values from the template it started from, a token only for the same URL", async () => {
    writeTemplate(paths, template(), credentials);
    const view = await saveTemplate(deps, {
      name: "Copy",
      fromTemplateId: "t-0123456789ab",
      agents: ["claude", "codex"],
      access: {
        claude: { mode: "endpoint", url: "https://api.example.com/v1", auth: "api-key", model: "m" },
        codex: { mode: "endpoint", url: "https://other.example.com/v1" },
      },
      secrets: [{ service: "github" }, { service: "openai", value: " sk-fake-2 " }],
      skills: ["two"],
      mcp: ["deepwiki"],
      cpus: 0,
    });
    expect(view.credentials).toEqual([
      { kind: "secret", key: "github", url: null, stored: true },
      { kind: "secret", key: "openai", url: null, stored: true },
      { kind: "token", key: "claude", url: HTTPS, stored: true },
      // Another URL never takes the old one's token.
      { kind: "token", key: "codex", url: "https://other.example.com/v1", stored: false },
    ]);
    expect(view).toMatchObject({ skills: ["two"], mcp: ["deepwiki"], cpus: null, memoryMiB: null, mode: "clone" });
    expect(readTemplateCredentials(paths, view.id)).toEqual({ secrets: { github: KEY, openai: "sk-fake-2" }, endpoints: { claude: { url: HTTPS, token: TOKEN } } });
  });

  it("checks the choices as a creation would", async () => {
    const base = { name: "T", agents: ["claude"] };
    await expect(saveTemplate(deps, { ...base, access: { codex: { mode: "key" } } })).rejects.toThrow(/codex is not one of this template's agents/);
    await expect(saveTemplate(deps, { ...base, access: { claude: { mode: "signin" } } })).rejects.toThrow(/cannot use signin/);
    await expect(saveTemplate(deps, { ...base, access: { claude: { mode: "endpoint", url: "ftp://x" } } })).rejects.toThrow(/http\(s\) URL/);
    await expect(saveTemplate(deps, { ...base, secrets: [{ service: "nosuch", value: "v" }] })).rejects.toThrow(/not a service sbx keeps/);
    await expect(saveTemplate(deps, { ...base, skills: ["gone"] })).rejects.toThrow(/not in the skills library: gone/);
    await expect(saveTemplate(deps, { ...base, mcp: ["gone"] })).rejects.toThrow(/MCP servers not registered: gone/);
    await expect(saveTemplate(deps, { ...base, fromTemplateId: "t-000000000000" })).rejects.toThrow(/no template t-000000000000/);
    expect(await saveTemplate(deps, base)).toMatchObject({ agents: ["claude"], access: [], credentials: [] });
  });
});

describe("the template list and its edits", () => {
  it("flags skills and MCP servers that are gone, renames, edits and removes", async () => {
    writeTemplate(paths, template(), credentials);
    library = ["two"];
    registry = [];
    let { templates, error } = await listTemplateViews(deps);
    expect(error).toBeNull();
    expect(templates[0]).toMatchObject({ missingSkills: ["one"], missingMcp: ["exa"] });
    await expect(editTemplate(deps, { id: "t-0123456789ab", skills: ["one"] })).rejects.toThrow(/not in the skills library: one/);
    writeTemplate(paths, template({ id: "t-aaaaaaaaaaaa", name: "Other" }));
    await expect(editTemplate(deps, { id: "t-0123456789ab", name: "other" })).rejects.toThrow(/There is a template named "Other"/);
    const edited = await editTemplate(deps, { id: "t-0123456789ab", name: "Renamed", skills: ["two"], mcp: [], memoryMiB: null, cpus: 0 });
    expect(edited).toMatchObject({ name: "Renamed", skills: ["two"], mcp: [], memoryMiB: null, cpus: null, missingSkills: [], missingMcp: [] });
    // Credentials stay as they were.
    expect(readTemplateCredentials(paths, "t-0123456789ab")).toEqual(credentials);
    expect(deleteTemplate(paths, "t-0123456789ab")).toBe(true);
    expect(readTemplate(paths, "t-0123456789ab")).toBeNull();
    expect(() => readFileSync(templateCredentialsFile(paths, "t-0123456789ab"))).toThrow();
    expect(deleteTemplate(paths, "t-0123456789ab")).toBe(false);
    ({ templates } = await listTemplateViews(deps));
    expect(templates.map((entry) => entry.name)).toEqual(["Other"]);
  });

  it("says what sbx could not tell instead of flagging", async () => {
    writeTemplate(paths, template());
    run = async (args) => (calls.push(args), { code: 1, stdout: "", stderr: "unknown command" });
    const listed = await listTemplateViews({ ...deps, run });
    expect(listed.error).toMatch(/skills library.*unknown command.*MCP servers/);
    expect(listed.templates[0]).toMatchObject({ missingSkills: null, missingMcp: null });
  });

  it("is counted by the MCP registry's removal", async () => {
    writeTemplate(paths, template());
    await expect(removeHostMcp({ paths, run }, "exa")).rejects.toThrow(/exa is in the template "Base": drop it there first/);
    expect(calls.some((args) => args[1] === "rm")).toBe(false);
  });
});

describe("creating from a template", () => {
  const ticket = { context: "dev", file: "/kube", ticket: "tk" };

  it("inherits what is not given, with its values, and clears what is null or empty", async () => {
    writeTemplate(paths, template({ mounts: [{ path: "/data", readOnly: true }], mode: "direct" }), credentials);
    const input = await applyTemplate(deps, { source: "/src/app", template: "t-0123456789ab" });
    expect(input).toEqual({
      source: "/src/app",
      agents: ["claude", "codex"],
      access: { claude: { mode: "endpoint", url: HTTPS, auth: "api-key", model: "m", token: TOKEN } },
      secrets: [{ service: "github", value: KEY }],
      skills: ["one"],
      // A template from before profiles: every agent gets its skills.
      profiles: [
        { id: "claude", skills: ["one"], rules: [], mcp: true },
        { id: "codex", skills: ["one"], rules: [], mcp: true },
      ],
      mcp: ["exa"],
      memoryMiB: 4096,
      cpus: 2,
      kubeAccess: null,
      mode: "direct",
      mounts: [{ path: "/data", readOnly: true }],
      template: { id: "t-0123456789ab", name: "Base" },
    });
    const cleared = await applyTemplate(deps, { source: "/s", template: "t-0123456789ab", memoryMiB: null, cpus: 0, skills: [], mcp: [], mounts: [], agents: ["codex"] });
    expect(cleared).toMatchObject({ memoryMiB: null, cpus: 0, skills: [], profiles: [{ id: "codex", skills: [], rules: [], mcp: true }], mcp: [], mounts: [], agents: ["codex"], access: {} });
  });

  it("merges access and secrets, the given winning, and reuses a token only for the same URL", async () => {
    writeTemplate(paths, template(), credentials);
    const same = await applyTemplate(deps, {
      source: "/s",
      template: "t-0123456789ab",
      access: { claude: { mode: "endpoint", url: "https://api.example.com/v1", model: "other" } },
      secrets: [{ service: "github", value: "ghp-given-0002" }, { service: "openai", value: "sk-given" }],
    });
    expect(same.access).toEqual({ claude: { mode: "endpoint", url: "https://api.example.com/v1", model: "other", token: TOKEN } });
    expect(same.secrets).toEqual([{ service: "github", value: "ghp-given-0002" }, { service: "openai", value: "sk-given" }]);
    const moved = await applyTemplate(deps, { source: "/s", template: "t-0123456789ab", access: { claude: { mode: "endpoint", url: "https://moved.example.com/v1" } } });
    expect(moved.access).toEqual({ claude: { mode: "endpoint", url: "https://moved.example.com/v1" } });
    // Null drops the template's secrets, even one it lacks a value for; given ones still count.
    writeTemplate(paths, template({ secrets: ["github", "openai"] }), credentials);
    expect((await applyTemplate(deps, { source: "/s", template: "t-0123456789ab", secrets: null })).secrets).toEqual([]);
    await expect(applyTemplate(deps, { source: "/s", template: "t-0123456789ab" })).rejects.toThrow(/lacks the openai secret/);
  });

  it("asks for a value the template lacks, naming it", async () => {
    writeTemplate(paths, template(), { secrets: {}, endpoints: {} });
    await expect(applyTemplate(deps, { source: "/s", template: "t-0123456789ab" })).rejects.toThrow(
      /the template "Base" lacks Claude Code's endpoint token, the github secret: give them to create from it/,
    );
    const given = await applyTemplate(deps, {
      source: "/s",
      template: "t-0123456789ab",
      access: { claude: { mode: "endpoint", url: HTTPS, token: TOKEN } },
      secrets: [{ service: "github", value: KEY }],
    });
    expect(given.secrets).toEqual([{ service: "github", value: KEY }]);
  });

  it("refuses a template whose skill or MCP server is gone, and a Kubernetes context not selected again", async () => {
    writeTemplate(paths, template({ kubeAccess: { context: "dev", file: "/kube" } }), credentials);
    library = ["two"];
    await expect(applyTemplate(deps, { source: "/s", template: "t-0123456789ab", kubeAccess: null })).rejects.toThrow(
      /the template "Base" has skills no longer in the library: one: edit it, or choose the skills/,
    );
    library = ["one"];
    registry = [];
    await expect(applyTemplate(deps, { source: "/s", template: "t-0123456789ab", kubeAccess: null })).rejects.toThrow(/MCP servers no longer registered: exa/);
    // Chosen anew, they are checked as at any creation.
    registry = ["exa"];
    await expect(applyTemplate(deps, { source: "/s", template: "t-0123456789ab" })).rejects.toThrow(
      /pre-selects the Kubernetes context dev: select it again, or choose none/,
    );
    expect((await applyTemplate(deps, { source: "/s", template: "t-0123456789ab", kubeAccess: null })).kubeAccess).toBeNull();
    expect((await applyTemplate(deps, { source: "/s", template: "t-0123456789ab", kubeAccess: ticket })).kubeAccess).toEqual(ticket);
    await expect(applyTemplate(deps, { source: "/s", template: "t-000000000000" })).rejects.toThrow(/no template/);
  });

  it("refuses a template whose credentials cannot be read", async () => {
    writeTemplate(paths, template());
    mkdirSync(join(paths.root, "credentials", "templates"), { recursive: true });
    writeFileSync(templateCredentialsFile(paths, "t-0123456789ab"), "nope");
    await expect(applyTemplate(deps, { source: "/s", template: "t-0123456789ab" })).rejects.toThrow(/the template "Base"'s credentials cannot be read/);
  });
});

describe("each agent's skills in a template", () => {
  it("keeps a host's profiles, writes out each agent's when saved, and edits them for one agent or every one", async () => {
    host({ skillsMount: "per-agent", skills: ["one"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }, { id: "codex", skills: [], rules: [], mcp: true }] });
    const fromHost = await saveTemplateFromHost(deps, { host: NAME, name: "Mine" });
    expect(fromHost).toMatchObject({ skills: ["one"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }, { id: "codex", skills: [], rules: [], mcp: true }] });
    // A host made before profiles: every agent with the host's skills.
    host({ name: "paseo-host-old-0123abcd", skills: ["two"] });
    expect(await saveTemplateFromHost(deps, { host: "paseo-host-old-0123abcd", name: "Old" })).toMatchObject({ profiles: [{ id: "claude", skills: ["two"], rules: [], mcp: true }, { id: "codex", skills: ["two"], rules: [], mcp: true }] });

    const saved = await saveTemplate(deps, { name: "Split", agents: ["claude", "codex"], skills: ["one"], profiles: [{ id: "codex", skills: ["two"], rules: [], mcp: true }] });
    expect(saved).toMatchObject({ skills: ["one", "two"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }, { id: "codex", skills: ["two"], rules: [], mcp: true }] });
    await expect(saveTemplate(deps, { name: "Bad", agents: ["claude"], profiles: [{ id: "codex", skills: [], rules: [], mcp: true }] })).rejects.toThrow(/codex, which is not one of/);
    await expect(saveTemplate(deps, { name: "Bad", agents: ["claude"], profiles: [{ id: "claude", skills: ["gone"], rules: [], mcp: true }] })).rejects.toThrow(/not in the skills library: gone/);

    let edited = await editTemplate(deps, { id: saved.id, profiles: [{ id: "claude", skills: [], rules: [], mcp: true }] });
    expect(edited).toMatchObject({ skills: ["two"], profiles: [{ id: "claude", skills: [], rules: [], mcp: true }, { id: "codex", skills: ["two"], rules: [], mcp: true }] });
    edited = await editTemplate(deps, { id: saved.id, skills: ["one"] });
    expect(edited).toMatchObject({ skills: ["one"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }, { id: "codex", skills: ["one"], rules: [], mcp: true }] });
    await expect(editTemplate(deps, { id: saved.id, profiles: [{ id: "pi", skills: [], rules: [], mcp: true }] })).rejects.toThrow(/pi, which is not one of/);

    // A skill only one agent's profile has still counts as the template's.
    writeTemplate(paths, template({ id: "t-bbbbbbbbbbbb", name: "Codex two", skills: [], profiles: [{ id: "codex", skills: ["two"], rules: [], mcp: true }] }));
    library = ["one"];
    const { templates } = await listTemplateViews(deps);
    expect(templates.find((entry) => entry.id === "t-bbbbbbbbbbbb")).toMatchObject({ missingSkills: ["two"] });
  });

  it("gives each agent what is given for it, else what is given for every agent, else the template's for it", async () => {
    writeTemplate(paths, template({ agents: ["claude", "codex"], skills: ["one", "two"], profiles: [{ id: "claude", skills: ["one", "two"], rules: [], mcp: true }, { id: "codex", skills: [], rules: [], mcp: true }] }), credentials);
    const base = { source: "/src/app", template: "t-0123456789ab" };
    expect(await applyTemplate(deps, base)).toMatchObject({ skills: ["one", "two"], profiles: [{ id: "claude", skills: ["one", "two"], rules: [], mcp: true }, { id: "codex", skills: [], rules: [], mcp: true }] });
    expect(await applyTemplate(deps, { ...base, profiles: [{ id: "codex", skills: ["one"], rules: [], mcp: true }] })).toMatchObject({ profiles: [{ id: "claude", skills: ["one", "two"], rules: [], mcp: true }, { id: "codex", skills: ["one"], rules: [], mcp: true }] });
    expect(await applyTemplate(deps, { ...base, skills: ["two"] })).toMatchObject({ skills: ["two"], profiles: [{ id: "claude", skills: ["two"], rules: [], mcp: true }, { id: "codex", skills: ["two"], rules: [], mcp: true }] });
    // An agent the template does not have gets every skill the template has.
    expect(await applyTemplate(deps, { ...base, agents: ["codex", "pi"] })).toMatchObject({ profiles: [{ id: "codex", skills: [], rules: [], mcp: true }, { id: "pi", skills: ["one", "two"], rules: [], mcp: true }] });
    await expect(applyTemplate(deps, { ...base, profiles: [{ id: "pi", skills: [], rules: [], mcp: true }] })).rejects.toThrow(/pi, which is not one of/);
    library = ["one"];
    await expect(applyTemplate(deps, base)).rejects.toThrow(/no longer in the library: two/);
    // Skills chosen for every agent replace the template's, gone or not.
    expect(await applyTemplate(deps, { ...base, skills: ["one"] })).toMatchObject({ skills: ["one"] });
  });

  it("carries each agent's rules and MCP, and flags or refuses a rule gone from the library", async () => {
    await saveRule(deps, "style", "Tabs.\n");
    await saveRule(deps, "review", "Review well.\n");
    host({
      access: [{ id: "claude", mode: "signin" }, { id: "codex", mode: "signin" }] as HostRecord["access"],
      skillsMount: "per-agent",
      profiles: [{ id: "claude", skills: ["one"], rules: ["style", "review"], mcp: true }, { id: "codex", skills: [], rules: [], mcp: false }],
    });
    const fromHost = await saveTemplateFromHost(deps, { host: NAME, name: "Project" });
    expect(fromHost.profiles).toEqual([{ id: "claude", skills: ["one"], rules: ["style", "review"], mcp: true }, { id: "codex", skills: [], rules: [], mcp: false }]);
    expect(fromHost.missingRules).toEqual([]);
    await expect(saveTemplate(deps, { name: "Bad", agents: ["claude"], profiles: [{ id: "claude", rules: ["nope"] }] })).rejects.toThrow(/not in the rules library: nope/);
    // Edited for one agent, field by field: its skills stay.
    const edited = await editTemplate(deps, { id: fromHost.id, profiles: [{ id: "codex", rules: ["review"], mcp: true }] });
    expect(edited.profiles).toEqual([{ id: "claude", skills: ["one"], rules: ["style", "review"], mcp: true }, { id: "codex", skills: [], rules: ["review"], mcp: true }]);
    await expect(editTemplate(deps, { id: fromHost.id, profiles: [{ id: "codex", rules: ["nope"] }] })).rejects.toThrow(/not in the rules library: nope/);

    const base = { source: "/src/app", template: fromHost.id };
    // The template's for its agents; one it lacks gets every skill and rule it has, MCP on.
    expect((await applyTemplate(deps, { ...base, agents: ["claude", "codex", "pi"] })).profiles).toEqual([
      { id: "claude", skills: ["one"], rules: ["style", "review"], mcp: true },
      { id: "codex", skills: [], rules: ["review"], mcp: true },
      { id: "pi", skills: ["one"], rules: ["style", "review"], mcp: true },
    ]);
    expect((await applyTemplate(deps, { ...base, profiles: [{ id: "claude", mcp: false }] })).profiles?.[0]).toEqual({ id: "claude", skills: ["one"], rules: ["style", "review"], mcp: false });
    writeTemplate(paths, { ...readTemplate(paths, fromHost.id)!, profiles: [{ id: "claude", skills: [], rules: ["style", "gone"], mcp: true }] });
    expect((await listTemplateViews(deps)).templates.find((entry) => entry.id === fromHost.id)?.missingRules).toEqual(["gone"]);
    await expect(applyTemplate(deps, base)).rejects.toThrow(/has rules no longer in the rules library: gone/);
    // Rules chosen for the agent replace the template's, gone or not.
    expect((await applyTemplate(deps, { ...base, agents: ["claude"], profiles: [{ id: "claude", rules: [] }] })).profiles).toEqual([{ id: "claude", skills: [], rules: [], mcp: true }]);
  });
});
