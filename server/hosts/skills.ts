import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { HostRecord } from "../../shared/hosts";
import { SKILL_NAME_PATTERN } from "../../shared/skills";
import { hostTitle } from "../../shared/workspace";
import type { HostPaths } from "./paths";
import { listRecords, readRecord, updateRecord } from "./records";
import { sbxOk, type SbxRunner } from "./sbx";
import { listTemplates, templatesWithSkill } from "./template-store";

/**
 * Skills of sandbox hosts. The library is sbx's skills store of the sandbox-host instance, which sbx
 * fills and refreshes (`sbx skills add`, `import`, `update`, `rm`; an EXPERIMENTAL command, so its
 * output is checked like the MCP JSON). sbx would mount that whole store in every VM: the plugin
 * creates VMs with `--skills off` instead and gives each its own folder, `skills/<sandbox>`, with
 * copies of the skills chosen for it, mounted read-only where its agents read skills
 * (`GUEST_SKILL_DIRS`). A change there reaches a running VM at once, so choosing, dropping and
 * refreshing a skill needs no Recreate.
 */

/** sbx printed something the plugin cannot read: its output format changed. */
export class SkillsFormatError extends Error {}

const librarySchema = z.object({ store: z.string().min(1), skills: z.array(z.string()) });

export interface SkillsLibrary {
  /** The store's folder on this host. */
  store: string;
  skills: string[];
}

/** The library: `sbx skills ls --json` of the sandbox-host instance. */
export async function readLibrary(run: SbxRunner): Promise<SkillsLibrary> {
  const stdout = await sbxOk(run, ["skills", "ls", "--json"], "sbx skills ls");
  let value: unknown;
  try {
    value = JSON.parse(stdout || "null");
  } catch {
    throw new SkillsFormatError("sbx skills ls --json did not print JSON");
  }
  const parsed = librarySchema.safeParse(value);
  if (!parsed.success) {
    throw new SkillsFormatError(
      `sbx skills ls --json printed an unexpected shape (${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")})`,
    );
  }
  return parsed.data;
}

/** A sandbox's own skills folder, mounted read-only in its VM. */
export function skillsDir(paths: HostPaths, name: string): string {
  return join(paths.root, "skills", name);
}

/** Where copies are made and old ones put aside: on the same filesystem as the folders, but never in one a VM mounts. */
function workDir(paths: HostPaths): string {
  return join(paths.root, "skills-work");
}

export function checkSkillName(skill: string): void {
  if (!SKILL_NAME_PATTERN.test(skill)) throw new Error(`not a skill name: ${JSON.stringify(skill)}`);
}

/**
 * A digest of a skill folder's content: each regular file's path, executable bit and bytes, each
 * folder's path. Symlinks and other entries are not copied (as `sbx skills import` skips them), so
 * they do not count. Null when the folder is not there.
 */
export function treeDigest(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const hash = createHash("sha256");
  const walk = (current: string, rel: string) => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry);
      const stat = lstatSync(path);
      const relPath = rel ? `${rel}/${entry}` : entry;
      if (stat.isDirectory()) {
        hash.update(`d ${relPath}\n`);
        walk(path, relPath);
      } else if (stat.isFile()) {
        hash.update(`f ${relPath} ${stat.mode & 0o111 ? "x" : "-"} ${stat.size}\n`);
        hash.update(readFileSync(path));
      }
    }
  };
  walk(dir, "");
  return hash.digest("hex");
}

/** Copies a skill folder: folders and regular files only, readable, with each file's executable bit kept. */
function copyTree(src: string, dst: string): void {
  mkdirSync(dst, { mode: 0o755 });
  chmodSync(dst, 0o755);
  for (const entry of readdirSync(src)) {
    const from = join(src, entry);
    const to = join(dst, entry);
    const stat = lstatSync(from);
    if (stat.isDirectory()) copyTree(from, to);
    else if (stat.isFile()) {
      copyFileSync(from, to);
      chmodSync(to, stat.mode & 0o111 ? 0o755 : 0o644);
    }
  }
}

function scratch(paths: HostPaths, name: string, skill: string, suffix: string): string {
  const work = workDir(paths);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  return join(work, `${name}.${skill}.${randomBytes(4).toString("hex")}${suffix}`);
}

/**
 * Puts a fresh copy of `src` in place of a sandbox's copy of `skill`. The copy is made outside the
 * mounted folder, then two renames swap it in (the old one out, the new one in), so the VM never sees
 * a partial skill: at most, for an instant, none.
 */
function placeCopy(paths: HostPaths, name: string, skill: string, src: string): void {
  const fresh = scratch(paths, name, skill, "");
  try {
    copyTree(src, fresh);
    const dst = join(skillsDir(paths, name), skill);
    let old: string | null = null;
    if (existsSync(dst)) {
      old = scratch(paths, name, skill, ".old");
      renameSync(dst, old);
    }
    try {
      renameSync(fresh, dst);
    } catch (error) {
      // The last copy goes back: the skill stays whole rather than gone.
      if (old) renameSync(old, dst);
      throw error;
    }
    if (old) rmSync(old, { recursive: true, force: true });
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}

/** Takes a copy out of the mounted folder at once (one rename), then deletes it. */
function removeCopy(paths: HostPaths, name: string, entry: string): void {
  const old = scratch(paths, name, entry.replace(/[^A-Za-z0-9._-]/g, "_"), ".old");
  renameSync(join(skillsDir(paths, name), entry), old);
  rmSync(old, { recursive: true, force: true });
}

/**
 * The library's queue: one `sbx skills` change at a time, and a sandbox's copies are made between
 * them, never from a store sbx is rewriting.
 */
let library: Promise<unknown> = Promise.resolve();

function libraryTurn<T>(task: () => Promise<T>): Promise<T> {
  const next = library.catch(() => undefined).then(task);
  library = next.catch(() => undefined);
  return next;
}

/** Each sandbox's queue: choosing, dropping and refreshing its skills (creation, Recreate, Start, plugin start, a library change) one after another. */
const queues = new Map<string, Promise<unknown>>();

function queued<T>(name: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(name) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  queues.set(name, next);
  void next
    .finally(() => {
      if (queues.get(name) === next) queues.delete(name);
    })
    .catch(() => undefined);
  return next;
}

const syncErrors = new Map<string, string>();

/** Why the last refresh of a host's skills failed, or null. */
export function skillsSyncError(name: string): string | null {
  return syncErrors.get(name) ?? null;
}

/**
 * Brings a sandbox's skills folder to its record: a copy of each chosen skill as the library has it
 * now (only those that changed are copied again), nothing else. A chosen skill the library no longer
 * has keeps its last copy, and the failure is kept for the host's screen. Nothing for a host made
 * before per-sandbox skills (`skills: null`).
 */
export function syncSkills(deps: { paths: HostPaths; run: SbxRunner }, name: string): Promise<{ copied: string[]; removed: string[] }> {
  return queued(name, () => libraryTurn(() => syncNow(deps, name)));
}

async function syncNow(deps: { paths: HostPaths; run: SbxRunner }, name: string): Promise<{ copied: string[]; removed: string[] }> {
  const record = readRecord(deps.paths, name);
  if (!record || record.skills === null) return { copied: [], removed: [] };
  try {
    const dir = skillsDir(deps.paths, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const copied: string[] = [];
    const removed: string[] = [];
    const missing: string[] = [];
    if (record.skills.length > 0) {
      const lib = await readLibrary(deps.run);
      for (const skill of new Set(record.skills)) {
        checkSkillName(skill);
        if (!lib.skills.includes(skill)) {
          missing.push(skill);
          continue;
        }
        const src = join(lib.store, skill);
        if (treeDigest(src) !== treeDigest(join(dir, skill))) {
          placeCopy(deps.paths, name, skill, src);
          copied.push(skill);
        }
      }
    }
    for (const entry of readdirSync(dir)) {
      if (!record.skills.includes(entry)) {
        removeCopy(deps.paths, name, entry);
        removed.push(entry);
      }
    }
    if (missing.length > 0) throw new Error(`not in the skills library any more (their last copies stay): ${missing.join(", ")}`);
    syncErrors.delete(name);
    return { copied, removed };
  } catch (error) {
    syncErrors.set(name, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/**
 * Refreshes the copies of the hosts that have one of `skills` (every host with its own folder when
 * omitted), one after another (copies are made one at a time anyway, between library changes). One
 * host's failure is logged and kept for its screen; the others go on.
 */
export async function refreshSkills(deps: { paths: HostPaths; run: SbxRunner }, skills?: readonly string[]): Promise<void> {
  const hosts = listRecords(deps.paths).filter(
    (record) => record.state !== "provisioning" && record.skills !== null && (!skills || record.skills.some((skill) => skills.includes(skill))),
  );
  for (const record of hosts) {
    try {
      await syncSkills(deps, record.name);
    } catch (error) {
      console.warn(`[paseo-sbx] ${record.name}: refreshing its skills: ${error instanceof Error ? error.message : error}`);
    }
  }
}

/** Checks a list of skills against the library: names, no repeats, each in it. */
export async function checkSkills(run: SbxRunner, skills: readonly string[]): Promise<string[]> {
  for (const skill of skills) checkSkillName(skill);
  const unique = [...new Set(skills)];
  if (unique.length === 0) return [];
  const lib = await readLibrary(run);
  const unknown = unique.filter((skill) => !lib.skills.includes(skill));
  if (unknown.length > 0) throw new Error(`not in the skills library: ${unknown.join(", ")}`);
  return unique;
}

/** Chooses a host's skills from the library: recorded, then its folder follows (live in a running VM). */
export async function setHostSkills(
  deps: { paths: HostPaths; run: SbxRunner },
  name: string,
  skills: readonly string[],
): Promise<HostRecord> {
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if (record.state !== "active" && record.state !== "stopped" && record.state !== "archived") {
    throw new Error(`sandbox host ${name} is ${record.state}: its skills change once it is made`);
  }
  if (record.skills === null) throw new Error(`${name} was made before per-sandbox skills and sees the whole library: Recreate it to choose its skills`);
  // Checked and recorded between library changes: a skill removed meanwhile is not recorded.
  const updated = await libraryTurn(async () => {
    const chosen = await checkSkills(deps.run, skills);
    // Checked again with nothing awaited before the write: a Recreate that started meanwhile has read
    // the choice already, so a later one is refused rather than lost.
    const current = readRecord(deps.paths, name);
    if (!current || (current.state !== "active" && current.state !== "stopped" && current.state !== "archived")) {
      throw new Error(`sandbox host ${name} is ${current?.state ?? "gone"}: its skills change once it is made`);
    }
    return updateRecord(deps.paths, name, { skills: chosen });
  });
  // The choice is recorded: a copy that fails is kept for its screen (`skillsSyncError`) and retried at Start.
  await syncSkills(deps, name).catch(() => undefined);
  return updated;
}

/** The hosts that chose a skill, by name and title, with their state. */
function usersOf(paths: HostPaths, skill: string): { name: string; title: string; state: HostRecord["state"] }[] {
  return listRecords(paths)
    .filter((record) => record.skills?.includes(skill))
    .map((record) => ({ name: record.name, title: hostTitle(record.source, record.branch), state: record.state }));
}

export interface LibraryView {
  store: string | null;
  skills: { name: string; hosts: { name: string; title: string }[]; templates: { id: string; name: string }[] }[];
  /** Why the library could not be read; `skills` then says nothing. */
  error: string | null;
}

export async function libraryView(deps: { paths: HostPaths; run: SbxRunner }): Promise<LibraryView> {
  try {
    const lib = await readLibrary(deps.run);
    const templates = listTemplates(deps.paths);
    return {
      store: lib.store,
      skills: lib.skills.map((skill) => ({
        name: skill,
        hosts: usersOf(deps.paths, skill).map(({ name, title }) => ({ name, title })),
        templates: templates.filter((template) => template.skills.includes(skill)).map(({ id, name }) => ({ id, name })),
      })),
      error: null,
    };
  } catch (error) {
    return { store: null, skills: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/** A repository as `sbx skills add` takes it: GitHub `owner/repository` or a remote git URL, one line, not an option. */
function checkRepository(repository: string): string {
  const value = repository.trim();
  if (!value || value.startsWith("-") || /[\s\0]/.test(value)) throw new Error("Give a GitHub owner/repository or a git URL, on one line");
  return value;
}

/** sbx asks before replacing a skill of the same name, which `--no-input` turns into a failure: said plainly. */
function askedToReplace(error: unknown): never {
  if (error instanceof Error && error.message.includes("prompts are disabled")) {
    throw new Error("some of these skills are already in the library: do it again with replace to overwrite them");
  }
  throw error;
}

/**
 * Adds skills from a git repository to the library (`sbx skills add`), then refreshes the copies of
 * the hosts that have them. Without `replace`, sbx refuses to replace a skill of the same name.
 */
export async function addSkills(
  deps: { paths: HostPaths; run: SbxRunner },
  input: { repository: string; skills?: readonly string[]; replace?: boolean },
): Promise<void> {
  const repository = checkRepository(input.repository);
  for (const skill of input.skills ?? []) checkSkillName(skill);
  await libraryTurn(() =>
    sbxOk(
      deps.run,
      ["skills", "add", "--no-input", ...(input.replace ? ["--force"] : []), ...(input.skills?.length ? ["--skill", input.skills.join(",")] : []), "--", repository],
      `sbx skills add ${repository}`,
      { timeoutMs: 600_000 },
    ).catch(askedToReplace),
  );
  await refreshSkills(deps, input.skills?.length ? input.skills : undefined);
}

/** Imports this host's skills (`~/.agents/skills`, `~/.claude/skills`, …) into the library, then refreshes the copies. */
export async function importSkills(deps: { paths: HostPaths; run: SbxRunner }, replace = false): Promise<void> {
  await libraryTurn(() =>
    sbxOk(deps.run, ["skills", "import", "--no-input", ...(replace ? ["--force"] : [])], "sbx skills import", { timeoutMs: 300_000 }).catch(askedToReplace),
  );
  await refreshSkills(deps);
}

/** Updates skills added from repositories (all when none is named), then refreshes the copies of the hosts that have them. */
export async function updateSkills(deps: { paths: HostPaths; run: SbxRunner }, skills: readonly string[] = []): Promise<void> {
  for (const skill of skills) checkSkillName(skill);
  await libraryTurn(() => sbxOk(deps.run, ["skills", "update", "--no-input", ...skills], "sbx skills update", { timeoutMs: 600_000 }));
  await refreshSkills(deps, skills.length > 0 ? skills : undefined);
}

/** Removes a skill from the library; refused while a host has it chosen (drop it there first). */
export async function removeSkill(deps: { paths: HostPaths; run: SbxRunner }, skill: string): Promise<void> {
  checkSkillName(skill);
  await libraryTurn(async () => {
    const users = usersOf(deps.paths, skill);
    const templates = templatesWithSkill(deps.paths, skill);
    if (users.length > 0 || templates.length > 0) {
      const named = users.map((user) =>
        user.state === "active" || user.state === "stopped" || user.state === "archived"
          ? `${user.title} (${user.name})`
          : `${user.title} (${user.name}), which is ${user.state}: remove or recreate it`,
      );
      if (templates.length > 0) named.push(`the template${templates.length > 1 ? "s" : ""} ${templates.map((template) => `"${template.name}"`).join(", ")}`);
      throw new Error(`${skill} is chosen for ${named.join("; ")}: drop it there first`);
    }
    await sbxOk(deps.run, ["skills", "rm", "--no-input", "--force", skill], `sbx skills rm ${skill}`);
  });
}

/** Removes a host's skills folder (Remove, a failed creation). */
export function removeSkillsDir(paths: HostPaths, name: string): void {
  rmSync(skillsDir(paths, name), { recursive: true, force: true });
}
