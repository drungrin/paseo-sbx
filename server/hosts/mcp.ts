import { z } from "zod";
import type { HostMcpServer, HostRecord } from "../../shared/hosts";
import { hostTitle } from "../../shared/workspace";
import { MCP_HEADER_PATTERN, MCP_NAME_PATTERN } from "../../shared/mcp";
import type { HostPaths } from "./paths";
import { listRecords, readRecord, updateRecord } from "./records";
import { redactedResult } from "./secrets";
import { HostSbxError, sbxOk, type SbxRunner } from "./sbx";
import { templatesWithMcp } from "./template-store";

/**
 * MCP servers of sandbox hosts. They are registered in the sandbox-host instance (its own registry,
 * apart from your `sbx`), reached by the VM through sbx's MCP gateway (no network rule of the
 * sandbox's: checked with sbx 0.54), and each sandbox has a fixed set (`--static-mcp`), so its
 * agents cannot add servers. Each sandbox has its own choice: its record's `mcp` is what it is to
 * have, `mcpLoaded` what the plugin loaded in its gateway (all it has), and the plugin brings the
 * second to the first. sbx 0.54 loads and unloads on a stopped sandbox too.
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
      const error = new HostSbxError(`sbx secret set mcp:${input.name}:api-key`, redactedResult(stored, [input.apiKey.value, input.apiKey.value.trim()]));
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

/** `--static-mcp` for a new sandbox: its fixed set, or none. */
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
 * Brings one sandbox's gateway to its record's `mcp`: loads what it lacks, unloads what the plugin
 * loaded and the sandbox no longer wants. `mcpLoaded` keeps what was done, step by step, so a
 * failure halfway leaves it true; the failure is kept for the host's screen and the next attempt
 * (plugin start, the next change, the server's removal) retries it. Calls for the same sandbox run
 * one after another.
 */
export function applyHostMcp(run: SbxRunner, paths: HostPaths, sandbox: string): Promise<{ loaded: string[]; unloaded: string[] }> {
  const previous = applying.get(sandbox) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => applyNow(run, paths, sandbox));
  applying.set(sandbox, next);
  void next.finally(() => {
    if (applying.get(sandbox) === next) applying.delete(sandbox);
  }).catch(() => undefined);
  return next;
}

async function applyNow(run: SbxRunner, paths: HostPaths, sandbox: string): Promise<{ loaded: string[]; unloaded: string[] }> {
  const record = readRecord(paths, sandbox);
  if (!record) throw new Error(`no sandbox host ${sandbox}`);
  const wanted = [...new Set(record.mcp)];
  let current = [...record.mcpLoaded];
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
      updateRecord(paths, sandbox, { mcpLoaded: current });
      unloaded.push(name);
    }
    for (const name of wanted.filter((entry) => !current.includes(entry))) {
      try {
        if (!MCP_NAME_PATTERN.test(name)) throw new Error(`not an MCP server name: ${JSON.stringify(name)}`);
        await sbxOk(run, ["mcp", "load", name, "--sandbox", sandbox], `sbx mcp load ${name}`, { timeoutMs: 120_000 });
      } catch (error) {
        refused ??= error;
        continue;
      }
      current = [...current, name];
      updateRecord(paths, sandbox, { mcpLoaded: current });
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

/** Whether a host's gateway has what it is to have. */
export function mcpSettled(record: Pick<HostRecord, "mcp" | "mcpLoaded">): boolean {
  const wanted = new Set(record.mcp);
  const loaded = new Set(record.mcpLoaded);
  return wanted.size === loaded.size && [...wanted].every((name) => loaded.has(name));
}

/**
 * Brings every sandbox host whose gateway differs from its record's `mcp` (a change sbx refused, or
 * one the plugin stopped in the middle of) to it. Runs at plugin start. One host's failure is logged
 * and kept for its screen; the others go on. A creation still running catches up itself.
 */
export async function reconcileMcp(deps: { paths: HostPaths; run: SbxRunner }): Promise<void> {
  for (const record of listRecords(deps.paths)) {
    if (!WITH_SANDBOX.has(record.state) || (mcpSettled(record) && !mcpApplyError(record.name))) continue;
    try {
      const changed = await applyHostMcp(deps.run, deps.paths, record.name);
      if (changed.loaded.length + changed.unloaded.length > 0) {
        console.warn(`[paseo-sbx] ${record.name}: MCP servers +[${changed.loaded.join(", ")}] -[${changed.unloaded.join(", ")}]`);
      }
    } catch (error) {
      console.warn(`[paseo-sbx] ${record.name}: applying its MCP servers: ${error instanceof Error ? error.message : error}`);
    }
  }
}

/**
 * Chooses a host's MCP servers: checked against the registry (a server added to the choice must be
 * registered; one already chosen may stay, as removed servers are refused while chosen), recorded,
 * then applied to its gateway (`applyHostMcp`). A step sbx refuses is reported in the result, not
 * thrown: the choice is recorded and retried.
 */
export async function setHostMcp(
  deps: { paths: HostPaths; run: SbxRunner },
  name: string,
  servers: readonly string[],
): Promise<{ wanted: string[]; loaded: string[]; applyError: string | null }> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if (!WITH_SANDBOX.has(record.state)) throw new Error(`sandbox host ${name} is ${record.state}: its MCP servers change once it is made`);
  const wanted = [...new Set(servers)];
  for (const server of wanted) if (!MCP_NAME_PATTERN.test(server)) throw new Error(`not an MCP server name: ${JSON.stringify(server)}`);
  const known = wanted.some((server) => !record.mcp.includes(server)) ? new Set(await registeredHostMcp(deps.run)) : null;
  // Checked again with nothing awaited before the write: a Recreate that started meanwhile has read
  // the choice already, so a later one is refused rather than lost.
  const current = readRecord(deps.paths, name);
  if (!current || !WITH_SANDBOX.has(current.state)) throw new Error(`sandbox host ${name} is ${current?.state ?? "gone"}: its MCP servers change once it is made`);
  const unknown = wanted.filter((server) => !current.mcp.includes(server) && !known?.has(server));
  if (unknown.length > 0) throw new Error(`not registered: ${unknown.join(", ")}`);
  updateRecord(deps.paths, name, { mcp: wanted });
  try {
    await applyHostMcp(deps.run, deps.paths, name);
  } catch {
    // kept in mcpApplyError, returned below
  }
  const after = readRecord(deps.paths, name) ?? record;
  return { wanted: after.mcp, loaded: after.mcpLoaded, applyError: mcpApplyError(name) };
}

/** A host as a refusal names it; one whose servers cannot change (failed, being made) says what to do instead. */
function hostRef(record: HostRecord): string {
  const ref = `${hostTitle(record.source, record.branch)} (${record.name})`;
  return WITH_SANDBOX.has(record.state) ? ref : `${ref}, which is ${record.state}: remove or recreate it`;
}

/** The hosts that are to have a server, or still have it. */
function mcpUsers(paths: HostPaths, server: string): string[] {
  return listRecords(paths)
    .filter((record) => record.mcp.includes(server) || record.mcpLoaded.includes(server))
    .map(hostRef);
}

/**
 * Removes a server from the sandbox-host instance, with the secrets sbx keeps for it (`mcp:<name>:…`,
 * its API key among them) in the instance's own store. Refused while a host is to have it (turn it
 * off there first) or still has it: an unload sbx refused earlier is tried again first, since a
 * server removed from sbx while loaded would stay in that sandbox's gateway. The secrets go before
 * the server: a step that fails leaves it registered, and Remove again finishes the job.
 */
export async function removeHostMcp(deps: { paths: HostPaths; run: SbxRunner }, name: string): Promise<void> {
  if (!(await registered(deps.run)).some((entry) => entry.name === name)) throw new Error(`${name} is not registered`);
  const chosen = listRecords(deps.paths).filter((record) => record.mcp.includes(name));
  if (chosen.length > 0) {
    throw new Error(`${name} is turned on for ${chosen.map(hostRef).join("; ")}: turn it off there first`);
  }
  const templates = templatesWithMcp(deps.paths, name);
  if (templates.length > 0) {
    throw new Error(`${name} is in the template${templates.length > 1 ? "s" : ""} ${templates.map((template) => `"${template.name}"`).join(", ")}: drop it there first`);
  }
  for (const record of listRecords(deps.paths)) {
    if (WITH_SANDBOX.has(record.state) && record.mcpLoaded.includes(name)) {
      await applyHostMcp(deps.run, deps.paths, record.name).catch(() => undefined);
    }
  }
  const users = mcpUsers(deps.paths, name);
  if (users.length > 0) throw new Error(`${name} is still loaded in ${users.join("; ")}, which could not unload it (see its MCP tab): try again`);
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
