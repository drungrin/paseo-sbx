import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { AGENT_ID, DEFAULT_MIX } from "./catalog";
import { MCP_NAME_PATTERN } from "./mcp";
import { mountInputSchema, workspaceModeSchema } from "./workspace";

/**
 * A network rule or destination as sbx takes it: one host pattern, `host:port` or URL, with no
 * spaces or commas (a comma would split it into several rules), and not starting with `-` (sbx
 * would read it as an option).
 */
export const NETWORK_RULE = /^[^\s,-][^\s,]*$/;

export const kubernetesSettingsSchema = z.object({
  /**
   * Master switch for access through this host. Each sandbox must opt in to a specific context.
   */
  enabled: z.boolean().default(false),
  /** The kubeconfig the contexts come from; empty uses the daemon's `KUBECONFIG`, else `~/.kube/config`. */
  kubeconfig: z.string().default(""),
});
export type KubernetesSettings = z.infer<typeof kubernetesSettingsSchema>;

export const sandboxSettingsSchema = z.object({
  /** Kubernetes in sandbox hosts (`server/hosts/kubernetes.ts`). */
  kubernetes: kubernetesSettingsSchema.default({ enabled: false, kubeconfig: "" }),
  /**
   * Sandbox hosts: minutes a VM keeps running once its B has no agent left (archived agents do not
   * count); then it stops and Start brings it back. 0 keeps it running.
   */
  hostKeepAliveMinutes: z.number().int().min(0).default(30),
  /**
   * Sandbox hosts: network destinations each repository's sandboxes may reach, keyed by the
   * repository (`git:<its git common dir>`, shared by all its worktrees; `dir:<path>` outside git),
   * beyond the kit's own rules and the Host gateway. `host`, `host:port` or a pattern sbx accepts (`*.npmjs.org`); nothing else gets out.
   */
  hostNetwork: z.record(z.string(), z.array(z.string().regex(NETWORK_RULE))).default({}),
  /**
   * Sandbox hosts: each repository's MCP pre-selection, keyed like `hostNetwork`, by name in the
   * sandbox-host instance's registry (`hosts.mcp-add`): the last whole choice made for one of its
   * sandboxes. A new sandbox created without servers given reads it once, keeping the registered
   * ones; sandboxes already made keep their own (`record.mcp`).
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
  /** The extra folders last chosen on New sandbox workspace for each repository, keyed like `hostNetwork`. */
  hostMounts: z.record(z.string(), z.array(mountInputSchema)).default({}),
  /** The workspace mode last chosen for each repository, keyed like `hostNetwork`; clone without one. */
  hostWorkspaceMode: z.record(z.string(), workspaceModeSchema).default({}),
});
export type SandboxSettings = z.infer<typeof sandboxSettingsSchema>;

/**
 * Version 4 drops the old model's settings; version 5 keys `hostNetwork` and `hostMcp` by
 * repository instead of by path; version 6 turns the additional CLIs into the agents a new host
 * gets; version 8 keeps only the Kubernetes master switch and kubeconfig. Access now lives on
 * each sandbox record and no former scope settings become grants.
 */
export const SETTINGS_VERSION = 8;

/** Shared by both runtimes. The server registers it with its migration (`server/settings-migration.ts`). */
export const sandboxSettings = defineSettings({
  id: "sandboxes",
  scope: "host",
  version: SETTINGS_VERSION,
  schema: sandboxSettingsSchema,
});
