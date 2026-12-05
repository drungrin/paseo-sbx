import { redact } from "./credentials";
import { HostSbxError, sbxOk, type SbxResult, type SbxRunner } from "./sbx";

/**
 * Service secrets of sandbox hosts (`sbx secret`): sbx's proxy adds them to the agents' requests to
 * the service's hosts, and the VM only sees a placeholder. A secret scoped to a sandbox goes with
 * it (`sbx rm`); a global one applies to every sandbox of the instance's store.
 */

interface ListedSecret {
  scope?: string;
  type?: string;
  name?: string;
  /** What sbx shows in place of the value: `(stored)`, or `(oauth configured)` for a sign-in. */
  secret?: string;
}

/** What `sbx secret ls` shows in place of a sign-in's tokens (sbx 0.55). */
const SIGN_IN_MARK = "(oauth configured)";

/**
 * The service secrets that apply to `sandbox`, by scope, and the global ones that are sign-ins
 * (sbx stores sign-ins only globally). MCP API keys (`mcp:…`) are not services.
 */
export async function listHostSecrets(run: SbxRunner, sandbox: string): Promise<{ sandbox: string[]; global: string[]; signIns: string[] }> {
  const stdout = await sbxOk(run, ["secret", "ls", "--json"], "sbx secret ls");
  let parsed: { secrets?: ListedSecret[] };
  try {
    parsed = JSON.parse(stdout || "{}") as typeof parsed;
  } catch {
    throw new Error("sbx secret ls did not print JSON");
  }
  if (!Array.isArray(parsed.secrets)) throw new Error("sbx secret ls printed no secrets list");
  const services = parsed.secrets.filter((secret) => secret.type === "service" && secret.name && !secret.name.includes(":"));
  const names = (scope: string) => [...new Set(services.filter((secret) => (secret.scope ?? "global") === scope).map((secret) => secret.name!))].sort();
  const signIns = services.filter((secret) => (secret.scope ?? "global") === "global" && secret.secret === SIGN_IN_MARK).map((secret) => secret.name!);
  return { sandbox: names(sandbox), global: names("global"), signIns: [...new Set(signIns)].sort() };
}

/** Stores (or replaces) a service secret for one sandbox; the value reaches sbx through stdin only. */
export async function setHostSecret(run: SbxRunner, sandbox: string, service: string, value: string): Promise<void> {
  const secret = value.trim();
  if (!secret || /[\r\n]/.test(secret)) throw new Error("The secret must be one line, not empty");
  const result = await run(["secret", "set", "--sandbox", sandbox, "-f", service], { input: secret, timeoutMs: 60_000 });
  if (result.code !== 0) throw new HostSbxError(`sbx secret set ${service} for ${sandbox}`, redactedResult(result, [secret]));
}

/** Removes a service secret scoped to one sandbox (sbx 0.54 also exits 0 when there is none). */
export async function removeHostSecret(run: SbxRunner, sandbox: string, service: string): Promise<void> {
  await sbxOk(run, ["secret", "rm", service, "--sandbox", sandbox, "-f"], `sbx secret rm ${service} for ${sandbox}`);
}

/**
 * Stores an endpoint's token for one sandbox as an sbx custom secret on the endpoint's host, with the
 * placeholder the plugin chose (what the VM is given): sbx's proxy swaps it for the token in the
 * default credential headers of HTTPS requests to that host. No `--env`: the kit's own variable
 * would win over it. The token reaches sbx through stdin only.
 */
export async function setCustomSecret(run: SbxRunner, sandbox: string, host: string, placeholder: string, token: string): Promise<void> {
  const result = await run(["secret", "set-custom", "--sandbox", sandbox, "--host", host, "--placeholder", placeholder, "--value-stdin"], {
    input: token,
    timeoutMs: 60_000,
  });
  if (result.code !== 0) throw new HostSbxError(`sbx secret set-custom for ${sandbox}'s endpoint ${host}`, redactedResult(result, [token, token.trim()]));
}

/** Removes a sandbox's custom secret by its placeholder (sbx 0.55 also exits 0 when there is none). */
export async function removeCustomSecret(run: SbxRunner, sandbox: string, placeholder: string): Promise<void> {
  await sbxOk(run, ["secret", "rm", "--placeholder", placeholder, "--sandbox", sandbox, "-f"], `sbx secret rm of ${sandbox}'s endpoint secret`);
}

/** sbx's output with the value it was given replaced: an echo of it must not reach a record, an RPC or the log. */
export function redactedResult(result: SbxResult, values: readonly string[]): SbxResult {
  return { ...result, stdout: redact(result.stdout, values), stderr: redact(result.stderr, values) };
}
