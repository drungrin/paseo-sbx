import { createServer } from "node:net";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { HostRecord } from "../../shared/hosts";
import { GUEST_PORT, prepareGuest, readGuestPassword, type HostDaemons } from "./daemon";
import { installGateway, type Gateway } from "./gateway";
import { ensureInstance } from "./instance";
import { inspectedMounts, mountProblems } from "./mounts";
import { ensurePaseoLink } from "./paseo-install";
import type { HostPaths } from "./paths";
import { hostName, readRecord, removeRecord, updateRecord, writeRecord } from "./records";
import { HostSbxError, sbxOk, type SbxRunner } from "./sbx";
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

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Removes the VM; its sandbox-scoped network rule and gateway secret go with it. Gone is fine: sbx
 * 0.54 then exits 1 with `sandbox '<name>' not found`, matched with the name so that no other
 * "not found" passes for it.
 */
export async function removeSandbox(run: SbxRunner, name: string): Promise<void> {
  const removed = await run(["rm", "-f", name], { timeoutMs: 180_000 });
  if (removed.code !== 0 && !`${removed.stderr}\n${removed.stdout}`.includes(`sandbox '${name}' not found`)) {
    throw new HostSbxError(`sbx rm ${name}`, removed);
  }
}

/** Removes A's registration of a sandbox host if it is still there (the user may have removed it). */
async function removeRegistration(hosts: HostsApi, registrationId: string): Promise<void> {
  const directory = await hosts.list();
  if (directory.hosts.some((host) => host.registrationId === registrationId)) await hosts.remove(registrationId);
}

/**
 * Creates a sandbox host for a repository: staging clone (tracked files and history), a clone-mode VM in
 * the deny-by-default instance with this daemon's Paseo install mounted read-only, the gateway
 * secret, B started with a fresh home and password, and B registered here. A failed step undoes the
 * earlier ones and drops the record; if part of the undo fails, the record stays as failed so
 * Remove can finish it.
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
  const undo: Array<() => Promise<void>> = [];
  try {
    undo.push(async () => rmSync(staging, { recursive: true, force: true }));
    await cloneStaging(source, branch, staging);

    undo.push(() => removeSandbox(deps.run, name));
    const create = ["create", "--clone", "--name", name, "--static-mcp", "none", "--no-progress"];
    if (input.memoryMiB) create.push("--memory", `${input.memoryMiB}m`);
    if (input.cpus) create.push("--cpus", String(input.cpus));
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
      await removeRegistration(hosts, registration.registrationId);
      updateRecord(deps.paths, name, { registrationId: null });
    });
    record = updateRecord(deps.paths, name, { registrationId: registration.registrationId });
    const serverId = await waitOnline(hosts, registration.registrationId, deps.onlineTimeoutMs ?? 60_000);
    record = updateRecord(deps.paths, name, { serverId, state: "active" });
    return { record, uncommitted: source.uncommitted };
  } catch (error) {
    const left: string[] = [];
    for (const step of undo.reverse()) {
      await step().catch((cleanup: unknown) => {
        left.push(message(cleanup));
        console.warn(`[paseo-sbx] ${name}: undoing a failed creation: ${message(cleanup)}`);
      });
    }
    try {
      if (left.length === 0) removeRecord(deps.paths, name);
      else updateRecord(deps.paths, name, { state: "failed", error: `${message(error)}; not undone: ${left.join("; ")}` });
    } catch (recording) {
      // The creation's own error is what the user needs; this one only goes to the log.
      console.warn(`[paseo-sbx] ${name}: recording a failed creation: ${message(recording)}`);
    }
    throw error;
  }
}

/**
 * Removes a sandbox host: B, its registration, the VM (with its network rule and gateway secret),
 * the staging clone. If the VM cannot be removed, the record stays as failed and Remove can run again.
 */
export async function removeHost(deps: HostDeps, hosts: HostsApi, name: string): Promise<void> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  // A creation still running owns its pieces and undoes them itself if it fails. A creation the
  // plugin's previous process left behind is already failed (startHostRuntime).
  if (record.state === "provisioning") throw new Error(`sandbox host ${name} is still being created`);
  // Failed before the first destructive step: if the plugin stops midway, its next start does not
  // bring B back for a half-removed host, and another Remove finishes it.
  updateRecord(deps.paths, name, { state: "failed", error: "removing it" });
  deps.daemons.stop(name);
  try {
    if (record.registrationId) {
      await removeRegistration(hosts, record.registrationId);
      updateRecord(deps.paths, name, { registrationId: null });
    }
    await removeSandbox(deps.run, name);
    rmSync(record.staging, { recursive: true, force: true });
  } catch (error) {
    updateRecord(deps.paths, name, { state: "failed", error: `removing it: ${message(error)}` });
    throw error;
  }
  removeRecord(deps.paths, name);
}

/**
 * Starts a sandbox host's B (and its VM) and re-enables its registration. Only a complete host
 * starts: one whose creation or removal failed is removed and created again. If this Start brought
 * B up and a step fails, B is stopped (no restarts in the background) and the record keeps the
 * error; a B that was already running is left as it was.
 */
export async function startHost(deps: HostDeps, hosts: HostsApi, name: string): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if ((record.state !== "active" && record.state !== "stopped") || !record.registrationId) {
    throw new Error(`sandbox host ${name} is ${record.state}${record.registrationId ? "" : " and not registered"}: remove it and create it again`);
  }
  const wasRunning = deps.daemons.isRunning(name);
  try {
    deps.daemons.start(record);
    await deps.waitHealthy(record.port);
    await hosts.update(record.registrationId, { enabled: true });
  } catch (error) {
    if (!wasRunning) {
      deps.daemons.stop(name);
      updateRecord(deps.paths, name, { state: "stopped", error: `starting it: ${message(error)}` });
    }
    throw error;
  }
  return updateRecord(deps.paths, name, { state: "active", error: null });
}

/** At plugin start, without `paseo`: B daemons of active sandbox hosts run again. */
export function resumeHosts(deps: Pick<HostDeps, "daemons">, records: readonly HostRecord[]): void {
  for (const record of records) {
    if (record.state === "active") deps.daemons.start(record);
  }
}
