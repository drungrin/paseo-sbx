import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { CLI_IDS, CLI_SCOPES } from "./cli-tools";
import { MCP_NAME_PATTERN } from "./mcp";

/**
 * A network rule or destination as sbx takes it: one host pattern, `host:port` or URL, with no
 * spaces or commas (a comma would split it into several rules), and not starting with `-` (sbx
 * would read it as an option).
 */
export const NETWORK_RULE = /^[^\s,-][^\s,]*$/;

/**
 * Per-repository settings kept from the old model, keyed by its repository key: Kubernetes
 * contexts and additional CLIs, until sandbox hosts get them in their own change.
 */
const repoConfigSchema = z.object({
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

/** The keys of a repository's settings that version 4 keeps. */
export const REPO_KEYS = Object.keys(repoConfigSchema.shape) as (keyof RepoConfig)[];

export const sandboxSettingsSchema = z.object({
  /**
   * Contexts from this host's kubeconfig in sandboxes, with their credentials. Off by default:
   * the credentials enter the VM, unlike sbx's secrets. A repo's own `kube` wins. Kept for sandbox
   * hosts' own change; nothing reads it now.
   */
  kube: z.boolean().default(false),
  /** The kubeconfig the contexts come from; empty uses the daemon's `KUBECONFIG`, else `~/.kube/config`. */
  kubeconfig: z.string().default(""),
  /** Host contexts every repository's sandboxes get, unless the repository turns them off. */
  kubeContexts: z.array(z.string()).default([]),
  /**
   * Additional CLIs (`shared/cli-tools.ts`) and where their credential lives. Kept for sandbox
   * hosts' own change; nothing reads it now.
   */
  cliTools: z
    .object({
      enabled: z.array(z.enum(CLI_IDS)).default([]),
      scope: z.enum(CLI_SCOPES).default("global"),
    })
    .default({ enabled: [], scope: "global" }),
  repos: z.record(z.string(), repoConfigSchema).default({}),
  /**
   * Sandbox hosts: minutes a VM keeps running once its B has no agent left (archived agents do not
   * count); then it stops and Start brings it back. 0 keeps it running.
   */
  hostKeepAliveMinutes: z.number().int().min(0).default(30),
  /**
   * Sandbox hosts: network destinations each repository's sandboxes may reach, keyed by the
   * repository (`git:<its git common dir>`, shared by all its worktrees; `dir:<path>` outside git),
   * beyond the kit's own rules and the Claude gateway. `host`, `host:port` or a pattern sbx accepts (`*.npmjs.org`); nothing else gets out.
   */
  hostNetwork: z.record(z.string(), z.array(z.string().regex(NETWORK_RULE))).default({}),
  /**
   * Sandbox hosts: the MCP servers each repository's sandboxes load, keyed like `hostNetwork`, by
   * name in the sandbox-host instance's registry (`hosts.mcp-add`). A new sandbox gets them as its
   * fixed set; a change reaches existing ones through sbx's gateway (`sbx mcp load/unload`).
   */
  hostMcp: z.record(z.string(), z.array(z.string().regex(MCP_NAME_PATTERN))).default({}),
});
export type SandboxSettings = z.infer<typeof sandboxSettingsSchema>;

/**
 * Version 4 drops the old model's settings; version 5 keys `hostNetwork` and `hostMcp` by
 * repository instead of by path (`server/settings-migration.ts`).
 */
export const SETTINGS_VERSION = 5;

/** Shared by both runtimes. The server registers it with its migration (`server/settings-migration.ts`). */
export const sandboxSettings = defineSettings({
  id: "sandboxes",
  scope: "host",
  version: SETTINGS_VERSION,
  schema: sandboxSettingsSchema,
});
