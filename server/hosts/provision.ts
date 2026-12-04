import { createServer } from "node:net";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { catalogAgent, WORKLOAD, type CatalogAgent } from "../../shared/catalog";
import { CANCELLING, type HostRecord } from "../../shared/hosts";
import { agentStates, approvalsOf, checkSecrets, credentialModes, credentialsOf, guestProviders, mixOf } from "./agents";
import { approveApiKeys } from "./bindings";
import { GUEST_PORT, prepareGuest, readGuestPassword, type HostDaemons } from "./daemon";
import { installGateway, type Gateway } from "./gateway";
import { ensureInstance, instanceReady } from "./instance";
import { applyHostMcp, registeredHostMcp, staticMcp } from "./mcp";
import { applyRepositoryRules } from "./network";
import { publishedPorts, reservedPorts, restorePorts, withPort } from "./dashboard";
import { inspectedMounts, mountProblems } from "./mounts";
import { syncPaseoRuntime } from "./paseo-install";
import type { HostPaths } from "./paths";
import { hostName, listRecords, readRecord, removeRecord, updateRecord, writeRecord } from "./records";
import { repositoryKey } from "./repository";
import { HostSbxError, sbxOk, type SbxRunner } from "./sbx";
import { removeHostSecret, setHostSecret } from "./secrets";
import { checkBranchName, cloneStaging, inspectSource, startBranch, type SourceInfo } from "./staging";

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
  /** A repository's network rules (plugin settings), by repository key (`repositoryKey`). */
  networkRules: (repository: string) => Promise<string[]>;
  /** A repository's MCP servers (plugin settings), by repository key. */
  mcpServers: (repository: string) => Promise<string[]>;
  now?: () => number;
  /** How long a new registration may take to come online. */
  onlineTimeoutMs?: number;
}

export interface CreateHostInput {
  source: string;
  branch?: string;
  newBranch?: string;
  memoryMiB?: number;
  cpus?: number;
  /** Catalog ids of its agents; Claude when omitted. */
  agents?: string[];
  /** Secrets for this sandbox only, stored before its VM is created. */
  secrets?: { service: string; value: string }[];
}

/** Creations running in this process, by sandbox name; Cancel aborts one. */
const creating = new Map<string, AbortController>();

export function isCreating(name: string): boolean {
  return creating.has(name);
}

/** Aborts a running creation; false when none runs under that name. */
export function cancelCreation(name: string): boolean {
  const controller = creating.get(name);
  if (!controller) return false;
  controller.abort();
  return true;
}

class Cancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "Cancelled";
  }
}

/** Rejects as soon as `signal` aborts, whatever `work` is still doing. */
function abortable<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new Cancelled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export interface CreatedHost {
  record: HostRecord;
  /** Tracked files with uncommitted changes in the source, left out of the sandbox. */
  uncommitted: number;
}

/** What a creation needs to know before it starts: the source, its repository and the sandbox's name. */
export interface PreparedHost {
  source: SourceInfo;
  /** The settings key of the source's repository, shared by all its worktrees. */
  repository: string;
  name: string;
  /** Its agents, from the catalog. */
  mix: CatalogAgent[];
  /** The Claude gateway it gets: only with Claude, read once. */
  gateway: Gateway | null;
}

/**
 * Reads the source, checks the agents and secrets asked for, reads the Claude gateway for a host
 * with Claude (its credential then; settings it cannot read stop only a host with Claude) and names
 * the sandbox, so the caller knows the name before creation starts.
 */
export async function prepareHost(input: CreateHostInput, readGateway: () => Gateway | null): Promise<PreparedHost> {
  const mix = mixOf(input.agents);
  const gateway = mix.some((agent) => agent.provider === "claude") ? readGateway() : null;
  checkSecrets(mix, gateway !== null, input.secrets ?? []);
  const source = await inspectSource(input.source);
  if (input.newBranch) {
    await checkBranchName(input.newBranch);
    // The clone has the base as its only local branch: a new branch of the same name cannot be cut.
    if (input.newBranch === (input.branch ?? source.branch)) {
      throw new Error(`${input.newBranch} is the base branch: give the new branch another name`);
    }
  }
  return { source, repository: await repositoryKey(source.root), name: hostName(source.root), mix, gateway };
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

/**
 * A free loopback port for a new host's B that no other sandbox host holds (`reservedPorts`): a
 * stopped host's ports are free on the system, but its Start needs them back.
 */
async function unreservedPort(deps: Pick<HostDeps, "paths" | "freePort">): Promise<number> {
  const reserved = reservedPorts(listRecords(deps.paths));
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await deps.freePort();
    if (!reserved.has(port)) return port;
  }
  throw new Error("no free port that no sandbox host holds: try again");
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

/**
 * Removes a sandbox's own secrets of these services; each is tried, and the ones that failed are
 * reported together. `sbx rm` removes them with the VM, but not those of a VM that never existed.
 */
async function removeSandboxSecrets(run: SbxRunner, name: string, services: readonly string[]): Promise<void> {
  const failed: string[] = [];
  for (const service of new Set(services)) {
    await removeHostSecret(run, name, service).catch((error: unknown) => failed.push(message(error)));
  }
  if (failed.length > 0) throw new Error(`removing its secrets: ${failed.join("; ")}`);
}

/** Removes A's registration of a sandbox host if it is still there (the user may have removed it). */
async function removeRegistration(hosts: HostsApi, registrationId: string): Promise<void> {
  const directory = await hosts.list();
  if (directory.hosts.some((host) => host.registrationId === registrationId)) await hosts.remove(registrationId);
}

/**
 * Creates a sandbox host for a repository: staging clone (tracked files and history) on the base
 * branch or a new branch cut from it, a clone-mode VM in the deny-by-default instance with a copy
 * of this daemon's Paseo install (`syncPaseoRuntime`) mounted read-only and its repository's MCP servers as
 * its fixed set, the gateway secret, B started with a fresh home and
 * password, B registered here, and a workspace opened on B for the clone. The record shows the
 * current step. A failed or cancelled step undoes the earlier ones and drops the record; if part
 * of the undo fails, the record stays as failed so Remove can finish it.
 */
export async function createHost(
  deps: HostDeps,
  hosts: HostsApi,
  input: CreateHostInput,
  prepared?: PreparedHost,
): Promise<CreatedHost> {
  const now = deps.now ?? Date.now;
  const { source, repository, name, mix, gateway } = prepared ?? (await prepareHost(input, deps.readGateway));
  const base = input.branch ?? source.branch;
  if (!base) throw new Error(`${source.root} is on a detached HEAD: choose a branch`);
  const branch = input.newBranch ?? base;
  // Each creation gets a new name (random suffix): two of the same repository, on the same branch
  // or not, are two sandboxes, by design.
  const controller = new AbortController();
  const signal = controller.signal;
  creating.set(name, controller);
  try {
    // Plugin start may still be securing the instance (`applyInstanceSettings`); Cancel ends the wait.
    await abortable(signal, instanceReady()).catch((error: unknown) => {
      throw error instanceof Cancelled ? new Error("Cancelled: nothing was created yet") : error;
    });
    await ensureInstance(deps.run);
    const paseoRuntime = (await syncPaseoRuntime(deps.paths, deps.paseoInstall())).dir;
    // The clone keeps the repository's name, which B shows as the project's.
    const hostDir = join(deps.paths.stagingDir, name);
    const staging = join(hostDir, basename(source.root));
    const port = await unreservedPort(deps);
    // The sandbox's fixed MCP set: its repository's servers as they are now, those sbx knows (`sbx
    // create` refuses an unknown name); one it does not is tried after creation, which shows why.
    const wantedServers = await deps.mcpServers(repository);
    // A registry sbx cannot list does not cost the creation either: the catch-up tries them all.
    const known = new Set(
      wantedServers.length > 0
        ? await registeredHostMcp(deps.run).catch((error: unknown) => {
            console.warn(`[paseo-sbx] ${name}: listing the sandbox hosts' MCP servers: ${message(error)}`);
            return [] as string[];
          })
        : [],
    );
    const servers = [...new Set(wantedServers)].filter((server) => known.has(server));
    let record = writeRecord(deps.paths, {
      name,
      source: source.root,
      repository,
      branch,
      staging,
      port,
      workload: WORKLOAD.ref,
      mix: mix.map((agent) => ({ id: agent.id, ref: agent.ref, version: agent.version })),
      agents: [],
      registrationId: null,
      serverId: null,
      gatewayPlaceholder: null,
      gatewayBaseUrl: null,
      gatewayRule: null,
      mcp: servers,
      ports: [],
      state: "provisioning",
      step: "Cloning the repository",
      workspaceId: null,
      error: null,
      createdAt: now(),
    });
    const step = (label: string) => {
      if (signal.aborted) throw new Cancelled();
      record = updateRecord(deps.paths, name, { step: label });
    };
    const undo: Array<() => Promise<void>> = [];
    try {
      // Cancel kills git; the folder is removed only once git has let go of it.
      const clone = cloneStaging(source, base, staging, signal);
      undo.push(async () => {
        await clone.catch(() => undefined);
        rmSync(hostDir, { recursive: true, force: true });
      });
      await abortable(signal, clone);
      if (input.newBranch) await startBranch(staging, input.newBranch);

      // Before the VM: the mixins' install hooks read how each credential is given once, at create.
      const secrets = input.secrets ?? [];
      if (secrets.length > 0) {
        step("Storing the sandbox's secrets");
        // sbx keeps a secret for a sandbox that does not exist yet; `sbx rm` drops it with the VM.
        undo.push(() => removeSandboxSecrets(deps.run, name, secrets.map((secret) => secret.service)));
        for (const { service, value } of secrets) await setHostSecret(deps.run, name, service, value);
      }

      step("Creating the VM");
      // PROVISIONAL: choosing an agent approves its credential's domains (`bindings.ts`).
      approveApiKeys(deps.paths, approvalsOf(mix, gateway !== null));
      undo.push(() => removeSandbox(deps.run, name));
      const create = ["create", "--clone", "--name", name, "--static-mcp", staticMcp(servers), "--no-progress"];
      if (input.memoryMiB) create.push("--memory", `${input.memoryMiB}m`);
      if (input.cpus) create.push("--cpus", String(input.cpus));
      for (const agent of mix) create.push("--kit", agent.ref);
      create.push("-p", `127.0.0.1:${port}:${GUEST_PORT}`, WORKLOAD.ref, staging, `${paseoRuntime}:ro`);
      await sbxOk(deps.run, create, "sbx create", { timeoutMs: 1_200_000, signal });

      step("Checking the VM's mounts");
      const problems = mountProblems(
        inspectedMounts(await sbxOk(deps.run, ["inspect", name, "--json"], "sbx inspect")),
        [{ path: paseoRuntime, readOnly: true }],
      );
      if (problems.length > 0) throw new Error(`sbx mounted the sandbox differently than asked: ${problems.join("; ")}`);

      if (gateway) {
        step("Letting the VM reach the Claude gateway");
        const placeholder = await installGateway(deps.run, name, gateway);
        record = updateRecord(deps.paths, name, { gatewayBaseUrl: gateway.baseUrl, gatewayRule: gateway.rule, gatewayPlaceholder: placeholder });
      }
      // A rule sbx refuses does not cost the creation: it stays with the host's network screen and
      // is tried again with the next change, as on any host.
      const rules = await deps.networkRules(repository);
      if (rules.length > 0) {
        step("Opening the repository's network rules");
        await applyRepositoryRules(deps.run, name, rules, gateway?.rule ?? null).catch((error: unknown) => {
          console.warn(`[paseo-sbx] ${name}: applying its repository's network rules: ${message(error)}`);
        });
      }

      step("Starting Paseo in the VM");
      // An agent whose credential sbx did not give at create stays off: it would offer a sign-in in the VM.
      const services = credentialsOf(mix, gateway !== null).map((credential) => credential.service);
      const agents = agentStates(mix, await credentialModes(deps.run, name, services), gateway !== null);
      record = updateRecord(deps.paths, name, { agents });
      await prepareGuest(deps.run, name, guestProviders(mix, agents));
      undo.push(async () => deps.daemons.stop(name));
      deps.daemons.start(record);
      await abortable(signal, deps.waitHealthy(port));

      step("Connecting it to this Paseo");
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
      const serverId = await abortable(signal, waitOnline(hosts, registration.registrationId, deps.onlineTimeoutMs ?? 60_000));
      record = updateRecord(deps.paths, name, { serverId });

      step("Opening the workspace");
      const b = await hosts.client(serverId);
      let workspaceId: string;
      try {
        const workspace = await abortable(
          signal,
          b.workspaces.create({ source: { kind: "directory", path: staging }, title: `${basename(source.root)}/${branch}` }),
        );
        workspaceId = workspace.id;
      } finally {
        await b.dispose().catch(() => undefined);
      }
      if (signal.aborted) throw new Cancelled();
      record = updateRecord(deps.paths, name, { workspaceId, state: "active", step: null });
      // Rules changed while it was being created: from the active record on, a change reaches it
      // like any host (`reconcileNetwork`); one made before is caught up here. A failure stays with
      // the host's network screen and is retried with the next change, the creation is done.
      try {
        const latest = await deps.networkRules(repository);
        if (latest.join("\n") !== rules.join("\n")) await applyRepositoryRules(deps.run, name, latest, gateway?.rule ?? null);
      } catch (error) {
        console.warn(`[paseo-sbx] ${name}: applying its repository's network rules: ${message(error)}`);
      }
      // The same for its MCP servers.
      try {
        const latest = await deps.mcpServers(repository);
        if (latest.join("\n") !== servers.join("\n")) await applyHostMcp(deps.run, deps.paths, name, latest);
      } catch (error) {
        console.warn(`[paseo-sbx] ${name}: applying its repository's MCP servers: ${message(error)}`);
      }
      return { record: readRecord(deps.paths, name) ?? record, uncommitted: source.uncommitted };
    } catch (caught) {
      if (signal.aborted) {
        // The screen shows this while the undo runs (removing the VM can take a while).
        try {
          updateRecord(deps.paths, name, { step: CANCELLING });
        } catch {
          // the undo below reports what it cannot do
        }
      }
      if (signal.aborted && !(caught instanceof Cancelled)) {
        // A step that cannot be interrupted may have failed on its own: keep its cause in the log.
        console.warn(`[paseo-sbx] ${name}: failed while being cancelled: ${message(caught)}`);
      }
      const left: string[] = [];
      for (const undoStep of undo.reverse()) {
        await undoStep().catch((cleanup: unknown) => {
          left.push(message(cleanup));
          console.warn(`[paseo-sbx] ${name}: undoing a failed creation: ${message(cleanup)}`);
        });
      }
      const notUndone = left.length > 0 ? `not undone: ${left.join("; ")}` : null;
      const error = signal.aborted
        ? new Error(notUndone ? `Cancelled; ${notUndone}` : "Cancelled: everything created for it was removed")
        : caught;
      try {
        if (!notUndone) removeRecord(deps.paths, name);
        else if (signal.aborted) updateRecord(deps.paths, name, { state: "failed", step: null, error: message(error) });
        else updateRecord(deps.paths, name, { state: "failed", step: null, error: `${message(error)}; ${notUndone}` });
      } catch (recording) {
        // The creation's own error is what the user needs; this one only goes to the log.
        console.warn(`[paseo-sbx] ${name}: recording a failed creation: ${message(recording)}`);
      }
      throw error;
    }
  } finally {
    creating.delete(name);
  }
}

/**
 * Removes a sandbox host: B, its registration, the VM (with its network rule and gateway secret),
 * the staging clone. If the VM cannot be removed, the record stays as failed and Remove can run again.
 */
export async function removeHost(deps: HostDeps, hosts: HostsApi, name: string): Promise<void> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  // A creation still running owns its pieces and undoes them itself if it fails or is cancelled.
  // A provisioning record no creation owns (one whose failure could not be recorded, or left by
  // the plugin's previous process) is removed like a failed one.
  if (isCreating(name)) throw new Error(`sandbox host ${name} is still being created: cancel it first`);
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
    // Keys typed for it on New sandbox workspace, if its VM never came to exist.
    const services = record.mix.flatMap((entry) => catalogAgent(entry.id)?.credential?.service ?? []);
    if (!record.serverId) await removeSandboxSecrets(deps.run, name, services);
    // The host's own folder under staging: it holds the clone (or is the clone, for hosts created
    // before the clone kept the repository's name).
    rmSync(join(deps.paths.stagingDir, name), { recursive: true, force: true });
  } catch (error) {
    updateRecord(deps.paths, name, { state: "failed", error: `removing it: ${message(error)}` });
    throw error;
  }
  removeRecord(deps.paths, name);
}

/**
 * Starts a sandbox host's B (and its VM, which `sbx exec` starts) and re-enables its registration.
 * An archived host also has its clone's workspace opened again (B brings back the archived one, with
 * its agents' history; seen with Paseo 0.18.2), since none is left open. Only a complete
 * host starts: one whose creation or removal failed is removed and created again. If this Start
 * brought the host up and a step fails, it is taken down again (B, the VM, the registration) and
 * keeps its stopped or archived state (an active one becomes stopped), with the error; a B that was
 * already running is left as it was.
 */
export async function startHost(deps: HostDeps, hosts: HostsApi, name: string): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  const startable = record.state === "active" || record.state === "stopped" || record.state === "archived";
  if (!startable || !record.registrationId || !record.serverId) {
    throw new Error(`sandbox host ${name} is ${record.state}${record.registrationId ? "" : " and not registered"}: remove it and create it again`);
  }
  // No VM starts before plugin start has secured the instance (`applyInstanceSettings`).
  await instanceReady();
  const wasRunning = deps.daemons.isRunning(name);
  const registrationId = record.registrationId;
  let workspaceId = record.workspaceId;
  try {
    deps.daemons.start(record);
    await deps.waitHealthy(record.port);
    await hosts.update(registrationId, { enabled: true });
    if (record.state === "archived") {
      await waitOnline(hosts, record.registrationId, deps.onlineTimeoutMs ?? 60_000);
      const b = await hosts.client(record.serverId);
      try {
        workspaceId = (await b.workspaces.open({ cwd: record.staging })).id;
      } finally {
        await b.dispose().catch(() => undefined);
      }
    }
  } catch (error) {
    if (!wasRunning) {
      // `sbx exec` started the VM and B in it: the host goes back down, and an active one whose B
      // was not running is stopped now (Start is offered for it).
      const down = await takeDown(deps, hosts, name, registrationId);
      if (!down.vmStopped) deps.daemons.start(record);
      updateRecord(deps.paths, name, {
        // A VM that would not stop is still running: it stays active, B supervised, so Stop and
        // the observer can try again.
        state: !down.vmStopped ? "active" : record.state === "active" ? "stopped" : record.state,
        error: [`starting it: ${message(error)}`, ...down.left].join("; "),
      });
    }
    throw error;
  }
  // sbx publishes a stopped VM's ports again when it starts; one it did not (something else took the
  // port meanwhile) is published here, and one that cannot be is dropped, with why. The host is up.
  let error: string | null = null;
  try {
    const restored = await restorePorts(deps.run, readRecord(deps.paths, name) ?? record);
    if (restored.lost.length > 0) {
      let ports = (readRecord(deps.paths, name) ?? record).ports;
      for (const lost of restored.lost) ports = withPort(ports, lost, false);
      updateRecord(deps.paths, name, { ports });
      error = `ports not published again: ${restored.problems.join("; ")}`;
    }
  } catch (caught) {
    console.warn(`[paseo-sbx] ${name}: publishing its ports again: ${message(caught)}`);
    error = `ports not checked after Start: ${message(caught)}`;
  }
  return updateRecord(deps.paths, name, { state: "active", workspaceId, error });
}

/**
 * Stops B and the VM and, once the VM is down, disables the registration; returns what it could not
 * do and whether the VM stopped.
 */
async function takeDown(
  deps: HostDeps,
  hosts: HostsApi,
  name: string,
  registrationId: string | null,
): Promise<{ left: string[]; vmStopped: boolean }> {
  const left: string[] = [];
  deps.daemons.stop(name);
  try {
    await sbxOk(deps.run, ["stop", name], "sbx stop", { timeoutMs: 120_000 });
  } catch (error) {
    left.push(`stopping the VM: ${message(error)}`);
    return { left, vmStopped: false };
  }
  if (registrationId) {
    try {
      await hosts.update(registrationId, { enabled: false });
    } catch (error) {
      left.push(`disabling its registration: ${message(error)}`);
    }
  }
  return { left, vmStopped: true };
}

/**
 * Stops a sandbox host: B, the VM (`sbx stop`; disks, clone and B's history stay) and its
 * registration, disabled so the app does not keep trying it. `archived` marks one whose workspaces
 * were all archived, which Start opens again.
 */
export async function stopHost(deps: HostDeps, hosts: HostsApi, name: string, to: "stopped" | "archived" = "stopped"): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if (record.state !== "active" && !(record.state === "stopped" && to === "archived")) {
    throw new Error(`sandbox host ${name} is ${record.state}: only a running one stops`);
  }
  // What is published now (here, or with sbx by hand) is kept for it while stopped. A list sbx
  // cannot give (or a VM already down, which lists none) leaves the record's as it was.
  if (record.state === "active") {
    try {
      const ports = await publishedPorts(deps.run, record);
      if (ports) updateRecord(deps.paths, name, { ports });
    } catch (error) {
      console.warn(`[paseo-sbx] ${name}: listing its published ports: ${message(error)}`);
    }
  }
  // B first: its supervisor would start the VM again once `sbx stop` ended its session.
  deps.daemons.stop(name);
  try {
    await sbxOk(deps.run, ["stop", name], "sbx stop", { timeoutMs: 120_000 });
  } catch (error) {
    // Still running: B is supervised again and the record says why it did not stop.
    if (record.state === "active") deps.daemons.start(record);
    updateRecord(deps.paths, name, { error: `stopping the VM: ${message(error)}` });
    throw error;
  }
  let stopped = updateRecord(deps.paths, name, { state: to, workspaceId: to === "archived" ? null : record.workspaceId, error: null });
  if (record.registrationId) {
    try {
      await hosts.update(record.registrationId, { enabled: false });
    } catch (error) {
      stopped = updateRecord(deps.paths, name, { error: `disabling its registration: ${message(error)}` });
    }
  }
  return stopped;
}

/** At plugin start, without `paseo`: B daemons of active sandbox hosts run again. */
export function resumeHosts(deps: Pick<HostDeps, "daemons">, records: readonly HostRecord[]): void {
  for (const record of records) {
    if (record.state === "active") deps.daemons.start(record);
  }
}
