import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ID, projectSchema, type Project } from "../../shared/projects";
import type { HostPaths } from "./paths";
import { checkBranchName, git, inspectSource } from "./staging";
import { checkOutsideState } from "./workspace";

/**
 * Projects on disk: one file per project (`projects/<id>.json`), as the templates are kept
 * (`template-store.ts`): the plugin's server cannot write plugin settings.
 */
function projectsDir(paths: HostPaths): string {
  return join(paths.root, "projects");
}

function projectFile(paths: HostPaths, id: string): string {
  if (!PROJECT_ID.test(id)) throw new Error(`not a project id: ${JSON.stringify(id)}`);
  return join(projectsDir(paths), `${id}.json`);
}

/** A project, or null when there is none of that id; a file that cannot be read is an error that says why. */
export function readProject(paths: HostPaths, id: string): Project | null {
  let text: string;
  try {
    text = readFileSync(projectFile(paths, id), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return projectSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new Error(`project ${id} cannot be read (${projectFile(paths, id)}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A project file that could not be read: its id and why. */
export interface UnreadableProject {
  id: string;
  error: string;
}

/**
 * Every project that can be read, by name, and the files that cannot (each named in the log too):
 * `projects.list` shows them, so a project does not vanish from the list without a word.
 */
export function readProjects(paths: HostPaths): { projects: Project[]; unreadable: UnreadableProject[] } {
  let files: string[];
  try {
    files = readdirSync(projectsDir(paths));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { projects: [], unreadable: [] };
    throw error;
  }
  const projects: Project[] = [];
  const unreadable: UnreadableProject[] = [];
  for (const file of files) {
    const id = file.endsWith(".json") ? file.slice(0, -".json".length) : "";
    if (!PROJECT_ID.test(id)) continue;
    try {
      const project = readProject(paths, id);
      if (project) projects.push(project);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      console.warn(`[paseo-sbx] ${why}`);
      unreadable.push({ id, error: why });
    }
  }
  return { projects: projects.sort((a, b) => a.name.localeCompare(b.name)), unreadable: unreadable.sort((a, b) => a.id.localeCompare(b.id)) };
}

/** Every project that can be read, by name (`readProjects` without the unreadable files). */
export function listProjects(paths: HostPaths): Project[] {
  return readProjects(paths).projects;
}

function writeProject(paths: HostPaths, project: Project): Project {
  const parsed = projectSchema.parse(project);
  mkdirSync(projectsDir(paths), { recursive: true, mode: 0o700 });
  const file = projectFile(paths, parsed.id);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return parsed;
}

/** Whether `branch` is a local branch of the repository at `root`. */
export async function hasBranch(root: string, branch: string): Promise<boolean> {
  return (await git(["-C", root, "rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`])) !== null;
}

export interface SaveProjectInput {
  id?: string;
  name: string;
  repos: { name: string; path: string; branch?: string }[];
}

/**
 * Saves a project (`projects.save`): each repository's path a git repository or worktree, kept as its
 * top folder, and its branch one of its local branches (omitted: the one checked out there). A name
 * another project has (ignoring case) is refused.
 */
export async function saveProject(paths: HostPaths, input: SaveProjectInput, now: () => number = Date.now): Promise<Project> {
  const name = input.name.trim();
  const existing = input.id ? readProject(paths, input.id) : null;
  if (input.id && !existing) throw new Error(`no project ${input.id}`);
  const taken = listProjects(paths).find((project) => project.name.toLowerCase() === name.toLowerCase() && project.id !== input.id);
  if (taken) throw new Error(`a project named ${taken.name} already exists`);
  const repos = [];
  for (const repo of input.repos) {
    try {
      checkOutsideState(repo.path, paths);
    } catch (error) {
      throw new Error(`${repo.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const source = await inspectSource(repo.path).catch((error: unknown) => {
      throw new Error(`${repo.name}: ${error instanceof Error ? error.message : String(error)}`);
    });
    const branch = repo.branch ?? source.branch;
    if (!branch) throw new Error(`${repo.name}: ${source.root} is on a detached HEAD: choose its branch`);
    await checkBranchName(branch);
    if (!(await hasBranch(source.root, branch))) throw new Error(`${repo.name}: ${source.root} has no branch ${branch}`);
    repos.push({ name: repo.name, path: source.root, branch });
  }
  const at = now();
  return writeProject(paths, {
    id: existing?.id ?? `p-${randomBytes(6).toString("hex")}`,
    name,
    repos,
    createdAt: existing?.createdAt ?? at,
    updatedAt: at,
  });
}

export function removeProject(paths: HostPaths, id: string): boolean {
  const file = projectFile(paths, id);
  const existed = existsSync(file);
  rmSync(file, { force: true });
  return existed;
}
