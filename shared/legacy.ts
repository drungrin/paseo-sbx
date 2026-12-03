import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const operationViewSchema = z.object({
  id: z.string(),
  kind: z.string(),
  target: z.string(),
  status: z.enum(["running", "done", "failed"]),
  error: z.string().nullable(),
  result: z.json().nullable(),
  startedAt: z.number(),
});

/** A conversation of an old sandbox that Migrate could not bring into its sandbox host, and why. */
const failedImportSchema = z.object({
  provider: z.enum(["claude", "codex"]),
  id: z.string(),
  /** Set when the import worked and only opening it failed: Migrate again only opens it. */
  agentId: z.string().nullable().default(null),
  error: z.string(),
});

/** What Migrate did for an old sandbox, kept until the old sandbox is removed. */
export const migrationSchema = z.object({
  /** The sandbox host Migrate created. */
  host: z.string(),
  at: z.number(),
  /** Conversations imported into B and opened there. */
  imported: z.number().int(),
  failed: z.array(failedImportSchema),
  /** Uncommitted changes in the workspace, which the new sandbox's clone does not have. */
  uncommitted: z.number().int(),
});
export type Migration = z.infer<typeof migrationSchema>;

export const oldSandboxSchema = z.object({
  name: z.string(),
  /** The host folder its agents worked in; null for a record that does not say. */
  workspace: z.string().nullable(),
  /** As `sbx ls` reports it in the old instance; null when sbx answered and it is not there; "unknown" when sbx could not say. */
  status: z.string().nullable(),
  /** Claude conversations and Codex threads that worked in the workspace. */
  claudeSessions: z.number().int(),
  codexThreads: z.number().int(),
  migration: migrationSchema.nullable(),
  /** A Migrate or Remove running now. */
  busy: z.boolean(),
});
export type OldSandbox = z.infer<typeof oldSandboxSchema>;

export const listOldSandboxesRpc = defineRpc({
  name: "legacy.list",
  input: z.object({}),
  output: z.object({
    sandboxes: z.array(oldSandboxSchema),
    /** Agents of the old providers this upgrade archived on this daemon (shown once there are any). */
    archivedAgents: z.number().int(),
    /** Why the old instance could not be listed; the records are shown anyway. */
    error: z.string().nullable(),
  }),
});

/**
 * Creates a sandbox host for the old sandbox's workspace and imports the conversations that worked
 * there into its B. Again after some failed, it brings only those into the same host. The old
 * sandbox stays until Remove.
 */
export const migrateOldSandboxRpc = defineRpc({
  name: "legacy.migrate",
  input: z.object({ name: z.string() }),
  output: operationViewSchema,
});

/**
 * Removes an old sandbox: its VM, its Claude config folder (the conversations) and its record.
 * With the last one, the old model's other leftovers go too (catalog VMs, the shared agent homes).
 */
export const removeOldSandboxRpc = defineRpc({
  name: "legacy.remove",
  input: z.object({ name: z.string() }),
  output: operationViewSchema,
});
