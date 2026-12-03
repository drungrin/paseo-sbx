import type { Tone } from "./kit";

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

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
