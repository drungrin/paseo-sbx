import type { HostDetails, HostPort } from "../../shared/hosts";
import type { HostRecord } from "../../shared/hosts";
import { GUEST_PORT } from "./daemon";
import { HostSbxError, sbxOk, type SbxRunner } from "./sbx";

/**
 * What the dashboard shows of a sandbox host beyond its record, as sbx 0.54 reports it: `sbx ls`
 * (status, resources, published ports: a stopped VM lists none), `sbx inspect` (image) and
 * `sbx df --verbose` (the VM's filesystem changes and its Docker volume, kept while stopped). None of
 * them starts a stopped VM. One that fails leaves its part empty and says why in `problems`; each
 * gives up before the daemon's 30 s limit on a plugin RPC, so a slow one never takes the others down.
 */

const DETAILS_TIMEOUT_MS = 20_000;

interface ListedSandbox {
  name?: unknown;
  status?: unknown;
  cpus?: unknown;
  memory_mib?: unknown;
  ports?: unknown;
}

interface ListedPort {
  host_ip?: unknown;
  host_port?: unknown;
  sandbox_port?: unknown;
  protocol?: unknown;
}

const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const string = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function parse(stdout: string, what: string): unknown {
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    throw new Error(`${what} did not print JSON`);
  }
}

function portsOf(entry: ListedSandbox, record: HostRecord): HostPort[] {
  if (!Array.isArray(entry.ports)) return [];
  const ports: HostPort[] = [];
  for (const port of entry.ports as ListedPort[]) {
    const hostPort = number(port.host_port);
    const sandboxPort = number(port.sandbox_port);
    if (hostPort === null || sandboxPort === null) continue;
    ports.push({
      hostIp: string(port.host_ip) ?? "",
      hostPort,
      sandboxPort,
      protocol: string(port.protocol) ?? "tcp",
      paseo: isPaseoPort(record, hostPort, sandboxPort),
    });
  }
  return ports.sort((a, b) => Number(b.paseo) - Number(a.paseo) || a.sandboxPort - b.sandboxPort || a.hostPort - b.hostPort);
}

/** B's own publication: this daemon reaches the host through it, so the dashboard never removes it. */
export function isPaseoPort(record: HostRecord, hostPort: number, sandboxPort: number): boolean {
  return sandboxPort === GUEST_PORT || hostPort === record.port;
}

export async function hostDetails(run: SbxRunner, record: HostRecord): Promise<HostDetails> {
  const problems: string[] = [];
  const failed = (error: unknown) => {
    problems.push(error instanceof Error ? error.message : String(error));
    return null;
  };
  const [listed, inspected, disk] = await Promise.all([
    sbxOk(run, ["ls", "--json"], "sbx ls", { timeoutMs: DETAILS_TIMEOUT_MS }).then((stdout) => {
      const entries = parse(stdout, "sbx ls --json");
      if (!Array.isArray(entries)) throw new Error("sbx ls --json did not print a list");
      return { entry: (entries as ListedSandbox[]).find((entry) => entry?.name === record.name) ?? null };
    }).catch(failed),
    sbxOk(run, ["inspect", record.name, "--json"], "sbx inspect", { timeoutMs: DETAILS_TIMEOUT_MS }).then((stdout) => {
      const parsed = parse(stdout, "sbx inspect --json") as { image?: unknown } | null;
      return { image: string(parsed?.image) };
    }).catch(failed),
    sbxOk(run, ["df", "--verbose", "--json"], "sbx df", { timeoutMs: DETAILS_TIMEOUT_MS }).then((stdout) => {
      const parsed = parse(stdout, "sbx df --json") as { containers?: unknown; volumes?: unknown } | null;
      const find = (list: unknown, name: string) =>
        Array.isArray(list) ? ((list as Array<{ name?: unknown; size?: unknown }>).find((item) => item?.name === name) ?? null) : null;
      const container = find(parsed?.containers, record.name);
      const volume = find(parsed?.volumes, `${record.name}-docker`);
      return { filesystemBytes: number(container?.size), dockerBytes: number(volume?.size) };
    }).catch(failed),
  ]);
  const entry = listed?.entry ?? null;
  return {
    // A sandbox sbx does not list (removed by hand, or not created yet) shows as such.
    exists: listed === null ? null : entry !== null,
    status: string(entry?.status),
    cpus: number(entry?.cpus),
    memoryMiB: number(entry?.memory_mib),
    image: inspected?.image ?? null,
    disk: disk && (disk.filesystemBytes !== null || disk.dockerBytes !== null) ? disk : null,
    ports: entry ? portsOf(entry, record) : [],
    problems,
    launchNotices: [],
    kubernetes: null,
  };
}

function checkPort(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${what} must be a whole number from 1 to 65535`);
}

/** A publication of the VM's port on this host, as the record keeps it. */
export interface KeptPort {
  hostPort: number;
  sandboxPort: number;
}

/**
 * The host ports other sandbox hosts hold, whatever their state: B's own (`port`), the ones
 * published for them (`ports`) and their host front's (every host's, `except` included). Free while such a host is stopped, but taken by another one they
 * would keep it from coming back as it was on Start.
 */
export function reservedPorts(records: readonly HostRecord[], except?: string): Set<number> {
  const reserved = new Set<number>();
  for (const record of records) {
    // Its host front's port, its own host's included: no VM port is published on it.
    if (record.front) reserved.add(record.front.port);
    if (record.name === except) continue;
    reserved.add(record.port);
    for (const kept of record.ports) reserved.add(kept.hostPort);
  }
  return reserved;
}

/** The sandbox as `sbx ls` lists it: its status and resources; null when sbx has no such sandbox. */
export async function listedSandbox(run: SbxRunner, name: string): Promise<{ status: string | null; memoryMiB: number | null; cpus: number | null } | null> {
  const entries = parse(await sbxOk(run, ["ls", "--json"], "sbx ls", { timeoutMs: DETAILS_TIMEOUT_MS }), "sbx ls --json");
  if (!Array.isArray(entries)) throw new Error("sbx ls --json did not print a list");
  const entry = (entries as ListedSandbox[]).find((item) => item?.name === name);
  // Only whole numbers, as the record keeps them: anything else reads as sbx's default.
  const whole = (value: unknown): number | null => (Number.isInteger(value) && (value as number) > 0 ? (value as number) : null);
  return entry ? { status: string(entry.status), memoryMiB: whole(entry.memory_mib), cpus: whole(entry.cpus) } : null;
}

/**
 * The VM's ports published now, B's own left out (`sbx ls`); null when the VM is not running or
 * sbx does not list it, since a stopped VM lists none even though sbx keeps them.
 */
export async function publishedPorts(run: SbxRunner, record: HostRecord): Promise<KeptPort[] | null> {
  const entries = parse(await sbxOk(run, ["ls", "--json"], "sbx ls", { timeoutMs: DETAILS_TIMEOUT_MS }), "sbx ls --json");
  if (!Array.isArray(entries)) throw new Error("sbx ls --json did not print a list");
  const entry = (entries as ListedSandbox[]).find((item) => item?.name === record.name);
  if (!entry || entry.status !== "running") return null;
  return portsOf(entry, record)
    .filter((port) => !port.paseo)
    .map(({ hostPort, sandboxPort }) => ({ hostPort, sandboxPort }));
}

/** `ports` with `port` added (once) or removed. */
export function withPort(ports: readonly KeptPort[], port: KeptPort, keep: boolean): KeptPort[] {
  const others = ports.filter((kept) => kept.hostPort !== port.hostPort || kept.sandboxPort !== port.sandboxPort);
  return keep ? [...others, port] : others;
}

/**
 * Publishes again, on an active host's VM, the ports its record keeps that sbx did not bring back
 * when it started. Returns the ones it could not publish, with why; the caller drops them.
 */
export async function restorePorts(run: SbxRunner, record: HostRecord): Promise<{ lost: KeptPort[]; problems: string[] }> {
  if (record.ports.length === 0) return { lost: [], problems: [] };
  const listed = await publishedPorts(run, record);
  if (!listed) throw new Error("sbx does not list its VM as running");
  const lost: KeptPort[] = [];
  const problems: string[] = [];
  for (const kept of record.ports) {
    if (listed.some((port) => port.hostPort === kept.hostPort && port.sandboxPort === kept.sandboxPort)) continue;
    const result = await run(["port", "publish", record.name, `127.0.0.1:${kept.hostPort}:${kept.sandboxPort}`, "--json"]);
    if (result.code !== 0) {
      lost.push(kept);
      problems.push(`127.0.0.1:${kept.hostPort} → ${kept.sandboxPort}: ${new HostSbxError("sbx port publish", result).message}`);
    }
  }
  return { lost, problems };
}

/**
 * Publishes a port of the VM on this host's loopback (`127.0.0.1:hostPort`), for a web app running
 * in it. Only on an active host: sbx starts a stopped VM to publish, which would leave a VM running
 * behind a host the plugin counts as stopped. B's own port is not offered twice, and neither is one
 * another sandbox host holds (`reservedPorts`).
 */
export async function publishHostPort(
  run: SbxRunner,
  record: HostRecord,
  sandboxPort: number,
  hostPort: number,
  reserved: ReadonlySet<number> = new Set(),
): Promise<HostPort> {
  checkPort(sandboxPort, "The VM's port");
  checkPort(hostPort, "The host port");
  if (record.state !== "active") throw new Error("Start the sandbox host first: ports are published while its VM runs");
  if (isPaseoPort(record, hostPort, sandboxPort)) throw new Error(`Port ${sandboxPort === GUEST_PORT ? sandboxPort : hostPort} is Paseo's own connection to this host`);
  if (reserved.has(hostPort)) {
    throw new Error(`Port ${hostPort} is held by another sandbox host (its connection to Paseo, or a port published for it): pick another one`);
  }
  const stdout = await sbxOk(
    run,
    ["port", "publish", record.name, `127.0.0.1:${hostPort}:${sandboxPort}`, "--json"],
    `sbx port publish ${record.name}`,
  );
  const published = parse(stdout || "[]", "sbx port publish --json");
  const entry = Array.isArray(published) ? (published as ListedPort[]).find((item) => number(item?.sandbox_port) === sandboxPort) : undefined;
  return {
    hostIp: string(entry?.host_ip) ?? "127.0.0.1",
    hostPort: number(entry?.host_port) ?? hostPort,
    sandboxPort,
    protocol: string(entry?.protocol) ?? "tcp",
    paseo: false,
  };
}

/** Stops publishing one of the VM's ports on this host; never B's own. */
export async function unpublishHostPort(run: SbxRunner, record: HostRecord, sandboxPort: number, hostPort: number): Promise<void> {
  checkPort(sandboxPort, "The VM's port");
  checkPort(hostPort, "The host port");
  if (record.state !== "active") throw new Error("The sandbox host is not running: its VM publishes nothing now");
  if (isPaseoPort(record, hostPort, sandboxPort)) throw new Error("That is Paseo's own connection to this host: it stays");
  const result = await run(["port", "unpublish", record.name, `127.0.0.1:${hostPort}:${sandboxPort}`]);
  if (result.code !== 0) throw new HostSbxError(`sbx port unpublish ${record.name}`, result);
}
