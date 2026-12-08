import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Projects: which repositories a work-folder sandbox gets (`shared/workspace.ts`, mode `work`), kept
 * by the plugin (`projects/<id>.json`) next to the templates. A project is "what" (its repositories),
 * a template "how" (agents, skills, MCP): any template goes with any project. A project holds no
 * agents and no secrets.
 */

/** A project's id (`projects/<id>.json`), made by the plugin. */
export const PROJECT_ID = /^p-[a-z0-9]{6,32}$/;

/**
 * A repository's name in the sandbox (`/workspaces/<name>`, its mirror `<name>.git`): a letter or
 * digit first (no hidden folder, no `.paseo-tmp-` clash, nothing a command reads as an option), then
 * letters, digits, `.`, `_` and `-`.
 */
export const REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** How many repositories a project may have. */
export const MAX_PROJECT_REPOS = 16;

/** One repository of a project: where it is on this host, its default branch and its name in the sandbox. */
export const projectRepoSchema = z.object({
  name: z.string().regex(REPO_NAME_PATTERN),
  /** The repository or worktree on this host (its top folder, canonical once saved). */
  path: z.string().min(1),
  /** The branch a new sandbox starts from unless another is chosen. */
  branch: z.string().min(1),
});
export type ProjectRepo = z.infer<typeof projectRepoSchema>;

function uniqueNames(repos: readonly { name: string }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const repo of repos) {
    if (seen.has(repo.name)) ctx.addIssue({ code: "custom", message: `two repositories are named ${repo.name}: each needs its own name in the sandbox` });
    seen.add(repo.name);
  }
}

export const projectSchema = z.object({
  id: z.string().regex(PROJECT_ID),
  name: z.string().min(1).max(80),
  /** In order: the first is the one a sandbox opens unless another is chosen. */
  repos: z.array(projectRepoSchema).min(1).max(MAX_PROJECT_REPOS).superRefine(uniqueNames),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Project = z.infer<typeof projectSchema>;

/**
 * One repository of a work-folder sandbox, as its record keeps it: fixed at creation (Recreate cannot
 * change the set), never read again from the folder the VM writes.
 */
export const workRepoSchema = z.object({
  name: z.string().regex(REPO_NAME_PATTERN),
  /** The repository or worktree it was copied from, on this host (canonical). */
  source: z.string(),
  /** Its repository's git folder (the common one, for a worktree), which the mirror was cloned from. */
  gitDir: z.string(),
  /** Its settings key (`repositoryKey`): its network rules. */
  repository: z.string(),
  /** The branch the VM's clone started from. */
  base: z.string(),
  /** The new branch cut from `base` in the VM's clone, or null. */
  newBranch: z.string().nullable(),
  /** The plugin's bare copy on this host (`hosts/mirrors/<vm>/<name>.git`), read-only to the VM. */
  mirror: z.string(),
});
export type WorkRepo = z.infer<typeof workRepoSchema>;

/** A work-folder sandbox's project as created: a copy, which later changes to the project do not touch. */
export const workProjectSchema = z.object({
  /** The project it came from. */
  id: z.string(),
  name: z.string(),
  repos: z.array(workRepoSchema).min(1),
});
export type WorkProject = z.infer<typeof workProjectSchema>;

/** Where the VM's branches land in a mirror (`hosts.fetch-commits`). */
export const MIRROR_SANDBOX_REFS = "refs/remotes/sandbox";

/** A path quoted for a POSIX shell. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command that brings a mirror's fetched branches into the user's repository, under
 * `refs/remotes/<vm>/`: one namespace per sandbox, so two sandboxes of one repository never
 * overwrite each other's branches there.
 */
export function workFetchCommand(mirror: string, vm: string): string {
  return `git fetch ${shellQuote(mirror)} ${shellQuote(`+${MIRROR_SANDBOX_REFS}/*:refs/remotes/${vm}/*`)}`;
}

/**
 * The projects, by name, and the project files that cannot be read (each with why): left out of
 * `projects`, they are named so a project does not vanish without a word.
 */
export const listProjectsRpc = defineRpc({
  name: "projects.list",
  input: z.object({}),
  output: z.object({
    projects: z.array(projectSchema),
    unreadable: z.array(z.object({ id: z.string(), error: z.string() })).default([]),
  }),
});

/**
 * Saves a project: a new one without `id`, else that one replaced. Each repository's path must be a
 * git repository or worktree on this host, and its branch one of its local branches (omitted: the
 * branch checked out there). Names of projects are unique, ignoring case.
 */
export const saveProjectRpc = defineRpc({
  name: "projects.save",
  input: z.object({
    id: z.string().regex(PROJECT_ID).optional(),
    name: z.string().trim().min(1).max(80),
    repos: z
      .array(projectRepoSchema.extend({ branch: z.string().min(1).optional() }))
      .min(1)
      .max(MAX_PROJECT_REPOS)
      .superRefine(uniqueNames),
  }),
  output: z.object({ project: projectSchema }),
});

/** Removes a project; sandboxes made from it keep their copy. */
export const removeProjectRpc = defineRpc({
  name: "projects.remove",
  input: z.object({ id: z.string().regex(PROJECT_ID) }),
  output: z.object({ removed: z.boolean() }),
});
