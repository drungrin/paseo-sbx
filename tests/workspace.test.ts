import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostRecordSchema } from "../shared/hosts";
import { checkTarget, isInside, overlaps } from "../shared/workspace";
import { mountProblems } from "../server/hosts/mounts";
import { hostPaths, type HostPaths } from "../server/hosts/paths";
import { readRecord } from "../server/hosts/records";
import {
  canonicalPath,
  checkFolder,
  externalGitDir,
  inspectFolder,
  missingFolders,
  missingMessage,
  planMounts,
  requestedMounts,
  workspaceArgs,
  worktreeGitDirs,
} from "../server/hosts/workspace";

let root: string;
let paths: HostPaths;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-workspace-")));
  paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: "/tmp" }, join(root, "home"));
  mkdirSync(join(root, "home"), { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function dir(...parts: string[]): string {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function repo(path: string, commit = true): string {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  if (commit) {
    writeFileSync(join(path, "README.md"), "x\n");
    git(path, "add", ".");
    git(path, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  }
  return path;
}

describe("paths in the sandbox (checkTarget)", () => {
  it("normalises what sbx would report and refuses what sbx or the VM cannot take", () => {
    expect(checkTarget("/work/docs/")).toEqual({ target: "/work/docs" });
    expect(checkTarget("//work/./docs//")).toEqual({ target: "/work/docs" });
    expect(checkTarget("/home/agent/work")).toEqual({ target: "/home/agent/work" });
    expect(checkTarget("work")).toEqual({ error: expect.stringMatching(/absolute/) });
    expect(checkTarget("/a:b")).toEqual({ error: expect.stringMatching(/colon/) });
    expect(checkTarget("/a\0b")).toEqual({ error: expect.stringMatching(/NUL/) });
    expect(checkTarget("/work/a/..")).toEqual({ error: expect.stringMatching(/\.\./) });
    expect(checkTarget("/./")).toEqual({ error: "cannot be /" });
    expect(checkTarget("/home")).toEqual({ error: expect.stringMatching(/\/home\/agent or a folder above it/) });
    expect(checkTarget("/home/agent/")).toEqual({ error: expect.stringMatching(/\/home\/agent or a folder above it/) });
    expect(checkTarget("/home/agent/.paseo")).toEqual({ error: expect.stringMatching(/inside \/home\/agent\/\.paseo/) });
    expect(checkTarget("/home/agent/.paseo/data")).toEqual({ error: expect.stringMatching(/empties it/) });
    expect(checkTarget("/run/sandbox/source/x")).toEqual({ error: expect.stringMatching(/\/run\/sandbox\/source/) });
    expect(checkTarget("/run")).toEqual({ error: expect.stringMatching(/\/run\/sandbox\/source/) });
  });

  it("refuses targets on, inside or above the sandbox's skills folders", () => {
    expect(checkTarget("/home/agent/.claude/skills")).toEqual({ error: expect.stringMatching(/\/home\/agent\/\.claude\/skills, where the sandbox's skills/) });
    expect(checkTarget("/home/agent/.agents/skills/mine")).toEqual({ error: expect.stringMatching(/\/home\/agent\/\.agents\/skills/) });
    expect(checkTarget("/home/agent/.claude")).toEqual({ error: expect.stringMatching(/\/home\/agent\/\.claude\/skills/) });
    expect(checkTarget("/home/agent/.claude/agents")).toEqual({ target: "/home/agent/.claude/agents" });
    expect(checkTarget("/home/agent/.agents/skills-old")).toEqual({ target: "/home/agent/.agents/skills-old" });
  });

  it("tells inside from a sibling with the same prefix", () => {
    expect(isInside("/a/b", "/a")).toBe(true);
    expect(isInside("/ab", "/a")).toBe(false);
    expect(overlaps("/a", "/a/b")).toBe(true);
    expect(overlaps("/a/c", "/a/b")).toBe(false);
  });
});

describe("folders a VM gets (checkFolder)", () => {
  it("accepts an existing folder and gives its canonical path", () => {
    const libs = dir("libs");
    symlinkSync(libs, join(root, "libs-link"));
    expect(checkFolder(join(root, "libs-link"), paths)).toBe(libs);
  });

  it("refuses what is not an absolute, existing folder sbx can parse", () => {
    writeFileSync(join(root, "file"), "");
    expect(() => checkFolder(join(root, "missing"), paths)).toThrow(/does not exist/);
    expect(() => checkFolder(join(root, "file"), paths)).toThrow(/is not a folder/);
    expect(() => checkFolder("libs", paths)).toThrow(/not an absolute path/);
    expect(() => checkFolder(dir("a:b"), paths)).toThrow(/colon/);
  });

  it("refuses /, the home itself, and anything inside or holding the plugin's state, Paseo's home or sbx's", () => {
    expect(() => checkFolder("/", paths)).toThrow(/root folder/);
    expect(() => checkFolder(join(root, "home"), paths)).toThrow(/your home folder/);
    expect(() => checkFolder(dir("state", "paseo-sbx", "hosts", "staging"), paths)).toThrow(/is inside the plugin's state/);
    expect(() => checkFolder(join(root, "state"), paths)).toThrow(/holds the plugin's state/);
    expect(() => checkFolder(dir("home", ".paseo", "x"), paths)).toThrow(/Paseo's home/);
    expect(() => checkFolder(dir("home", ".sbx"), paths)).toThrow(/sbx's own state/);
    expect(() => checkFolder(dir("home", ".config", "com.docker.sandboxes"), paths)).toThrow(/sbx's own state/);
    // A folder holding the home holds the plugin's state too.
    expect(() => checkFolder(root, paths)).toThrow(/holds/);
  });

  it("is not fooled by a symlink into a forbidden folder", () => {
    const hosts = dir("state", "paseo-sbx", "hosts");
    symlinkSync(hosts, join(root, "innocent"));
    expect(() => checkFolder(join(root, "innocent"), paths)).toThrow(/is the plugin's state/);
    symlinkSync(dir("state", "paseo-sbx", "hosts", "staging"), join(root, "innocent-staging"));
    expect(() => checkFolder(join(root, "innocent-staging"), paths)).toThrow(/is inside the plugin's state/);
  });

  it("compares with the forbidden folders' canonical paths, when they are reached through a symlink", () => {
    const real = dir("volume", "paseo");
    symlinkSync(real, join(root, "home", ".paseo"));
    expect(() => checkFolder(real, paths)).toThrow(/Paseo's home/);
    expect(canonicalPath(join(root, "home", ".paseo", "not-yet"))).toBe(join(real, "not-yet"));
  });
});

describe("workspace folders (inspectFolder)", () => {
  it("takes a folder outside git, a repository with no commit and a detached HEAD", async () => {
    const multi = dir("multi");
    repo(join(multi, "api"));
    expect(await inspectFolder(multi)).toEqual({ root: multi, branch: null, uncommitted: 0, git: false, gitDir: null });
    const fresh = repo(join(root, "fresh"), false);
    expect(await inspectFolder(fresh)).toMatchObject({ root: fresh, branch: "main", git: true, gitDir: null });
    const detached = repo(join(root, "detached"));
    git(detached, "checkout", "-q", "--detach");
    expect(await inspectFolder(detached)).toMatchObject({ root: detached, branch: null, git: true });
    expect(await inspectFolder(dir("detached", "sub"))).toMatchObject({ root: detached });
  });

  it("runs no filter the repository configures (a VM may have set them)", async () => {
    const folder = repo(join(root, "filtered"));
    const marker = join(root, "filter-ran");
    git(folder, "config", "filter.x.clean", `sh -c 'touch ${marker}; cat'`);
    writeFileSync(join(folder, ".gitattributes"), "* filter=x\n");
    writeFileSync(join(folder, "README.md"), "changed\n");
    expect(await inspectFolder(folder)).toMatchObject({ root: folder, git: true, uncommitted: 0 });
    expect(existsSync(marker)).toBe(false);
  });

  it("fails, rather than calling a repository a plain folder, when git cannot answer", async () => {
    const folder = repo(join(root, "any"));
    const path = process.env.PATH;
    process.env.PATH = dir("no-git");
    try {
      await expect(inspectFolder(folder)).rejects.toThrow(/cannot tell whether .* is in a git repository/);
    } finally {
      process.env.PATH = path;
    }
  });

  it("reads git's \"not a git repository\" in any language", async () => {
    const plain = dir("plain");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const fake = join(dir("fake-git"), "git");
    writeFileSync(fake, `#!/bin/sh\nif [ "$LC_ALL" != C ]; then echo "fatal: não é um repositório git" >&2; exit 128; fi\nexec ${real} "$@"\n`);
    chmodSync(fake, 0o755);
    const path = process.env.PATH;
    const lcAll = process.env.LC_ALL;
    process.env.PATH = `${dir("fake-git")}:${path}`;
    process.env.LC_ALL = "pt_BR.UTF-8";
    try {
      expect(await inspectFolder(plain)).toMatchObject({ root: plain, git: false });
    } finally {
      process.env.PATH = path;
      if (lcAll === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = lcAll;
    }
  });

  it("refuses a .git file pointing at a repository that does not name the folder back", async () => {
    const other = repo(join(root, "other"));
    const forged = dir("forged");
    writeFileSync(join(forged, ".git"), `gitdir: ${join(other, ".git")}\n`);
    await expect(inspectFolder(forged)).rejects.toThrow(`${forged}'s .git leads to ${join(other, ".git")}, which does not name ${forged} back`);
    // The way out does not tell anyone to repair a .git they did not make (that would make it pass).
    await expect(inspectFolder(forged)).rejects.toThrow(/if you did not make this \.git yourself, do not use this folder; only if it is a worktree of that repository you moved/);
    // Another worktree's git folder of a real repository names that worktree, not this folder.
    git(other, "worktree", "add", "-q", join(root, "other-wt"), "-b", "wt");
    writeFileSync(join(forged, ".git"), `gitdir: ${join(other, ".git", "worktrees", "other-wt")}\n`);
    await expect(inspectFolder(forged)).rejects.toThrow(/does not name .* back as its working tree/);
  });

  it("takes a submodule, whose git folder names it back", async () => {
    const lib = repo(join(root, "lib"));
    const parent = repo(join(root, "parent"));
    git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    expect(await inspectFolder(join(parent, "lib"))).toMatchObject({ root: join(parent, "lib"), git: true, gitDir: join(parent, ".git", "modules", "lib") });
  });

  it("finds a worktree's git folder outside it", async () => {
    const main = repo(join(root, "lone"));
    git(main, "worktree", "add", "-q", join(root, "lone-wt"), "-b", "wt");
    expect(await externalGitDir(main)).toBeNull();
    expect(await inspectFolder(join(root, "lone-wt"))).toMatchObject({ root: join(root, "lone-wt"), branch: "wt", git: true, gitDir: join(main, ".git") });
  });
});

describe("extra folders (planMounts)", () => {
  const plan = (mounts: Parameters<typeof planMounts>[0]["mounts"], options: { mode?: "clone" | "direct"; primary?: string; gitDir?: string | null } = {}) =>
    planMounts({ mode: options.mode ?? "direct", primary: options.primary ?? join(root, "multi"), gitDir: options.gitDir ?? null, mounts, paths });

  beforeEach(() => {
    dir("multi", "api");
    dir("libs");
    dir("docs");
  });

  it("records each extra canonical, with its normalised path in the sandbox", () => {
    expect(
      plan([
        { path: join(root, "libs"), readOnly: true },
        { path: join(root, "docs"), target: "/work/docs/" },
      ]),
    ).toEqual({
      mounts: [
        { path: join(root, "libs"), target: null, readOnly: true },
        { path: join(root, "docs"), target: "/work/docs", readOnly: false },
      ],
      gitDir: null,
      extraGitDirs: [],
    });
    // A target equal to the host path is the default.
    expect(plan([{ path: join(root, "libs"), target: `${join(root, "libs")}/` }]).mounts).toEqual([{ path: join(root, "libs"), target: null, readOnly: false }]);
  });

  it("refuses an extra that is, holds or is inside the workspace folder", () => {
    expect(() => plan([{ path: join(root, "multi") }])).toThrow(/is the workspace folder/);
    expect(() => plan([{ path: join(root, "multi", "api") }])).toThrow(/is inside the workspace folder/);
    const app = dir("project", "app");
    expect(() => plan([{ path: join(root, "project") }], { mode: "clone", primary: app })).toThrow(/holds the workspace folder .*such as \.env/);
  });

  it("refuses the same folder twice, even through a symlink, and two extras at one path", () => {
    symlinkSync(join(root, "libs"), join(root, "libs-link"));
    expect(() => plan([{ path: join(root, "libs") }, { path: join(root, "libs-link") }])).toThrow(/listed twice/);
    expect(() => plan([{ path: join(root, "libs"), target: "/work/a" }, { path: join(root, "docs"), target: "/work/a/" }])).toThrow(/cannot both be mounted at \/work\/a/);
    // Nor one inside the other in the sandbox: a target in a target, or in another's own path.
    expect(() => plan([{ path: join(root, "libs"), target: "/work/a" }, { path: join(root, "docs"), target: "/work/a/sub" }])).toThrow(/\/work\/a\/sub overlaps \/work\/a, where .*libs is mounted/);
    expect(() => plan([{ path: join(root, "libs") }, { path: join(root, "docs"), target: join(root, "libs", "sub") }])).toThrow(/overlaps .*libs, where .*libs is mounted/);
  });

  it("refuses an extra inside another, in either order, read-only or not, wherever either is mounted", () => {
    const outer = join(root, "libs");
    const inner = dir("libs", "shared");
    for (const [first, second] of [
      [{ path: outer, target: "/proj" }, { path: inner, readOnly: true }],
      [{ path: inner, readOnly: true }, { path: outer, target: "/proj" }],
      [{ path: outer, readOnly: true }, { path: inner }],
      [{ path: inner }, { path: outer, readOnly: true, target: "/proj" }],
    ]) {
      expect(() => plan([first, second])).toThrow(/overlaps .*another extra folder: the VM would reach one through the other/);
    }
  });

  it("refuses paths in the sandbox over the workspace, the plugin's state, B's home or the git folder", () => {
    expect(() => plan([{ path: join(root, "libs"), target: join(root, "multi", "libs") }])).toThrow(/overlaps the workspace folder/);
    expect(() => plan([{ path: join(root, "libs"), target: paths.paseoRuntime }])).toThrow(/overlaps the plugin's state/);
    expect(() => plan([{ path: join(root, "libs"), target: "/home/agent/.paseo/libs" }])).toThrow(/empties it/);
    expect(() => plan([{ path: join(root, "libs"), target: "relative" }])).toThrow(/its path in the sandbox relative must be an absolute path/);
    const gitDir = join(root, "lone", ".git");
    dir("lone", ".git");
    expect(() => plan([{ path: join(root, "libs"), target: gitDir }], { gitDir })).toThrow(/git folder/);
  });

  it("refuses the git folder, or a folder in it, as an extra other than writable at its own path", () => {
    const gitDir = dir("lone", ".git");
    dir("lone", ".git", "hooks");
    expect(plan([{ path: gitDir }], { gitDir })).toEqual({ mounts: [{ path: gitDir, target: null, readOnly: false }], gitDir: null, extraGitDirs: [] });
    expect(() => plan([{ path: gitDir, readOnly: true }], { gitDir })).toThrow(/is the repository's git folder/);
    expect(() => plan([{ path: gitDir, target: "/work/git" }], { gitDir })).toThrow(/is the repository's git folder/);
    expect(() => plan([{ path: join(gitDir, "hooks"), target: "/work/hooks" }], { gitDir })).toThrow(/is inside the repository's git folder/);
  });

  it("leaves the git folder to a writable extra that mounts it at its own path", () => {
    const gitDir = dir("lone", ".git");
    expect(plan([{ path: join(root, "lone") }], { gitDir }).gitDir).toBeNull();
    expect(plan([{ path: join(root, "lone"), readOnly: true }], { gitDir }).gitDir).toBe(gitDir);
    expect(plan([], { gitDir }).gitDir).toBe(gitDir);
    expect(() => plan([{ path: join(root, "lone"), target: "/work/lone" }], { gitDir })).not.toThrow();
  });

  it("gives sbx the workspace, the extras, the git folder, the runtime and the profiles folder, and checks the same", () => {
    const planned = {
      mounts: [{ path: "/l", target: null, readOnly: true }, { path: "/d", target: "/work/d", readOnly: false }, { path: "/e", target: "/work/e", readOnly: true }],
      gitDir: "/g/.git",
      extraGitDirs: [{ path: "/w/.git", readOnly: false }, { path: "/v/.git", readOnly: true }],
    };
    expect(workspaceArgs("/p", planned, "/rt", "/pr")).toEqual([
      "/p", "/l:ro", "/d:/work/d", "/e:/work/e:ro", "/g/.git", "/w/.git", "/v/.git:ro", "/rt:ro", "/pr:/home/agent/.paseo-sbx/profiles:ro",
    ]);
    // Nothing at the shared skills folders: Codex, Pi and Antigravity all read `.agents/skills`.
    const skills = [{ path: "/pr", target: "/home/agent/.paseo-sbx/profiles", readOnly: true }];
    expect(requestedMounts("direct", "/p", planned, "/rt", "/pr")).toEqual([
      { path: "/p", target: null, readOnly: false },
      ...planned.mounts,
      { path: "/g/.git", target: null, readOnly: false },
      { path: "/w/.git", target: null, readOnly: false },
      { path: "/v/.git", target: null, readOnly: true },
      { path: "/rt", target: null, readOnly: true },
      ...skills,
    ]);
    expect(requestedMounts("clone", "/st", { mounts: [], gitDir: null, extraGitDirs: [] }, "/rt", "/pr")).toEqual([{ path: "/rt", target: null, readOnly: true }, ...skills]);
  });

  it("refuses an extra that targets the skills folders, the profiles mount or an agent's skills link", () => {
    expect(() => plan([{ path: join(root, "libs"), target: "/home/agent/.claude/skills" }])).toThrow(/where the sandbox's skills or rules are mounted/);
    for (const target of ["/home/agent/.paseo-sbx", "/home/agent/.paseo-sbx/profiles/x", "/home/agent/.codex", "/home/agent/.codex/skills", "/home/agent/.gemini/config/skills", "/home/agent/.pi/agent", "/home/agent/.claude/rules", "/home/agent/.claude/rules/x", "/home/agent/.gemini/GEMINI.md", "/home/agent/.gemini"]) {
      expect(() => plan([{ path: join(root, "libs"), target }])).toThrow(/where the sandbox's skills or rules are mounted or linked/);
    }
    // Next to them is fine: Codex's own `.system` skills, Antigravity's settings.
    expect(() => plan([{ path: join(root, "libs"), target: "/home/agent/.codex/skills/mine" }])).not.toThrow();
    expect(() => plan([{ path: join(root, "libs"), target: "/home/agent/.gemini/antigravity-cli" }])).not.toThrow();
  });
});

describe("extra worktrees' git folders", () => {
  let main: string;
  let wt: string;
  let wt2: string;

  beforeEach(() => {
    main = repo(join(root, "repo"));
    wt = join(root, "repo-wt");
    wt2 = join(root, "repo-wt2");
    git(main, "worktree", "add", "-q", wt, "-b", "wt");
    git(main, "worktree", "add", "-q", wt2, "-b", "wt2");
    dir("multi");
  });

  const plan = async (mounts: Parameters<typeof planMounts>[0]["mounts"], options: { mode?: "clone" | "direct"; primary?: string; gitDir?: string | null } = {}) =>
    planMounts({ mode: options.mode ?? "direct", primary: options.primary ?? join(root, "multi"), gitDir: options.gitDir ?? null, mounts, paths, worktrees: await worktreeGitDirs(mounts) });

  it("finds the git folder of an extra that is a worktree's top, and of no other", async () => {
    dir("repo-wt", "sub");
    const forged = dir("forged");
    writeFileSync(join(forged, ".git"), `gitdir: ${join(main, ".git", "worktrees", "repo-wt")}\n`);
    const found = await worktreeGitDirs([{ path: wt }, { path: join(wt, "sub") }, { path: main }, { path: dir("plain") }, { path: forged }, { path: join(root, "nowhere") }]);
    // A folder inside a worktree, the main one, a plain folder, a forged .git and a missing path: none.
    expect([...found]).toEqual([[wt, join(main, ".git")]]);
  });

  it("mounts it once, with the extra's mode, read-write when any extra needing it is", async () => {
    expect((await plan([{ path: wt }])).extraGitDirs).toEqual([{ path: join(main, ".git"), readOnly: false }]);
    expect((await plan([{ path: wt, readOnly: true }])).extraGitDirs).toEqual([{ path: join(main, ".git"), readOnly: true }]);
    expect((await plan([{ path: wt, readOnly: true }, { path: wt2, readOnly: true }])).extraGitDirs).toEqual([{ path: join(main, ".git"), readOnly: true }]);
    expect((await plan([{ path: wt, readOnly: true }, { path: wt2, target: "/work/wt2" }])).extraGitDirs).toEqual([{ path: join(main, ".git"), readOnly: false }]);
  });

  it("leaves it to what already mounts it at its own path, writable as needed", async () => {
    // The direct workspace holding it, the workspace's own git folder, an extra holding it.
    expect((await plan([{ path: wt }], { primary: main })).extraGitDirs).toEqual([]);
    expect((await plan([{ path: wt }], { primary: wt2, gitDir: join(main, ".git") })).extraGitDirs).toEqual([]);
    expect((await plan([{ path: wt }, { path: main }])).extraGitDirs).toEqual([]);
    expect((await plan([{ path: wt, readOnly: true }, { path: main, readOnly: true }])).extraGitDirs).toEqual([]);
    // A clone-mode VM never reaches the workspace's repository: its worktree goes without, as before.
    expect((await plan([{ path: wt }], { mode: "clone", primary: main })).extraGitDirs).toEqual([]);
    // Another repository's worktree in clone mode gets it.
    expect((await plan([{ path: wt }], { mode: "clone" })).extraGitDirs).toEqual([{ path: join(main, ".git"), readOnly: false }]);
  });

  it("refuses what would hide or split it, and leaves it read-only inside a read-only extra", async () => {
    // Inside a read-only extra while a writable worktree needs it: left as that extra mounts it, as before.
    expect((await plan([{ path: wt }, { path: main, readOnly: true }])).extraGitDirs).toEqual([]);
    await expect(plan([{ path: wt }, { path: dir("libs"), target: join(main, ".git", "x") }])).rejects.toThrow(/mounted with it, overlaps .*\.git\/x, where .*libs is mounted/);
  });

  it("names it among a host's folders that are gone", () => {
    const missing = missingFolders({ mode: "clone", source: main, mounts: [], gitDir: null, extraGitDirs: [{ path: join(root, "gone", ".git"), readOnly: true }] });
    expect(missing).toEqual([{ path: join(root, "gone", ".git"), problem: `${join(root, "gone", ".git")} (the git folder of an extra worktree, which Recreate leaves out once gone) is gone`, extra: true }]);
  });
});

describe("mount verification with paths in the sandbox", () => {
  it("expects each mount at its path in the sandbox, or its own path", () => {
    const requested = [
      { path: "/p", target: null, readOnly: false },
      { path: "/lone", target: "/work/lone", readOnly: false },
      { path: "/libs", readOnly: true },
    ];
    expect(
      mountProblems(
        [
          { host_path: "/p", container_target: "/p", read_only: false },
          { host_path: "/lone", container_target: "/work/lone", read_only: false },
          { host_path: "/libs", container_target: "/libs", read_only: true },
        ],
        requested,
      ),
    ).toEqual([]);
    expect(
      mountProblems(
        [
          { host_path: "/p", container_target: "/p", read_only: false },
          { host_path: "/lone", container_target: "/lone", read_only: false },
          { host_path: "/libs", container_target: "/libs", read_only: false },
        ],
        requested,
      ),
    ).toEqual(["/lone is mounted at /lone", "/libs is mounted writable"]);
  });

  it("matches a folder asked at two targets by path and target, each with its mode", () => {
    const requested = [
      { path: "/rt", readOnly: true },
      { path: "/sk", target: "/home/agent/.claude/skills", readOnly: true },
      { path: "/sk", target: "/home/agent/.agents/skills", readOnly: true },
    ];
    const rt = { host_path: "/rt", container_target: "/rt", read_only: true };
    const claude = { host_path: "/sk", container_target: "/home/agent/.claude/skills", read_only: true };
    const agents = { host_path: "/sk", container_target: "/home/agent/.agents/skills", read_only: true };
    expect(mountProblems([rt, claude, agents], requested)).toEqual([]);
    // One of the two missing.
    expect(mountProblems([rt, claude], requested)).toEqual(["/sk is not mounted at /home/agent/.agents/skills"]);
    // Neither.
    expect(mountProblems([rt], requested)).toEqual(["/sk is not mounted"]);
    // One writable: its mode, at its target, and writable where it was not asked to be.
    expect(mountProblems([rt, claude, { ...agents, read_only: false }], requested)).toEqual([
      "/sk is mounted writable at /home/agent/.agents/skills",
      "/sk is mounted writable",
    ]);
    // A third, unasked target (sbx mangling one), and the asked one missing.
    expect(mountProblems([rt, claude, { ...agents, container_target: "/home/agent/.agents/skills.0" }], requested)).toEqual([
      "/sk is mounted at /home/agent/.agents/skills.0",
    ]);
    // sbx's own store at a skills path (`--skills off` ignored) is caught, read-only or not.
    expect(mountProblems([rt, claude, agents, { host_path: "/store", container_target: "/home/agent/.claude/skills", read_only: true }], requested)).toEqual([
      "/store is mounted at /home/agent/.claude/skills, where /sk was asked",
    ]);
    // Elsewhere and read-only, it passes (as the clone's source does).
    expect(mountProblems([rt, claude, agents, { host_path: "/store", container_target: "/run/sandbox/source", read_only: true }], requested)).toEqual([]);
  });
});

describe("records", () => {
  it("reads a record from before workspace modes as a clone-mode host with no extra folder", () => {
    const old = { name: "paseo-host-app-0123abcd", source: "/s", branch: "main", staging: "/st", port: 1, registrationId: null, serverId: null, state: "active", error: null, createdAt: 1 };
    expect(hostRecordSchema.parse(old)).toMatchObject({ mode: "clone", mounts: [], gitDir: null, staging: "/st", branch: "main" });
    mkdirSync(paths.recordsDir, { recursive: true });
    writeFileSync(join(paths.recordsDir, `${old.name}.json`), JSON.stringify(old));
    expect(readRecord(paths, old.name)).toMatchObject({ mode: "clone", mounts: [], gitDir: null });
  });

  it("lists the folders a host mounts that are gone", () => {
    const here = dir("here");
    const record = { mode: "direct" as const, source: join(root, "gone"), mounts: [{ path: here, target: null, readOnly: false }, { path: join(root, "away"), target: "/w", readOnly: true }], gitDir: join(root, "git") };
    const missing = missingFolders(record);
    expect(missing).toEqual([
      { path: join(root, "gone"), problem: `${join(root, "gone")} (its workspace folder) is gone`, extra: false },
      { path: join(root, "away"), problem: `${join(root, "away")} (an extra folder) is gone`, extra: true },
      { path: join(root, "git"), problem: `${join(root, "git")} (its repository's git folder) is gone`, extra: false },
    ]);
    const extras = missingFolders({ ...record, mode: "clone", gitDir: null });
    expect(missingMessage(extras)).toBe(`${join(root, "away")} (an extra folder) is gone: put it back, or Recreate the host without it`);
    // Recreate cannot leave out the workspace folder nor the git folder.
    expect(missingMessage(missing.slice(2), "put it back and Start it")).toMatch(/: put it back and Start it, or remove the host$/);
    // A path that is there but no longer a folder is not called gone.
    writeFileSync(join(root, "away"), "");
    expect(missingFolders({ ...record, mode: "clone", gitDir: null })[0]?.problem).toBe(`${join(root, "away")} (an extra folder) is not a folder`);
    // Nor one swapped for a symlink to another folder: the recorded path was canonical.
    rmSync(join(root, "away"));
    symlinkSync(here, join(root, "away"));
    expect(missingFolders({ ...record, mode: "clone", gitDir: null })[0]?.problem).toBe(`${join(root, "away")} (an extra folder) now leads to ${here}`);
  });
});
