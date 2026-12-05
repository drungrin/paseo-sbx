import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { HostPaths } from "./paths";

/**
 * The values of a sandbox host's own credentials, kept by the plugin on this host so that Recreate
 * does not ask for them again and a template made from the host inherits them: its sandbox-only
 * service secrets (sbx keeps them with the VM and never gives a value back) and every endpoint
 * token (HTTPS ones, which sbx keeps the same way, and the front's). One file per host, only this
 * user reads it (0600, in a 0700 folder); never in a record, the VM, an RPC's output or a log.
 * Templates keep theirs the same way, one file per template.
 *
 * A host's file is written when its VM is made (creation, Recreate) and by its Secrets tab; it is
 * removed by Remove and by the undo of a first creation (and when a write leaves it empty: nothing is
 * kept then), so a failed or cancelled Recreate keeps what Recreate again needs.
 */
const credentialsSchema = z.object({
  /** Service secrets by service (sbx's service names). */
  secrets: z.record(z.string(), z.string().min(1)).default({}),
  /**
   * Endpoint tokens by agent (catalog id), with the URL each was given for: a token is only used
   * for that URL. Null for a token kept before the URL was (the front's old file): it was given for
   * the URL the host's record has.
   */
  endpoints: z.record(z.string(), z.object({ url: z.string().nullable(), token: z.string().min(1) })).default({}),
});
export type Credentials = z.infer<typeof credentialsSchema>;

/** The file kept for a host, or a template's (`credentials/templates/<id>.json`). */
export function hostCredentialsFile(paths: HostPaths, name: string): string {
  return join(paths.root, "credentials", `${name}.json`);
}

export function templateCredentialsFile(paths: HostPaths, id: string): string {
  return join(paths.root, "credentials", "templates", `${id}.json`);
}

/** Where the front kept a host's endpoint tokens before this file: by agent, tokens only. */
function legacyTokensFile(paths: HostPaths, name: string): string {
  return join(paths.root, "endpoints", `${name}.json`);
}

/** A credentials file that is there but cannot be read: never taken as "none kept". */
export class CredentialsUnreadable extends Error {}

function readJson(file: string): unknown | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CredentialsUnreadable(`the credentials kept in ${file} cannot be read: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CredentialsUnreadable(`the credentials kept in ${file} are not valid JSON`);
  }
}

/** A credentials file's values; none when there is no file. Throws `CredentialsUnreadable` for one that cannot be read. */
export function readCredentials(file: string): Credentials {
  const raw = readJson(file);
  if (raw === undefined) return { secrets: {}, endpoints: {} };
  const parsed = credentialsSchema.safeParse(raw);
  if (!parsed.success) throw new CredentialsUnreadable(`the credentials kept in ${file} have an unexpected shape`);
  return parsed.data;
}

/** Replaces a credentials file; none at all removes it. Written to a temporary file, then renamed. */
export function writeCredentials(file: string, credentials: Credentials): void {
  if (Object.keys(credentials.secrets).length === 0 && Object.keys(credentials.endpoints).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(credentialsSchema.parse(credentials))}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** A host's kept credentials; the front's old token file stands in for a host kept before this one. */
export function readHostCredentials(paths: HostPaths, name: string): Credentials {
  const file = hostCredentialsFile(paths, name);
  const current = readJson(file);
  if (current !== undefined) return readCredentials(file);
  const legacy = readJson(legacyTokensFile(paths, name));
  if (legacy === undefined) return { secrets: {}, endpoints: {} };
  const tokens = z.record(z.string(), z.string()).safeParse(legacy);
  if (!tokens.success) throw new CredentialsUnreadable(`the endpoint tokens kept in ${legacyTokensFile(paths, name)} have an unexpected shape`);
  return {
    secrets: {},
    endpoints: Object.fromEntries(Object.entries(tokens.data).filter(([, token]) => token).map(([id, token]) => [id, { url: null, token }])),
  };
}

export function writeHostCredentials(paths: HostPaths, name: string, credentials: Credentials): void {
  writeCredentials(hostCredentialsFile(paths, name), credentials);
  rmSync(legacyTokensFile(paths, name), { force: true });
}

/** Remove, and the undo of a first creation: the host's file and the front's old one. */
export function removeHostCredentials(paths: HostPaths, name: string): void {
  rmSync(hostCredentialsFile(paths, name), { force: true });
  rmSync(legacyTokensFile(paths, name), { force: true });
}

/** Normalizes a URL as the record keeps it, so `https://e.example` and `https://e.example/` match. */
export function sameUrl(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a.trim()).toString() === new URL(b.trim()).toString();
  } catch {
    return false;
  }
}

/** An agent's kept token for `url`; null when none was kept for that URL. A token kept without its URL counts for `recordedUrl`. */
export function keptToken(credentials: Credentials, id: string, url: string, recordedUrl: string | null = null): string | null {
  const entry = credentials.endpoints[id];
  if (!entry) return null;
  return sameUrl(entry.url ?? recordedUrl, url) ? entry.token : null;
}

/** A host's kept token for the endpoint its record has for that agent: what the front adds. */
export function frontToken(paths: HostPaths, name: string, id: string, recordedUrl: string | null): string | null {
  if (!recordedUrl) return null;
  try {
    return keptToken(readHostCredentials(paths, name), id, recordedUrl, recordedUrl);
  } catch (error) {
    if (!(error instanceof CredentialsUnreadable)) throw error;
    console.warn(`[paseo-sbx] ${name}: ${error.message}: fix or remove it, then Recreate the host with its tokens`);
    return null;
  }
}

/** Sets or removes one kept service secret of a host (its Secrets tab), keeping the rest. */
export function keepHostSecret(paths: HostPaths, name: string, service: string, value: string | null): void {
  const current = readHostCredentials(paths, name);
  const secrets = { ...current.secrets };
  if (value === null) delete secrets[service];
  else secrets[service] = value;
  writeHostCredentials(paths, name, { ...current, secrets });
}

/** Replaces `value`, wherever it shows, in text that may reach a record, an RPC or a log. */
export function redact(text: string, values: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const value of values) {
    if (value && value.length >= 4) out = out.split(value).join("***");
  }
  return out;
}
