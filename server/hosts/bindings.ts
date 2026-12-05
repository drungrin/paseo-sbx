import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostPaths } from "./paths";

/**
 * Credential bindings of the sandbox-host instance: sbx's `credentials.yaml` (under its config
 * folder), which says, per service, the domains its proxy may inject the stored secret into. sbx
 * injects nothing for a service without one, even for its own mixins, and a `--no-input` creation
 * never asks.
 *
 * PROVISIONAL: choosing an agent on New sandbox workspace is the approval of the domains the
 * catalog lists for its credential's service (those of every catalog agent of it). A later
 * change to how approvals are asked replaces this.
 */
export function bindingsFile(paths: Pick<HostPaths, "sbxConfig">): string {
  return join(paths.sbxConfig, "sbx", "credentials.yaml");
}

export interface CredentialApproval {
  service: string;
  /** The domains its API key may be injected into. */
  domains: readonly string[];
  /** The sign-in's domains, for a service whose sign-in the plugin offers; null for an API key only. */
  oauthDomains: readonly string[] | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Makes each service's binding exactly what the catalog approves: an API key on its domains, plus
 * the sign-in's domains for a service whose sign-in the plugin offers. Its block is replaced, never
 * merged, so a narrower catalog narrows it and an OAuth approval made elsewhere does not stay.
 * Other services and keys are left as they are. The file is written as JSON (YAML sbx reads) through
 * a temporary file and a rename, synchronously: two creations in this process cannot interleave.
 * A file that is not JSON was written outside the plugin: it is refused rather than overwritten.
 */
export function approveCredentials(paths: Pick<HostPaths, "sbxConfig">, approvals: readonly CredentialApproval[]): void {
  if (approvals.length === 0) return;
  const file = bindingsFile(paths);
  let text: string | null = null;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let current: Record<string, unknown> = {};
  if (text !== null && text.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(
        `${file} was changed outside the plugin and is not JSON, the only format the plugin reads: convert it to JSON keeping its content (it holds sbx's approvals; removing it drops them all), then create the sandbox again`,
      );
    }
    if (!isObject(parsed)) throw new Error(`${file} is not an object: fix or remove it, then create the sandbox again`);
    current = parsed;
  }
  if (current.bindings !== undefined && !isObject(current.bindings)) {
    throw new Error(`${file} has bindings that are not an object: fix or remove it, then create the sandbox again`);
  }
  const bindings = isObject(current.bindings) ? { ...current.bindings } : {};
  for (const { service, domains, oauthDomains } of approvals) {
    bindings[service] = { apiKey: { domains: [...domains] }, ...(oauthDomains ? { oauth: { domains: [...oauthDomains] } } : {}) };
  }
  const next = `${JSON.stringify({ ...current, bindings }, null, 2)}\n`;
  if (next === text) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, next, { mode: 0o600 });
  renameSync(tmp, file);
}
