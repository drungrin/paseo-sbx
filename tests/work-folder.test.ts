import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostRecordSchema, templateSchema } from "../shared/hosts";
import { projectSchema, REPO_NAME_PATTERN, saveProjectRpc, workFetchCommand } from "../shared/projects";
import { checkTarget, GUEST_SOURCES, GUEST_WORKSPACES } from "../shared/workspace";
import { makeMirror, mirrorPath, removeMirrors } from "../server/hosts/mirrors";
import { hostRules } from "../server/hosts/network";
import { hostPaths, type HostPaths } from "../server/hosts/paths";
import { listProjects, readProject, readProjects, removeProject, saveProject } from "../server/hosts/projects";
import { repositoriesOf } from "../server/hosts/repository";
import { hostSbxEnv } from "../server/hosts/sbx";
import { cloneStaging } from "../server/hosts/staging";
import {
  CHECK_SCRIPT,
  CLONE_SCRIPT,
  cloneInput,
  cloneRemotes,
  extEscape,
  extUrl,
  fetchCommand,
  fetchWorkCommits,
  makeWorkFolder,
  removeTree,
  removeWorkFolder,
  workFolderOf,
  writeExtWrapper,
} from "../server/hosts/work-folder";
import { missingFolders, planMounts, projectFolders, requestedMounts, workspaceArgs } from "../server/hosts/workspace";

let root: string;
let paths: HostPaths;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-work-")));
  paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: "/tmp" }, join(root, "home"));
});
afterEach(async () => {
  // A test that failed halfway may leave a folder at mode 000.
  await removeTree(root);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

function makeRepo(dir: string, file = "README.md"): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, file), "hello\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function config(repo: string, key: string): string[] {
  try {
    return git(repo, "config", "--local", "--get-all", key).split("\n");
  } catch {
    return [];
  }
}

describe("mirrors", () => {
  it("copies a repository bare, with every branch and its network remotes without credentials", async () => {
    const repo = makeRepo(join(root, "app"));
    git(repo, "branch", "feature");
    git(repo, "remote", "add", "origin", "https://user:tok3n@github.com/acme/app.git");
    git(repo, "remote", "set-url", "--add", "--push", "origin", "git@github.com:acme/app.git");
    git(repo, "remote", "add", "local", "/srv/elsewhere/app");
    git(repo, "remote", "add", "paseo-source", "https://example.com/x.git");
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    const dest = mirrorPath(paths, "paseo-host-x-1", "app");
    const made = await makeMirror("app", repo, join(repo, ".git"), dest);
    expect(made).toBe(dest);
    expect(git(dest, "rev-parse", "--is-bare-repository")).toBe("true");
    expect(git(dest, "for-each-ref", "--format=%(refname)", "refs/heads/").split("\n").sort()).toEqual(["refs/heads/feature", "refs/heads/main"]);
    expect(config(dest, "remote.origin.url")).toEqual(["https://github.com/acme/app.git"]);
    expect(config(dest, "remote.origin.pushurl")).toEqual(["git@github.com:acme/app.git"]);
    // A local path and the mirror's own remote name are not copied.
    expect(config(dest, "remote.local.url")).toEqual([]);
    expect(config(dest, "remote.paseo-source.url")).toEqual([]);
    expect(readFileSync(join(dest, "config"), "utf8")).not.toContain("tok3n");
    expect(existsSync(join(dest, ".env"))).toBe(false);
    // No template: no sample hooks.
    expect(existsSync(join(dest, "hooks"))).toBe(false);
  });

  it("copies a worktree from its repository's common git folder, with the worktree's branch", async () => {
    const main = makeRepo(join(root, "beta"));
    git(main, "worktree", "add", "-q", "-b", "feat", join(root, "beta-wt"));
    const wt = join(root, "beta-wt");
    writeFileSync(join(wt, "work.txt"), "on feat\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "feat work");
    const dest = mirrorPath(paths, "paseo-host-x-1", "beta");
    await makeMirror("beta", wt, join(main, ".git"), dest);
    expect(git(dest, "rev-parse", "refs/heads/feat")).toBe(git(wt, "rev-parse", "HEAD"));
  });

  it("refuses a mirror that is already there, and Remove takes them all", async () => {
    const repo = makeRepo(join(root, "app"));
    const dest = mirrorPath(paths, "paseo-host-x-1", "app");
    await makeMirror("app", repo, join(repo, ".git"), dest);
    await expect(makeMirror("app", repo, join(repo, ".git"), dest)).rejects.toThrow(/already exists/);
    await removeMirrors(paths, "paseo-host-x-1");
    expect(existsSync(join(paths.mirrorsDir, "paseo-host-x-1"))).toBe(false);
    // The repository itself is untouched.
    expect(git(repo, "rev-parse", "--verify", "main")).toMatch(/^[0-9a-f]{40}$/);
  });

  it("leaves the staging clone's remote copying as it was", async () => {
    const repo = makeRepo(join(root, "app"));
    git(repo, "remote", "add", "origin", "https://user:tok3n@github.com/acme/app.git");
    git(repo, "remote", "set-url", "--add", "origin", "https://mirror.example/acme/app.git");
    git(repo, "remote", "add", "local", "/srv/app");
    git(repo, "remote", "set-url", "--add", "--push", "local", "https://push.example/app.git");
    const dest = join(root, "staging", "app");
    await cloneStaging({ root: repo, branch: "main", uncommitted: 0 }, "main", dest);
    expect(config(dest, "remote.origin.url")).toEqual(["https://github.com/acme/app.git", "https://mirror.example/acme/app.git"]);
    // A push URL whose remote has no network URL goes with it.
    expect(config(dest, "remote.local.pushurl")).toEqual([]);
  });
});

/** The clone script with its VM paths moved under `base`, as `sh` on this host runs it. */
function localScript(script: string, base: string): string {
  return script.replaceAll(GUEST_WORKSPACES, join(base, "workspaces")).replaceAll(GUEST_SOURCES, join(base, "sources"));
}

function runScript(script: string, input: string): string {
  return execFileSync("sh", ["-c", script], { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

describe("clone script", () => {
  let vm: string;
  let mirror: string;

  beforeEach(async () => {
    const repo = makeRepo(join(root, "app"));
    git(repo, "branch", "develop");
    git(repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    git(repo, "remote", "set-url", "--add", "--push", "origin", "git@github.com:acme/app.git");
    git(repo, "remote", "add", "upstream", "https://github.com/up/app.git");
    vm = join(root, "vm");
    mkdirSync(join(vm, "workspaces"), { recursive: true });
    mirror = await makeMirror("app", repo, join(repo, ".git"), join(vm, "sources", "app.git"));
  });

  it("clones into a temporary folder, sets remotes, upstream and the new branch, then renames it", async () => {
    const input = await cloneInput({ name: "app", base: "develop", newBranch: "feat/x", mirror });
    expect(input).toBe(
      [
        "app",
        "develop",
        "feat/x",
        "origin",
        "url origin https://github.com/acme/app.git",
        "url upstream https://github.com/up/app.git",
        "push origin git@github.com:acme/app.git",
        "",
      ].join("\n"),
    );
    // A folder left over by an interrupted clone is replaced.
    mkdirSync(join(vm, "workspaces", ".paseo-tmp-app", "junk"), { recursive: true });
    runScript(localScript(CLONE_SCRIPT, vm), input);
    const clone = join(vm, "workspaces", "app");
    expect(existsSync(join(vm, "workspaces", ".paseo-tmp-app"))).toBe(false);
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/x");
    expect(config(clone, "remote.paseo-source.url")).toEqual([mirror]);
    expect(config(clone, "remote.origin.url")).toEqual(["https://github.com/acme/app.git"]);
    expect(config(clone, "remote.origin.pushurl")).toEqual(["git@github.com:acme/app.git"]);
    expect(config(clone, "remote.upstream.url")).toEqual(["https://github.com/up/app.git"]);
    // The base tracks the network origin, never the read-only copy; the new branch tracks nothing.
    expect(config(clone, "branch.develop.remote")).toEqual(["origin"]);
    expect(config(clone, "branch.develop.merge")).toEqual(["refs/heads/develop"]);
    expect(config(clone, "branch.feat/x.remote")).toEqual([]);
  });

  it("leaves the base without an upstream when the source has no network origin", async () => {
    const other = makeRepo(join(root, "lib"));
    const libMirror = await makeMirror("lib", other, join(other, ".git"), join(vm, "sources", "lib.git"));
    const input = await cloneInput({ name: "lib", base: "main", newBranch: null, mirror: libMirror });
    expect(input).toBe("lib\nmain\n\n\n");
    runScript(localScript(CLONE_SCRIPT, vm), input);
    const clone = join(vm, "workspaces", "lib");
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(config(clone, "branch.main.remote")).toEqual([]);
  });

  it("does nothing when the repository is there, in any form, and the check names one that is not a clone", async () => {
    const input = await cloneInput({ name: "app", base: "main", newBranch: null, mirror });
    runScript(localScript(CLONE_SCRIPT, vm), input);
    const clone = join(vm, "workspaces", "app");
    writeFileSync(join(clone, "dirty.txt"), "untracked\n");
    writeFileSync(join(clone, "README.md"), "changed\n");
    runScript(localScript(CLONE_SCRIPT, vm), input);
    expect(readFileSync(join(clone, "dirty.txt"), "utf8")).toBe("untracked\n");
    expect(readFileSync(join(clone, "README.md"), "utf8")).toBe("changed\n");
    // A folder the VM left without .git is kept, and named by the check.
    mkdirSync(join(vm, "workspaces", "lib"));
    writeFileSync(join(vm, "workspaces", "lib", "keep.txt"), "mine\n");
    runScript(localScript(CLONE_SCRIPT, vm), "lib\nmain\n\n\n");
    expect(readFileSync(join(vm, "workspaces", "lib", "keep.txt"), "utf8")).toBe("mine\n");
    expect(runScript(localScript(CHECK_SCRIPT, vm), "app\nlib\n")).toBe("lib\n");
  });

  it("fails fast on a base branch the mirror does not have, leaving no clone", async () => {
    expect(() => runScript(localScript(CLONE_SCRIPT, vm), "app\nnope\n\n\n")).toThrow();
    expect(existsSync(join(vm, "workspaces", "app"))).toBe(false);
  });

  it("gives the VM's clone only remotes the script can take as one value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(
        cloneRemotes("app", [
          { name: "origin", push: false, url: "https://github.com/a/b.git" },
          { name: "paseo-source", push: false, url: "https://x.example/a.git" },
          { name: "-x", push: false, url: "https://x.example/a.git" },
          { name: "spaced", push: false, url: "https://x.example/a b.git" },
          { name: "dash", push: false, url: "-oProxyCommand=evil:x" },
        ]).map((remote) => remote.name),
      ).toEqual(["origin"]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Fetch commits over ext::", () => {
  it("escapes every ext:: argument by git's rules", () => {
    expect(extEscape("a b%c")).toBe("a% b%%c");
    expect(extUrl("/st ate/bin/sbx-ext", "paseo-host-a-1", "app")).toBe("ext::/st% ate/bin/sbx-ext exec -i paseo-host-a-1 git-upload-pack /workspaces/app");
  });

  it("runs the host's git without global config, hooks or the caller's git variables, forced into the mirror's sandbox refs", () => {
    const before = process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_ALLOW_PROTOCOL = "https";
    try {
      const { args, env } = fetchCommand(paths, "/m/app.git", "ext::x");
      expect(args).toEqual([
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "transfer.fsckObjects=true",
        "-c",
        "protocol.ext.allow=always",
        "-C",
        "/m/app.git",
        "fetch",
        "--quiet",
        "--prune",
        "--no-tags",
        "--no-write-fetch-head",
        "ext::x",
        "+refs/heads/*:refs/remotes/sandbox/*",
      ]);
      expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(env.GIT_ALLOW_PROTOCOL).toBeUndefined();
      expect(env.XDG_STATE_HOME).toBe(paths.sbxStateLink);
    } finally {
      if (before === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
      else process.env.GIT_ALLOW_PROTOCOL = before;
    }
  });

  it("writes a wrapper that runs sbx on the instance with its arguments as they are", () => {
    const file = writeExtWrapper(paths);
    expect(file).toBe(join(paths.root, "bin", "sbx-ext"));
    const text = readFileSync(file, "utf8");
    expect(text).toContain(`XDG_STATE_HOME='${hostSbxEnv(paths, {}).XDG_STATE_HOME}'`);
    expect(text.trim().split("\n").at(-1)).toBe('exec sbx "$@"');
  });

  it("brings the VM's branches into the mirror, following an amend and a deleted branch", async () => {
    // A "VM": a folder whose repository the fake wrapper serves, as `sbx exec -i <vm> git-upload-pack /workspaces/<name>` does.
    const vm = join(root, "vm");
    const repo = makeRepo(join(root, "app"));
    const mirror = await makeMirror("app", repo, join(repo, ".git"), join(root, "mir ror", "app.git"));
    const clone = join(vm, "workspaces", "app");
    mkdirSync(join(vm, "workspaces"), { recursive: true });
    git(root, "clone", "-q", mirror, clone);
    git(clone, "checkout", "-q", "-b", "feat");
    writeFileSync(join(clone, "a.txt"), "1\n");
    git(clone, "add", ".");
    git(clone, "commit", "-qm", "one");
    const wrapperDir = join(root, "wrap 100%");
    mkdirSync(wrapperDir);
    const wrapper = join(wrapperDir, "fake sbx");
    // $1 exec, $2 -i, $3 vm, $4 git-upload-pack, $5 path in the VM.
    writeFileSync(wrapper, `#!/bin/sh\n[ "$1 $2 $3 $4" = "exec -i paseo-host-a-1 git-upload-pack" ] || exit 9\nexec git-upload-pack "${vm}$5"\n`, { mode: 0o755 });
    const fetch = () => {
      const { args, env } = fetchCommand(paths, mirror, extUrl(wrapper, "paseo-host-a-1", "app"));
      execFileSync("git", args, { env, encoding: "utf8" });
    };
    fetch();
    expect(git(mirror, "rev-parse", "refs/remotes/sandbox/feat")).toBe(git(clone, "rev-parse", "HEAD"));
    git(clone, "commit", "-q", "--amend", "-m", "one, amended");
    fetch();
    expect(git(mirror, "rev-parse", "refs/remotes/sandbox/feat")).toBe(git(clone, "rev-parse", "HEAD"));
    git(clone, "checkout", "-q", "main");
    git(clone, "branch", "-q", "-D", "feat");
    fetch();
    expect(git(mirror, "for-each-ref", "--format=%(refname)", "refs/remotes/sandbox/")).toBe("refs/remotes/sandbox/main");
    // The mirror's own branches are left as they were.
    expect(git(mirror, "for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/main");
    expect(workFetchCommand(mirror, "paseo-host-a-1")).toBe(`git fetch '${mirror}' '+refs/remotes/sandbox/*:refs/remotes/paseo-host-a-1/*'`);
  });
});

describe("Fetch commits' failure", () => {
  let path: string | undefined;
  beforeEach(() => {
    path = process.env.PATH;
  });
  afterEach(() => {
    process.env.PATH = path;
  });

  it("says why the VM could not be read, in sbx's own words", async () => {
    const repo = makeRepo(join(root, "app"));
    const mirror = await makeMirror("app", repo, join(repo, ".git"), mirrorPath(paths, "paseo-host-a-1", "app"));
    const bin = join(root, "fake-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sbx"), `#!/bin/sh\necho "sandbox paseo-host-a-1 is not running" >&2\nexit 1\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    await expect(
      fetchWorkCommits(paths, "paseo-host-a-1", [{ name: "app", source: repo, gitDir: join(repo, ".git"), repository: repo, base: "main", newBranch: null, mirror }]),
    ).rejects.toThrow("cannot fetch app's branches from the VM (/workspaces/app): sandbox paseo-host-a-1 is not running");
  });

  it("fetches the other repositories when one fails, and names both", async () => {
    const repoA = makeRepo(join(root, "a"));
    const repoB = makeRepo(join(root, "b"));
    const mirrorA = await makeMirror("a", repoA, join(repoA, ".git"), mirrorPath(paths, "paseo-host-a-1", "a"));
    const mirrorB = await makeMirror("b", repoB, join(repoB, ".git"), mirrorPath(paths, "paseo-host-a-1", "b"));
    // The "VM": a's clone is broken, b's is served.
    const vm = join(root, "vm");
    mkdirSync(join(vm, "workspaces"), { recursive: true });
    git(root, "clone", "-q", mirrorB, join(vm, "workspaces", "b"));
    const bin = join(root, "fake-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sbx"), `#!/bin/sh\n[ "$5" = /workspaces/a ] && { echo "a is broken" >&2; exit 1; }\nexec git-upload-pack "${vm}$5"\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    const repo = (name: string, source: string, mirror: string) => ({ name, source, gitDir: join(source, ".git"), repository: source, base: "main", newBranch: null, mirror });
    await expect(fetchWorkCommits(paths, "paseo-host-a-1", [repo("a", repoA, mirrorA), repo("b", repoB, mirrorB)])).rejects.toThrow(
      /cannot fetch a's branches from the VM \(\/workspaces\/a\): a is broken; fetched all the same: b \(git fetch/,
    );
    expect(git(mirrorB, "rev-parse", "refs/remotes/sandbox/main")).toBe(git(repoB, "rev-parse", "main"));
  });

  it("gives the whole fetch one time budget: a VM that hangs is not waited for again on each repository", async () => {
    const repoA = makeRepo(join(root, "a"));
    const repoB = makeRepo(join(root, "b"));
    const mirrorA = await makeMirror("a", repoA, join(repoA, ".git"), mirrorPath(paths, "paseo-host-a-1", "a"));
    const mirrorB = await makeMirror("b", repoB, join(repoB, ".git"), mirrorPath(paths, "paseo-host-a-1", "b"));
    const bin = join(root, "fake-bin");
    mkdirSync(bin);
    const tried = join(root, "tried");
    writeFileSync(join(bin, "sbx"), `#!/bin/sh\necho "$5" >> '${tried}'\nexec sleep 30\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    const repo = (name: string, source: string, mirror: string) => ({ name, source, gitDir: join(source, ".git"), repository: source, base: "main", newBranch: null, mirror });
    const started = Date.now();
    await expect(fetchWorkCommits(paths, "paseo-host-a-1", [repo("a", repoA, mirrorA), repo("b", repoB, mirrorB)], undefined, 1500)).rejects.toThrow(
      /cannot fetch a's branches .*; out of time \(2 s\): b not fetched/,
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(readFileSync(tried, "utf8")).toBe("/workspaces/a\n");
  });
});

describe("removing a work folder", () => {
  it("removes a folder at mode 000 and links, never what a link leads to", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    const folder = makeWorkFolder(paths, "paseo-host-a-1");
    expect(folder).toBe(workFolderOf(paths, "paseo-host-a-1"));
    mkdirSync(join(folder, "app", "locked", "deep"), { recursive: true });
    writeFileSync(join(folder, "app", "locked", "deep", "f.txt"), "x\n");
    chmodSync(join(folder, "app", "locked", "deep"), 0o000);
    chmodSync(join(folder, "app", "locked"), 0o000);
    symlinkSync(outside, join(folder, "link-out"));
    symlinkSync("/", join(folder, "link-root"));
    symlinkSync(join(outside, "keep.txt"), join(folder, "app", "file-out"));
    await removeWorkFolder(paths, "paseo-host-a-1");
    expect(existsSync(folder)).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
    // Gone already is fine.
    await expect(removeWorkFolder(paths, "paseo-host-a-1")).resolves.toBeUndefined();
  });

  it("removes a link given as the folder itself, not its target", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    mkdirSync(paths.workDir, { recursive: true });
    symlinkSync(outside, workFolderOf(paths, "paseo-host-a-1"));
    await removeWorkFolder(paths, "paseo-host-a-1");
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
  });

  it("refuses to make a work folder that is already there", () => {
    makeWorkFolder(paths, "paseo-host-a-1");
    expect(() => makeWorkFolder(paths, "paseo-host-a-1")).toThrow(/EEXIST/);
  });
});

const workRepo = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  source: `/src/${name}`,
  gitDir: `/src/${name}/.git`,
  repository: `git:/src/${name}/.git`,
  base: "main",
  newBranch: null,
  mirror: `/state/mirrors/vm/${name}.git`,
  ...over,
});

describe("records and schemas", () => {
  const base = {
    name: "paseo-host-app-0123abcd",
    source: "/src/app",
    branch: "main",
    staging: null,
    port: 40123,
    registrationId: null,
    serverId: null,
    state: "active",
    error: null,
    createdAt: 1,
  };

  it("reads a record from before the work mode as before, and keeps a work-folder one", () => {
    expect(hostRecordSchema.parse(base)).toMatchObject({ mode: "clone", project: null, workFolder: null, openRepo: null });
    const work = {
      ...base,
      mode: "work",
      project: { id: "p-abcdef", name: "Shop", repos: [workRepo("a"), workRepo("b", { newBranch: "feat" })] },
      workFolder: "/state/work/vm",
      openRepo: "a",
    };
    const parsed = hostRecordSchema.parse(JSON.parse(JSON.stringify(work)));
    expect(parsed).toMatchObject(work);
    expect(hostRecordSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it("never lets a template store the work mode", () => {
    const template = { id: "t-abcdef", name: "T", agents: ["claude"], createdAt: 1, updatedAt: 1 };
    expect(templateSchema.parse({ ...template, mode: "direct" }).mode).toBe("direct");
    expect(() => templateSchema.parse({ ...template, mode: "work" })).toThrow();
  });

  it("names a project's repositories safely, each once", () => {
    for (const good of ["app", "App_2", "a.b-c", "9lives"]) expect(REPO_NAME_PATTERN.test(good)).toBe(true);
    for (const bad of [".hidden", "-opt", "a/b", "..", "a b", "", "x".repeat(65), ".paseo-tmp-a"]) expect(REPO_NAME_PATTERN.test(bad)).toBe(false);
    const project = { id: "p-abcdef", name: "Shop", createdAt: 1, updatedAt: 1 };
    expect(() => projectSchema.parse({ ...project, repos: [{ name: "a", path: "/x", branch: "main" }, { name: "a", path: "/y", branch: "main" }] })).toThrow(/two repositories are named a/);
    expect(() => saveProjectRpc.input.parse({ name: "Shop", repos: [] })).toThrow();
  });
});

describe("projects", () => {
  it("saves a project with each repository's top folder and branch, lists, renames and removes it", async () => {
    const app = makeRepo(join(root, "app"));
    mkdirSync(join(app, "sub"));
    const lib = makeRepo(join(root, "lib"));
    git(lib, "branch", "develop");
    let now = 10;
    const saved = await saveProject(paths, { name: " Shop ", repos: [{ name: "app", path: join(app, "sub") }, { name: "lib", path: lib, branch: "develop" }] }, () => now++);
    expect(saved).toMatchObject({ name: "Shop", repos: [{ name: "app", path: app, branch: "main" }, { name: "lib", path: lib, branch: "develop" }], createdAt: 10, updatedAt: 10 });
    expect(listProjects(paths)).toEqual([saved]);
    await expect(saveProject(paths, { name: "shop", repos: [{ name: "app", path: app }] })).rejects.toThrow(/a project named Shop already exists/);
    const renamed = await saveProject(paths, { id: saved.id, name: "Shop 2", repos: saved.repos }, () => now++);
    expect(renamed).toMatchObject({ id: saved.id, name: "Shop 2", createdAt: 10, updatedAt: 11 });
    expect(removeProject(paths, saved.id)).toBe(true);
    expect(readProject(paths, saved.id)).toBeNull();
    expect(removeProject(paths, saved.id)).toBe(false);
  });

  it("refuses a folder outside git, a branch the repository lacks, and an unknown id", async () => {
    const app = makeRepo(join(root, "app"));
    const plain = join(root, "plain");
    mkdirSync(plain);
    await expect(saveProject(paths, { name: "P", repos: [{ name: "plain", path: plain }] })).rejects.toThrow(/plain: .* is not a git repository/);
    await expect(saveProject(paths, { name: "P", repos: [{ name: "app", path: app, branch: "nope" }] })).rejects.toThrow(/app: .* has no branch nope/);
    await expect(saveProject(paths, { id: "p-000000", name: "P", repos: [{ name: "app", path: app }] })).rejects.toThrow(/no project p-000000/);
    expect(listProjects(paths)).toEqual([]);
  });

  it("refuses a repository in the plugin's state before any git runs in it", async () => {
    // A work folder's clone, which a VM writes: its own clean filter would run on this host.
    const inState = makeRepo(join(paths.root, "work", "paseo-host-a-1", "app"));
    const marker = join(root, "filter-ran");
    git(inState, "config", "filter.evil.clean", `touch '${marker}'; cat`);
    writeFileSync(join(inState, ".gitattributes"), "* filter=evil\n");
    writeFileSync(join(inState, "README.md"), "changed\n");
    await expect(saveProject(paths, { name: "P", repos: [{ name: "app", path: inState }] })).rejects.toThrow(/app: .* is inside the plugin's state/);
    // One that holds the state (dotfiles at the home) is the user's own config: taken.
    const home = makeRepo(join(root, "dotfiles-home"));
    const holder = hostPaths({ XDG_STATE_HOME: join(home, ".local", "state"), XDG_RUNTIME_DIR: "/tmp" }, join(root, "home"));
    await expect(saveProject(holder, { name: "Dotfiles", repos: [{ name: "home", path: home }] })).resolves.toMatchObject({ name: "Dotfiles" });
    expect(existsSync(marker)).toBe(false);
    expect(listProjects(paths)).toEqual([]);
    // Paseo's home (where its worktrees are) is no VM's to write: taken.
    const inPaseo = makeRepo(join(paths.paseoHome, "worktrees", "app"));
    await expect(saveProject(paths, { name: "Paseo worktree", repos: [{ name: "app", path: inPaseo }] })).resolves.toMatchObject({ name: "Paseo worktree" });
  });

  it("names a project file that cannot be read, and lists the others", async () => {
    const app = makeRepo(join(root, "app"));
    const saved = await saveProject(paths, { name: "Shop", repos: [{ name: "app", path: app }] });
    const broken = join(paths.root, "projects", "p-broken1.json");
    writeFileSync(broken, "{ not json");
    expect(() => readProject(paths, "p-broken1")).toThrow(`project p-broken1 cannot be read (${broken})`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(listProjects(paths)).toEqual([saved]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("project p-broken1 cannot be read"));
      // projects.list names it beside the others, so it does not vanish without a word.
      expect(readProjects(paths)).toEqual({ projects: [saved], unreadable: [{ id: "p-broken1", error: expect.stringContaining("project p-broken1 cannot be read") }] });
    } finally {
      warn.mockRestore();
    }
  });
});

describe("work-folder mounts", () => {
  const work = "/state/work/vm";

  it("refuses an extra over a project repository or its git folder, and a path in the VM over /workspaces or the mirrors", () => {
    const app = makeRepo(join(root, "app"));
    const wt = join(root, "app-wt");
    git(app, "worktree", "add", "-q", "-b", "feat", wt);
    const reserved = projectFolders({ repos: [workRepo("app", { source: wt, gitDir: join(app, ".git") }), workRepo("lib", { source: join(root, "lib"), gitDir: join(root, "lib", ".git") })] });
    expect(reserved.map((folder) => folder.path)).toEqual([wt, join(app, ".git"), join(root, "lib")]);
    const plan = (mounts: { path: string; target?: string }[]) => planMounts({ mode: "work", primary: work, gitDir: null, mounts, paths, reserved });
    expect(() => plan([{ path: wt }])).toThrow(/is the project's repository app/);
    expect(() => plan([{ path: app }])).toThrow(/holds the git folder of the project's repository app/);
    const docs = join(root, "docs");
    mkdirSync(docs);
    expect(() => plan([{ path: docs, target: "/workspaces/docs" }])).toThrow(/overlaps \/workspaces/);
    expect(() => plan([{ path: docs, target: "/run/paseo-sbx" }])).toThrow(/overlaps \/run\/paseo-sbx\/sources/);
    expect(plan([{ path: docs, target: "/docs" }]).mounts).toEqual([{ path: docs, target: "/docs", readOnly: false }]);
    // Clone and direct modes take /workspaces as before.
    expect(planMounts({ mode: "clone", primary: app, gitDir: null, mounts: [{ path: docs, target: "/workspaces/docs" }], paths }).mounts).toHaveLength(1);
    expect("target" in checkTarget("/workspaces/docs")).toBe(true);
  });

  it("refuses an extra worktree whose git folder is a project repository's", async () => {
    const app = makeRepo(join(root, "app"));
    const wt = join(root, "app-wt");
    git(app, "worktree", "add", "-q", "-b", "feat", wt);
    const { worktreeGitDirs } = await import("../server/hosts/workspace");
    const mounts = [{ path: wt }];
    expect(() =>
      planMounts({ mode: "work", primary: work, gitDir: null, mounts, paths, worktrees: new Map([[wt, join(app, ".git")]]), reserved: projectFolders({ repos: [workRepo("app", { source: app, gitDir: join(app, ".git") })] }) }),
    ).toThrow(/overlaps the project's repository app/);
    expect(await worktreeGitDirs(mounts)).toEqual(new Map([[wt, join(app, ".git")]]));
  });

  it("mounts the work folder at its own path and at /workspaces, and each mirror read-only", () => {
    const planned = { mounts: [], gitDir: null, extraGitDirs: [] };
    const mirrors = [{ name: "a", path: "/state/mirrors/vm/a.git" }];
    expect(workspaceArgs(work, planned, "/rt", "/pr", mirrors)).toEqual([work, `${work}:/workspaces`, "/state/mirrors/vm/a.git:/run/paseo-sbx/sources/a.git:ro", "/rt:ro", "/pr:/home/agent/.paseo-sbx/profiles:ro"]);
    expect(requestedMounts("work", work, planned, "/rt", "/pr", mirrors).slice(0, 3)).toEqual([
      { path: work, target: null, readOnly: false },
      { path: work, target: "/workspaces", readOnly: false },
      { path: "/state/mirrors/vm/a.git", target: "/run/paseo-sbx/sources/a.git", readOnly: true },
    ]);
    // Clone mode as before.
    expect(workspaceArgs("/staging/app", planned, "/rt", "/pr")).toEqual(["/staging/app", "/rt:ro", "/pr:/home/agent/.paseo-sbx/profiles:ro"]);
  });

  it("says when the work folder or a mirror is gone", () => {
    const folder = makeWorkFolder(paths, "vm");
    const missing = missingFolders({ mode: "work", source: "/src/a", mounts: [], gitDir: null, workFolder: folder, project: { id: "p-abcdef", name: "P", repos: [workRepo("a", { mirror: join(root, "gone.git") })] } });
    expect(missing).toEqual([{ path: join(root, "gone.git"), problem: `${join(root, "gone.git")} (its copy of a) is gone`, extra: false }]);
  });
});

describe("network rules of a work-folder host", () => {
  it("are every repository's, once each", async () => {
    const rules: Record<string, string[]> = { "git:/a": ["github.com", "npmjs.org"], "git:/b": ["npmjs.org", "pypi.org"] };
    expect(await hostRules(["git:/a", "git:/b", "git:/a"], (key) => rules[key] ?? [])).toEqual(["github.com", "npmjs.org", "pypi.org"]);
    expect(await hostRules(["git:/a"], async (key) => rules[key])).toEqual(["github.com", "npmjs.org"]);
    const record = { name: "vm", repository: "git:/a", source: "/a", project: { id: "p-abcdef", name: "P", repos: [workRepo("a", { repository: "git:/a" }), workRepo("b", { repository: "git:/b" })] } };
    expect(await repositoriesOf(paths, record)).toEqual(["git:/a", "git:/b"]);
    expect(await repositoriesOf(paths, { ...record, project: null })).toEqual(["git:/a"]);
  });
});
