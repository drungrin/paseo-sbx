import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { startingMix, type HostRecord } from "../../shared/hosts";
import { profileOf, profilesOf, skillsUnion, type AgentProfile, type ProfileInput } from "../../shared/profiles";
import { SKILL_NAME_PATTERN } from "../../shared/skills";
import { hostTitle } from "../../shared/workspace";
import type { HostPaths } from "./paths";
import { listRecords, readRecord, updateRecord } from "./records";
import { sbxOk, type SbxRunner } from "./sbx";
import { listTemplates, templateSkills, templatesWithSkill } from "./template-store";

/**
 * Skills of sandbox hosts. The library is sbx's skills store of the sandbox-host instance, which sbx
 * fills and refreshes (`sbx skills add`, `import`, `update`, `rm`; an EXPERIMENTAL command, so its
 * output is checked like the MCP JSON). sbx would mount that whole store in every VM, for every
 * agent: the plugin creates VMs with `--skills off` instead and gives each agent its own copies.
 *
 * - A per-agent VM (`skillsMount: "per-agent"`, every VM made or Recreated since profiles) mounts
 *   `profiles/<sandbox>` read-only at `GUEST_PROFILES`; `<agent>/skills` there holds the copies of the
 *   skills of that agent's profile, and B's launch links it where that agent alone reads skills
 *   (`AGENT_SKILL_LINKS`, `profileLinks`).
 * - A shared VM (made before profiles) mounts `skills/<sandbox>` where every agent reads skills
 *   (`GUEST_SKILL_DIRS`), with the copies of the sandbox's skills, until a Recreate.
 *
 * A change in those folders reaches a running VM at once (an agent reads skills when a session
 * starts), so choosing, dropping and refreshing a skill needs no Recreate and no `sbx exec`.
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

/** A shared VM's skills folder, mounted read-only where every agent reads skills. */
export function skillsDir(paths: HostPaths, name: string): string {
  return join(paths.root, "skills", name);
}

/** A per-agent VM's profiles folder, mounted read-only at `GUEST_PROFILES`. */
export function profilesDir(paths: HostPaths, name: string): string {
  return join(paths.root, "profiles", name);
}

/** The folder of an agent's skills in a per-agent VM's profiles folder. */
export function agentSkillsDir(paths: HostPaths, name: string, agent: string): string {
  return join(profilesDir(paths, name), agent, "skills");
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
 * Puts a fresh copy of `src` in place of the copy of `skill` in `dir` (a folder a VM mounts). The copy
 * is made outside it, then two renames swap it in (the old one out, the new one in), so the VM never
 * sees a partial skill: at most, for an instant, none.
 */
function placeCopy(paths: HostPaths, name: string, dir: string, skill: string, src: string): void {
  const fresh = scratch(paths, name, skill, "");
  try {
    copyTree(src, fresh);
    const dst = join(dir, skill);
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

/** Takes an entry out of a mounted folder at once (one rename), then deletes it. */
function removeCopy(paths: HostPaths, name: string, dir: string, entry: string): void {
  const old = scratch(paths, name, entry.replace(/[^A-Za-z0-9._-]/g, "_"), ".old");
  renameSync(join(dir, entry), old);
  rmSync(old, { recursive: true, force: true });
}

/** A folder a VM mounts (or one inside it), made if missing, readable by this user alone. */
function ownDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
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
 * Brings a sandbox's skills folders to its record: a copy of each chosen skill as the library has it
 * now (only those that changed are copied again), nothing else. A per-agent VM gets one folder per
 * agent of its profiles (an agent no longer in them loses its folder); a shared VM, one folder with
 * the sandbox's skills. A chosen skill the library no longer has keeps its last copies, and the
 * failure is kept for the host's screen. Nothing for a host made before per-sandbox skills
 * (`skills: null`).
 */
export function syncSkills(deps: { paths: HostPaths; run: SbxRunner }, name: string): Promise<{ copied: string[]; removed: string[] }> {
  return queued(name, () => libraryTurn(() => syncNow(deps, name)));
}

/** Copies `skills` from the library into `dir` and takes out every other entry; adds what it did to the lists. */
function syncFolder(
  deps: { paths: HostPaths },
  name: string,
  dir: string,
  skills: readonly string[],
  lib: SkillsLibrary | null,
  done: { copied: string[]; removed: string[]; missing: Set<string> },
  label: string,
): void {
  ownDir(dir);
  for (const skill of new Set(skills)) {
    checkSkillName(skill);
    if (!lib || !lib.skills.includes(skill)) {
      done.missing.add(skill);
      continue;
    }
    const src = join(lib.store, skill);
    if (treeDigest(src) !== treeDigest(join(dir, skill))) {
      placeCopy(deps.paths, name, dir, skill, src);
      done.copied.push(`${label}${skill}`);
    }
  }
  for (const entry of readdirSync(dir)) {
    if (!skills.includes(entry)) {
      removeCopy(deps.paths, name, dir, entry);
      done.removed.push(`${label}${entry}`);
    }
  }
}

async function syncNow(deps: { paths: HostPaths; run: SbxRunner }, name: string): Promise<{ copied: string[]; removed: string[] }> {
  const record = readRecord(deps.paths, name);
  if (!record || record.skills === null) return { copied: [], removed: [] };
  try {
    const done = { copied: [] as string[], removed: [] as string[], missing: new Set<string>() };
    if (record.skillsMount === "per-agent") {
      const profiles = profilesOf(record, startingMix(record)) ?? [];
      const lib = skillsUnion(profiles).length > 0 ? await readLibrary(deps.run) : null;
      const root = profilesDir(deps.paths, name);
      ownDir(root);
      for (const profile of profiles) {
        ownDir(join(root, profile.id));
        syncFolder(deps, name, agentSkillsDir(deps.paths, name, profile.id), profile.skills, lib, done, `${profile.id}: `);
      }
      for (const entry of readdirSync(root)) {
        if (!profiles.some((profile) => profile.id === entry)) {
          removeCopy(deps.paths, name, root, entry);
          done.removed.push(`${entry}/`);
        }
      }
      // A shared VM's folder, left by the Recreate that made this one per-agent.
      rmSync(skillsDir(deps.paths, name), { recursive: true, force: true });
    } else {
      const lib = record.skills.length > 0 ? await readLibrary(deps.run) : null;
      syncFolder(deps, name, skillsDir(deps.paths, name), record.skills, lib, done, "");
    }
    if (done.missing.size > 0) throw new Error(`not in the skills library any more (their last copies stay): ${[...done.missing].join(", ")}`);
    syncErrors.delete(name);
    return { copied: done.copied, removed: done.removed };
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

/** `skills` for every agent, `profiles` (each an agent's skills) for some. */
export interface SkillsChoice {
  skills?: readonly string[];
  /** Only their skills are read (`hosts.rules-set` and `hosts.agent-mcp-set` change the rest): an agent given without skills keeps its own. */
  profiles?: readonly ProfileInput[];
}

/**
 * Chooses a host's skills from the library: `skills` for every agent, `profiles` for some (a per-agent
 * VM only). Recorded, then its folders follow (live in a running VM).
 */
export async function setHostSkills(
  deps: { paths: HostPaths; run: SbxRunner },
  name: string,
  input: readonly string[] | SkillsChoice,
): Promise<HostRecord> {
  const { skills, profiles }: SkillsChoice = Array.isArray(input) ? { skills: input as readonly string[] } : (input as SkillsChoice);
  if (skills === undefined && profiles === undefined) throw new Error("give skills, profiles or both");
  const record = readRecord(deps.paths, name);
  if (!record) throw new Error(`no sandbox host ${name}`);
  if (record.state !== "active" && record.state !== "stopped" && record.state !== "archived") {
    throw new Error(`sandbox host ${name} is ${record.state}: its skills change once it is made`);
  }
  if (record.skills === null) throw new Error(`${name} was made before per-sandbox skills and sees the whole library: Recreate it to choose its skills`);
  if (profiles?.length && record.skillsMount !== "per-agent") {
    throw new Error(`${name}'s VM gives every agent the same skills (it was made before per-agent skills): choose skills for all of them, or Recreate it to choose per agent`);
  }
  // Checked and recorded between library changes: a skill removed meanwhile is not recorded.
  const updated = await libraryTurn(async () => {
    await checkSkills(deps.run, [...(skills ?? []), ...(profiles ?? []).flatMap((profile) => profile.skills ?? [])]);
    // Checked again with nothing awaited before the write: a Recreate that started meanwhile has read
    // the choice already, so a later one is refused rather than lost.
    const current = readRecord(deps.paths, name);
    if (!current || (current.state !== "active" && current.state !== "stopped" && current.state !== "archived")) {
      throw new Error(`sandbox host ${name} is ${current?.state ?? "gone"}: its skills change once it is made`);
    }
    const agents = startingMix(current);
    const seen = new Set<string>();
    for (const given of profiles ?? []) {
      if (!agents.includes(given.id)) throw new Error(`${given.id} is not one of ${name}'s agents`);
      if (seen.has(given.id)) throw new Error(`two profiles were given for ${given.id}`);
      seen.add(given.id);
    }
    // A shared VM from before profiles keeps none: every agent has the sandbox's skills.
    if (current.profiles === null && current.skillsMount === "shared") {
      return skills === undefined ? current : updateRecord(deps.paths, name, { skills: [...new Set(skills)] });
    }
    const recorded = profilesOf(current, agents) ?? [];
    const chosen: AgentProfile[] = agents.map((id) => {
      const mine = recorded.find((profile) => profile.id === id);
      const own = profiles?.find((given) => given.id === id)?.skills ?? skills ?? mine?.skills ?? [];
      // Its rules and MCP stay as they are.
      return profileOf(id, own, mine ?? {});
    });
    return updateRecord(deps.paths, name, { profiles: chosen, skills: skillsUnion(chosen) });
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
        templates: templates.filter((template) => templateSkills(template).includes(skill)).map(({ id, name }) => ({ id, name })),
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

/** Removes a host's skills folders, shared and per-agent (Remove, a failed creation). */
export function removeSkillsDir(paths: HostPaths, name: string): void {
  rmSync(skillsDir(paths, name), { recursive: true, force: true });
  rmSync(profilesDir(paths, name), { recursive: true, force: true });
}
