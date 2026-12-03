import { z } from "zod";
import { repositoryRoot } from "../../shared/hosts";
import { repositoryOf } from "./repository";
import type { HostMcpServer, HostRecord } from "../../shared/hosts";
import { MCP_HEADER_PATTERN, MCP_NAME_PATTERN } from "../../shared/mcp";
import type { HostPaths } from "./paths";
import { listRecords, readRecord, updateRecord } from "./records";
import { HostSbxError, sbxOk, type SbxRunner } from "./sbx";

/**
 * MCP servers of sandbox hosts. They are registered in the sandbox-host instance (its own registry,
 * apart from your `sbx`), reached by the VM through sbx's MCP gateway (no network rule of the
 * sandbox's: checked with sbx 0.54), and each sandbox has a fixed set (`--static-mcp`), so its
 * agents cannot add servers: what the plugin loaded is all a sandbox has, and its record keeps it.
 * sbx 0.54 loads and unloads on a stopped sandbox too.
 */

/** sbx printed something the plugin cannot read: its output format changed. */
export class McpFormatError extends Error {}

function parseJson<T>(schema: z.ZodType<T>, stdout: string, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(stdout || "null");
  } catch {
    throw new McpFormatError(`${what} did not print JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new McpFormatError(`${what} printed an unexpected shape (${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")})`);
  }
  return parsed.data;
}

const listSchema = z.array(
  z.object({ name: z.string(), status: z.string(), detail: z.string().optional(), next_step: z.string().optional() }),
);

const inspectSchema = z.object({
  name: z.string(),
  url: z.string().optional(),
  requires_oauth: z.boolean().optional(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
});

const secretListSchema = z.object({ secrets: z.array(z.object({ scope: z.string().optional(), name: z.string() })) });

async function registered(run: SbxRunner): Promise<z.infer<typeof listSchema>> {
  return parseJson(listSchema, await sbxOk(run, ["mcp", "ls", "--json"], "sbx mcp ls"), "sbx mcp ls --json");
}

async function inspect(run: SbxRunner, name: string): Promise<z.infer<typeof inspectSchema>> {
  const stdout = await sbxOk(run, ["mcp", "inspect", name, "--json"], `sbx mcp inspect ${name}`);
  return parseJson(inspectSchema, stdout, `sbx mcp inspect ${name} --json`);
}

function view(entry: z.infer<typeof listSchema>[number], details: z.infer<typeof inspectSchema> | null): HostMcpServer {
  return {
    name: entry.name,
    url: details?.url ?? null,
    status: entry.status,
    detail: entry.detail ?? null,
    nextStep: entry.next_step ?? null,
    auth: details?.headers?.length ? "api-key" : details?.requires_oauth ? "oauth" : "none",
  };
}

/**
 * The servers registered in the sandbox-host instance; `unrecognized` says what sbx printed that does
 * not fit, and `listed` is false when that was the list itself (then `servers` says nothing).
 */
export async function listHostMcp(run: SbxRunner): Promise<{ servers: HostMcpServer[]; listed: boolean; unrecognized: string | null }> {
  let entries: z.infer<typeof listSchema>;
  try {
    entries = await registered(run);
  } catch (error) {
    if (error instanceof McpFormatError) return { servers: [], listed: false, unrecognized: error.message };
    throw error;
  }
  let unrecognized: string | null = null;
  const servers = await Promise.all(
    entries.map(async (entry) => {
      try {
        return view(entry, await inspect(run, entry.name));
      } catch (error) {
        // One server sbx cannot describe (or removed meanwhile) must not hide the others.
        if (!(error instanceof McpFormatError || error instanceof HostSbxError)) throw error;
        unrecognized ??= error.message;
        return view(entry, null);
      }
    }),
  );
  return { servers, listed: true, unrecognized };
}

export interface NewHostMcp {
  name: string;
  url: string;
  apiKey: { header: string; value: string } | null;
}

/**
 * Registers a remote server without signing in (`--skip-auth`): an OAuth one then needs
 * `sbx mcp auth`, which the screen shows with the instance's environment. An API key goes to sbx's
 * secret store over stdin as `mcp:<name>:api-key` and reaches the server in `header` through the
 * gateway; `Authorization` gets the Bearer scheme.
 */
export async function addHostMcp(run: SbxRunner, input: NewHostMcp): Promise<HostMcpServer> {
  if (!MCP_NAME_PATTERN.test(input.name)) {
    throw new Error("Name it with letters, digits, dots, dashes and underscores, starting with a letter or digit");
  }
  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new Error("The address must be a full URL, such as https://mcp.example.com/mcp");
  }
  // Its sign-in token or API key travels in every request.
  if (url.protocol !== "https:") throw new Error("Only https:// servers: their sign-in or API key travels with every request");
  if (input.apiKey && !MCP_HEADER_PATTERN.test(input.apiKey.header)) throw new Error("The header name takes letters, digits and dashes");
  if (input.apiKey && (!input.apiKey.value.trim() || /[\r\n]/.test(input.apiKey.value.trim()))) throw new Error("The API key must be one line, not empty");
  if ((await registered(run)).some((entry) => entry.name === input.name)) throw new Error(`A server named ${input.name} is already registered`);
  const args = ["mcp", "add", input.name, "--url", url.href, "--skip-auth"];
  if (input.apiKey) {
    const scheme = input.apiKey.header.toLowerCase() === "authorization" ? "Bearer " : "";
    // sbx fills the placeholder from the secret `mcp:<name>:api-key` at connect time.
    args.push("--header", `${input.apiKey.header}: ${scheme}` + "${api-key}");
  }
  await sbxOk(run, args, `sbx mcp add ${input.name}`, { timeoutMs: 120_000 });
  if (input.apiKey) {
    const stored = await run(["secret", "set", "-f", `mcp:${input.name}:api-key`], { input: input.apiKey.value.trim(), timeoutMs: 60_000 });
    if (stored.code !== 0) {
      const undone = await run(["mcp", "rm", input.name, "--force"]);
      const error = new HostSbxError(`sbx secret set mcp:${input.name}:api-key`, stored);
      if (undone.code === 0) throw error;
      throw new Error(`${error.message}; ${input.name} stays registered without its key: remove it from this screen and register it again`);
    }
  }
  const entry = (await registered(run)).find((candidate) => candidate.name === input.name);
  if (!entry) throw new Error(`sbx did not list ${input.name} after adding it`);
  return view(entry, await inspect(run, input.name));
}

/** The names registered in the sandbox-host instance. */
export async function registeredHostMcp(run: SbxRunner): Promise<string[]> {
  return (await registered(run)).map((entry) => entry.name);
}

/** `--static-mcp` for a new sandbox: its repository's servers, or none. */
export function staticMcp(wanted: readonly string[]): string {
  return wanted.length > 0 ? [...new Set(wanted)].join(",") : "none";
}

/**
 * sbx's answer for a server the sandbox does not have. Any other failure is one, "is not registered"
 * included: a server removed from sbx while loaded may still be in the sandbox's gateway.
 */
function notLoaded(name: string, output: string): boolean {
  return output.includes(`"${name}" is not loaded`);
}

const applyErrors = new Map<string, string>();

/** The last failure applying a host's MCP servers, or null when the last attempt succeeded. */
export function mcpApplyError(sandbox: string): string | null {
  return applyErrors.get(sandbox) ?? null;
}

/** The last application per sandbox: one runs at a time on a sandbox, each reading the record anew. */
const applying = new Map<string, Promise<unknown>>();

/**
 * Brings one sandbox's gateway to `wanted`: loads what it lacks, unloads what the plugin loaded and
 * the repository dropped. The record keeps what was done, step by step, so a failure halfway leaves
 * it true; the failure is kept for the host's screen and the next round retries it. Calls for the
 * same sandbox (a settings round, a creation catching up, a server's removal) run one after another.
 */
export function applyHostMcp(
  run: SbxRunner,
  paths: HostPaths,
  sandbox: string,
  wanted: readonly string[],
): Promise<{ loaded: string[]; unloaded: string[] }> {
  const previous = applying.get(sandbox) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => applyNow(run, paths, sandbox, wanted));
  applying.set(sandbox, next);
  void next.finally(() => {
    if (applying.get(sandbox) === next) applying.delete(sandbox);
  }).catch(() => undefined);
  return next;
}

async function applyNow(
  run: SbxRunner,
  paths: HostPaths,
  sandbox: string,
  wanted: readonly string[],
): Promise<{ loaded: string[]; unloaded: string[] }> {
  const record = readRecord(paths, sandbox);
  if (!record) throw new Error(`no sandbox host ${sandbox}`);
  let current = [...record.mcp];
  const loaded: string[] = [];
  const unloaded: string[] = [];
  try {
    // One server sbx refuses (to unload or to load) does not keep the others out; the first refusal
    // is reported. Unloads first: a load sbx refuses must not keep a dropped server in the sandbox.
    let refused: unknown = null;
    for (const name of current.filter((entry) => !wanted.includes(entry))) {
      const result = await run(["mcp", "unload", name, "--sandbox", sandbox]);
      if (result.code !== 0 && !notLoaded(name, `${result.stderr}\n${result.stdout}`)) {
        refused ??= new HostSbxError(`sbx mcp unload ${name}`, result);
        continue;
      }
      current = current.filter((entry) => entry !== name);
      updateRecord(paths, sandbox, { mcp: current });
      unloaded.push(name);
    }
    for (const name of [...new Set(wanted)].filter((entry) => !current.includes(entry))) {
      try {
        if (!MCP_NAME_PATTERN.test(name)) throw new Error(`not an MCP server name: ${JSON.stringify(name)}`);
        await sbxOk(run, ["mcp", "load", name, "--sandbox", sandbox], `sbx mcp load ${name}`, { timeoutMs: 120_000 });
      } catch (error) {
        refused ??= error;
        continue;
      }
      current = [...current, name];
      updateRecord(paths, sandbox, { mcp: current });
      loaded.push(name);
    }
    if (refused) throw refused;
    applyErrors.delete(sandbox);
  } catch (error) {
    applyErrors.set(sandbox, error instanceof Error ? error.message : String(error));
    throw error;
  }
  return { loaded, unloaded };
}

/** States whose sandbox exists in sbx (a stopped one keeps its gateway's set and takes changes). */
const WITH_SANDBOX = new Set<HostRecord["state"]>(["active", "stopped", "archived"]);

/**
 * Brings the sandbox hosts of the given repositories (repository keys; all when `repositories` is
 * omitted), and every host whose last attempt failed, to their repository's servers. One host's
 * failure is logged and kept for the next round; the others go on. A creation still running catches
 * up once its record is active.
 */
export async function reconcileMcp(
  deps: { paths: HostPaths; run: SbxRunner },
  servers: (repository: string) => readonly string[],
  repositories?: ReadonlySet<string>,
): Promise<void> {
  for (const record of listRecords(deps.paths)) {
    if (!WITH_SANDBOX.has(record.state)) continue;
    try {
      const repository = await repositoryOf(deps.paths, record);
      if (repositories && !repositories.has(repository) && !mcpApplyError(record.name)) continue;
      const changed = await applyHostMcp(deps.run, deps.paths, record.name, servers(repository));
      if (changed.loaded.length + changed.unloaded.length > 0) {
        console.warn(`[paseo-sbx] ${record.name}: MCP servers +[${changed.loaded.join(", ")}] -[${changed.unloaded.join(", ")}]`);
      }
    } catch (error) {
      console.warn(`[paseo-sbx] ${record.name}: applying its repository's MCP servers: ${error instanceof Error ? error.message : error}`);
    }
  }
}

/**
 * Removes a server from the sandbox-host instance, with the secrets sbx keeps for it (`mcp:<name>:…`,
 * its API key among them) in the instance's own store. Refused while a repository still turns it on
 * (turn it off there first, which unloads it from its sandboxes). The secrets go before the server:
 * a step that fails leaves it registered, and Remove again finishes the job.
 */
export async function removeHostMcp(
  deps: { paths: HostPaths; run: SbxRunner },
  name: string,
  choices: Record<string, readonly string[]>,
): Promise<void> {
  if (!(await registered(deps.run)).some((entry) => entry.name === name)) throw new Error(`${name} is not registered`);
  const users = Object.entries(choices).filter(([, names]) => names.includes(name)).map(([key]) => repositoryRoot(key));
  if (users.length > 0) throw new Error(`${name} is still turned on for ${users.join(", ")}: turn it off there first`);
  // A sandbox that still has it (an unload that failed earlier) gets its repository's set first:
  // removed from sbx while loaded, it would stay in that sandbox's gateway.
  for (const record of listRecords(deps.paths)) {
    if (WITH_SANDBOX.has(record.state) && record.mcp.includes(name)) {
      try {
        await applyHostMcp(deps.run, deps.paths, record.name, choices[await repositoryOf(deps.paths, record)] ?? []);
      } catch (error) {
        // Only a failure that left it loaded keeps it registered; another server's is the host's own.
        if (readRecord(deps.paths, record.name)?.mcp.includes(name)) throw error;
      }
    }
  }
  const listed = parseJson(secretListSchema, await sbxOk(deps.run, ["secret", "ls", "--json"], "sbx secret ls"), "sbx secret ls --json");
  const own = listed.secrets.filter((secret) => (secret.scope ?? "global") === "global" && secret.name.startsWith(`mcp:${name}:`));
  for (const secret of own) {
    await sbxOk(deps.run, ["secret", "rm", secret.name, "-f"], `sbx secret rm ${secret.name}`);
  }
  await sbxOk(deps.run, ["mcp", "rm", name, "--force"], `sbx mcp rm ${name}`);
}


function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:=@-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The environment that points `sbx` at the sandbox-host instance, as a command prefix (`hostSbxEnv`). */
export function instanceEnv(paths: HostPaths): string {
  return [
    `XDG_STATE_HOME=${shellQuote(paths.sbxStateLink)}`,
    `XDG_CONFIG_HOME=${shellQuote(paths.sbxConfig)}`,
    `XDG_CACHE_HOME=${shellQuote(paths.sbxCache)}`,
    `DBUS_SESSION_BUS_ADDRESS=${shellQuote(`unix:path=${paths.noBus}`)}`,
  ].join(" ");
}
