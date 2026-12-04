import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { AGENT_ID, DEFAULT_MIX } from "./catalog";
import { MCP_NAME_PATTERN } from "./mcp";

/**
 * A network rule or destination as sbx takes it: one host pattern, `host:port` or URL, with no
 * spaces or commas (a comma would split it into several rules), and not starting with `-` (sbx
 * would read it as an option).
 */
export const NETWORK_RULE = /^[^\s,-][^\s,]*$/;

/**
 * A repository's own Kubernetes choices for its sandbox hosts, over the global ones (`kubernetes`);
 * each unset field follows them.
 */
export const repoKubernetesSchema = z.object({
  /** Kubernetes for this repository's sandbox hosts; unset follows `kubernetes.enabled`. */
  enabled: z.boolean().optional(),
  /** Host contexts its sandboxes get (true) or skip (false), over `kubernetes.contexts`. */
  contexts: z.record(z.string(), z.boolean()).optional(),
  /** The namespace a context defaults to in its sandboxes, over the host kubeconfig's. */
  namespaces: z.record(z.string(), z.string()).optional(),
  /** The context its sandboxes use by default; unset uses the host's current one. */
  current: z.string().optional(),
  /** No default context: kubectl without --context fails instead of reaching a host cluster. */
  noDefault: z.boolean().optional(),
});
export type RepoKubernetes = z.infer<typeof repoKubernetesSchema>;

export const kubernetesSettingsSchema = z.object({
  /**
   * Contexts of this host's kubeconfig in new sandbox hosts, through a front on this host's
   * loopback: the credentials stay here. Off by default. A repository's own choice wins.
   */
  enabled: z.boolean().default(false),
  /** The kubeconfig the contexts come from; empty uses the daemon's `KUBECONFIG`, else `~/.kube/config`. */
  kubeconfig: z.string().default(""),
  /** Host contexts every repository's sandboxes get, unless the repository turns them off. */
  contexts: z.array(z.string()).default([]),
});
export type KubernetesSettings = z.infer<typeof kubernetesSettingsSchema>;

export const sandboxSettingsSchema = z.object({
  /** Kubernetes in sandbox hosts (`server/hosts/kubernetes.ts`). */
  kubernetes: kubernetesSettingsSchema.default({ enabled: false, kubeconfig: "", contexts: [] }),
  /** Each repository's own Kubernetes choices, keyed like `hostNetwork`. */
  hostKubernetes: z.record(z.string(), repoKubernetesSchema).default({}),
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
  /**
   * Sandbox hosts: the agents (catalog ids, `shared/catalog.ts`) last chosen on New sandbox
   * workspace for each repository, keyed like `hostNetwork`; they pre-select its next one. Each host
   * keeps its own mix in its record, which this never changes.
   */
  hostAgents: z.record(z.string(), z.array(z.string().regex(AGENT_ID))).default({}),
  /** The agents last chosen on New sandbox workspace for any repository: a repository without its own starts from them. */
  hostAgentsDefault: z.array(z.string().regex(AGENT_ID)).default([...DEFAULT_MIX]),
});
export type SandboxSettings = z.infer<typeof sandboxSettingsSchema>;

/**
 * Version 4 drops the old model's settings; version 5 keys `hostNetwork` and `hostMcp` by
 * repository instead of by path; version 6 turns the additional CLIs into the agents a new host
 * gets; version 7 moves the kept Kubernetes settings into `kubernetes` and `hostKubernetes`
 * (`server/settings-migration.ts`).
 */
export const SETTINGS_VERSION = 7;

/** Shared by both runtimes. The server registers it with its migration (`server/settings-migration.ts`). */
export const sandboxSettings = defineSettings({
  id: "sandboxes",
  scope: "host",
  version: SETTINGS_VERSION,
  schema: sandboxSettingsSchema,
});
