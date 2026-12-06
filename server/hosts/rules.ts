import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { startingMix, type HostRecord } from "../../shared/hosts";
import { profilesOf, rulesUnion, type AgentProfile } from "../../shared/profiles";
import { concatRules, isConditional, RULE_MAX_BYTES, RULE_NAME_PATTERN } from "../../shared/rules";
import { AGENT_RULE_LINKS, CODEX_RULES_END, CODEX_RULES_START, hostTitle, RULES_FILE, RULES_FOLDER } from "../../shared/workspace";
import { codexRulesLines, execScript } from "./daemon";
import type { HostPaths } from "./paths";
import { listRecords, readRecord, updateRecord } from "./records";
import { sbxOk, type SbxRunner } from "./sbx";
import { hostQueue } from "./queue";
import { profilesDir } from "./skills";
import { listTemplates } from "./template-store";

/**
 * Agent rules. sbx has no rules store, so the library is the plugin's own folder, `rules/`, one
 * Markdown file per rule, named by its path there without `.md` (folders kept, as Claude Code's
 * `~/.claude/rules`). Each agent of a per-agent VM gets its profile's rules in its folder of the
 * profiles mount (`profiles/<sandbox>/<agent>/`), which B's launch links where that agent reads them
 * (`AGENT_RULE_LINKS`): Claude Code a folder of the rule files as they are; Antigravity and Pi one file
 * with the rules one after another, their frontmatter left out (`RULES_FILE`); Codex the same file,
 * copied by B's launch into a block of its `AGENTS.md`. Agents read rules when a session starts, so a
 * change reaches their next one; only Codex's block needs the running VM (`sbx exec`).
 */

/** The library's folder. */
export function rulesDir(paths: HostPaths): string {
  return join(paths.root, "rules");
}

/** Where `hosts.rules-import` reads this host's rules: Claude Code's. */
export function hostRulesDir(): string {
  return join(homedir(), ".claude", "rules");
}

export function checkRuleName(name: string): void {
  if (!RULE_NAME_PATTERN.test(name) || name.split("/").some((part) => part === "." || part === "..")) {
    throw new Error(`not a rule name: ${JSON.stringify(name)}`);
  }
}

function ruleFile(paths: HostPaths, name: string): string {
  checkRuleName(name);
  return join(rulesDir(paths), `${name}.md`);
}

/** Every `.md` file under `dir`, by path relative to it (folders with `/`), sorted; symlinks are not followed. */
function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile() && entry.endsWith(".md")) found.push(relative(dir, path).split(sep).join("/"));
    }
  };
  walk(dir);
  return found;
}

/** The library's rules, by name. */
export function listRules(paths: HostPaths): string[] {
  return markdownFiles(rulesDir(paths))
    .map((file) => file.slice(0, -".md".length))
    .filter((name) => RULE_NAME_PATTERN.test(name));
}

export function readRule(paths: HostPaths, name: string): string {
  const file = ruleFile(paths, name);
  if (!existsSync(file)) throw new Error(`no rule ${name} in the rules library`);
  return readFileSync(file, "utf8");
}

/** Checks a list of rules against the library: names, each in it; returns them once each. */
export function checkRules(paths: HostPaths, rules: readonly string[]): string[] {
  for (const rule of rules) checkRuleName(rule);
  const unique = [...new Set(rules)];
  if (unique.length === 0) return [];
  const known = new Set(listRules(paths));
  const unknown = unique.filter((rule) => !known.has(rule));
  if (unknown.length > 0) throw new Error(`not in the rules library: ${unknown.join(", ")}`);
  return unique;
}

/** Writes a file whole: a reader sees the old text or the new one, never part of it. */
function writeWhole(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o644 });
    chmodSync(tmp, 0o644);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The rules of a template: its profiles'. */
export function templateRules(template: { profiles: readonly Pick<AgentProfile, "rules">[] }): string[] {
  return rulesUnion(template.profiles);
}

function hostRules(record: HostRecord): string[] {
  return rulesUnion(record.profiles ?? []);
}

/** Who has a rule, from the records and templates read once. */
function usersOfRules(paths: HostPaths): (rule: string) => { hosts: { name: string; title: string }[]; templates: { id: string; name: string }[] } {
  const records = listRecords(paths).map((record) => ({ rules: hostRules(record), ref: { name: record.name, title: hostTitle(record.source, record.branch) } }));
  const templates = listTemplates(paths).map((template) => ({ rules: templateRules(template), ref: { id: template.id, name: template.name } }));
  return (rule) => ({
    hosts: records.filter((record) => record.rules.includes(rule)).map((record) => record.ref),
    templates: templates.filter((template) => template.rules.includes(rule)).map((template) => template.ref),
  });
}

export interface RulesLibraryView {
  folder: string;
  rules: { name: string; bytes: number; conditional: boolean; hosts: { name: string; title: string }[]; templates: { id: string; name: string }[] }[];
}

export function rulesLibraryView(paths: HostPaths): RulesLibraryView {
  const usersOf = usersOfRules(paths);
  return {
    folder: rulesDir(paths),
    rules: listRules(paths).map((name) => {
      const file = ruleFile(paths, name);
      const text = readFileSync(file, "utf8");
      return { name, bytes: statSync(file).size, conditional: isConditional(text), ...usersOf(name) };
    }),
  };
}

/** A line of the rule that would end or start Codex's block early (`codexRulesLines`), or null. */
function markerLine(text: string): string | null {
  return text.split("\n").map((line) => line.trim()).find((line) => line === CODEX_RULES_START || line === CODEX_RULES_END) ?? null;
}

function checkText(text: string): void {
  if (Buffer.byteLength(text) > RULE_MAX_BYTES) throw new Error(`a rule is at most ${RULE_MAX_BYTES / 1024} KiB`);
  const marker = markerLine(text);
  if (marker) throw new Error(`a rule cannot have the line ${marker}: it marks the plugin's rules in Codex's AGENTS.md`);
}

export interface HostSyncError {
  host: string;
  error: string;
}

/**
 * Adds a rule, or changes one (`replace`; else a name taken is refused). The hosts that have it get
 * the new text (`refreshRules`).
 */
export async function saveRule(deps: { paths: HostPaths; run: SbxRunner }, name: string, text: string, replace = false): Promise<HostSyncError[]> {
  checkText(text);
  const file = ruleFile(deps.paths, name);
  if (existsSync(file) && !replace) throw new Error(`${name} is already in the rules library: save it with replace to change it`);
  writeWhole(file, text);
  return refreshRules(deps, [name]);
}

/** Removes a rule from the library; refused while a host or a template has it, naming them. */
export function removeRule(paths: HostPaths, name: string): void {
  const file = ruleFile(paths, name);
  if (!existsSync(file)) throw new Error(`no rule ${name} in the rules library`);
  const users = usersOfRules(paths)(name);
  const named = [...users.hosts.map((host) => host.title), ...users.templates.map((template) => `template ${template.name}`)];
  if (named.length > 0) throw new Error(`${name} is used by ${named.join(", ")}: take it out of them first`);
  rmSync(file);
  // Folders left empty go too.
  let folder = dirname(file);
  while (folder !== rulesDir(paths) && readdirSync(folder).length === 0) {
    rmSync(folder, { recursive: true });
    folder = dirname(folder);
  }
}

export interface ImportResult {
  folder: string;
  added: string[];
  replaced: string[];
  unchanged: string[];
  skipped: { path: string; reason: string }[];
  syncErrors: HostSyncError[];
}

/**
 * Imports the rules of a folder (Claude Code's `~/.claude/rules` by default), its folders kept. A rule
 * already in the library with another text is refused, all of them named, unless `replace`; nothing is
 * written then. Files that are not Markdown, too big, links to nothing, with a name the library cannot
 * keep or with a line of Codex's markers are skipped, each with why. The hosts that have a replaced rule get it.
 */
export async function importRules(deps: { paths: HostPaths; run: SbxRunner }, replace = false, from = hostRulesDir()): Promise<ImportResult> {
  const result: ImportResult = { folder: from, added: [], replaced: [], unchanged: [], skipped: [], syncErrors: [] };
  if (!existsSync(from)) throw new Error(`${from} does not exist: there are no rules to import`);
  const take: { name: string; text: string }[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry);
      const rel = relative(from, path).split(sep).join("/");
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) result.skipped.push({ path: rel, reason: "a link to nothing" });
      else if (stat.isDirectory()) walk(path);
      else if (!entry.endsWith(".md")) result.skipped.push({ path: rel, reason: "not a Markdown (.md) file" });
      else if (!RULE_NAME_PATTERN.test(rel.slice(0, -3))) result.skipped.push({ path: rel, reason: "a name the library cannot keep (letters, digits, ., - and _ in each part)" });
      else if (stat.size > RULE_MAX_BYTES) result.skipped.push({ path: rel, reason: `bigger than ${RULE_MAX_BYTES / 1024} KiB` });
      else {
        const text = readFileSync(path, "utf8");
        const marker = markerLine(text);
        if (marker) result.skipped.push({ path: rel, reason: `it has the line ${marker}, which marks the plugin's rules in Codex's AGENTS.md` });
        else take.push({ name: rel.slice(0, -3), text });
      }
    }
  };
  walk(from);
  const conflicts: string[] = [];
  for (const rule of take) {
    const file = ruleFile(deps.paths, rule.name);
    if (!existsSync(file)) continue;
    if (readFileSync(file, "utf8") === rule.text) result.unchanged.push(rule.name);
    else conflicts.push(rule.name);
  }
  if (conflicts.length > 0 && !replace) {
    throw new Error(`already in the rules library with another text: ${conflicts.join(", ")}. Import again with replace to overwrite them`);
  }
  for (const rule of take) {
    if (result.unchanged.includes(rule.name)) continue;
    writeWhole(ruleFile(deps.paths, rule.name), rule.text);
    (conflicts.includes(rule.name) ? result.replaced : result.added).push(rule.name);
  }
  result.syncErrors = await refreshRules(deps, result.replaced);
  return result;
}

/** Each sandbox's rules queue: its rules files are written one change after another. */
const queued = hostQueue();

const syncErrors = new Map<string, string>();
/** Hosts whose running VM did not get Codex's block when its file last changed: tried again at the next sync. */
const codexPending = new Set<string>();

/** Why the last refresh of a host's rules failed, or null. */
export function rulesSyncError(name: string): string | null {
  return syncErrors.get(name) ?? null;
}

/** What an agent's rules folder or file holds: Claude Code reads the files, the others one file. */
function needsFolder(agent: string): boolean {
  return AGENT_RULE_LINKS[agent]?.kind === "folder";
}

/** Replaces a folder a VM mounts with a fresh one in two renames: never a partial folder. */
function placeFolder(dir: string, files: readonly { name: string; text: string }[]): void {
  const fresh = `${dir}.${randomBytes(4).toString("hex")}.new`;
  const old = `${dir}.${randomBytes(4).toString("hex")}.old`;
  try {
    mkdirSync(fresh, { mode: 0o755 });
    chmodSync(fresh, 0o755);
    for (const file of files) {
      const path = join(fresh, `${file.name}.md`);
      mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
      writeFileSync(path, file.text, { mode: 0o644 });
    }
    if (existsSync(dir)) renameSync(dir, old);
    try {
      renameSync(fresh, dir);
    } catch (error) {
      if (existsSync(old)) renameSync(old, dir);
      throw error;
    }
  } finally {
    rmSync(fresh, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
  }
}

function sameFolder(dir: string, files: readonly { name: string; text: string }[]): boolean {
  if (!existsSync(dir)) return false;
  const present = markdownFiles(dir);
  if (present.length !== files.length) return false;
  return files.every((file) => present.includes(`${file.name}.md`) && readFileSync(join(dir, `${file.name}.md`), "utf8") === file.text);
}

/**
 * Brings a per-agent VM's rules files to its record (`profiles[].rules`): for each agent, a folder of
 * its rules (Claude Code) or one file of them (the others, Codex's copied into its `AGENTS.md`), as the
 * library has them now. A rule no longer in the library keeps the agent's last files as they were, and
 * the failure is kept for the host's screen. A running VM gets Codex's block again when its file
 * changed, and at each sync after a try that failed (`sbx exec`; never on a VM that is not running,
 * which it would start: B's launch writes it, and `syncRulesStarted` again once the host is active).
 * Nothing for a shared VM, which has nowhere to put rules.
 */
export function syncRules(deps: { paths: HostPaths; run: SbxRunner }, name: string): Promise<{ changed: string[] }> {
  return queued(name, () => syncNow(deps, name));
}

/**
 * After a Start, once the host is active: Codex's block is written again in the VM, for a change of
 * its rules made while B was coming up, after its launch had written the block.
 */
export function syncRulesStarted(deps: { paths: HostPaths; run: SbxRunner }, name: string): Promise<{ changed: string[] }> {
  codexPending.add(name);
  return syncRules(deps, name);
}

async function syncNow(deps: { paths: HostPaths; run: SbxRunner }, name: string): Promise<{ changed: string[] }> {
  const record = readRecord(deps.paths, name);
  if (!record || record.skillsMount !== "per-agent") return { changed: [] };
  try {
    const profiles: AgentProfile[] = profilesOf(record, startingMix(record)) ?? [];
    const known = new Set(listRules(deps.paths));
    const missing = new Set<string>();
    const changed: string[] = [];
    for (const profile of profiles) {
      // A rule with a line of Codex's markers (put in the folder by hand) would break its block: as missing.
      const absent = profile.rules.filter((rule) => !known.has(rule) || markerLine(readRule(deps.paths, rule)) !== null);
      for (const rule of absent) missing.add(rule);
      const agentDir = join(profilesDir(deps.paths, name), profile.id);
      mkdirSync(agentDir, { recursive: true, mode: 0o700 });
      chmodSync(agentDir, 0o700);
      if (absent.length > 0 && (existsSync(join(agentDir, RULES_FILE)) || existsSync(join(agentDir, RULES_FOLDER)))) continue;
      const rules = profile.rules.filter((rule) => !absent.includes(rule)).map((rule) => ({ name: rule, text: readRule(deps.paths, rule) }));
      if (needsFolder(profile.id)) {
        if (!sameFolder(join(agentDir, RULES_FOLDER), rules)) {
          placeFolder(join(agentDir, RULES_FOLDER), rules);
          changed.push(profile.id);
        }
        rmSync(join(agentDir, RULES_FILE), { force: true });
      } else {
        const file = join(agentDir, RULES_FILE);
        const text = concatRules(rules);
        const before = existsSync(file) ? readFileSync(file, "utf8") : null;
        if (before !== text) writeWhole(file, text);
        // A missing file and an empty one give the agent the same: no rules.
        if ((before ?? "") !== text) changed.push(profile.id);
        rmSync(join(agentDir, RULES_FOLDER), { recursive: true, force: true });
      }
    }
    const current = readRecord(deps.paths, name);
    if (changed.includes("codex")) codexPending.add(name);
    if (current?.state !== "active" || !profiles.some((profile) => profile.id === "codex")) {
      // Never on a VM that is not running, which it would start: B's launch writes the block.
      codexPending.delete(name);
    } else if (codexPending.has(name)) {
      await sbxOk(deps.run, ["exec", name, "sh", "-c", execScript(codexRulesLines())], "write Codex's rules in the VM", { timeoutMs: 60_000 });
      codexPending.delete(name);
    }
    if (missing.size > 0) throw new Error(`not in the rules library any more, or with a line of Codex's markers (the agents keep their last rules): ${[...missing].join(", ")}`);
    syncErrors.delete(name);
    return { changed };
  } catch (error) {
    syncErrors.set(name, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/**
 * Refreshes the rules of the hosts that have one of `rules`, one after another; one host's failure is
 * kept for its screen and returned, the others go on.
 */
export async function refreshRules(deps: { paths: HostPaths; run: SbxRunner }, rules: readonly string[]): Promise<HostSyncError[]> {
  if (rules.length === 0) return [];
  const errors: HostSyncError[] = [];
  for (const record of listRecords(deps.paths)) {
    if (record.state === "provisioning" || !hostRules(record).some((rule) => rules.includes(rule))) continue;
    try {
      await syncRules(deps, record.name);
    } catch (error) {
      errors.push({ host: record.name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return errors;
}

/**
 * Chooses some agents' rules: recorded, then the rules files follow (`syncRules`). Only on a per-agent
 * VM: a shared one has no profiles mount to put them in, so it is refused with what to do.
 */
export async function setHostRules(
  deps: { paths: HostPaths; run: SbxRunner },
  name: string,
  given: readonly { id: string; rules: readonly string[] }[],
): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if (record.state !== "active" && record.state !== "stopped" && record.state !== "archived") {
    throw new Error(`sandbox host ${name} is ${record.state}: its rules change once it is made`);
  }
  if (record.skillsMount !== "per-agent") {
    throw new Error(`${name}'s VM was made before per-agent profiles and has nowhere to put rules: Recreate it to give its agents rules`);
  }
  const agents = startingMix(record);
  const seen = new Set<string>();
  for (const profile of given) {
    if (!agents.includes(profile.id)) throw new Error(`${profile.id} is not one of ${name}'s agents`);
    if (seen.has(profile.id)) throw new Error(`two profiles were given for ${profile.id}`);
    seen.add(profile.id);
  }
  // Checked and read again just before the write: a rule removed or a Recreate begun meanwhile.
  const updated = await queued(name, async () => {
    checkRules(deps.paths, given.flatMap((profile) => profile.rules));
    const current = readRecord(deps.paths, name);
    if (!current || (current.state !== "active" && current.state !== "stopped" && current.state !== "archived")) {
      throw new Error(`sandbox host ${name} is ${current?.state ?? "gone"}: its rules change once it is made`);
    }
    const profiles = (profilesOf(current, startingMix(current)) ?? []).map((profile) => {
      const own = given.find((candidate) => candidate.id === profile.id);
      return own ? { ...profile, rules: [...new Set(own.rules)] } : profile;
    });
    return updateRecord(deps.paths, name, { profiles });
  });
  // Recorded: a write that fails is kept for its screen (`rulesSyncError`) and retried at Start.
  await syncRules(deps, name).catch(() => undefined);
  return updated;
}
