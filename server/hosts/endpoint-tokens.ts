import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostPaths } from "./paths";

/**
 * The tokens of a host's endpoints reached through its front (plain HTTP, IP or loopback URLs, which
 * sbx no longer gives credentials to): kept by the plugin on this host, by agent, in a file only this
 * user reads, never in the record or the VM. Written and removed where the front key is: after the
 * VM is made (creation and Recreate), and by undo, Recreate's removal of the old VM, and Remove.
 */
function tokensFile(paths: HostPaths, name: string): string {
  return join(paths.root, "endpoints", `${name}.json`);
}

/** Replaces a host's stored tokens; none removes the file. */
export function writeEndpointTokens(paths: HostPaths, name: string, tokens: Readonly<Record<string, string>>): void {
  if (Object.keys(tokens).length === 0) return removeEndpointTokens(paths, name);
  const dir = join(paths.root, "endpoints");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = tokensFile(paths, name);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(tokens)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** An agent's stored token, or null when there is none (or the file cannot be read). */
export function readEndpointToken(paths: HostPaths, name: string, id: string): string | null {
  try {
    const tokens = JSON.parse(readFileSync(tokensFile(paths, name), "utf8")) as Record<string, unknown>;
    const token = tokens[id];
    return typeof token === "string" && token ? token : null;
  } catch {
    return null;
  }
}

export function removeEndpointTokens(paths: HostPaths, name: string): void {
  rmSync(tokensFile(paths, name), { force: true });
}
