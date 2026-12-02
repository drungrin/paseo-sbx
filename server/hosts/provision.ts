import { createServer } from "node:net";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { HostRecord } from "../../shared/hosts";
import { GUEST_PORT, prepareGuest, readGuestPassword, type HostDaemons } from "./daemon";
import { installGateway, removeGatewaySecret, type Gateway } from "./gateway";
import { ensureInstance } from "./instance";
import { inspectedMounts, mountProblems } from "./mounts";
import { ensurePaseoLink } from "./paseo-install";
import type { HostPaths } from "./paths";
import { hostName, readRecord, removeRecord, updateRecord, writeRecord } from "./records";
import { sbxOk, type SbxRunner } from "./sbx";
import { cloneStaging, inspectSource } from "./staging";

export type HostsApi = PluginHandlerContext["paseo"]["hosts"];

export interface HostDeps {
  paths: HostPaths;
  run: SbxRunner;
  daemons: HostDaemons;
  /** Root of this daemon's Paseo install (throws when there is none to mount). */
  paseoInstall: () => string;
  readGateway: () => Gateway | null;
  freePort: () => Promise<number>;
  waitHealthy: (port: number) => Promise<void>;
  now?: () => number;
  /** How long a new registration may take to come online. */
  onlineTimeoutMs?: number;
}

export interface CreateHostInput {
  source: string;
  branch?: string;
  memoryMiB?: number;
  cpus?: number;
}

export interface CreatedHost {
  record: HostRecord;
  /** Tracked files with uncommitted changes in the source, left out of the sandbox. */
  uncommitted: number;
}

export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

export function hostLabel(source: string, branch: string): string {
  return `sbx · ${basename(source)}/${branch}`;
}

export function hostConnection(port: number, password: string): string {
  return `ws://127.0.0.1:${port}?password=${encodeURIComponent(password)}`;
}

async function waitOnline(hosts: HostsApi, registrationId: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "unknown";
  while (Date.now() < deadline) {
    const directory = await hosts.list();
    const host = directory.hosts.find((entry) => entry.registrationId === registrationId);
    last = host ? `${host.status}${host.error ? `: ${typeof host.error === "string" ? host.error : JSON.stringify(host.error)}` : ""}` : "missing";
    if (host?.status === "online" && host.serverId) return host.serverId;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`the sandbox host did not come online (${last})`);
}

/**
 * Creates a sandbox host for a repository: staging clone (tracked files only), a clone-mode VM in
 * the deny-by-default instance with this daemon's Paseo install mounted read-only, the gateway
 * secret, B started with a fresh home and password, and B registered here. A failed step undoes the
 * earlier ones, record included.
 */
export async function createHost(deps: HostDeps, hosts: HostsApi, input: CreateHostInput): Promise<CreatedHost> {
  const now = deps.now ?? Date.now;
  const source = await inspectSource(input.source);
  const branch = input.branch ?? source.branch;
  if (!branch) throw new Error(`${source.root} is on a detached HEAD: choose a branch`);
  await ensureInstance(deps.run);
  const paseoLink = ensurePaseoLink(deps.paths, deps.paseoInstall());
  const name = hostName(source.root);
  const staging = join(deps.paths.stagingDir, name);
  const port = await deps.freePort();
  let record = writeRecord(deps.paths, {
    name,
    source: source.root,
    branch,
    staging,
    port,
    registrationId: null,
    serverId: null,
    gatewayPlaceholder: null,
    gatewayBaseUrl: null,
    state: "provisioning",
    error: null,
    createdAt: now(),
  });
  const undo: Array<() => Promise<void>> = [async () => removeRecord(deps.paths, name)];
  try {
    undo.push(async () => rmSync(staging, { recursive: true, force: true }));
    await cloneStaging(source, branch, staging);

    undo.push(async () => {
      await deps.run(["rm", "-f", name], { timeoutMs: 180_000 });
    });
    const create = ["create", "--clone", "--name", name, "--static-mcp", "none", "--no-progress"];
    if (input.memoryMiB) create.push("--memory", `${input.memoryMiB}m`);
    if (input.cpus !== undefined) create.push("--cpus", String(input.cpus));
    create.push("-p", `127.0.0.1:${port}:${GUEST_PORT}`, "claude", staging, `${paseoLink}:ro`);
    await sbxOk(deps.run, create, "sbx create", { timeoutMs: 1_200_000 });

    const problems = mountProblems(
      inspectedMounts(await sbxOk(deps.run, ["inspect", name, "--json"], "sbx inspect")),
      [{ path: paseoLink, readOnly: true }],
    );
    if (problems.length > 0) throw new Error(`sbx mounted the sandbox differently than asked: ${problems.join("; ")}`);

    const gateway = deps.readGateway();
    if (gateway) {
      const placeholder = await installGateway(deps.run, name, gateway);
      if (placeholder) undo.push(async () => removeGatewaySecret(deps.run, name, placeholder));
      record = updateRecord(deps.paths, name, { gatewayBaseUrl: gateway.baseUrl, gatewayPlaceholder: placeholder });
    }

    await prepareGuest(deps.run, name);
    undo.push(async () => deps.daemons.stop(name));
    deps.daemons.start(record);
    await deps.waitHealthy(port);

    const password = await readGuestPassword(deps.run, name);
    const registration = await hosts.add({
      connection: hostConnection(port, password),
      label: hostLabel(source.root, branch),
      metadata: { "paseo-sbx.sandbox": name, "paseo-sbx.untrusted": "true" },
      sourceKey: name,
    });
    undo.push(async () => {
      await hosts.remove(registration.registrationId).catch(() => undefined);
    });
    record = updateRecord(deps.paths, name, { registrationId: registration.registrationId });
    const serverId = await waitOnline(hosts, registration.registrationId, deps.onlineTimeoutMs ?? 60_000);
    record = updateRecord(deps.paths, name, { serverId, state: "active" });
    return { record, uncommitted: source.uncommitted };
  } catch (error) {
    for (const step of undo.reverse()) {
      await step().catch((cleanup: unknown) => {
        console.warn(`[paseo-sbx] ${name}: undoing a failed creation: ${cleanup instanceof Error ? cleanup.message : cleanup}`);
      });
    }
    throw error;
  }
}

/** Removes a sandbox host: B, its registration, its gateway secret, the VM, the staging clone. */
export async function removeHost(deps: HostDeps, hosts: HostsApi, name: string): Promise<void> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  deps.daemons.stop(name);
  if (record.registrationId) await hosts.remove(record.registrationId).catch(() => undefined);
  if (record.gatewayPlaceholder) await removeGatewaySecret(deps.run, name, record.gatewayPlaceholder);
  const removed = await deps.run(["rm", "-f", name], { timeoutMs: 180_000 });
  if (removed.code !== 0 && !/no such|not found/i.test(removed.stderr + removed.stdout)) {
    throw new Error(`sbx rm ${name} failed: ${(removed.stderr || removed.stdout).trim()}`);
  }
  rmSync(record.staging, { recursive: true, force: true });
  removeRecord(deps.paths, name);
}

/** Starts a sandbox host's B (and its VM) and re-enables its registration. */
export async function startHost(deps: HostDeps, hosts: HostsApi, name: string): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  deps.daemons.start(record);
  await deps.waitHealthy(record.port);
  if (record.registrationId) await hosts.update(record.registrationId, { enabled: true });
  return updateRecord(deps.paths, name, { state: "active", error: null });
}

/** At plugin start, without `paseo`: B daemons of active sandbox hosts run again. */
export function resumeHosts(deps: Pick<HostDeps, "daemons">, records: readonly HostRecord[]): void {
  for (const record of records) {
    if (record.state === "active") deps.daemons.start(record);
  }
}
