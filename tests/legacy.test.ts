import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostRecord } from "../shared/hosts";
import { sandboxSettingsSchema } from "../shared/settings";
import { hostPaths } from "../server/hosts/paths";
import { writeRecord } from "../server/hosts/records";
import type { HostDeps } from "../server/hosts/provision";
import type { RunOptions, SbxResult } from "../server/hosts/sbx";
import {
  claudeConversations,
  claudeProjectDir,
  cliCodexSessions,
  codexThreads,
  importedAgentId,
  legacyPaths,
  listOldSandboxes,
  migrateOldSandbox,
  readRetired,
  removeOldSandbox,
  retireOldModel,
  rewriteCwd,
  type LegacyDeps,
  type LegacyPaths,
} from "../server/legacy";
import { migrateSettings } from "../server/settings-migration";

const ok = (stdout = ""): SbxResult => ({ code: 0, stdout, stderr: "" });

let root: string;
let paths: LegacyPaths;
let workspace: string;

function writeJson(file: string, value: unknown) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

function jsonl(...lines: unknown[]): string {
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

/** An old sandbox with a record, a Claude config folder and one conversation in the workspace. */
function oldSandbox(name: string, conversations: Record<string, string> = {}) {
  const config = join(paths.claudeConfigs, name);
  writeJson(join(paths.stateDir, `${name}.json`), { workspace, claudeConfigDir: config, repoKey: `git:${workspace}/.git` });
  for (const [id, cwd] of Object.entries(conversations)) {
    const folder = join(config, "projects", claudeProjectDir(cwd));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${id}.jsonl`), jsonl({ type: "summary" }, { type: "user", cwd, sessionId: id, message: { content: `in ${cwd}` } }));
  }
  return config;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "legacy-"));
  paths = legacyPaths({ XDG_STATE_HOME: join(root, "state") }, root);
  workspace = join(root, "work", "app");
  mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("settings version 4", () => {
  it("keeps the sandbox hosts' and the Kubernetes and CLI settings, and drops the old model's", async () => {
    const migrated = await migrateSettings(
      {
        routeClaudeAgents: true,
        enabledAgents: ["claude", "codex"],
        memoryPercent: 20,
        mounts: ["~/x"],
        gsdPath: false,
        mcpGlobal: ["exa"],
        kube: true,
        kubeContexts: ["dev"],
        cliTools: { enabled: ["codex"], scope: "sandbox" },
        hostKeepAliveMinutes: 10,
        hostNetwork: { "/p/app": ["pypi.org"] },
        hostMcp: { "/p/app": ["exa"] },
        repos: {
          "git:/p/app/.git": { template: "t", mounts: ["~/y"], kube: false, cliTools: { codex: true } },
          "git:/p/old/.git": { template: "t", memoryGiB: 4 },
        },
      },
      3,
    );
    expect(migrated).toEqual({
      kube: true,
      kubeContexts: ["dev"],
      cliTools: { enabled: ["codex"], scope: "sandbox" },
      hostKeepAliveMinutes: 10,
      hostNetwork: { "/p/app": ["pypi.org"] },
      hostMcp: { "/p/app": ["exa"] },
      repos: { "git:/p/app/.git": { kube: false, cliTools: { codex: true } } },
    });
    expect(sandboxSettingsSchema.parse(migrated).hostKeepAliveMinutes).toBe(10);
  });

  it("leaves version 4 settings as they are", async () => {
    const values = { hostKeepAliveMinutes: 5 };
    expect(await migrateSettings(values, 4)).toBe(values);
  });
});

describe("conversations of an old sandbox", () => {
  it("finds the Claude conversations that worked in the workspace or a folder in it, with their own files", () => {
    const config = oldSandbox("paseo-app-00000001", {
      "s-root": workspace,
      "s-sub": join(workspace, "pkg"),
      "s-other": join(root, "elsewhere"),
      "s-prefix": `${workspace}-copy`,
    });
    const own = join(config, "projects", claudeProjectDir(workspace), "s-root", "subagents");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "agent-1.jsonl"), jsonl({ cwd: workspace }));
    const found = claudeConversations(config, workspace);
    expect(found.map((conversation) => conversation.id).sort()).toEqual(["s-root", "s-sub"]);
    const rootConversation = found.find((conversation) => conversation.id === "s-root")!;
    expect(rootConversation.files.sort()).toEqual(["s-root.jsonl", "s-root/subagents/agent-1.jsonl"]);
    expect(rootConversation.target("/clone/app")).toBe(".claude/projects/-clone-app");
  });

  it("finds Codex threads by their session's folder, in the shared home and in a sandbox's own CLI", async () => {
    const day = join(paths.homesDir, "codex", "sessions", "2026", "11", "30");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, "rollout-a.jsonl"), jsonl({ type: "session_meta", payload: { id: "t-1", cwd: workspace } }));
    writeFileSync(join(day, "rollout-b.jsonl"), jsonl({ type: "session_meta", payload: { id: "t-2", cwd: "/elsewhere" } }));
    writeFileSync(join(day, "notes.jsonl"), jsonl({ type: "session_meta", payload: { id: "t-3", cwd: workspace } }));
    const shared = codexThreads(paths.homesDir, join(paths.homesDir, "codex", "sessions"));
    expect(shared.map((thread) => thread.id)).toEqual(["t-1", "t-2"]);
    expect(shared[0].target("/x")).toBe(".codex/sessions/2026/11/30");
    const config = oldSandbox("paseo-app-00000001", { "s-1": workspace });
    const cli = join(cliCodexSessions(config), "2026", "12", "01");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "rollout-c.jsonl"), jsonl({ type: "session_meta", payload: { id: "t-4", cwd: workspace } }));
    const listed = await listOldSandboxes({ paths, run: async () => ok("[]"), hosts: {} as HostDeps }, () => false);
    expect(listed.sandboxes[0]).toMatchObject({ claudeSessions: 1, codexThreads: 2 });
  });

  it("follows no link at any level of an old sandbox's config folder or of the shared home", () => {
    const hostConversations = join(root, "host-claude", "projects", claudeProjectDir(workspace));
    mkdirSync(hostConversations, { recursive: true });
    writeFileSync(join(hostConversations, "h-1.jsonl"), jsonl({ cwd: workspace }));
    const viaProjects = join(paths.claudeConfigs, "paseo-a-00000001");
    mkdirSync(viaProjects, { recursive: true });
    symlinkSync(join(root, "host-claude", "projects"), join(viaProjects, "projects"));
    expect(claudeConversations(viaProjects, workspace)).toEqual([]);
    const viaDir = join(paths.claudeConfigs, "paseo-b-00000002");
    mkdirSync(join(viaDir, "projects"), { recursive: true });
    symlinkSync(hostConversations, join(viaDir, "projects", "x"));
    expect(claudeConversations(viaDir, workspace)).toEqual([]);
    const hostCodex = join(root, "host-codex", "sessions", "2026");
    mkdirSync(hostCodex, { recursive: true });
    writeFileSync(join(hostCodex, "rollout-a.jsonl"), jsonl({ type: "session_meta", payload: { id: "t-1", cwd: workspace } }));
    mkdirSync(join(viaDir, ".paseo-sbx", "cli", "codex"), { recursive: true });
    symlinkSync(join(root, "host-codex"), join(viaDir, ".paseo-sbx", "cli", "codex", "codex"));
    expect(codexThreads(viaDir, cliCodexSessions(viaDir))).toEqual([]);
  });

  it("keeps a character split between two chunks whole in the cwd", () => {
    const accented = join(root, "work", "joão");
    mkdirSync(accented, { recursive: true });
    const config = join(paths.claudeConfigs, "paseo-app-00000001");
    const folder = join(config, "projects", claudeProjectDir(accented));
    mkdirSync(folder, { recursive: true });
    const prefix = `{"pad":"`;
    const before = `","cwd":"${join(root, "work", "jo")}`;
    const pad = "x".repeat(64 * 1024 - Buffer.byteLength(prefix) - Buffer.byteLength(before) - 1);
    writeFileSync(join(folder, "s-1.jsonl"), `${prefix}${pad}","cwd":"${accented}"}\n`);
    expect(claudeConversations(config, accented).map((conversation) => conversation.cwd)).toEqual([accented]);
  });

  it("reads a first line longer than a chunk (a pasted image) to its end", () => {
    const config = join(paths.claudeConfigs, "paseo-app-00000001");
    const folder = join(config, "projects", claudeProjectDir(workspace));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "s-1.jsonl"), jsonl({ cwd: workspace, message: { image: "x".repeat(3 * 1024 * 1024) } }));
    expect(claudeConversations(config, workspace).map((conversation) => conversation.cwd)).toEqual([workspace]);
  });

  it("gives each shared Codex thread to one old sandbox: the one whose workspace holds it most closely", async () => {
    oldSandbox("paseo-app-00000001");
    writeJson(join(paths.stateDir, "paseo-app-00000002.json"), { workspace });
    writeJson(join(paths.stateDir, "paseo-root-00000003.json"), { workspace: join(root, "work") });
    const day = join(paths.homesDir, "codex", "sessions", "2026");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, "rollout-a.jsonl"), jsonl({ type: "session_meta", payload: { id: "t-1", cwd: workspace } }));
    writeFileSync(join(day, "rollout-b.jsonl"), jsonl({ type: "session_meta", payload: { id: "t-2", cwd: join(root, "work", "other") } }));
    const listed = await listOldSandboxes({ paths, run: async () => ok("[]"), hosts: {} as HostDeps }, () => false);
    expect(listed.sandboxes.map((sandbox) => [sandbox.name, sandbox.codexThreads])).toEqual([
      ["paseo-app-00000001", 1],
      ["paseo-app-00000002", 0],
      ["paseo-root-00000003", 1],
    ]);
  });

  it("never follows a link in an old sandbox's config folder, which its VM could write", () => {
    const config = oldSandbox("paseo-app-00000001", { "s-1": workspace });
    const secret = join(root, "id_ed25519");
    writeFileSync(secret, "private");
    const folder = join(config, "projects", claudeProjectDir(workspace));
    mkdirSync(join(folder, "s-1"), { recursive: true });
    symlinkSync(secret, join(folder, "s-1", "x"));
    symlinkSync(root, join(folder, "s-1", "home"));
    writeFileSync(join(root, "s-2-target.jsonl"), jsonl({ cwd: workspace }));
    symlinkSync(join(root, "s-2-target.jsonl"), join(folder, "s-2.jsonl"));
    const found = claudeConversations(config, workspace);
    expect(found.map((conversation) => conversation.id)).toEqual(["s-1"]);
    expect(found[0].files).toEqual(["s-1.jsonl"]);
  });

  it("moves every cwd under the workspace to the clone and leaves the rest of each line", () => {
    const text = [
      JSON.stringify({ cwd: "/p/app/pkg", message: { content: "cd /p/app" } }),
      JSON.stringify({ payload: { cwd: "/p/app", other: "/p/app" } }),
      JSON.stringify({ cwd: "/p/application" }),
      "{cut mid-write /p/app",
    ].join("\n");
    expect(rewriteCwd(text, "/p/app", "/clone/app").split("\n")).toEqual([
      JSON.stringify({ cwd: "/clone/app/pkg", message: { content: "cd /p/app" } }),
      JSON.stringify({ payload: { cwd: "/clone/app", other: "/p/app" } }),
      JSON.stringify({ cwd: "/p/application" }),
      "{cut mid-write /p/app",
    ]);
  });

  it("reads the agent id paseo import printed", () => {
    expect(importedAgentId(JSON.stringify({ id: "a-1", provider: "claude" }))).toBe("a-1");
    expect(importedAgentId(JSON.stringify({ agentId: "a-2" }))).toBe("a-2");
    expect(() => importedAgentId(JSON.stringify({}))).toThrow("no agent id");
  });
});

function hostRecord(name: string, source: string, staging: string): HostRecord {
  return {
    name,
    source,
    branch: "main",
    staging,
    port: 41000,
    registrationId: "r",
    serverId: "srv",
    gatewayPlaceholder: null,
    gatewayBaseUrl: null,
    gatewayRule: null,
    mcp: [],
    state: "active",
    step: null,
    workspaceId: "w",
    error: null,
    createdAt: 1,
  };
}

describe("migrate", () => {
  function deps(run: (args: string[], options?: RunOptions) => Promise<SbxResult>, legacyRun = async () => ok("[]")): LegacyDeps {
    return {
      paths,
      run: legacyRun,
      hosts: { paths: hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: root }, root), run } as unknown as HostDeps,
    };
  }

  it("creates a sandbox host for the workspace and imports each conversation into B from the clone", async () => {
    oldSandbox("paseo-app-00000001", { "s-1": workspace, "s-2": join(workspace, "pkg") });
    const writes = new Map<string, string>();
    const calls: string[][] = [];
    const run = async (args: string[], options?: RunOptions) => {
      calls.push(args);
      const script = args[args.indexOf("-c") + 1] ?? "";
      if (script.includes("base64 -d")) {
        const path = /base64 -d > '([^']+)'/.exec(script)![1];
        writes.set(path, Buffer.from(options!.input!, "base64").toString("utf8"));
        return ok();
      }
      if (args.includes("import")) return args.includes("s-2") ? { code: 1, stdout: "", stderr: "no such session" } : ok(JSON.stringify({ id: "agent-1" }));
      return ok("{}");
    };
    const created: string[] = [];
    const migration = await migrateOldSandbox(deps(run), {} as never, "paseo-app-00000001", async (source) => {
      created.push(source);
      return { record: hostRecord("paseo-host-app-0000000a", workspace, "/clone/app"), uncommitted: 2 };
    });
    expect(created).toEqual([workspace]);
    expect(migration).toMatchObject({ host: "paseo-host-app-0000000a", imported: 1, uncommitted: 2 });
    expect(migration.failed).toEqual([{ provider: "claude", id: "s-2", agentId: null, error: expect.stringContaining("no such session") }]);
    const copied = writes.get(".claude/projects/-clone-app/s-1.jsonl")!;
    expect(copied).toContain('"cwd":"/clone/app"');
    expect(copied).not.toContain(`"cwd":"${workspace}"`);
    const imported = calls.find((args) => args.includes("import") && args.includes("s-1"))!;
    expect(imported.slice(0, 2)).toEqual(["exec", "paseo-host-app-0000000a"]);
    expect(imported.slice(-6)).toEqual(["import", "s-1", "--provider", "claude", "--cwd", "/clone/app"]);
    // Opened: B reads the imported agent back.
    expect(calls.some((args) => args.includes("inspect") && args.includes("agent-1"))).toBe(true);
    // Recorded; Migrate again brings only the failed one into the same host, then is refused.
    const listed = await listOldSandboxes(deps(run), () => false);
    expect(listed.sandboxes[0].migration?.host).toBe("paseo-host-app-0000000a");
    const noCreate = async (): Promise<never> => {
      throw new Error("not again");
    };
    await expect(migrateOldSandbox(deps(run), {} as never, "paseo-app-00000001", noCreate)).rejects.toThrow("is not running");
    writeRecord(deps(run).hosts.paths, hostRecord("paseo-host-app-0000000a", workspace, "/clone/app"));
    const reimported: string[] = [];
    const again = await migrateOldSandbox(
      deps(async (args, options) => {
        if (!args.includes("import")) return run(args, options);
        reimported.push(args.at(-5)!);
        return ok(JSON.stringify({ id: "agent-2" }));
      }),
      {} as never,
      "paseo-app-00000001",
      noCreate,
    );
    expect(again).toMatchObject({ host: "paseo-host-app-0000000a", imported: 2, failed: [], uncommitted: 2 });
    expect(reimported).toEqual(["s-2"]);
    await expect(migrateOldSandbox(deps(run), {} as never, "paseo-app-00000001", noCreate)).rejects.toThrow("already migrated");
  });

  it("opens again, without importing twice, a conversation whose import worked but did not open", async () => {
    oldSandbox("paseo-app-00000001", { "s-1": workspace });
    let inspectWorks = false;
    const imports: string[] = [];
    const run = async (args: string[]) => {
      if (args.includes("import")) {
        imports.push(args.at(-5)!);
        return ok(JSON.stringify({ id: "agent-1" }));
      }
      if (args.includes("inspect")) return inspectWorks ? ok("{}") : { code: 1, stdout: "", stderr: "B not ready" };
      return ok();
    };
    const first = await migrateOldSandbox(deps(run), {} as never, "paseo-app-00000001", async () => ({
      record: hostRecord("paseo-host-app-0000000a", workspace, "/clone/app"),
      uncommitted: 0,
    }));
    expect(first.failed).toEqual([{ provider: "claude", id: "s-1", agentId: "agent-1", error: expect.stringContaining("B not ready") }]);
    writeRecord(deps(run).hosts.paths, hostRecord("paseo-host-app-0000000a", workspace, "/clone/app"));
    inspectWorks = true;
    const again = await migrateOldSandbox(deps(run), {} as never, "paseo-app-00000001", async () => {
      throw new Error("not again");
    });
    expect(again).toMatchObject({ imported: 1, failed: [] });
    expect(imports).toEqual(["s-1"]);
  });

  it("keeps a failed conversation failed when it is no longer listed at Retry", async () => {
    const config = oldSandbox("paseo-app-00000001", { "s-1": workspace });
    const run = async (args: string[]) => (args.includes("import") ? { code: 1, stdout: "", stderr: "B starting" } : ok());
    const record = hostRecord("paseo-host-app-0000000a", workspace, "/clone/app");
    await migrateOldSandbox(deps(run), {} as never, "paseo-app-00000001", async () => ({ record, uncommitted: 0 }));
    writeRecord(deps(run).hosts.paths, record);
    rmSync(join(config, "projects", claudeProjectDir(workspace), "s-1.jsonl"));
    const again = await migrateOldSandbox(deps(run), {} as never, "paseo-app-00000001", async () => {
      throw new Error("not again");
    });
    expect(again.failed).toEqual([{ provider: "claude", id: "s-1", agentId: null, error: "no longer found in the old sandbox" }]);
  });

  it("does not copy through a folder that became a link after it was listed", async () => {
    const config = oldSandbox("paseo-app-00000001", { "s-1": workspace });
    const own = join(config, "projects", claudeProjectDir(workspace), "s-1");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "result.txt"), "fine");
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "result.txt"), "private");
    const copied: string[] = [];
    const run = async (args: string[], options?: RunOptions) => {
      if ((args[args.indexOf("-c") + 1] ?? "").includes("base64 -d")) copied.push(Buffer.from(options!.input!, "base64").toString("utf8"));
      return args.includes("import") ? ok(JSON.stringify({ id: "agent-1" })) : ok();
    };
    const migration = await migrateOldSandbox(deps(run), {} as never, "paseo-app-00000001", async () => {
      rmSync(own, { recursive: true });
      symlinkSync(outside, own);
      return { record: hostRecord("paseo-host-app-0000000a", workspace, "/clone/app"), uncommitted: 0 };
    });
    expect(migration.failed[0].error).toContain("is reached through a link");
    expect(copied.some((content) => content.includes("private"))).toBe(false);
  });

  it("does not copy a file that became a link after it was listed", async () => {
    const config = oldSandbox("paseo-app-00000001", { "s-1": workspace });
    const own = join(config, "projects", claudeProjectDir(workspace), "s-1");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "result.txt"), "fine");
    const secret = join(root, "id_ed25519");
    writeFileSync(secret, "private");
    const copied: string[] = [];
    const run = async (args: string[], options?: RunOptions) => {
      if ((args[args.indexOf("-c") + 1] ?? "").includes("base64 -d")) copied.push(Buffer.from(options!.input!, "base64").toString("utf8"));
      return args.includes("import") ? ok(JSON.stringify({ id: "agent-1" })) : ok();
    };
    const migration = await migrateOldSandbox(deps(run), {} as never, "paseo-app-00000001", async () => {
      // The old VM swaps the file between the listing and the copy.
      rmSync(join(own, "result.txt"));
      symlinkSync(secret, join(own, "result.txt"));
      return { record: hostRecord("paseo-host-app-0000000a", workspace, "/clone/app"), uncommitted: 0 };
    });
    expect(migration.imported).toBe(0);
    expect(migration.failed[0].error).toMatch(/ELOOP|not a file|link/);
    expect(copied.some((content) => content.includes("private"))).toBe(false);
  });

  it("refuses a workspace that is gone, before creating anything", async () => {
    oldSandbox("paseo-app-00000001");
    rmSync(workspace, { recursive: true });
    let created = false;
    await expect(
      migrateOldSandbox(deps(async () => ok()), {} as never, "paseo-app-00000001", async () => {
        created = true;
        throw new Error("no");
      }),
    ).rejects.toThrow("is gone");
    expect(created).toBe(false);
  });
});

describe("list and remove", () => {
  it("lists old sandboxes with their status and conversations, and says when sbx cannot", async () => {
    oldSandbox("paseo-app-00000001", { "s-1": workspace });
    writeJson(join(paths.stateDir, "paseo-prep-00000002.json"), { kind: "template-prep" });
    const listed = await listOldSandboxes(
      { paths, run: async () => ok(JSON.stringify([{ name: "paseo-app-00000001", status: "running" }])), hosts: {} as HostDeps },
      () => true,
    );
    expect(listed).toEqual({
      error: null,
      sandboxes: [
        { name: "paseo-app-00000001", workspace, status: "running", claudeSessions: 1, codexThreads: 0, migration: null, busy: true },
      ],
    });
    const failing = await listOldSandboxes({ paths, run: async () => ({ code: 1, stdout: "", stderr: "daemon down" }), hosts: {} as HostDeps }, () => false);
    expect(failing.error).toContain("daemon down");
    expect(failing.sandboxes[0].status).toBe("unknown");
  });

  it("removes one old sandbox and what named it, and the old model's leftovers with the last one", async () => {
    const first = oldSandbox("paseo-app-00000001", { "s-1": workspace });
    const second = oldSandbox("paseo-app-00000002");
    writeJson(join(paths.root, "agents", "agent-1.json"), { name: "paseo-app-00000001" });
    writeJson(join(paths.root, "agents", "agent-2.json"), { name: "paseo-app-00000002" });
    writeJson(join(paths.stateDir, "paseo-prep-0000000f.json"), { kind: "template-prep" });
    writeJson(join(paths.catalogDir, "claude.json"), { name: "paseo-catalog-claude-0000000c" });
    mkdirSync(join(paths.homesDir, "codex"), { recursive: true });
    mkdirSync(join(paths.root, "cli-auth"), { recursive: true });
    mkdirSync(paths.stateHome, { recursive: true });
    writeFileSync(join(paths.root, "gsd-session-dirs.json"), "{}");
    const removed: string[] = [];
    const run = async (args: string[]) => {
      if (args[0] === "daemon") return ok();
      removed.push(args[2]);
      return args[2] === "paseo-app-00000002" ? { code: 1, stdout: "", stderr: "sandbox 'paseo-app-00000002' not found" } : ok();
    };
    const legacy = { paths, run, hosts: {} as HostDeps };

    expect(await removeOldSandbox(legacy, "paseo-app-00000001")).toEqual({ lastOne: false });
    expect(existsSync(first)).toBe(false);
    expect(existsSync(join(paths.root, "agents", "agent-1.json"))).toBe(false);
    expect(existsSync(join(paths.root, "agents", "agent-2.json"))).toBe(true);
    expect(existsSync(paths.homesDir)).toBe(true);

    // Already gone from sbx counts as removed.
    expect(await removeOldSandbox(legacy, "paseo-app-00000002")).toEqual({ lastOne: true });
    expect(existsSync(second)).toBe(false);
    expect(removed).toEqual(["paseo-app-00000001", "paseo-app-00000002", "paseo-prep-0000000f", "paseo-catalog-claude-0000000c"]);
    expect(readdirSync(paths.root).sort()).toEqual(["cli-auth"]);
    for (const gone of [paths.homesDir, paths.catalogDir, paths.stateDir, paths.claudeConfigs, paths.stateHome, join(paths.root, "agents"), join(paths.root, "gsd-session-dirs.json")]) {
      expect(existsSync(gone)).toBe(false);
    }
    // The additional CLIs' credentials wait for their own change.
    expect(existsSync(join(paths.root, "cli-auth"))).toBe(true);
  });

  it("keeps the record when sbx cannot remove the VM", async () => {
    const config = oldSandbox("paseo-app-00000001", { "s-1": workspace });
    const legacy = { paths, run: async () => ({ code: 1, stdout: "", stderr: "sandboxd is not running" }), hosts: {} as HostDeps };
    await expect(removeOldSandbox(legacy, "paseo-app-00000001")).rejects.toThrow("sandboxd is not running");
    expect(existsSync(config)).toBe(true);
    expect(existsSync(join(paths.stateDir, "paseo-app-00000001.json"))).toBe(true);
  });

  it("never deletes a config folder the old model did not keep", async () => {
    const outside = join(root, "mine");
    mkdirSync(outside, { recursive: true });
    writeJson(join(paths.stateDir, "paseo-app-00000001.json"), { workspace, claudeConfigDir: outside });
    writeJson(join(paths.stateDir, "paseo-app-00000002.json"), { workspace });
    await removeOldSandbox({ paths, run: async () => ok(), hosts: {} as HostDeps }, "paseo-app-00000001");
    expect(existsSync(outside)).toBe(true);
  });

  it("refuses a name that is not an old sandbox's", async () => {
    await expect(removeOldSandbox({ paths, run: async () => ok(), hosts: {} as HostDeps }, "../x")).rejects.toThrow("not an old sandbox name");
  });
});

describe("retiring the old model", () => {
  function fakePaseo(providers: Record<string, unknown>, profiles?: Array<{ id: string }>) {
    const archived: string[] = [];
    const patches: unknown[] = [];
    const agents: Array<{ id: string; provider: string; archivedAt: string | null }> = [
      { id: "a-1", provider: "claude-sbx", archivedAt: null },
      { id: "a-2", provider: "codex-sbx", archivedAt: null },
      { id: "a-3", provider: "claude-sbx", archivedAt: "2026-01-01" },
      { id: "a-4", provider: "claude", archivedAt: null },
    ];
    const paseo = {
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } }),
        ref: (id: string) => ({
          archive: async () => {
            archived.push(id);
            const agent = agents.find((item) => item.id === id);
            if (agent) agent.archivedAt = "now";
          },
        }),
      },
      config: {
        get: async () => ({ config: { providers, terminalProfiles: profiles } }),
        patch: async (patch: unknown) => void patches.push(patch),
      },
    };
    return { paseo: paseo as never, archived, patches };
  }

  it("archives the old providers' agents, turns the providers off, drops the terminal profile and stops the old VMs, once", async () => {
    oldSandbox("paseo-app-00000001");
    const stopped: string[] = [];
    const run = async (args: string[]) => {
      if (args[0] === "ls") {
        return ok(JSON.stringify([
          { name: "paseo-app-00000001", status: "running" },
          { name: "paseo-catalog-claude-0000000c", status: "running" },
          { name: "paseo-old-00000003", status: "stopped" },
        ]));
      }
      stopped.push(args[1]);
      return ok();
    };
    const { paseo, archived, patches } = fakePaseo(
      { "claude-sbx": { extends: "claude", command: ["x"] }, "codex-sbx": { extends: "codex", enabled: false }, claude: { enabled: true } },
      [{ id: "claude" }, { id: "paseo-sbx-terminal" }],
    );
    await retireOldModel({ paths, run }, paseo);
    expect(archived).toEqual(["a-1", "a-2"]);
    expect(patches).toEqual([
      { providers: { "claude-sbx": { extends: "claude", command: ["x"], enabled: false } }, terminalProfiles: [{ id: "claude" }] },
    ]);
    expect(stopped).toEqual(["paseo-app-00000001", "paseo-catalog-claude-0000000c"]);
    expect(readRetired(paths)?.archivedAgents).toBe(2);
    await retireOldModel({ paths, run }, paseo);
    expect(archived).toEqual(["a-1", "a-2"]);
  });

  it("does nothing on a daemon that never ran the old model", async () => {
    const { paseo, archived, patches } = fakePaseo({});
    await retireOldModel({ paths, run: async () => ok("[]") }, paseo);
    expect(archived).toEqual([]);
    expect(patches).toEqual([]);
    expect(readRetired(paths)).toBeNull();
  });

  it("stops the old VMs on a later request when sbx could not, without archiving again", async () => {
    oldSandbox("paseo-app-00000001");
    const { paseo, archived } = fakePaseo({});
    await retireOldModel({ paths, run: async () => ({ code: 1, stdout: "", stderr: "sandboxd down" }) }, paseo);
    expect(readRetired(paths)).toMatchObject({ archivedAgents: 2, vmsStopped: false });
    const stopped: string[] = [];
    const run = async (args: string[]) => {
      if (args[0] === "ls") return ok(JSON.stringify([{ name: "paseo-app-00000001", status: "running" }]));
      stopped.push(args[1]);
      return ok();
    };
    await retireOldModel({ paths, run }, paseo);
    expect(stopped).toEqual(["paseo-app-00000001"]);
    expect(archived).toEqual(["a-1", "a-2"]);
    expect(readRetired(paths)).toMatchObject({ archivedAgents: 2, vmsStopped: true });
  });

  it("keeps the count of agents archived when the step after them fails", async () => {
    oldSandbox("paseo-app-00000001");
    const { paseo, archived } = fakePaseo({ "claude-sbx": { extends: "claude" } });
    let refuse = true;
    const flaky = {
      ...(paseo as object),
      config: {
        get: async () => ({ config: { providers: { "claude-sbx": { extends: "claude" } } } }),
        patch: async () => {
          if (refuse) throw new Error("config busy");
        },
      },
    };
    await retireOldModel({ paths, run: async () => ok("[]") }, flaky as never);
    expect(readRetired(paths)).toMatchObject({ archivedAgents: 2, configDone: false });
    refuse = false;
    await retireOldModel({ paths, run: async () => ok("[]") }, flaky as never);
    expect(archived).toEqual(["a-1", "a-2"]);
    expect(readRetired(paths)).toMatchObject({ archivedAgents: 2, configDone: true, vmsStopped: true });
  });

  it("tries again on the next request when it failed", async () => {
    oldSandbox("paseo-app-00000001");
    const failing = {
      agents: { list: async () => Promise.reject(new Error("daemon busy")) },
      config: { get: async () => ({ config: {} }), patch: async () => undefined },
    };
    await retireOldModel({ paths, run: async () => ok("[]") }, failing as never);
    expect(readRetired(paths)).toMatchObject({ archivedAgents: 0, configDone: false, vmsStopped: false });
    const { paseo, archived } = fakePaseo({});
    await retireOldModel({ paths, run: async () => ok("[]") }, paseo);
    expect(archived).toEqual(["a-1", "a-2"]);
    expect(readFileSync(paths.retired, "utf8")).toContain('"archivedAgents": 2');
  });
});

describe("the old instance's folder", () => {
  it("stays, with the last old sandbox listed, when its sandboxd does not stop; Remove again finishes", async () => {
    oldSandbox("paseo-app-00000001");
    mkdirSync(paths.stateHome, { recursive: true });
    const legacy = (stops: boolean) => ({
      paths,
      run: async (args: string[]) => (args[0] === "daemon" && !stops ? { code: 1, stdout: "", stderr: "busy" } : ok("[]")),
      hosts: {} as HostDeps,
    });
    await expect(removeOldSandbox(legacy(false), "paseo-app-00000001")).rejects.toThrow("did not stop");
    expect(existsSync(paths.stateHome)).toBe(true);
    expect((await listOldSandboxes(legacy(false), () => false)).sandboxes).toHaveLength(1);
    expect(await removeOldSandbox(legacy(true), "paseo-app-00000001")).toEqual({ lastOne: true });
    expect(existsSync(paths.stateHome)).toBe(false);
  });
});

describe("removal that cannot finish", () => {
  it("keeps the last old sandbox listed when a leftover VM cannot be removed, and Remove again finishes", async () => {
    oldSandbox("paseo-app-00000001", { "s-1": workspace });
    writeJson(join(paths.catalogDir, "claude.json"), { name: "paseo-catalog-claude-0000000c" });
    const legacy = (failCatalog: boolean) => ({
      paths,
      run: async (args: string[]) => (failCatalog && args[2]?.startsWith("paseo-catalog") ? { code: 1, stdout: "", stderr: "timed out" } : ok()),
      hosts: {} as HostDeps,
    });
    await expect(removeOldSandbox(legacy(true), "paseo-app-00000001")).rejects.toThrow("timed out");
    expect((await listOldSandboxes(legacy(false), () => false)).sandboxes.map((sandbox) => sandbox.name)).toEqual(["paseo-app-00000001"]);
    expect(await removeOldSandbox(legacy(false), "paseo-app-00000001")).toEqual({ lastOne: true });
    expect(existsSync(paths.stateDir)).toBe(false);
  });

  it("takes only sbx's own words for a VM already gone", async () => {
    oldSandbox("paseo-app-00000001");
    const run = async () => ({ code: 1, stdout: "", stderr: "dial unix sandboxd.sock: socket not found" });
    await expect(removeOldSandbox({ paths, run, hosts: {} as HostDeps }, "paseo-app-00000001")).rejects.toThrow("socket not found");
    expect(existsSync(join(paths.stateDir, "paseo-app-00000001.json"))).toBe(true);
  });

  it("lists an unreadable record, so removing another one never takes its conversations", async () => {
    oldSandbox("paseo-app-00000001");
    const other = join(paths.claudeConfigs, "paseo-app-00000002");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(paths.stateDir, "paseo-app-00000002.json"), "{cut");
    const legacy = { paths, run: async () => ok("[]"), hosts: {} as HostDeps };
    expect((await listOldSandboxes(legacy, () => false)).sandboxes.map((sandbox) => [sandbox.name, sandbox.workspace])).toEqual([
      ["paseo-app-00000001", workspace],
      ["paseo-app-00000002", null],
    ]);
    expect(await removeOldSandbox(legacy, "paseo-app-00000001")).toEqual({ lastOne: false });
    expect(existsSync(other)).toBe(true);
  });
});
