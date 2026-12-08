import { describe, expect, it } from "vitest";
import { hostRowLine } from "../client/library";
import {
  hasProblems,
  projectDraftProblems,
  projectLine,
  projectRules,
  projectRepoDrafts,
  projectSaveInput,
  suggestedRepoName,
  workBranches,
  workCreateFields,
  workIssue,
  workRepoRows,
} from "../client/work-projects";
import { MAX_PROJECT_REPOS } from "../shared/projects";

const project = {
  id: "p-abcdef",
  name: "Shop",
  repos: [
    { name: "api", path: "/srv/code/api", branch: "main" },
    { name: "web", path: "/srv/code/web", branch: "develop" },
  ],
  createdAt: 1,
  updatedAt: 1,
};

describe("project editor", () => {
  it("suggests a name in the sandbox from the path", () => {
    expect(suggestedRepoName("/srv/code/api/")).toBe("api");
    expect(suggestedRepoName("/srv/code/My App")).toBe("My-App");
    expect(suggestedRepoName("/srv/code/.hidden")).toBe("hidden");
    expect(suggestedRepoName("/")).toBe("");
  });

  it("starts from a blank row, or the project's rows", () => {
    expect(projectRepoDrafts(null)).toEqual([{ name: "", path: "", branch: "" }]);
    expect(projectRepoDrafts(project)).toEqual(project.repos);
  });

  it("refuses what the server would refuse", () => {
    const ok = projectDraftProblems("Shop 2", project.repos, [project]);
    expect(hasProblems(ok)).toBe(false);

    expect(projectDraftProblems(" shop ", project.repos, [project]).name).toBe('There is a project named "Shop".');
    expect(projectDraftProblems("", project.repos, []).name).toBe("1 to 80 characters.");
    expect(projectDraftProblems("x".repeat(81), project.repos, []).name).toBe("1 to 80 characters.");

    const rows = projectDraftProblems("New", [
      { name: "api", path: "relative/api", branch: "" },
      { name: "-bad", path: "/a", branch: "" },
      { name: "web", path: "/b", branch: "" },
      { name: "web", path: "/c", branch: "" },
    ], []).rows;
    expect(rows[0]).toBe("An absolute path on this host.");
    expect(rows[1]).toMatch(/^A name in the sandbox/);
    expect(rows[2]).toMatch(/^Another repository is named web/);
    expect(rows[3]).toMatch(/^Another repository is named web/);

    expect(projectDraftProblems("New", [], []).list).toBe("Add at least one repository.");
    const many = Array.from({ length: MAX_PROJECT_REPOS + 1 }, (_, i) => ({ name: `r${i}`, path: `/r${i}`, branch: "" }));
    expect(projectDraftProblems("New", many, []).list).toBe(`At most ${MAX_PROJECT_REPOS} repositories.`);
  });

  it("saves trimmed rows, a blank branch left to the server", () => {
    expect(projectSaveInput(null, " New ", [{ name: " api ", path: " /srv/api ", branch: " " }])).toEqual({ name: "New", repos: [{ name: "api", path: "/srv/api" }] });
    expect(projectSaveInput("p-abcdef", "Shop", [{ name: "web", path: "/srv/web", branch: "main" }])).toEqual({
      id: "p-abcdef",
      name: "Shop",
      repos: [{ name: "web", path: "/srv/web", branch: "main" }],
    });
  });

  it("says a project in one line", () => {
    expect(projectLine(project)).toBe("2 repositories: api, web");
    expect(projectLine({ repos: [project.repos[0]!] })).toBe("1 repository: api");
  });
});

describe("New sandbox in work mode", () => {
  it("takes each repository's branch chosen, else the project's", () => {
    expect(workBranches(project, {})).toEqual({ api: "main", web: "develop" });
    expect(workBranches(project, { web: "feature" })).toEqual({ api: "main", web: "feature" });
  });

  it("waits for a project, a repository of it to open and a new branch unlike every base", () => {
    expect(workIssue(null, {}, "", null)).toBe("Choose a project.");
    expect(workIssue(project, {}, "", null)).toBeNull();
    expect(workIssue(project, {}, "", "gone")).toBe("Choose the repository the sandbox opens.");
    expect(workIssue(project, {}, " develop ", null)).toBe("The new branch must differ from every base branch (web starts from develop).");
    expect(workIssue(project, { web: "main" }, "develop", null)).toBeNull();
  });

  it("sends the project, every base branch, the new branch and the repository opened (the first by default)", () => {
    expect(workCreateFields(project, {}, "", null)).toEqual({ mode: "work", project: "p-abcdef", branches: { api: "main", web: "develop" }, openRepo: "api" });
    expect(workCreateFields(project, { api: "next" }, " feat/x ", "web")).toEqual({
      mode: "work",
      project: "p-abcdef",
      branches: { api: "next", web: "develop" },
      newBranch: "feat/x",
      openRepo: "web",
    });
  });
});

describe("a work-folder host", () => {
  const repo = (name: string, newBranch: string | null) => ({
    name,
    source: `/srv/code/${name}`,
    gitDir: `/srv/code/${name}/.git`,
    repository: `git:/srv/code/${name}/.git`,
    base: "main",
    newBranch,
    mirror: `/state/hosts/mirrors/paseo-x/${name}.git`,
  });
  const record = { name: "paseo-x", openRepo: "web", project: { id: "p-abcdef", name: "Shop", repos: [repo("api", null), repo("web", "feat/x")] } };

  it("lists its repositories with where they are in the VM and the command for each", () => {
    expect(workRepoRows(record)).toEqual([
      {
        name: "api",
        guestPath: "/workspaces/api",
        source: "/srv/code/api",
        branch: "main",
        opened: false,
        mirror: "/state/hosts/mirrors/paseo-x/api.git",
        command: "git fetch /state/hosts/mirrors/paseo-x/api.git '+refs/remotes/sandbox/*:refs/remotes/paseo-x/*'",
      },
      {
        name: "web",
        guestPath: "/workspaces/web",
        source: "/srv/code/web",
        branch: "feat/x (from main)",
        opened: true,
        mirror: "/state/hosts/mirrors/paseo-x/web.git",
        command: "git fetch /state/hosts/mirrors/paseo-x/web.git '+refs/remotes/sandbox/*:refs/remotes/paseo-x/*'",
      },
    ]);
    expect(workRepoRows({ name: "paseo-y", openRepo: null, project: null })).toEqual([]);
  });

  it("says its project in the Sandboxes list", () => {
    const row = { mode: "work" as const, workload: null, mix: [], template: null, mounts: [], skills: [], mcp: [], project: record.project };
    expect(hostRowLine(row).startsWith("Work folder · Shop (2 repositories) · ")).toBe(true);
    expect(hostRowLine({ ...row, project: null }).startsWith("Work folder · ")).toBe(true);
  });
});

describe("a work-folder host's network rules", () => {
  const record = {
    repository: "git:/srv/code/web/.git",
    project: {
      id: "p-abcdef",
      name: "Shop",
      repos: [
        { name: "api", source: "/srv/code/api", gitDir: "/srv/code/api/.git", repository: "git:/srv/code/api/.git", base: "main", newBranch: null, mirror: "/m/api.git" },
        { name: "web", source: "/srv/code/web", gitDir: "/srv/code/web/.git", repository: "git:/srv/code/web/.git", base: "main", newBranch: null, mirror: "/m/web.git" },
        { name: "lib", source: "/srv/code/lib", gitDir: "/srv/code/lib/.git", repository: "git:/srv/code/lib/.git", base: "main", newBranch: null, mirror: "/m/lib.git" },
      ],
    },
  };
  it("names the other repositories' rules, each once, leaving out the opened one's", () => {
    const hostNetwork = {
      "git:/srv/code/api/.git": ["registry.npmjs.org", "shared.example.com"],
      "git:/srv/code/web/.git": ["cdn.example.com", "shared.example.com"],
      "git:/srv/code/lib/.git": ["registry.npmjs.org", "pypi.org"],
    };
    expect(projectRules(record, hostNetwork, hostNetwork["git:/srv/code/web/.git"])).toEqual([
      { resource: "registry.npmjs.org", repo: "api" },
      { resource: "pypi.org", repo: "lib" },
    ]);
  });
  it("is empty for a host of another mode", () => {
    expect(projectRules({ repository: "git:/x/.git", project: null }, { "git:/x/.git": ["a.example.com"] }, ["a.example.com"])).toEqual([]);
  });
});
