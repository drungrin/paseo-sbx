import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { AGENT_IDS } from "./agents";
import { CLI_IDS, CLI_SCOPES } from "./cli-tools";
import { MCP_NAME_PATTERN } from "./mcp";

/**
 * A network rule or destination as sbx takes it: one host pattern, `host:port` or URL, with no
 * spaces or commas (a comma would split it into several rules), and not starting with `-` (sbx
 * would read it as an option).
 */
export const NETWORK_RULE = /^[^\s,-][^\s,]*$/;

export const ISOLATION_MODES = ["workspace", "directory"] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

/**
 * Items of the host's Claude config dir each sandbox gets: folders linked read-only, files copied
 * at every session. `settings.json` is not one of them: each sandbox keeps its own, started from
 * sbx's kit, and gets only the `env` of yours (your login) at every session.
 */
export const DEFAULT_CLAUDE_SHARED = ["CLAUDE.md", "skills", "agents", "commands", "rules"];

/** The default before version 3, which shared `settings.json` too. */
export const LEGACY_CLAUDE_SHARED = ["settings.json", ...DEFAULT_CLAUDE_SHARED];

/** Per-repository settings, keyed by `repoKey()`: every worktree of a repo shares them. */
const repoConfigSchema = z.object({
  /** sbx template for new sandboxes of the repo; empty uses the global default. */
  template: z.string().default(""),
  memoryGiB: z.number().min(0.5).optional(),
  /** 0 lets sbx use every host CPU; unset uses the global value. */
  cpus: z.number().int().min(0).optional(),
  mounts: z.array(z.string()).default([]),
  envNames: z.array(z.string()).default([]),
  /** Guest ports published on ephemeral host ports whenever a sandbox of the repo is prepared. */
  autoPublish: z.array(z.number().int().min(1).max(65535)).default([]),
  /** MCP servers this repo's sandboxes load (true) or skip (false), over `mcpGlobal`. */
  mcp: z.record(z.string(), z.boolean()).optional(),
  /** GSD Path integration for this repo, over the global `gsdPath`; unset follows it. */
  gsdPath: z.boolean().optional(),
  /** Kubernetes contexts for this repo's sandboxes, over the global `kube`; unset follows it. */
  kube: z.boolean().optional(),
  /** Host contexts this repo's sandboxes get (true) or skip (false), over `kubeContexts`. */
  kubeContexts: z.record(z.string(), z.boolean()).optional(),
  /** The namespace a context defaults to in this repo's sandboxes, over the host kubeconfig's. */
  kubeNamespaces: z.record(z.string(), z.string()).optional(),
  /** The context this repo's sandboxes use by default; unset uses the host's current one. */
  kubeCurrent: z.string().optional(),
  /** No default context: kubectl without --context fails instead of reaching a host cluster. */
  kubeNoDefault: z.boolean().optional(),
  /** Additional CLIs this repo's sandboxes get (true) or skip (false), over `cliTools.enabled`. */
  cliTools: z.record(z.string(), z.boolean()).optional(),
  /** Where this repo's additional CLIs keep their credential, over `cliTools.scope`. */
  cliScope: z.enum(CLI_SCOPES).optional(),
});
export type RepoConfig = z.infer<typeof repoConfigSchema>;

/** A version 1 per-sandbox override the migration could not attach to a single repo. */
const legacyOverrideSchema = z.object({
  memoryGiB: z.number().positive().optional(),
  mounts: z.array(z.string()).default([]),
  envNames: z.array(z.string()).default([]),
  reason: z.enum(["workspace", "conflict", "unresolved"]),
});
export type LegacyOverride = z.infer<typeof legacyOverrideSchema>;

const memoryAlertSchema = z.object({
  /** Alert when the host's memory PSI `some avg60` reaches this percentage. */
  psiPercent: z.number().min(1).max(100).default(10),
  /** Alert when available RAM falls below this percentage of the host's. */
  availablePercent: z.number().min(1).max(90).default(15),
});

const diskAlertSchema = z.object({
  /** Alert when the disk holding the sandboxes has less than this percentage free. */
  availablePercent: z.number().min(1).max(90).default(10),
});

export const sandboxSettingsSchema = z.object({
  /** Agents whose sandboxed provider the plugin registers; a turned-off one is kept, disabled. */
  enabledAgents: z.array(z.enum(AGENT_IDS)).default(["claude"]),
  /** Rewrites new `claude` agents to `claude-sbx`, except under `excludedPaths`. */
  routeClaudeAgents: z.boolean().default(false),
  /**
   * Your consent to download sbx's agent kit images from Docker Hub. Without it, nothing creates
   * a sandbox that could download one: catalogs, and sandboxes or template preparations without
   * a template. Sandboxes created from a template use the local image only.
   */
  allowImageDownloads: z.boolean().default(false),
  isolation: z.enum(ISOLATION_MODES).default("workspace"),
  memoryPercent: z.number().min(1).max(90).default(10),
  memoryFloorGiB: z.number().min(1).default(2),
  /** 0 lets sbx use every host CPU. */
  cpus: z.number().int().min(0).default(0),
  /** Size of each sandbox's `/var/lib/docker` volume, sparse on the host; 0 uses sbx's (10 GB). */
  dockerDiskGiB: z.number().int().min(0).default(0),
  /**
   * Hours a VM stays running after the last turn of its agents while they are not archived,
   * even once Paseo closes their idle runtimes (`server/holds.ts`); 0 keeps it until they are.
   */
  idleHoldHours: z.number().min(0).default(0),
  /** Default sbx template for new sandboxes; empty uses sbx's image for Claude. */
  template: z.string().default(""),
  /** Extra mounts for every sandbox: absolute or `~/` paths, `:ro` for read-only. */
  mounts: z.array(z.string()).default([]),
  claudeShared: z.array(z.string()).default(DEFAULT_CLAUDE_SHARED),
  /**
   * dotenv-style file the forwarded variables are read from (`export NAME=value` works, so a shell
   * env file can serve); empty uses the default path. `~/` is your home.
   */
  envFile: z.string().default(""),
  envNames: z.array(z.string()).default([]),
  /**
   * Rewrites GitHub SSH remotes to HTTPS inside sandboxes, where the sbx proxy signs in with the
   * `github` secret (`sbx secret set github`). A guest has no SSH keys.
   */
  githubHttps: z.boolean().default(true),
  /**
   * Starship as the Sandbox terminal's prompt. Turning it on downloads the pinned release from
   * GitHub into the plugin's folder (`server/starship.ts`); off removes it.
   */
  starship: z.boolean().default(false),
  networkAllow: z.array(z.string()).default(["**"]),
  /** Host loopback ports relayed into every sandbox, beyond the ones detected per launch. */
  forwardPorts: z.array(z.number().int().min(1).max(65535)).default([]),
  excludedPaths: z.array(z.string()).default([]),
  /**
   * For repositories that use GSD Path: mount `~/.gsd-path` (its runtime and worktrees) and the
   * member checkouts listed in `.project/MEMBERS.md` with their local remotes, writable, and list the sandboxes' session
   * folders in GSD Path's `daemon.json`, so its usage counts what agents do in sandboxes. A repo's
   * own `gsdPath` wins.
   */
  gsdPath: z.boolean().default(true),
  /**
   * MCP servers registered in the Paseo sbx instance that every sandbox loads into its gateway,
   * existing and new ones, unless its repository turns them off.
   */
  mcpGlobal: z.array(z.string()).default([]),
  /**
   * Contexts from this host's kubeconfig in sandboxes, with their credentials (`server/kube.ts`).
   * Off by default: the credentials enter the VM, unlike sbx's secrets. A repo's own `kube` wins.
   */
  kube: z.boolean().default(false),
  /** The kubeconfig the contexts come from; empty uses the daemon's `KUBECONFIG`, else `~/.kube/config`. */
  kubeconfig: z.string().default(""),
  /** Host contexts every repository's sandboxes get, unless the repository turns them off. */
  kubeContexts: z.array(z.string()).default([]),
  /**
   * Additional CLIs (`shared/cli-tools.ts`): agent CLIs sandboxes get besides their session's
   * agent. Turning one on downloads its pinned build into the plugin's folder, which every sandbox
   * mounts read-only. `scope` is where the credential lives: `global` shares it between the
   * sandboxes of every repository that keeps it, `sandbox` keeps it in each sandbox. The CLI's
   * state is the sandbox's own either way.
   */
  cliTools: z
    .object({
      enabled: z.array(z.enum(CLI_IDS)).default([]),
      scope: z.enum(CLI_SCOPES).default("global"),
    })
    .default({ enabled: [], scope: "global" }),
  repos: z.record(z.string(), repoConfigSchema).default({}),
  /** Keyed by the version 1 sandbox key; shown in the Docker Sandboxes screen until resolved. */
  legacyOverrides: z.record(z.string(), legacyOverrideSchema).default({}),
  /**
   * Sandbox hosts: minutes a VM keeps running once its B has no agent left (archived agents do not
   * count); then it stops and Start brings it back. 0 keeps it running.
   */
  hostKeepAliveMinutes: z.number().int().min(0).default(30),
  /**
   * Sandbox hosts: network destinations each repository's sandboxes may reach, keyed by the
   * repository or worktree path they were created from, beyond the kit's own rules and the Claude
   * gateway. `host`, `host:port` or a pattern sbx accepts (`*.npmjs.org`); nothing else gets out.
   */
  hostNetwork: z.record(z.string(), z.array(z.string().regex(NETWORK_RULE))).default({}),
  /**
   * Sandbox hosts: the MCP servers each repository's sandboxes load, keyed like `hostNetwork`, by
   * name in the sandbox-host instance's registry (`hosts.mcp-add`). A new sandbox gets them as its
   * fixed set; a change reaches existing ones through sbx's gateway (`sbx mcp load/unload`).
   */
  hostMcp: z.record(z.string(), z.array(z.string().regex(MCP_NAME_PATTERN))).default({}),
  memoryAlert: memoryAlertSchema.default({ psiPercent: 10, availablePercent: 15 }),
  diskAlert: diskAlertSchema.default({ availablePercent: 10 }),
});
export type SandboxSettings = z.infer<typeof sandboxSettingsSchema>;

export const SETTINGS_VERSION = 3;

/** Shared by both runtimes. The server registers it with its migration (`server/settings-migration.ts`). */
export const sandboxSettings = defineSettings({
  id: "sandboxes",
  scope: "host",
  version: SETTINGS_VERSION,
  schema: sandboxSettingsSchema,
});

/**
 * A repo's settings with `patch` applied, where a key set to undefined goes back to the global
 * value. The key is dropped rather than kept as undefined: Paseo's settings store rejects a
 * document that holds undefined, which would fail the whole save.
 */
export function applyRepoPatch(repo: RepoConfig, patch: Partial<RepoConfig>): RepoConfig {
  const next: Record<string, unknown> = { ...repo };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next as RepoConfig;
}

/** Whether a repo's sandboxes get the GSD Path integration: its own choice, else the global one. */
export function gsdPathEnabled(settings: Pick<SandboxSettings, "gsdPath" | "repos">, repoKey: string): boolean {
  return settings.repos[repoKey]?.gsdPath ?? settings.gsdPath;
}
