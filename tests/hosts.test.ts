import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../shared/hosts";
import { daemonArgs, GUEST_CONFIG, HostDaemons, prepareGuest, readGuestPassword, type Spawner } from "../server/hosts/daemon";
import { installGateway, readGateway } from "../server/hosts/gateway";
import { registerHostHandlers, startHostRuntime } from "../server/hosts/handlers";
import { ensureInstance, globalAllows, parsePolicyRules } from "../server/hosts/instance";
import { mountProblems } from "../server/hosts/mounts";
import { ensurePaseoLink, findPaseoInstall } from "../server/hosts/paseo-install";
import { hostPaths, type HostPaths } from "../server/hosts/paths";
import { createHost, hostConnection, hostLabel, removeHost, startHost, type HostDeps, type HostsApi } from "../server/hosts/provision";
import { hostName, isHostName, listRecords, readRecord, writeRecord } from "../server/hosts/records";
import { hostSbxEnv, type SbxResult, type SbxRunner } from "../server/hosts/sbx";
import { cloneStaging, inspectSource, isNetworkUrl } from "../server/hosts/staging";

let root: string;
let paths: HostPaths;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-hosts-")));
  paths = hostPaths({ XDG_STATE_HOME: join(root, "state") }, join(root, "home"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function gitRun(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  gitRun(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "hello\n");
  gitRun(dir, "add", ".");
  gitRun(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
}

const ok = (stdout = "", stderr = ""): SbxResult => ({ code: 0, stdout, stderr });

function record(overrides: Partial<HostRecord> = {}): HostRecord {
  return {
    name: "paseo-host-app-0123abcd",
    source: "/src/app",
    branch: "main",
    staging: join(paths.stagingDir, "paseo-host-app-0123abcd"),
    port: 40123,
    registrationId: null,
    serverId: null,
    gatewayPlaceholder: null,
    gatewayBaseUrl: null,
    state: "active",
    error: null,
    createdAt: 1,
    ...overrides,
  };
}

describe("sbx environment", () => {
  it("isolates the instance's state, config and cache and drops credentials", () => {
    const env = hostSbxEnv(paths, { PATH: "/bin", PASEO_PASSWORD: "secret", GH_TOKEN: "t", HOME: "/h", XDG_CACHE_HOME: "/shared" });
    expect(env.XDG_STATE_HOME).toBe(paths.sbxState);
    expect(env.XDG_CONFIG_HOME).toBe(paths.sbxConfig);
    expect(env.XDG_CACHE_HOME).toBe(paths.sbxCache);
    expect(env.PASEO_PASSWORD).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/bin");
  });
});

describe("instance policy", () => {
  const rules = (extra: object[] = []) =>
    JSON.stringify({
      rules: [
        { id: "default-fs-read-allow-all", scope: "global", resource_type: "filesystem:read", decision: "allow", resources: ["**"] },
        { id: "default-deny-all", scope: "global", resource_type: "network", decision: "deny", resources: ["**"] },
        ...extra,
      ],
    });

  it("initializes a new instance deny-all", async () => {
    const calls: string[][] = [];
    let initialized = false;
    const run: SbxRunner = async (args) => {
      calls.push(args);
      if (args[1] === "init") {
        initialized = true;
        return ok();
      }
      return initialized ? ok(rules()) : { code: 1, stdout: "", stderr: "error: global network policy has not been initialized" };
    };
    await ensureInstance(run);
    expect(calls.map((args) => args.join(" "))).toEqual(["policy ls --json", "policy init deny-all", "policy ls --json"]);
  });

  it("refuses an instance with a global allow", async () => {
    const run: SbxRunner = async () =>
      ok(rules([{ id: "x", scope: "global", resource_type: "network", decision: "allow", resources: ["app.example.com"] }]));
    await expect(ensureInstance(run)).rejects.toThrow(/global allow rules.*app\.example\.com/);
  });

  it("refuses an instance without a global deny", async () => {
    const run: SbxRunner = async () => ok(JSON.stringify({ rules: [] }));
    await expect(ensureInstance(run)).rejects.toThrow(/does not deny by default/);
  });

  it("ignores sandbox-scoped and filesystem allows", () => {
    const parsed = parsePolicyRules(
      rules([{ id: "s", scope: "sandbox:x", resource_type: "network", decision: "allow", resources: ["**"] }]),
    );
    expect(globalAllows(parsed)).toEqual([]);
  });
});

describe("mount verification", () => {
  const link = "/state/hosts/paseo-runtime";

  it("accepts the requested read-only mount and sbx's own read-only mounts", () => {
    expect(
      mountProblems(
        [
          { host_path: link, container_target: link, read_only: true },
          { host_path: "/staging/x", container_target: "/run/sandbox/source", read_only: true },
          { host_path: "/sbx/agent-skills", container_target: "/run/sbx/skills-shared", read_only: true },
        ],
        [{ path: link, readOnly: true }],
      ),
    ).toEqual([]);
  });

  it("catches sbx 0.54 losing :ro and mangling the target", () => {
    const problems = mountProblems(
      [{ host_path: "/n/24.20.0", container_target: "/n/24.20o", read_only: false }],
      [{ path: "/n/24.20.0", readOnly: true }],
    );
    expect(problems).toEqual(
      expect.arrayContaining(["/n/24.20.0 is mounted at /n/24.20o", "/n/24.20.0 is mounted writable"]),
    );
  });

  it("catches a missing mount and any unrequested writable mount", () => {
    expect(mountProblems([{ host_path: "/home/u", container_target: "/home/u", read_only: false }], [{ path: link, readOnly: true }])).toEqual([
      `${link} is not mounted`,
      "/home/u is mounted writable",
    ]);
  });
});

describe("gateway", () => {
  function settings(env: Record<string, string>) {
    const dir = join(root, "claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ env }));
    return { CLAUDE_CONFIG_DIR: dir };
  }

  it("reads the host gateway and its token", () => {
    const env = settings({ ANTHROPIC_BASE_URL: "http://172.17.0.1:8317/", ANTHROPIC_AUTH_TOKEN: "sk-real" });
    expect(readGateway(env, root)).toEqual({
      baseUrl: "http://172.17.0.1:8317/",
      rule: "172.17.0.1:8317",
      secretHosts: ["172.17.0.1"],
      token: "sk-real",
    });
  });

  it("reaches a loopback gateway through host.docker.internal", () => {
    const gateway = readGateway(settings({ ANTHROPIC_BASE_URL: "http://127.0.0.1:4000" }), root);
    expect(gateway).toMatchObject({ baseUrl: "http://host.docker.internal:4000/", rule: "localhost:4000", token: null });
  });

  it("is null without a base URL or settings", () => {
    expect(readGateway(settings({ ANTHROPIC_AUTH_TOKEN: "x" }), root)).toBeNull();
    expect(readGateway({ CLAUDE_CONFIG_DIR: join(root, "none") }, root)).toBeNull();
  });

  it("passes the token on stdin only and returns the placeholder", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const run: SbxRunner = async (args, options) => {
      calls.push({ args, input: options?.input });
      return args[0] === "secret" ? ok("", "Saved custom secret\n  Generated placeholder:  sbx-cs-AbC123\n") : ok();
    };
    const placeholder = await installGateway(run, "sbx-1", {
      baseUrl: "http://172.17.0.1:8317/",
      rule: "172.17.0.1:8317",
      secretHosts: ["172.17.0.1"],
      token: "sk-real",
    });
    expect(placeholder).toBe("sbx-cs-AbC123");
    expect(calls[0].args).toEqual(["policy", "allow", "network", "--sandbox", "sbx-1", "172.17.0.1:8317"]);
    expect(calls[1].args).not.toContain("sk-real");
    expect(calls[1].input).toBe("sk-real");
  });
});

describe("staging clone", () => {
  it("keeps tracked files only, the chosen branch and network remotes", async () => {
    const repo = makeRepo(join(root, "app"));
    gitRun(repo, "branch", "feature");
    gitRun(repo, "remote", "add", "origin", "git@github.com:me/app.git");
    gitRun(repo, "remote", "add", "local", join(root, "bare.git"));
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    writeFileSync(join(repo, "README.md"), "changed\n");
    const source = await inspectSource(repo);
    expect(source).toMatchObject({ root: repo, branch: "main", uncommitted: 1 });
    const dest = join(root, "staging", "s");
    await cloneStaging(source, "feature", dest);
    expect(existsSync(join(dest, ".env"))).toBe(false);
    expect(readFileSync(join(dest, "README.md"), "utf8")).toBe("hello\n");
    expect(gitRun(dest, "branch", "--show-current")).toBe("feature");
    expect(gitRun(dest, "remote", "-v")).toBe(
      "origin\tgit@github.com:me/app.git (fetch)\norigin\tgit@github.com:me/app.git (push)",
    );
  });

  it("starts a worktree's clone on its branch", async () => {
    const repo = makeRepo(join(root, "app"));
    const worktree = join(root, "wt");
    gitRun(repo, "worktree", "add", "-q", worktree, "-b", "topic");
    expect(await inspectSource(worktree)).toMatchObject({ root: worktree, branch: "topic" });
  });

  it("refuses a directory that is not a git repository", async () => {
    mkdirSync(join(root, "plain"));
    await expect(inspectSource(join(root, "plain"))).rejects.toThrow(/not a git repository/);
  });

  it("tells network remotes from local paths", () => {
    expect(isNetworkUrl("https://github.com/a/b.git")).toBe(true);
    expect(isNetworkUrl("git@github.com:a/b.git")).toBe(true);
    expect(isNetworkUrl("/srv/b.git")).toBe(false);
    expect(isNetworkUrl("../b.git")).toBe(false);
    expect(isNetworkUrl("file:///srv/b.git")).toBe(false);
  });
});

describe("names and records", () => {
  it("names a sandbox host after its repository", () => {
    const name = hostName("/work/My Repo.v2", () => "deadbeef");
    expect(name).toBe("paseo-host-my-repo-v2-deadbeef");
    expect(isHostName(name)).toBe(true);
    expect(hostName(`/x/${"a".repeat(80)}`, () => "deadbeef").length).toBeLessThanOrEqual(63);
  });

  it("round-trips records and refuses other names", () => {
    writeRecord(paths, record());
    expect(readRecord(paths, "paseo-host-app-0123abcd")).toEqual(record());
    expect(() => readRecord(paths, "../x")).toThrow(/not a sandbox host/);
    writeFileSync(join(paths.recordsDir, "paseo-host-bad-0123abce.json"), "{");
    expect(listRecords(paths).map((entry) => entry.name)).toEqual(["paseo-host-app-0123abcd"]);
  });

  it("labels and connects", () => {
    expect(hostLabel("/work/app", "main")).toBe("sbx · app/main");
    expect(hostConnection(4100, "a+b")).toBe("ws://127.0.0.1:4100?password=a%2Bb");
  });
});

describe("B", () => {
  it("runs from the mounted install with nothing from this daemon's environment", () => {
    process.env.PASEO_SBX_TEST_SECRET = "leak-me";
    const args = daemonArgs(record({ gatewayBaseUrl: "http://172.17.0.1:8317/", gatewayPlaceholder: "sbx-cs-X" }), "/l/paseo-runtime");
    delete process.env.PASEO_SBX_TEST_SECRET;
    expect(args.slice(0, 5)).toEqual(["exec", "-e", "ANTHROPIC_BASE_URL=http://172.17.0.1:8317/", "-e", "ANTHROPIC_AUTH_TOKEN=sbx-cs-X"]);
    expect(args[5]).toBe("paseo-host-app-0123abcd");
    expect(args.at(-1)).toContain('export PATH="/l/paseo-runtime/bin:');
    expect(args.at(-1)).toContain("PASEO_RELAY_ENABLED=false");
    expect(args.join(" ")).not.toContain("leak-me");
  });

  it("starts B's home from scratch with its config on stdin", async () => {
    let seen: { args: string[]; input?: string } | null = null;
    await prepareGuest(async (args, options) => {
      seen = { args, input: options?.input };
      return ok();
    }, "s");
    expect(seen!.args.slice(0, 3)).toEqual(["exec", "-i", "s"]);
    expect(seen!.args.at(-1)).toContain('rm -rf "$HOME/.paseo"');
    expect(JSON.parse(seen!.input!)).toEqual(GUEST_CONFIG);
    expect(GUEST_CONFIG.pluginsEnabled).toBe(false);
  });

  it("refuses a malformed password", async () => {
    await expect(readGuestPassword(async () => ok("short\n"), "s")).rejects.toThrow(/malformed/);
    await expect(readGuestPassword(async () => ok("abcdefghijklmnopqrstuvwxyz12\n"), "s")).resolves.toBe("abcdefghijklmnopqrstuvwxyz12");
  });

  it("restarts B when it exits, until stopped", () => {
    vi.useFakeTimers();
    const children: EventEmitter[] = [];
    const spawner: Spawner = () => {
      const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn() });
      children.push(child);
      return child as never;
    };
    const daemons = new HostDaemons(spawner, "/l", () => undefined);
    daemons.start(record());
    daemons.start(record());
    expect(children).toHaveLength(1);
    children[0].emit("exit", 1);
    vi.advanceTimersByTime(1000);
    expect(children).toHaveLength(2);
    daemons.stop("paseo-host-app-0123abcd");
    children[1].emit("exit", null);
    vi.advanceTimersByTime(60_000);
    expect(children).toHaveLength(2);
  });
});

describe("Paseo install", () => {
  it("finds the install next to node and links it under a name sbx mounts correctly", () => {
    const install = join(root, "node", "24.20.0");
    mkdirSync(join(install, "bin"), { recursive: true });
    writeFileSync(join(install, "bin", "node"), "");
    mkdirSync(join(install, "lib", "node_modules", "@getpaseo", "cli", "bin"), { recursive: true });
    writeFileSync(join(install, "lib", "node_modules", "@getpaseo", "cli", "bin", "paseo"), "");
    expect(findPaseoInstall(join(install, "bin", "node"))).toBe(install);
    expect(() => findPaseoInstall(join(root, "nowhere", "bin", "node"))).toThrow();
    const link = ensurePaseoLink(paths, install);
    expect(link).toMatch(/paseo-runtime$/);
    expect(realpathSync(link)).toBe(install);
    ensurePaseoLink(paths, join(root, "node"));
    expect(realpathSync(link)).toBe(join(root, "node"));
  });
});

describe("provisioning", () => {
  let repo: string;
  let calls: string[][];
  let inspectMounts: object[];
  let hostsApi: HostsApi & { added: unknown[]; removed: string[]; status: string };
  let daemons: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; stopAll: ReturnType<typeof vi.fn>; isRunning: () => boolean };
  let deps: HostDeps;

  beforeEach(() => {
    repo = makeRepo(join(root, "app"));
    const install = join(root, "install");
    mkdirSync(install);
    calls = [];
    inspectMounts = [];
    const run: SbxRunner = async (args) => {
      calls.push(args);
      if (args[0] === "policy" && args[1] === "ls") {
        return ok(JSON.stringify({ rules: [{ id: "d", scope: "global", resource_type: "network", decision: "deny", resources: ["**"] }] }));
      }
      if (args[0] === "inspect") return ok(JSON.stringify({ host_mounts: inspectMounts }));
      if (args[0] === "secret") return ok("Generated placeholder:  sbx-cs-PH1");
      if (args[0] === "exec" && args.at(-1)?.startsWith("cat ")) return ok("abcdefghijklmnopqrstuv\n");
      return ok();
    };
    const fakeHosts = {
      added: [] as unknown[],
      removed: [] as string[],
      status: "online",
      async add(input: unknown) {
        fakeHosts.added.push(input);
        return { registrationId: "hst_1" };
      },
      async list() {
        return {
          self: { serverId: "srv_a", label: "a" },
          hosts: [{ registrationId: "hst_1", serverId: "srv_b", status: fakeHosts.status, error: null }],
        };
      },
      async remove(id: string) {
        fakeHosts.removed.push(id);
      },
      async update() {
        return {};
      },
    };
    hostsApi = fakeHosts as unknown as typeof hostsApi;
    daemons = { start: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), isRunning: () => false };
    deps = {
      paths,
      run,
      daemons: daemons as never,
      paseoInstall: () => install,
      readGateway: () => ({ baseUrl: "http://172.17.0.1:8317/", rule: "172.17.0.1:8317", secretHosts: ["172.17.0.1"], token: "sk-real" }),
      freePort: async () => 41234,
      waitHealthy: async () => undefined,
      onlineTimeoutMs: 1500,
    };
  });

  function nameOf(): string {
    return calls.find((args) => args[0] === "create")![3];
  }

  it("creates, verifies, starts and registers a sandbox host", async () => {
    inspectMounts = [{ host_path: paths.paseoLink, container_target: paths.paseoLink, read_only: true }];
    const created = await createHost(deps, hostsApi, { source: repo, memoryMiB: 2048 });
    const name = nameOf();
    const create = calls.find((args) => args[0] === "create")!;
    expect(create).toEqual(
      expect.arrayContaining(["--clone", "--static-mcp", "none", "-p", "127.0.0.1:41234:6767", "--memory", "2048m"]),
    );
    expect(create.slice(-3)).toEqual(["claude", join(paths.stagingDir, name), `${paths.paseoLink}:ro`]);
    expect(calls.flat()).not.toContain("sk-real");
    expect(hostsApi.added).toEqual([
      {
        connection: "ws://127.0.0.1:41234?password=abcdefghijklmnopqrstuv",
        label: "sbx · app/main",
        metadata: { "paseo-sbx.sandbox": name, "paseo-sbx.untrusted": "true" },
        sourceKey: name,
      },
    ]);
    expect(created.record).toMatchObject({
      name,
      state: "active",
      serverId: "srv_b",
      registrationId: "hst_1",
      gatewayPlaceholder: "sbx-cs-PH1",
    });
    expect(readRecord(paths, name)?.state).toBe("active");
    expect(daemons.start).toHaveBeenCalledOnce();
  });

  it("undoes everything when sbx mounts differently than asked", async () => {
    inspectMounts = [{ host_path: paths.paseoLink, container_target: "/mangled", read_only: false }];
    await expect(createHost(deps, hostsApi, { source: repo })).rejects.toThrow(/differently than asked/);
    const name = nameOf();
    expect(calls).toContainEqual(["rm", "-f", name]);
    expect(existsSync(join(paths.stagingDir, name))).toBe(false);
    expect(readRecord(paths, name)).toBeNull();
    expect(hostsApi.added).toEqual([]);
    expect(daemons.start).not.toHaveBeenCalled();
  });

  it("removes the registration when B never comes online", async () => {
    inspectMounts = [{ host_path: paths.paseoLink, container_target: paths.paseoLink, read_only: true }];
    hostsApi.status = "error";
    await expect(createHost(deps, hostsApi, { source: repo })).rejects.toThrow(/did not come online/);
    expect(hostsApi.removed).toEqual(["hst_1"]);
    expect(daemons.stop).toHaveBeenCalled();
    expect(calls.some((args) => args[0] === "secret" && args[1] === "rm")).toBe(true);
    expect(listRecords(paths)).toEqual([]);
  });

  it("removes and starts a recorded sandbox host", async () => {
    const staging = join(paths.stagingDir, "paseo-host-app-0123abcd");
    mkdirSync(staging, { recursive: true });
    writeRecord(paths, record({ registrationId: "hst_1", gatewayPlaceholder: "sbx-cs-PH1", state: "stopped" }));
    const started = await startHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(started.state).toBe("active");
    await removeHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(hostsApi.removed).toEqual(["hst_1"]);
    expect(calls).toContainEqual(["rm", "-f", "paseo-host-app-0123abcd"]);
    expect(existsSync(staging)).toBe(false);
    expect(listRecords(paths)).toEqual([]);
  });

  it("marks an interrupted creation failed and resumes active hosts at start", () => {
    writeRecord(paths, record({ name: "paseo-host-a-0000000a", state: "provisioning" }));
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active" }));
    startHostRuntime(deps);
    expect(readRecord(paths, "paseo-host-a-0000000a")?.state).toBe("failed");
    expect(daemons.start).toHaveBeenCalledTimes(1);
    expect(daemons.start.mock.calls[0][0].name).toBe("paseo-host-b-0000000b");
  });

  it("registers its RPCs", () => {
    const handled: string[] = [];
    registerHostHandlers({ handle: (contract: { name: string }) => handled.push(contract.name) } as never, deps);
    expect(handled).toEqual(["hosts.create", "hosts.list", "hosts.start", "hosts.remove"]);
  });
});

