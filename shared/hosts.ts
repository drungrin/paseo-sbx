import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * A sandbox host: one Docker Sandboxes microVM running its own Paseo daemon (host B), registered on
 * this daemon (host A) as a connected host. Recorded on the host side only. `serverId` is the one
 * field that comes from B, which reports it: treat it as untrusted, never as an identity.
 */
export const hostRecordSchema = z.object({
  /** sbx sandbox name. */
  name: z.string(),
  /** The repository or worktree the user picked, on the host. */
  source: z.string(),
  /** Branch the clone starts on. */
  branch: z.string(),
  /** Host-side staging clone given to `sbx create --clone` (tracked files and history). */
  staging: z.string(),
  /** Host loopback port B is published on. */
  port: z.number().int(),
  /** Connected-host registration on this daemon, once added. */
  registrationId: z.string().nullable(),
  /** B's server id, once it came online, as B reports it (untrusted). */
  serverId: z.string().nullable(),
  /** Placeholder sbx's proxy swaps for the gateway token; not a secret. Null without a gateway. */
  gatewayPlaceholder: z.string().nullable(),
  /** `ANTHROPIC_BASE_URL` given to B's agents. */
  gatewayBaseUrl: z.string().nullable(),
  state: z.enum(["provisioning", "active", "stopped", "failed"]),
  error: z.string().nullable(),
  createdAt: z.number(),
});
export type HostRecord = z.infer<typeof hostRecordSchema>;

const operationViewSchema = z.object({
  id: z.string(),
  kind: z.string(),
  target: z.string(),
  status: z.enum(["running", "done", "failed"]),
  error: z.string().nullable(),
  result: z.json().nullable(),
  startedAt: z.number(),
});

export const createHostRpc = defineRpc({
  name: "hosts.create",
  input: z.object({
    /** Absolute path of a git repository or worktree on the host. */
    source: z.string().min(1),
    /** Branch to start from; the source's current branch when omitted. */
    branch: z.string().min(1).optional(),
    memoryMiB: z.number().int().min(512).optional(),
    /** 0 or omitted: sbx's default. */
    cpus: z.number().int().min(0).optional(),
  }),
  output: operationViewSchema,
});

export const listHostsRpc = defineRpc({
  name: "hosts.list",
  input: z.object({}),
  output: z.object({ hosts: z.array(hostRecordSchema) }),
});

export const startHostRpc = defineRpc({
  name: "hosts.start",
  input: z.object({ name: z.string() }),
  output: operationViewSchema,
});

export const removeHostRpc = defineRpc({
  name: "hosts.remove",
  input: z.object({ name: z.string() }),
  output: operationViewSchema,
});
