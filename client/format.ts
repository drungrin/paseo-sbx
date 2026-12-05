import { accessSummary } from "../shared/access";
import { catalogAgent, DEFAULT_MIX, knownMix, WORKLOAD } from "../shared/catalog";
import type { HostRecord } from "../shared/hosts";
import type { Tone } from "@drungrin/paseo-ui-kit";

/** The last segment of a path. */
export function baseName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

/** A sandbox's status as sbx reports it, in words and a tone. */
export function sandboxStatus(status: string | null): { label: string; tone: Tone; moving: boolean } {
  if (status === null) return { label: "Not created", tone: "neutral", moving: false };
  if (status === "running") return { label: "Running", tone: "success", moving: true };
  if (status === "stopped" || status === "exited") return { label: "Stopped", tone: "neutral", moving: false };
  return { label: status[0].toUpperCase() + status.slice(1), tone: "warning", moving: false };
}

export function formatMiB(mib: number): string {
  return mib >= 1024 ? `${(mib / 1024).toFixed(mib % 1024 === 0 ? 0 : 1)} GiB` : `${Math.round(mib)} MiB`;
}

/** A size on disk in binary units, the way `df -h` shows it. */
export function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(1)} TiB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // Paseo's client adds the request's type and code to a handler's message, and keeps the message
  // itself in `userMessage`, after "Request failed: ".
  const user = (error as Error & { userMessage?: unknown }).userMessage;
  const message = typeof user === "string" && user.trim() ? user : error.message;
  return message.replace(/^Request failed:\s*/, "");
}

/** Whether the catalog this release ships pins other versions than the host was made with. */
export function newerVersions(record: Pick<HostRecord, "workload" | "mix">): boolean {
  if (!record.workload) return false;
  return record.workload !== WORKLOAD.ref || record.mix.some((entry) => catalogAgent(entry.id)?.ref !== entry.ref);
}

/** The agents Recreate starts from: the host's own (Claude for an old-base host), those still offered. */
export function startingMix(record: Pick<HostRecord, "workload" | "mix">): string[] {
  const own = record.workload ? knownMix(record.mix.map((entry) => entry.id)) : ["claude"];
  return own.length > 0 ? own : [...DEFAULT_MIX];
}

/**
 * A host's agents: each with its version, on or off with why, and how it reaches its model (mode,
 * endpoint host and where the token lives); an old host's Claude workload.
 */
export function hostAgentsLine(record: Pick<HostRecord, "workload" | "mix" | "agents"> & { access?: HostRecord["access"] }): string {
  if (!record.workload) return "Claude (old base)";
  return record.mix
    .map((entry) => {
      const name = catalogAgent(entry.id)?.displayName ?? entry.id;
      const state = record.agents.find((agent) => agent.id === entry.id);
      const status = !state ? "" : state.enabled ? " · on" : ` · off: ${state.reason ?? "no credential"}`;
      const access = record.access?.find((item) => item.id === entry.id);
      // Records from before access was kept read as `key` even when sbx gave Codex the sign-in, and a
      // record does not tell them apart from a newer one: the note goes on every Codex `key`.
      const before = access?.id === "codex" && access.mode === "key" ? " (or the ChatGPT sign-in, if recorded before endpoints)" : "";
      return `${name} ${entry.version}${status}${access ? ` · ${accessSummary(access)}${before}` : ""}`;
    })
    .join("\n");
}

/** Recreate applies to a host that is not being created, and, failed, only to a failed Recreate. */
export function recreatable(record: Pick<HostRecord, "state" | "recreating">): boolean {
  return record.state !== "provisioning" && (record.state !== "failed" || record.recreating);
}

/** What a host's front serves to its agents, by name, for the front's alert ("Claude's gateway and Codex's endpoint"). */
export function frontRoutesLine(record: Pick<HostRecord, "routes">): string {
  const names = record.routes.map((route) =>
    route.kind === "claude-gateway" ? "Claude's gateway" : `${catalogAgent(route.name)?.displayName ?? route.name}'s endpoint`,
  );
  if (names.length === 0) return "The host front";
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
