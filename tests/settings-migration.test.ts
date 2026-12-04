import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migrateSettings } from "../server/settings-migration";
import { sandboxSettingsSchema } from "../shared/settings";

describe("settings version 4", () => {
  it("keeps the sandbox hosts' and the Kubernetes and CLI settings, and drops the old model's (then version 6 turns the CLIs into agents)", async () => {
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
      hostAgentsDefault: ["claude", "codex"],
      hostKeepAliveMinutes: 10,
      // Version 5 then keys them by repository; a path git cannot read keeps its own key.
      hostNetwork: { "dir:/p/app": ["pypi.org"] },
      hostMcp: { "dir:/p/app": ["exa"] },
      hostAgents: { "git:/p/app/.git": ["claude", "codex"] },
      // Version 7 moves the Kubernetes settings.
      kubernetes: { enabled: true, kubeconfig: "", contexts: ["dev"] },
      hostKubernetes: { "git:/p/app/.git": { enabled: false } },
    });
    expect(sandboxSettingsSchema.parse(migrated).hostKeepAliveMinutes).toBe(10);
  });

  it("leaves version 7 settings as they are", async () => {
    const values = { hostKeepAliveMinutes: 5 };
    expect(await migrateSettings(values, 7)).toBe(values);
  });

  it("serves the earliest versions too, and skips a repository entry that is not an object", async () => {
    const migrated = await migrateSettings({ enabledAgents: ["claude"], kube: false, repos: { "git:/p/a/.git": "broken", "git:/p/b/.git": { kube: true } } }, 1);
    expect(migrated).toEqual({ kubernetes: { enabled: false, kubeconfig: "", contexts: [] }, hostKubernetes: { "git:/p/b/.git": { enabled: true } } });
    expect(sandboxSettingsSchema.parse(migrated).hostAgentsDefault).toEqual(["claude"]);
    expect(() => sandboxSettingsSchema.parse(migrated)).not.toThrow();
  });
});

describe("settings version 5", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
  }

  /** A repository with a second worktree; returns the main worktree, the second one and the key. */
  function repoWithWorktree(): { main: string; worktree: string; key: string } {
    const root = mkdtempSync(join(tmpdir(), "paseo-sbx-settings-"));
    roots.push(root);
    const main = join(root, "app");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    writeFileSync(join(main, "README.md"), "hello\n");
    git(main, "add", ".");
    git(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
    const worktree = join(root, "app-feature");
    git(main, "worktree", "add", "-q", "-b", "feature", worktree);
    return { main, worktree, key: `git:${realpathSync(join(main, ".git"))}` };
  }

  it("keys a repository's rules and MCP servers by the repository, merging its worktrees' lists", async () => {
    const { main, worktree, key } = repoWithWorktree();
    const migrated = await migrateSettings(
      {
        hostKeepAliveMinutes: 30,
        hostNetwork: { [main]: ["pypi.org", "a.example"], [worktree]: ["a.example", "b.example"], "/gone/repo": ["c.example"] },
        hostMcp: { [main]: ["exa"], [worktree]: ["deepwiki", "exa"] },
      },
      4,
    );
    expect(migrated).toEqual({
      hostKeepAliveMinutes: 30,
      hostNetwork: { [key]: ["pypi.org", "a.example", "b.example"], "dir:/gone/repo": ["c.example"] },
      hostMcp: { [key]: ["deepwiki", "exa"] },
    });
    expect(() => sandboxSettingsSchema.parse(migrated)).not.toThrow();
  });

  it("leaves a key that is already a repository's as it is", async () => {
    const migrated = await migrateSettings({ hostNetwork: { "git:/p/app/.git": ["x.example"] }, hostMcp: {} }, 4);
    expect(migrated).toEqual({ hostNetwork: { "git:/p/app/.git": ["x.example"] }, hostMcp: {} });
  });
});

describe("settings version 6", () => {
  it("turns the additional CLIs into the agents new hosts get, and drops the CLIs Codex is not", async () => {
    const migrated = await migrateSettings(
      {
        kube: true,
        cliTools: { enabled: ["muse", "agy"], scope: "sandbox" },
        hostKeepAliveMinutes: 30,
        hostNetwork: { "git:/p/a/.git": ["x.example"] },
        hostMcp: {},
        repos: {
          "git:/p/a/.git": { kube: false, cliTools: { codex: true, agy: true }, cliScope: "global" },
          "git:/p/b/.git": { cliTools: { codex: false } },
          "git:/p/c/.git": { cliTools: { muse: true }, cliScope: "sandbox" },
          "git:/p/d/.git": "broken",
        },
      },
      5,
    );
    expect(migrated).toEqual({
      kubernetes: { enabled: true, kubeconfig: "", contexts: [] },
      hostAgentsDefault: ["claude"],
      hostKeepAliveMinutes: 30,
      hostNetwork: { "git:/p/a/.git": ["x.example"] },
      hostMcp: {},
      hostKubernetes: { "git:/p/a/.git": { enabled: false } },
      // A repository that set nothing about Codex follows the default.
      hostAgents: { "git:/p/a/.git": ["claude", "codex"], "git:/p/b/.git": ["claude"] },
    });
    expect(() => sandboxSettingsSchema.parse(migrated)).not.toThrow();
  });

  it("starts new hosts with Claude when there was no CLI setting", async () => {
    const migrated = await migrateSettings({ hostKeepAliveMinutes: 30, hostNetwork: {}, hostMcp: {} }, 5);
    expect(migrated).toEqual({ hostKeepAliveMinutes: 30, hostNetwork: {}, hostMcp: {} });
    const parsed = sandboxSettingsSchema.parse(migrated);
    expect(parsed.hostAgentsDefault).toEqual(["claude"]);
    expect(parsed.hostAgents).toEqual({});
  });
});

describe("settings version 7", () => {
  it("moves the kept Kubernetes settings into kubernetes and hostKubernetes, dropping values of the wrong type", async () => {
    const migrated = await migrateSettings(
      {
        kube: true,
        kubeconfig: "~/.kube/work",
        kubeContexts: ["dev", 3, "prod"],
        hostKeepAliveMinutes: 30,
        repos: {
          "git:/p/a/.git": {
            kube: true,
            kubeContexts: { dev: true, prod: false },
            kubeNamespaces: { dev: "team-a" },
            kubeCurrent: "dev",
            kubeNoDefault: false,
          },
          "git:/p/b/.git": { kube: "yes", kubeContexts: { dev: "on" } },
          "git:/p/c/.git": "broken",
        },
      },
      6,
    );
    expect(migrated).toEqual({
      hostKeepAliveMinutes: 30,
      kubernetes: { enabled: true, kubeconfig: "~/.kube/work", contexts: ["dev", "prod"] },
      hostKubernetes: {
        "git:/p/a/.git": { enabled: true, contexts: { dev: true, prod: false }, namespaces: { dev: "team-a" }, current: "dev", noDefault: false },
      },
    });
    expect(() => sandboxSettingsSchema.parse(migrated)).not.toThrow();
  });

  it("leaves Kubernetes off when there was nothing to move", async () => {
    const migrated = await migrateSettings({ hostKeepAliveMinutes: 30 }, 6);
    expect(migrated).toEqual({ hostKeepAliveMinutes: 30 });
    expect(sandboxSettingsSchema.parse(migrated).kubernetes).toEqual({ enabled: false, kubeconfig: "", contexts: [] });
  });
});
