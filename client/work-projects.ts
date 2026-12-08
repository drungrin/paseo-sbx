import type { HostRecord } from "../shared/hosts";
import { MAX_PROJECT_REPOS, REPO_NAME_PATTERN, workFetchCommand, type Project } from "../shared/projects";
import { GUEST_WORKSPACES } from "../shared/workspace";
import { count } from "./library";

/** One repository row of the project editor, as typed. */
export interface ProjectRepoDraft {
  name: string;
  path: string;
  /** Blank: the branch checked out there when saved. */
  branch: string;
}

export const blankProjectRepo = (): ProjectRepoDraft => ({ name: "", path: "", branch: "" });

/** The rows of a saved project, for editing. */
export function projectRepoDrafts(project: Pick<Project, "repos"> | null): ProjectRepoDraft[] {
  return project ? project.repos.map((repo) => ({ name: repo.name, path: repo.path, branch: repo.branch })) : [blankProjectRepo()];
}

/** A name in the sandbox for a host path: its last folder, made to fit `REPO_NAME_PATTERN` (empty when nothing fits). */
export function suggestedRepoName(path: string): string {
  const last = path.trim().replace(/\/+$/, "").split("/").pop() ?? "";
  const cleaned = last.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64);
  return REPO_NAME_PATTERN.test(cleaned) ? cleaned : "";
}

export interface ProjectDraftProblems {
  /** About the project's name, or null. */
  name: string | null;
  /** About each row, by index (null: fine). */
  rows: (string | null)[];
  /** About the rows as a whole (none, too many), or null. */
  list: string | null;
}

/**
 * What keeps a project from being saved, as the server would refuse it (the paths and branches are
 * the server's to check: it reads git): the name (1 to 80 characters, not another project's, ignoring
 * case), each row (an absolute path and a name in the sandbox that fits and is not taken twice), and
 * 1 to `MAX_PROJECT_REPOS` rows.
 */
export function projectDraftProblems(
  name: string,
  rows: readonly ProjectRepoDraft[],
  others: readonly Pick<Project, "name">[],
): ProjectDraftProblems {
  const trimmed = name.trim();
  const taken = others.find((project) => project.name.toLowerCase() === trimmed.toLowerCase());
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.name.trim(), (counts.get(row.name.trim()) ?? 0) + 1);
  return {
    name: trimmed === "" || trimmed.length > 80 ? "1 to 80 characters." : taken ? `There is a project named "${taken.name}".` : null,
    rows: rows.map((row) => {
      const repoName = row.name.trim();
      if (!row.path.trim().startsWith("/")) return "An absolute path on this host.";
      if (!REPO_NAME_PATTERN.test(repoName)) return "A name in the sandbox: a letter or digit first, then letters, digits, '.', '_' or '-' (up to 64).";
      if ((counts.get(repoName) ?? 0) > 1) return `Another repository is named ${repoName}: each needs its own name in the sandbox.`;
      if (/\s/.test(row.branch.trim())) return "A branch name has no spaces.";
      return null;
    }),
    list: rows.length === 0 ? "Add at least one repository." : rows.length > MAX_PROJECT_REPOS ? `At most ${MAX_PROJECT_REPOS} repositories.` : null,
  };
}

export function hasProblems(problems: ProjectDraftProblems): boolean {
  return problems.name !== null || problems.list !== null || problems.rows.some((row) => row !== null);
}

/** The `projects.save` input of the editor: a blank branch left out (the server takes the one checked out). */
export function projectSaveInput(id: string | null, name: string, rows: readonly ProjectRepoDraft[]) {
  return {
    ...(id ? { id } : {}),
    name: name.trim(),
    repos: rows.map((row) => ({ name: row.name.trim(), path: row.path.trim(), ...(row.branch.trim() ? { branch: row.branch.trim() } : {}) })),
  };
}

/** A project in one line: how many repositories and their names in the sandbox. */
export function projectLine(project: Pick<Project, "repos">): string {
  return `${count(project.repos.length, "repository", "repositories")}: ${project.repos.map((repo) => repo.name).join(", ")}`;
}

/** The base branch of each repository of `project`: the one chosen, else the project's. */
export function workBranches(project: Pick<Project, "repos">, chosen: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(project.repos.map((repo) => [repo.name, chosen[repo.name] ?? repo.branch]));
}

/**
 * Why a work-mode creation cannot go with these choices, or null: the repository B opens must be one
 * of the project's, and the new branch must differ from every base (it is cut in each clone).
 */
export function workIssue(project: Pick<Project, "repos"> | null, chosen: Readonly<Record<string, string>>, newBranch: string, openRepo: string | null): string | null {
  if (!project) return "Choose a project.";
  if (openRepo !== null && !project.repos.some((repo) => repo.name === openRepo)) return "Choose the repository the sandbox opens.";
  const bases = workBranches(project, chosen);
  const cut = newBranch.trim();
  const same = project.repos.find((repo) => bases[repo.name] === cut);
  if (cut && same) return `The new branch must differ from every base branch (${same.name} starts from ${cut}).`;
  return null;
}

/** The work-mode fields of `hosts.create`: the project, each base branch, the new branch and the repository B opens. */
export function workCreateFields(project: Pick<Project, "id" | "repos">, chosen: Readonly<Record<string, string>>, newBranch: string, openRepo: string | null) {
  return {
    mode: "work" as const,
    project: project.id,
    branches: workBranches(project, chosen),
    ...(newBranch.trim() ? { newBranch: newBranch.trim() } : {}),
    openRepo: openRepo ?? project.repos[0]!.name,
  };
}

/**
 * A work-folder host's network rules that come from its project's other repositories (the server
 * gives it every repository's, `repositoriesOf`): each with the first repository it comes from, left
 * out when `own` (the opened repository's, edited in Network) has it too.
 */
export function projectRules(
  record: Pick<HostRecord, "repository" | "project">,
  hostNetwork: Readonly<Record<string, readonly string[]>>,
  own: readonly string[],
): { resource: string; repo: string }[] {
  const seen = new Set(own);
  const result: { resource: string; repo: string }[] = [];
  for (const repo of record.project?.repos ?? []) {
    if (repo.repository === record.repository) continue;
    for (const resource of hostNetwork[repo.repository] ?? []) {
      if (seen.has(resource)) continue;
      seen.add(resource);
      result.push({ resource, repo: repo.name });
    }
  }
  return result;
}

/** A work-folder host's repositories as Details shows them: where each is in the VM, where it came from, and how its fetched commits reach the user's repository. */
export function workRepoRows(record: Pick<HostRecord, "name" | "project" | "openRepo">) {
  return (record.project?.repos ?? []).map((repo) => ({
    name: repo.name,
    guestPath: `${GUEST_WORKSPACES}/${repo.name}`,
    source: repo.source,
    branch: repo.newBranch ? `${repo.newBranch} (from ${repo.base})` : repo.base,
    opened: repo.name === record.openRepo,
    mirror: repo.mirror,
    command: workFetchCommand(repo.mirror, record.name),
  }));
}
