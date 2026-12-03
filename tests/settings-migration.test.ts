import { describe, expect, it } from "vitest";
import { migrateSettings } from "../server/settings-migration";
import { sandboxSettingsSchema } from "../shared/settings";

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

  it("serves the earliest versions too, and skips a repository entry that is not an object", async () => {
    const migrated = await migrateSettings({ enabledAgents: ["claude"], kube: false, repos: { "git:/p/a/.git": "broken", "git:/p/b/.git": { kube: true } } }, 1);
    expect(migrated).toEqual({ kube: false, repos: { "git:/p/b/.git": { kube: true } } });
    expect(() => sandboxSettingsSchema.parse(migrated)).not.toThrow();
  });
});
