import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { derivedAccess } from "../../shared/access";
import { hostRecordSchema, type HostRecord } from "../../shared/hosts";
import type { HostPaths } from "./paths";

const NAME = /^paseo-host-[a-z0-9-]+-[0-9a-f]{8}$/;

/** A new sandbox name for a source: `paseo-host-<repo>-<8 hex>`, at most 63 characters. */
export function hostName(source: string, random: () => string = () => randomBytes(4).toString("hex")): string {
  const slug =
    basename(source)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "repo";
  return `paseo-host-${slug}-${random()}`;
}

export function isHostName(name: string): boolean {
  return NAME.test(name);
}

function recordFile(paths: HostPaths, name: string): string {
  if (!isHostName(name)) throw new Error(`not a sandbox host name: ${name}`);
  return join(paths.recordsDir, `${name}.json`);
}

/**
 * A record as written by an earlier version. Before the host front, `kube` was the front itself
 * (port, placeholder, rule): its port and rule are the front's now, and its key file is read where it
 * was (`kubernetes.ts`). Before per-agent access, `access` is worked out from the rest. Before the
 * wanted MCP set had its own field, `mcp` was what the gateway had: it is both now (`mcpLoaded`).
 */
export function upgradeRecord(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  let record = raw as Record<string, unknown>;
  const kube = record.kube;
  // Every host recorded without Kubernetes has `kube: null`, which a boolean's default does not cover.
  if (kube === null) record = { ...record, kube: false };
  else if (kube && typeof kube === "object") {
    const { port, rule } = kube as { port?: unknown; rule?: unknown };
    record = { ...record, kube: true, front: record.front ?? { port, rule } };
  }
  // A record from before per-agent access: worked out from what it kept (`derivedAccess`).
  if (record.access === undefined && record.state !== "provisioning") {
    record = { ...record, access: derivedAccess(record as Parameters<typeof derivedAccess>[0]) };
  }
  // Before the wanted set had its own field, `mcp` was what the gateway had.
  if (record.mcpLoaded === undefined && Array.isArray(record.mcp)) record = { ...record, mcpLoaded: record.mcp };
  return record;
}

export function readRecord(paths: HostPaths, name: string): HostRecord | null {
  try {
    return hostRecordSchema.parse(upgradeRecord(JSON.parse(readFileSync(recordFile(paths, name), "utf8"))));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function writeRecord(paths: HostPaths, record: HostRecord): HostRecord {
  const file = recordFile(paths, record.name);
  mkdirSync(paths.recordsDir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(hostRecordSchema.parse(record), null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return record;
}

export function updateRecord(paths: HostPaths, name: string, patch: Partial<HostRecord>): HostRecord {
  const current = readRecord(paths, name);
  if (!current) throw new Error(`no sandbox host ${name}`);
  return writeRecord(paths, { ...current, ...patch, name });
}

/** Every valid record; an unreadable one is skipped with a warning. */
export function listRecords(paths: HostPaths): HostRecord[] {
  let files: string[];
  try {
    files = readdirSync(paths.recordsDir).filter((file) => file.endsWith(".json"));
  } catch {
    return [];
  }
  const records: HostRecord[] = [];
  for (const file of files) {
    const name = file.slice(0, -".json".length);
    if (!isHostName(name)) continue;
    try {
      const record = readRecord(paths, name);
      if (record) records.push(record);
    } catch (error) {
      console.warn(`[paseo-sbx] skipping unreadable record ${file}: ${error instanceof Error ? error.message : error}`);
    }
  }
  return records.sort((a, b) => a.createdAt - b.createdAt);
}

export function removeRecord(paths: HostPaths, name: string): void {
  rmSync(recordFile(paths, name), { force: true });
}
