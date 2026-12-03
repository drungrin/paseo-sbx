import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { execFile } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { listOldSandboxesRpc, migrateOldSandboxRpc, migrationSchema, removeOldSandboxRpc, type Migration, type OldSandbox } from "../shared/legacy";
import { operationsFor, runOperation } from "./operations";
import { GUEST_PORT } from "./hosts/daemon";
import { createHost, prepareHost, type CreatedHost, type HostDeps } from "./hosts/provision";
import { sbxOk, type SbxResult } from "./hosts/sbx";

/**
 * The old model: the plugin as a Paseo provider (`claude-sbx`, `codex-sbx`) that ran each session in
 * a sandbox of its own sbx instance. Its code is gone; what it left on disk stays until you remove
 * each old sandbox, after migrating it or not: the VM, its Claude config folder (the
 * conversations), its record, and the agents' shared homes.
 */

type PaseoApi = PluginHandlerContext["paseo"];

export const OLD_PROVIDERS = ["claude-sbx", "codex-sbx"] as const;
export const OLD_TERMINAL_PROFILE = "paseo-sbx-terminal";

/** Old sandboxes were named `paseo-<repo>-<8 hex>`; catalogs `paseo-catalog-<agent>-<8 hex>`. */
const OLD_NAME = /^paseo-[a-z0-9-]+-[0-9a-f]{8}$/;

export interface LegacyPaths {
  root: string;
  /** `XDG_STATE_HOME` of the old instance; its config and cache were the user's own. */
  stateHome: string;
  /** `sandboxes/<name>.json`: one record per old sandbox. */
  stateDir: string;
  claudeConfigs: string;
  homesDir: string;
  catalogDir: string;
  /** Folders and files only the old model's code read, removed with the last old sandbox. */
  leftovers: string[];
  /** What Migrate did, per old sandbox. */
  migrations: string;
  /** Written once the upgrade retired the old model on this daemon. */
  retired: string;
}

export function legacyPaths(env: NodeJS.ProcessEnv = process.env, home = homedir()): LegacyPaths {
  const root = join(env.XDG_STATE_HOME || join(home, ".local", "state"), "paseo-sbx");
  return {
    root,
    stateHome: join(root, "sbx"),
    stateDir: join(root, "sandboxes"),
    claudeConfigs: join(root, "claude"),
    homesDir: join(root, "homes"),
    catalogDir: join(root, "catalog"),
    leftovers: ["homes", "catalog", "bin", "agents", "workspaces", "locks", "run", "terminal-profile.json", "gsd-session-dirs.json"].map((name) =>
      join(root, name),
    ),
    migrations: join(root, "migrations.json"),
    retired: join(root, "retired.json"),
  };
}

export type LegacyRunner = (args: string[], timeoutMs?: number) => Promise<SbxResult>;

const CREDENTIAL_NAME = /(TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY|ACCESS_KEY|PRIVATE_KEY)/i;

/** sbx against the old instance, as the old model ran it: its own state, the user's config and cache. */
export function legacyRunner(paths: LegacyPaths): LegacyRunner {
  return (args, timeoutMs = 120_000) =>
    new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = {};
      for (const [name, value] of Object.entries(process.env)) if (!CREDENTIAL_NAME.test(name)) env[name] = value;
      execFile(
        "sbx",
        args,
        { env: { ...env, XDG_STATE_HOME: paths.stateHome }, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
          resolve({ code, stdout: stdout ?? "", stderr: stderr || (error?.message ?? "") });
        },
      );
    });
}

interface OldRecord {
  workspace?: string;
  claudeConfigDir?: string;
  kind?: string;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Old working sandboxes by name; `all` keeps template preparations too. A record that cannot be read
 * is listed with nothing known about it, so it can be removed and never counts as gone.
 */
export function oldRecords(paths: LegacyPaths, all = false): Map<string, OldRecord> {
  const records = new Map<string, OldRecord>();
  let files: string[] = [];
  try {
    files = readdirSync(paths.stateDir).filter((file) => file.endsWith(".json"));
  } catch {
    return records;
  }
  for (const file of files.sort()) {
    const name = file.slice(0, -".json".length);
    if (!OLD_NAME.test(name)) continue;
    const stored = readJson(join(paths.stateDir, file));
    const record = (stored !== null && typeof stored === "object" ? stored : {}) as OldRecord;
    if (!all && record.kind === "template-prep") continue;
    records.set(name, record);
  }
  return records;
}

/** The old catalog sandboxes' names, from `catalog/<agent>.json`. */
function catalogNames(paths: LegacyPaths): string[] {
  let files: string[] = [];
  try {
    files = readdirSync(paths.catalogDir).filter((file) => file.endsWith(".json"));
  } catch {
    return [];
  }
  return files
    .map((file) => (readJson(join(paths.catalogDir, file)) as { name?: unknown } | null)?.name)
    .filter((name): name is string => typeof name === "string" && OLD_NAME.test(name));
}

/** `sbx ls --json` of the old instance: status by name. */
async function oldStatuses(run: LegacyRunner): Promise<Map<string, string>> {
  const result = await run(["ls", "--json"], 60_000);
  if (result.code !== 0) throw new Error(`sbx ls failed in the old instance (exit ${result.code}): ${(result.stderr || result.stdout).trim()}`);
  const listed = JSON.parse(result.stdout) as unknown;
  if (!Array.isArray(listed)) throw new Error("sbx ls --json returned an unexpected format");
  const statuses = new Map<string, string>();
  for (const entry of listed as Array<{ name?: unknown; status?: unknown }>) {
    if (typeof entry.name === "string") statuses.set(entry.name, typeof entry.status === "string" ? entry.status : "unknown");
  }
  return statuses;
}

// Conversations ----------------------------------------------------------------------------------

export interface Conversation {
  provider: "claude" | "codex";
  /** Claude's session id or Codex's thread id: what `paseo import` takes. */
  id: string;
  /** The folder it worked in, on the host. */
  cwd: string;
  /** Files to copy, from `base` on the host to the same relative path under `target` in the VM. */
  base: string;
  files: string[];
  /** In the VM, relative to its home; for Claude it depends on the new cwd (`claudeProjectDir`). */
  target: (cwd: string) => string;
}

function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/** The first bytes of a file (its first lines), without reading a large transcript whole. */
function readHead(file: string, bytes = 256 * 1024): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The first `cwd` a JSONL file names, at the top of a line or in Codex's `session_meta` payload. */
function firstCwd(file: string): string | null {
  const text = readHead(file);
  if (text === null) return null;
  for (const line of text.split("\n").slice(0, 200)) {
    if (!line.includes('"cwd"')) continue;
    try {
      const entry = JSON.parse(line) as { cwd?: unknown; payload?: { cwd?: unknown } };
      if (typeof entry.cwd === "string") return entry.cwd;
      if (typeof entry.payload?.cwd === "string") return entry.payload.cwd;
    } catch {
      // a line cut mid-write: look further
    }
  }
  return null;
}

/** Claude keeps a folder's conversations in `projects/<folder with every other character as ->`. */
export function claudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const isDirectory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

function filesUnder(folder: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      // lstat: a link (which an old VM could have written in its writable config folder) is
      // never followed, so nothing outside the folder is read on the host.
      const path = join(dir, entry);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) walk(path);
      else if (stat?.isFile()) found.push(path);
    }
  };
  walk(folder);
  return found;
}

/**
 * The Claude conversations of an old sandbox that worked in `workspace` (or a folder in it): its
 * config folder's `projects/*\/<session>.jsonl`, with the session's own folder (subagents, tool
 * results) when there is one.
 */
export function claudeConversations(claudeConfigDir: string, workspace: string): Conversation[] {
  const projects = join(claudeConfigDir, "projects");
  let dirs: string[] = [];
  try {
    dirs = readdirSync(projects);
  } catch {
    return [];
  }
  const found: Conversation[] = [];
  for (const dir of dirs.sort()) {
    const folder = join(projects, dir);
    let entries: string[] = [];
    try {
      entries = readdirSync(folder);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".jsonl") || !isFile(join(folder, entry))) continue;
      const id = entry.slice(0, -".jsonl".length);
      const cwd = firstCwd(join(folder, entry));
      if (!cwd || !within(cwd, workspace)) continue;
      const own = join(folder, id);
      const files = [join(folder, entry), ...(isDirectory(own) ? filesUnder(own) : [])];
      found.push({
        provider: "claude",
        id,
        cwd,
        base: folder,
        files: files.map((file) => relative(folder, file)),
        target: (newCwd) => `.claude/projects/${claudeProjectDir(newCwd)}`,
      });
    }
  }
  return found;
}

/**
 * Every Codex thread in a `sessions` folder (`**\/rollout-*.jsonl`), with the folder its session
 * worked in: the old shared home's (`homes/codex/sessions`, the `codex-sbx` provider's) or a
 * sandbox's own, where Codex ran as an additional CLI (`<config>/.paseo-sbx/cli/codex/codex/sessions`).
 */
export function codexThreads(sessions: string): Conversation[] {
  const found: Conversation[] = [];
  for (const file of filesUnder(sessions).sort()) {
    if (!/rollout-[^/]*\.jsonl$/.test(file)) continue;
    type Meta = { payload?: { id?: unknown; cwd?: unknown } } | null;
    let meta: Meta;
    try {
      meta = JSON.parse((readHead(file) ?? "").split("\n", 1)[0]) as Meta;
    } catch {
      continue;
    }
    const id = meta?.payload?.id;
    const cwd = meta?.payload?.cwd;
    if (typeof id !== "string" || typeof cwd !== "string") continue;
    const folder = dirname(file);
    found.push({
      provider: "codex",
      id,
      cwd,
      base: folder,
      files: [relative(folder, file)],
      target: () => `.codex/sessions/${relative(sessions, folder).split(sep).join("/")}`,
    });
  }
  return found;
}

/** The sessions folder of Codex run as an additional CLI in an old sandbox. */
export function cliCodexSessions(claudeConfigDir: string): string {
  return join(claudeConfigDir, ".paseo-sbx", "cli", "codex", "codex", "sessions");
}

/**
 * The conversations of an old sandbox that worked in its workspace: Claude's, and Codex threads from
 * the shared home (`sharedCodex`, scanned once by the caller) and from its own additional CLI.
 */
export function oldConversations(record: OldRecord, sharedCodex: readonly Conversation[]): Conversation[] {
  const workspace = record.workspace;
  if (!workspace) return [];
  const own = record.claudeConfigDir ? codexThreads(cliCodexSessions(record.claudeConfigDir)) : [];
  return [
    ...(record.claudeConfigDir ? claudeConversations(record.claudeConfigDir, workspace) : []),
    ...[...sharedCodex, ...own].filter((thread) => within(thread.cwd, workspace)),
  ];
}

/**
 * Every `cwd` in a JSONL line under `from` moved under `to`. Claude and Codex record the folder a
 * conversation works in on each line; B imports one only from where its clone is (spike 3: a
 * conversation left at the host path fails to import, with no error shown).
 */
export function rewriteCwd(text: string, from: string, to: string): string {
  const move = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(move);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === "cwd" && typeof item === "string" && within(item, from) ? to + item.slice(from.length) : move(item),
      ]),
    );
  };
  return text
    .split("\n")
    .map((line) => {
      if (!line.includes(from)) return line;
      try {
        return JSON.stringify(move(JSON.parse(line)));
      } catch {
        return line;
      }
    })
    .join("\n");
}

// Migrate ----------------------------------------------------------------------------------------

function sharedCodexSessions(paths: LegacyPaths): string {
  return join(paths.homesDir, "codex", "sessions");
}

export interface LegacyDeps {
  paths: LegacyPaths;
  run: LegacyRunner;
  hosts: HostDeps;
}

function readMigrations(paths: LegacyPaths): Record<string, Migration> {
  const stored = readJson(paths.migrations);
  if (stored === null || typeof stored !== "object") return {};
  const migrations: Record<string, Migration> = {};
  for (const [name, value] of Object.entries(stored)) {
    const parsed = migrationSchema.safeParse(value);
    if (parsed.success) migrations[name] = parsed.data;
  }
  return migrations;
}

function recordMigration(paths: LegacyPaths, name: string, migration: Migration | null): void {
  const migrations = readMigrations(paths);
  if (migration) migrations[name] = migration;
  else delete migrations[name];
  writeJson(paths.migrations, migrations);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Copies one conversation into the VM, its `cwd`s moved from the host folder to the clone. */
async function copyConversation(deps: LegacyDeps, sandbox: string, conversation: Conversation, from: string, to: string): Promise<string> {
  const cwd = to + conversation.cwd.slice(from.length);
  const target = conversation.target(cwd);
  for (const file of conversation.files) {
    const content = readFileSync(join(conversation.base, file));
    const data = file.endsWith(".jsonl") ? Buffer.from(rewriteCwd(content.toString("utf8"), from, to)) : content;
    const path = `${target}/${file}`;
    // Base64 through stdin: any file, and nothing of it on a command line.
    await sbxOk(
      deps.hosts.run,
      ["exec", "-i", sandbox, "sh", "-c", `cd && mkdir -p "$(dirname ${shellQuote(path)})" && base64 -d > ${shellQuote(path)}`],
      `copy ${conversation.provider} conversation ${conversation.id} into the sandbox`,
      { input: data.toString("base64"), timeoutMs: 120_000 },
    );
  }
  return cwd;
}

/** B's CLI inside the VM, against B (its password read there, never on the host). */
function guestPaseo(deps: LegacyDeps, args: string[]): string[] {
  const script = [
    `export PATH="${deps.hosts.paths.paseoRuntime}/bin:$PATH"`,
    `PASEO_PASSWORD="$(cat "$HOME/.paseo-sbx-password")"`,
    "export PASEO_PASSWORD",
    `exec paseo "$@" --host 127.0.0.1:${GUEST_PORT} --json`,
  ].join("; ");
  return ["sh", "-c", script, "sh", ...args];
}

/** The agent id `paseo import --json` printed. */
export function importedAgentId(stdout: string): string {
  const parsed = JSON.parse(stdout) as { id?: unknown; agentId?: unknown; agent?: { id?: unknown } };
  const id = parsed.agentId ?? parsed.id ?? parsed.agent?.id;
  if (typeof id !== "string" || id === "") throw new Error(`paseo import printed no agent id: ${stdout.slice(0, 200)}`);
  return id;
}

async function importConversation(deps: LegacyDeps, sandbox: string, conversation: Conversation, cwd: string): Promise<void> {
  const imported = await sbxOk(
    deps.hosts.run,
    ["exec", sandbox, ...guestPaseo(deps, ["import", conversation.id, "--provider", conversation.provider, "--cwd", cwd])],
    `import ${conversation.provider} conversation ${conversation.id}`,
    { timeoutMs: 180_000 },
  );
  const agentId = importedAgentId(imported);
  // Opened: B can read the agent back.
  await sbxOk(deps.hosts.run, ["exec", sandbox, ...guestPaseo(deps, ["inspect", agentId])], `open the imported agent ${agentId}`, {
    timeoutMs: 60_000,
  });
}

export function checkedOldName(name: string): string {
  if (!OLD_NAME.test(name)) throw new Error(`not an old sandbox name: ${name}`);
  return name;
}

/**
 * Creates a sandbox host for an old sandbox's workspace, from the branch checked out there, and
 * imports its conversations into B's workspace for the clone. A conversation that fails is
 * recorded with why; the others go on. The old sandbox is left as it is.
 */
export async function migrateOldSandbox(
  deps: LegacyDeps,
  hostsApi: Parameters<typeof createHost>[1],
  name: string,
  create: (source: string) => Promise<CreatedHost> = async (source) => createHost(deps.hosts, hostsApi, { source }, await prepareHost({ source })),
): Promise<Migration> {
  const record = oldRecords(deps.paths).get(checkedOldName(name));
  if (!record) throw new Error(`no old sandbox ${name}`);
  const workspace = record.workspace;
  if (!workspace) throw new Error(`${name}'s record names no workspace: there is nothing to create a sandbox host from`);
  if (!existsSync(workspace)) throw new Error(`${workspace} is gone: there is nothing to create a sandbox host from`);
  const existing = readMigrations(deps.paths)[name];
  if (existing) throw new Error(`${name} was already migrated to ${existing.host}`);
  const conversations = oldConversations(record, codexThreads(sharedCodexSessions(deps.paths)));
  const created = await create(workspace);
  const host = created.record;
  let imported = 0;
  const failed: Migration["failed"] = [];
  for (const conversation of conversations) {
    try {
      const cwd = await copyConversation(deps, host.name, conversation, host.source, host.staging);
      await importConversation(deps, host.name, conversation, cwd);
      imported += 1;
    } catch (error) {
      failed.push({ provider: conversation.provider, id: conversation.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const migration: Migration = { host: host.name, at: Date.now(), imported, failed, uncommitted: created.uncommitted };
  recordMigration(deps.paths, name, migration);
  return migration;
}

// List and remove --------------------------------------------------------------------------------

export async function listOldSandboxes(
  deps: LegacyDeps,
  busy: (name: string) => boolean,
): Promise<{ sandboxes: OldSandbox[]; error: string | null }> {
  const records = oldRecords(deps.paths);
  if (records.size === 0) return { sandboxes: [], error: null };
  let statuses = new Map<string, string>();
  let error: string | null = null;
  try {
    statuses = await oldStatuses(deps.run);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  const migrations = readMigrations(deps.paths);
  const sharedCodex = codexThreads(sharedCodexSessions(deps.paths));
  const sandboxes = [...records].map(([name, record]): OldSandbox => {
    const conversations = oldConversations(record, sharedCodex);
    return {
      name,
      workspace: record.workspace ?? null,
      // Unknown, not "not created", when sbx could not say.
      status: error ? "unknown" : (statuses.get(name) ?? null),
      claudeSessions: conversations.filter((conversation) => conversation.provider === "claude").length,
      codexThreads: conversations.filter((conversation) => conversation.provider === "codex").length,
      migration: migrations[name] ?? null,
      busy: busy(name),
    };
  });
  return { sandboxes, error };
}

async function removeOldVm(run: LegacyRunner, name: string): Promise<void> {
  const result = await run(["rm", "-f", name], 300_000);
  // Already gone (removed by hand) counts as removed; sbx says so in these words, and no other
  // "not found" passes for it.
  if (result.code !== 0 && !`${result.stderr}\n${result.stdout}`.includes(`sandbox '${name}' not found`)) {
    throw new Error(`sbx rm ${name} failed in the old instance (exit ${result.code}): ${(result.stderr || result.stdout).trim()}`);
  }
}

/** Removes per-agent and per-workspace files of the old model that name this sandbox. */
function removeReferences(root: string, folder: string, name: string): void {
  let files: string[] = [];
  try {
    files = readdirSync(join(root, folder)).filter((file) => file.endsWith(".json"));
  } catch {
    return;
  }
  for (const file of files) {
    const path = join(root, folder, file);
    if ((readJson(path) as { name?: unknown } | null)?.name === name) rmSync(path, { force: true });
  }
}

/**
 * Removes an old sandbox: its VM in the old instance, its Claude config folder, its record and what
 * named it. With the last one, the catalog VMs and the other leftovers go too. Returns whether
 * that happened.
 */
export async function removeOldSandbox(deps: LegacyDeps, name: string): Promise<{ lastOne: boolean }> {
  const record = oldRecords(deps.paths).get(checkedOldName(name));
  if (!record) throw new Error(`no old sandbox ${name}`);
  await removeOldVm(deps.run, name);
  const config = record.claudeConfigDir;
  // Only a folder the old model kept for it: a record pointing elsewhere does not delete that.
  if (config && dirname(config) === deps.paths.claudeConfigs) rmSync(config, { recursive: true, force: true });
  for (const folder of ["agents", "workspaces"]) removeReferences(deps.paths.root, folder, name);
  const lastOne = [...oldRecords(deps.paths).keys()].every((other) => other === name);
  if (!lastOne) {
    rmSync(join(deps.paths.stateDir, `${name}.json`), { force: true });
    recordMigration(deps.paths, name, null);
    return { lastOne: false };
  }
  // Template preparations left behind and the catalogs (the + menu's model lists) are VMs too. The
  // record stays until they are gone: a failure here leaves the sandbox listed, and Remove again
  // finishes the job.
  for (const leftover of [...oldRecords(deps.paths, true).keys(), ...catalogNames(deps.paths)]) {
    if (leftover !== name) await removeOldVm(deps.run, leftover);
  }
  for (const path of deps.paths.leftovers) rmSync(path, { recursive: true, force: true });
  rmSync(deps.paths.stateDir, { recursive: true, force: true });
  rmSync(deps.paths.claudeConfigs, { recursive: true, force: true });
  rmSync(deps.paths.migrations, { force: true });
  // The old instance itself (its images and sandboxd's data), once its sandboxd has stopped.
  const stopped = await deps.run(["daemon", "stop"], 120_000);
  if (stopped.code === 0) rmSync(deps.paths.stateHome, { recursive: true, force: true });
  else console.warn(`[paseo-sbx] the old instance's sandboxd did not stop, its folder stays: ${(stopped.stderr || stopped.stdout).trim()}`);
  return { lastOne: true };
}

// Retire -----------------------------------------------------------------------------------------

interface Retired {
  at: number;
  archivedAgents: number;
  /** The old VMs were stopped; until then each request tries again. */
  vmsStopped: boolean;
}

export function readRetired(paths: LegacyPaths): Retired | null {
  const stored = readJson(paths.retired) as Partial<Retired> | null;
  return stored && typeof stored.at === "number"
    ? { at: stored.at, archivedAgents: stored.archivedAgents ?? 0, vmsStopped: stored.vmsStopped === true }
    : null;
}

/** Whether this daemon ran the old model: its state folders are there. */
function ranOldModel(paths: LegacyPaths): boolean {
  return [paths.stateDir, paths.catalogDir, join(paths.root, "bin")].some((path) => existsSync(path));
}

async function archiveOldAgents(paseo: PaseoApi): Promise<number> {
  const old = new Set<string>(OLD_PROVIDERS);
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await paseo.agents.list({ page: cursor ? { limit: 200, cursor } : { limit: 200 } });
    for (const { agent } of page.entries) {
      if (!agent.archivedAt && old.has(agent.provider)) ids.push(agent.id);
    }
    if (!page.pageInfo.hasMore || !page.pageInfo.nextCursor) break;
    cursor = page.pageInfo.nextCursor;
  }
  for (const id of ids) await paseo.agents.ref(id).archive();
  return ids.length;
}

/**
 * The old providers off (kept, so archived agents still resolve theirs) and the Sandbox terminal
 * profile gone: both ran the old model's launchers.
 */
async function retireConfig(paseo: PaseoApi): Promise<void> {
  const { config } = await paseo.config.get();
  const providers: Record<string, unknown> = {};
  for (const id of OLD_PROVIDERS) {
    const entry: unknown = config.providers?.[id];
    if (entry !== null && typeof entry === "object" && (entry as { enabled?: unknown }).enabled !== false) {
      providers[id] = { ...entry, enabled: false };
    }
  }
  const profiles = config.terminalProfiles as Array<{ id?: unknown }> | undefined;
  const keep = profiles?.filter((profile) => profile.id !== OLD_TERMINAL_PROFILE);
  const patch: Record<string, unknown> = {};
  if (Object.keys(providers).length > 0) patch.providers = providers;
  if (profiles && keep && keep.length !== profiles.length) patch.terminalProfiles = keep;
  if (Object.keys(patch).length > 0) await paseo.config.patch(patch as Parameters<PaseoApi["config"]["patch"]>[0]);
}

/** Stops the old instance's running VMs: nothing runs sessions in them any more. Disks are kept. */
async function stopOldVms(run: LegacyRunner): Promise<void> {
  const statuses = await oldStatuses(run);
  const failed: string[] = [];
  for (const [name, status] of statuses) {
    if (!OLD_NAME.test(name) || status === "stopped" || status === "exited") continue;
    const result = await run(["stop", name], 120_000);
    if (result.code !== 0) failed.push(`${name}: ${(result.stderr || result.stdout).trim()}`);
  }
  if (failed.length > 0) throw new Error(`sbx stop failed for ${failed.join("; ")}`);
}

let retiring: Promise<void> | null = null;

/**
 * Once per daemon, on the first request that brings Paseo's API: archives the agents of the old
 * providers, turns those providers off, drops the Sandbox terminal profile, then stops the old VMs.
 * Each step is recorded in `retired.json` once done (with the number of agents archived, for the
 * screen's notice); a failure is logged and the steps left are tried again on the next request.
 */
export function retireOldModel(deps: Pick<LegacyDeps, "paths" | "run">, paseo: PaseoApi): Promise<void> {
  const before = readRetired(deps.paths);
  if (before?.vmsStopped || !ranOldModel(deps.paths)) return Promise.resolve();
  retiring ??= (async () => {
    let retired = before;
    if (!retired) {
      const archivedAgents = await archiveOldAgents(paseo);
      await retireConfig(paseo);
      retired = { at: Date.now(), archivedAgents, vmsStopped: false };
      writeJson(deps.paths.retired, retired);
    }
    await stopOldVms(deps.run);
    writeJson(deps.paths.retired, { ...retired, vmsStopped: true } satisfies Retired);
  })()
    .catch((error: unknown) => console.warn(`[paseo-sbx] retiring the old model: ${error instanceof Error ? error.message : error}`))
    .finally(() => {
      retiring = null;
    });
  return retiring;
}

// Handlers ---------------------------------------------------------------------------------------

export function registerLegacyHandlers(server: PluginServerContext, deps: LegacyDeps): void {
  const busy = (name: string) => operationsFor([name]).some((operation) => operation.status === "running");
  server.handle(listOldSandboxesRpc, async (_input, { paseo }) => {
    void retireOldModel(deps, paseo);
    const { sandboxes, error } = await listOldSandboxes(deps, busy);
    return { sandboxes, error, archivedAgents: readRetired(deps.paths)?.archivedAgents ?? 0 };
  });
  server.handle(migrateOldSandboxRpc, async ({ name }, { paseo }) =>
    runOperation("migrate", checkedOldName(name), () => migrateOldSandbox(deps, paseo.hosts, name)),
  );
  server.handle(removeOldSandboxRpc, async ({ name }) => runOperation("remove-old", checkedOldName(name), () => removeOldSandbox(deps, name)));
}
