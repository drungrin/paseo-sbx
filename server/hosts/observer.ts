import { runOperation } from "../operations";
import { isCreating, stopHost, type HostDeps, type HostsApi } from "./provision";
import { listRecords } from "./records";

/** What a sandbox host's B holds now: workspaces and agents that are not archived. */
export interface HostActivity {
  workspaces: number;
  agents: number;
}

export type ActivityProbe = (hosts: HostsApi, serverId: string) => Promise<HostActivity>;

export const probeActivity: ActivityProbe = async (hosts, serverId) => {
  const b = await hosts.client(serverId);
  try {
    const workspaces = await b.workspaces.list({ includeBackground: true });
    const agents = await b.agents.list({ scope: "active", includeBackground: true });
    return { workspaces: workspaces.entries.length, agents: agents.entries.length };
  } finally {
    await b.dispose().catch(() => undefined);
  }
};

/** A host whose B does not answer within this is treated as unreachable for the round. */
export const PROBE_TIMEOUT_MS = 15_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Archiving a workspace offers Undo for a moment: an emptied host waits this long first. */
export const ARCHIVE_GRACE_MS = 2 * 60_000;

/**
 * Watches the active sandbox hosts through this daemon's API (`attach`, from any RPC: the plugin
 * has no API of its own before one): a host whose B has no workspace left for `ARCHIVE_GRACE_MS`
 * is archived, and one with no agent left for the keep-alive is stopped. A host that cannot be
 * reached is left alone.
 */
export class HostObserver {
  private hosts: HostsApi | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly emptySince = new Map<string, number>();
  private readonly idleSince = new Map<string, number>();
  /** Probes still waiting for their B: no second client is opened to a B that has not answered. */
  private readonly probing = new Map<string, Promise<HostActivity>>();
  /** Hosts whose last probe failed, so a failure is logged once, not every minute. */
  private readonly failing = new Set<string>();

  constructor(
    private readonly deps: HostDeps,
    private readonly keepAliveMinutes: () => Promise<number>,
    private readonly probe: ActivityProbe = probeActivity,
    private readonly intervalMs = 60_000,
    private readonly log: (message: string) => void = (message) => console.warn(`[paseo-sbx] ${message}`),
  ) {}

  /** Gives the observer this daemon's API; the first call starts it. */
  attach(hosts: HostsApi): void {
    this.hosts = hosts;
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.tick().catch((error) => this.log(`watching the sandbox hosts: ${error instanceof Error ? error.message : error}`));
      }, this.intervalMs);
    }
  }

  get watching(): boolean {
    return this.timer !== null;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now: number = Date.now()): Promise<void> {
    const hosts = this.hosts;
    if (!hosts || this.running) return;
    this.running = true;
    try {
      const active = listRecords(this.deps.paths).filter((record) => record.state === "active" && record.serverId && !isCreating(record.name));
      for (const name of [...this.emptySince.keys(), ...this.idleSince.keys()]) {
        if (!active.some((record) => record.name === name)) {
          this.emptySince.delete(name);
          this.idleSince.delete(name);
        }
      }
      for (const record of active) {
        let activity: HostActivity;
        try {
          let probe = this.probing.get(record.name);
          if (!probe) {
            probe = this.probe(hosts, record.serverId!);
            this.probing.set(record.name, probe);
            const settled = () => this.probing.delete(record.name);
            probe.then(settled, settled);
          }
          activity = await withTimeout(probe, PROBE_TIMEOUT_MS);
          if (this.failing.delete(record.name)) this.log(`${record.name}: answering again`);
        } catch (error) {
          if (!this.failing.has(record.name)) {
            this.failing.add(record.name);
            this.log(`${record.name}: cannot tell what runs on it, left alone: ${error instanceof Error ? error.message : error}`);
          }
          continue;
        }
        if (activity.workspaces === 0) {
          const since = this.emptySince.get(record.name) ?? now;
          this.emptySince.set(record.name, since);
          if (now - since >= ARCHIVE_GRACE_MS) await this.stopIt(hosts, record.name, "archived");
          continue;
        }
        this.emptySince.delete(record.name);
        if (activity.agents > 0) {
          this.idleSince.delete(record.name);
          continue;
        }
        const keepAlive = await this.keepAliveMinutes();
        if (keepAlive <= 0) continue;
        const since = this.idleSince.get(record.name) ?? now;
        this.idleSince.set(record.name, since);
        if (now - since >= keepAlive * 60_000) await this.stopIt(hosts, record.name, "stopped");
      }
    } finally {
      this.running = false;
    }
  }

  private async stopIt(hosts: HostsApi, name: string, to: "stopped" | "archived"): Promise<void> {
    this.emptySince.delete(name);
    this.idleSince.delete(name);
    try {
      // An operation like the user's own Stop: while another one runs on this host it fails as
      // busy, and the wait starts over.
      const view = await runOperation("stop-host", name, () => stopHost(this.deps, hosts, name, to));
      const what = to === "archived" ? "archiving: no workspace left on it" : "stopping: no agent left on it";
      this.log(`${name}: ${what} (${view.status}${view.error ? `: ${view.error}` : ""})`);
    } catch (error) {
      this.log(`${name}: could not stop it: ${error instanceof Error ? error.message : error}`);
    }
  }
}
