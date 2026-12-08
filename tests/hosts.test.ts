import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, statSync, symlinkSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAPTURING_COMMITS, type HostRecord, type KubeSelection } from "../shared/hosts";
import { GUEST_PROFILES } from "../shared/workspace";
import { addSkills, syncSkills } from "../server/hosts/skills";
import { saveRule } from "../server/hosts/rules";
import { daemonArgs, GUEST_CONFIG, HostDaemons, prepareGuest, readGuestPassword, sbxSpawner, waitHealthy, withLastExit, type Spawner } from "../server/hosts/daemon";
import { gatewayRuleOf, pluginRulesOf, readGateway } from "../server/hosts/gateway";
import { blockedDestinations, changedKeys, checkAccess, reconcileSandboxRules, rulesApplyError, sandboxRules } from "../server/hosts/network";
import { bringUpHosts, reconcileNetwork, registerHostHandlers, startHostRuntime } from "../server/hosts/handlers";
import { cancelDockerSignIn, dockerSignInView, loginEnv, sbxLoginSpawner, startDockerSignIn, SIGN_IN_TIMEOUT_MS } from "../server/hosts/docker-signin";
import { listHostSecrets, removeHostSecret, setCustomSecret, setHostSecret } from "../server/hosts/secrets";
import { frontToken, hostCredentialsFile, readHostCredentials, writeHostCredentials } from "../server/hosts/credentials";
import { writeTemplate } from "../server/hosts/template-store";
import { addHostMcp, applyHostMcp, instanceEnv, listHostMcp, mcpApplyError, reconcileMcp, removeHostMcp, setHostMcp, staticMcp } from "../server/hosts/mcp";
import {
  applyInstanceSettings,
  DockerSignInNeeded,
  dockerSignedIn,
  INSTANCE_ENVIRONMENT,
  requireDockerSignIn,
  ensureInstance,
  globalAllows,
  instanceReady,
  instanceSecured,
  parsePolicyRules,
  setInstanceReady,
} from "../server/hosts/instance";
import { mountProblems } from "../server/hosts/mounts";
import { hostDetails, isPaseoPort, listedSandbox, publishHostPort, reservedPorts, unpublishHostPort } from "../server/hosts/dashboard";
import { ensureKubectlKit, KUBECTL } from "../server/hosts/kube-kit";
import { findPaseoInstall, syncPaseoRuntime, type RuntimeNode } from "../server/hosts/paseo-install";
import { nodeBuild, nodeDownload, type NodeRuntime } from "../server/hosts/node-runtime";
import { ensureSbxStateLink, hostPaths, type HostPaths } from "../server/hosts/paths";
import { HostObserver, ARCHIVE_GRACE_MS, PROBE_TIMEOUT_MS, type HostActivity } from "../server/hosts/observer";
import {
  cancelCreation,
  createHost,
  fetchHostCommits,
  prepareHost,
  hostConnection,
  hostLabel,
  recreateHost,
  removeHost,
  removeSandbox,
  startHost,
  stopHost,
  type CreateHostInput,
  type HostDeps,
  type HostsApi,
} from "../server/hosts/provision";
import { saveProject } from "../server/hosts/projects";
import { applyTemplate, saveTemplateFromHost } from "../server/hosts/templates";
import { CHECK_SCRIPT, CLONE_SCRIPT, removeTree } from "../server/hosts/work-folder";
import { hostName, isHostName, listRecords, readRecord, updateRecord, writeRecord } from "../server/hosts/records";
import { hostSbxEnv, sbxRunner, type RunOptions, type SbxResult, type SbxRunner } from "../server/hosts/sbx";
import { HostFronts } from "../server/hosts/kubernetes";
import type { KubernetesSettings } from "../shared/settings";
import { bindingsFile } from "../server/hosts/bindings";
import { CATALOG, catalogAgent, WORKLOAD } from "../shared/catalog";
import { checkBranchName, cloneStaging, inspectSource, isNetworkUrl, listBranches, remoteUrlForVm, saveSandboxCommits } from "../server/hosts/staging";

let root: string;
let paths: HostPaths;
/** Short, as the plugin's runtime folder is: sbx would not bind sockets under a long state link. */
let runtimeDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-sbx-hosts-")));
  runtimeDir = mkdtempSync("/tmp/r");
  paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: runtimeDir }, join(root, "home"));
});
afterEach(() => {
  vi.useRealTimers();
  // Module state: a test that fails halfway must not leave the next ones waiting or refused.
  setInstanceReady(Promise.resolve());
  rmSync(root, { recursive: true, force: true });
  rmSync(runtimeDir, { recursive: true, force: true });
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
const NO_PLUGIN_RULES = { gateway: null, front: null };

function record(overrides: Partial<HostRecord> = {}): HostRecord {
  return {
    name: "paseo-host-app-0123abcd",
    source: "/src/app",
    repository: null,
    branch: "main",
    mode: "clone",
    staging: join(paths.stagingDir, "paseo-host-app-0123abcd"),
    project: null,
    workFolder: null,
    openRepo: null,
    mounts: [],
    gitDir: null,
    extraGitDirs: [],
    port: 40123,
    workload: null,
    mix: [],
    agents: [],
    memoryMiB: null,
    cpus: null,
    registrationId: null,
    serverId: null,
    front: null,
    routes: [],
    access: [],
    kube: false,
    kubeAccess: null,
    gatewayPlaceholder: null,
    gatewayBaseUrl: null,
    gatewayRule: null,
    mcp: [],
    mcpLoaded: [],
    template: null,
    skills: null,
    profiles: null,
    skillsMount: "shared",
    ports: [],
    state: "active",
    step: null,
    recreating: false,
    workspaceId: null,
    error: null,
    createdAt: 1,
    ...overrides,
  };
}

describe("sbx environment", () => {
  it("isolates the instance's state, config and cache and drops credentials", () => {
    const env = hostSbxEnv(paths, {
      PATH: "/bin",
      PASEO_PASSWORD: "secret",
      GH_TOKEN: "t",
      HOME: "/h",
      XDG_CACHE_HOME: "/shared",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      SSH_AUTH_SOCK: "/run/user/1000/ssh-agent",
      SSH_AGENT_PID: "123",
    });
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.SSH_AGENT_PID).toBeUndefined();
    expect(env.XDG_STATE_HOME).toBe(paths.sbxStateLink);
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=${paths.noBus}`);
    expect(env.XDG_CONFIG_HOME).toBe(paths.sbxConfig);
    expect(env.XDG_CACHE_HOME).toBe(paths.sbxCache);
    expect(env.PASEO_PASSWORD).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/bin");
  });

  it("gives sbx a short link to the instance's state, made again when missing or wrong", () => {
    ensureSbxStateLink(paths);
    expect(realpathSync(paths.sbxStateLink)).toBe(paths.sbxState);
    expect(statSync(paths.sbxConfig).mode & 0o777).toBe(0o700);
    rmSync(paths.sbxStateLink);
    symlinkSync(root, paths.sbxStateLink);
    ensureSbxStateLink(paths);
    expect(realpathSync(paths.sbxStateLink)).toBe(paths.sbxState);
    rmSync(paths.sbxStateLink);
    ensureSbxStateLink(paths);
    expect(realpathSync(paths.sbxStateLink)).toBe(paths.sbxState);
  });

  it("refuses a state path sbx would bind through its shared link, and a path that is not its link", async () => {
    const long = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: join(root, "r".repeat(60)) }, join(root, "home"));
    expect(() => ensureSbxStateLink(long)).toThrow(/too long: sbx would share sockets/);
    const result = await sbxRunner(long, "true")([]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/too long/);
    writeFileSync(paths.sbxStateLink, "");
    expect(() => ensureSbxStateLink(paths)).toThrow(/is not the sandbox instance's state link/);
  });

  it("runs no sbx for a B when the state link is refused, and says why", async () => {
    writeFileSync(paths.sbxStateLink, "");
    const child = sbxSpawner(paths, "false")(["exec", "x"]);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(code).toBe(1);
    expect(stderr).toMatch(/state link: .* is not the sandbox instance's state link/);
  });

  it("logs why a B was not run on a refused state link", async () => {
    writeFileSync(paths.sbxStateLink, "");
    const logged: string[] = [];
    const daemons = new HostDaemons(sbxSpawner(paths, "false"), paths.paseoRuntime, (message) => logged.push(message));
    daemons.start(record());
    await vi.waitFor(() => expect(logged).toHaveLength(1));
    daemons.stopAll();
    expect(logged[0]).toMatch(/B exited \(code 1\).*is not the sandbox instance's state link/s);
  });

  it("keeps how B's last launch ended, its stderr included, for a wait that runs out", async () => {
    writeFileSync(paths.sbxStateLink, "");
    const daemons = new HostDaemons(sbxSpawner(paths, "false"), paths.paseoRuntime, () => undefined);
    expect(daemons.lastExit(record().name)).toBeNull();
    daemons.start(record());
    await vi.waitFor(() => expect(daemons.lastExit(record().name)).toMatch(/^B exited \(code 1\): .*is not the sandbox instance's state link/s));
    const timeout = new Error("B did not answer on 127.0.0.1:1 within 60 s (fetch failed)");
    expect((withLastExit(timeout, daemons.lastExit(record().name)) as Error).message).toMatch(/^B did not answer .*\(fetch failed\); B exited \(code 1\): /s);
    daemons.stopAll();
    // Anything else, or nothing known about B, is left as it is.
    expect(withLastExit(timeout, null)).toBe(timeout);
    const other = new Error("Cancelled");
    expect(withLastExit(other, "B exited (code 1)")).toBe(other);
  });

  it("calls back on Cancel only once sbx has exited", async () => {
    const script = join(root, "slow-sbx");
    const marker = join(root, "exited");
    // Takes a while to handle TERM, and leaves a mark as it exits.
    writeFileSync(script, `#!/bin/sh\ntrap 'sleep 0.3; touch "$1"; exit 1' TERM\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 });
    const controller = new AbortController();
    const running = sbxRunner(paths, script)([marker], { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const result = await running;
    expect(existsSync(marker)).toBe(true);
    expect(result.stderr).toMatch(/^cancelled;/);
  });

  it("says when sbx was cut by the timeout", async () => {
    const result = await sbxRunner(paths, "sleep")(["5"], { timeoutMs: 200 });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/^timed out after 0 s/);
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
      if (args[0] === "settings") return ok("false\n");
      if (args[1] === "init") {
        initialized = true;
        return ok();
      }
      return initialized ? ok(rules()) : { code: 1, stdout: "", stderr: "error: global network policy has not been initialized" };
    };
    await ensureInstance(run);
    expect(calls.map((args) => args.join(" "))).toEqual(["policy ls --json", "policy init deny-all", "policy ls --json"]);
  });

  /** An sbx whose settings remember what was set, with a few failures on demand. */
  function statefulSbx(initial: Record<string, string>) {
    const stored = new Map(Object.entries(initial));
    const state = { sandboxes: [] as object[], restartFails: false, failSet: null as string | null, ls: null as string | null, calls: [] as string[] };
    const run: SbxRunner = async (args) => {
      state.calls.push(args.join(" "));
      if (args[0] === "settings" && args[1] === "get") return ok(`${stored.get(args[2]) ?? ""}\n`);
      if (args[0] === "settings" && args[1] === "set") {
        if (args[2] === state.failSet) return { code: 1, stdout: "", stderr: "cannot write settings" };
        stored.set(args[2], args[3]);
        return ok();
      }
      if (args[0] === "ls") return ok(state.ls ?? JSON.stringify(state.sandboxes));
      if (args[0] === "daemon") return state.restartFails ? { code: 1, stdout: "", stderr: "sandboxd did not come back" } : ok();
      return ok();
    };
    return { run, stored, state };
  }

  const pending = () => join(root, "pending");

  it("keeps the user's SSH agent and browser out of the VMs: stops the running ones, writes, restarts", async () => {
    const sbx = statefulSbx({ "ssh.agentForwardingEnabled": "true", "browser.enabled": "false" });
    sbx.state.sandboxes = [
      { name: "paseo-host-a-0000000a", status: "running" },
      { name: "paseo-host-b-0000000b", status: "exited" },
    ];
    expect(await applyInstanceSettings(sbx.run, pending())).toBe(true);
    expect(sbx.state.calls).toEqual([
      "settings get ssh.agentForwardingEnabled",
      "settings get browser.enabled",
      "ls --json",
      "stop paseo-host-a-0000000a",
      "settings set ssh.agentForwardingEnabled false",
      "daemon restart",
    ]);
    expect(existsSync(pending())).toBe(false);
    sbx.state.calls.length = 0;
    expect(await applyInstanceSettings(sbx.run, pending())).toBe(false);
    expect(sbx.state.calls).toEqual(["settings get ssh.agentForwardingEnabled", "settings get browser.enabled"]);
  });

  it("restarts again after a failure between the first write and the restart", async () => {
    const sbx = statefulSbx({ "ssh.agentForwardingEnabled": "true", "browser.enabled": "true" });
    sbx.state.failSet = "browser.enabled";
    await expect(applyInstanceSettings(sbx.run, pending())).rejects.toThrow(/cannot write settings/);
    expect(sbx.stored.get("ssh.agentForwardingEnabled")).toBe("false");
    expect(existsSync(pending())).toBe(true);

    sbx.state.failSet = null;
    sbx.state.restartFails = true;
    await expect(applyInstanceSettings(sbx.run, pending())).rejects.toThrow(/did not come back/);
    expect(existsSync(pending())).toBe(true);

    // The stored values match now; only the marker says sandboxd still runs with the old ones.
    sbx.state.restartFails = false;
    sbx.state.calls.length = 0;
    expect(await applyInstanceSettings(sbx.run, pending())).toBe(true);
    expect(sbx.state.calls).toContain("daemon restart");
    expect(existsSync(pending())).toBe(false);
  });

  it("restarts a sandboxd started another way once, even with the settings right", async () => {
    const sbx = statefulSbx({ "ssh.agentForwardingEnabled": "false", "browser.enabled": "false" });
    sbx.state.sandboxes = [{ name: "paseo-host-a-0000000a", status: "running" }];
    const stamp = join(root, "stamp");
    expect(await applyInstanceSettings(sbx.run, pending(), stamp)).toBe(true);
    expect(sbx.state.calls).toEqual([
      "settings get ssh.agentForwardingEnabled",
      "settings get browser.enabled",
      "ls --json",
      "stop paseo-host-a-0000000a",
      "daemon restart",
    ]);
    expect(readFileSync(stamp, "utf8")).toBe(INSTANCE_ENVIRONMENT);
    expect(await applyInstanceSettings(sbx.run, pending(), stamp)).toBe(false);
    // A failed restart writes no stamp: the next start restarts again.
    rmSync(stamp);
    sbx.state.restartFails = true;
    await expect(applyInstanceSettings(sbx.run, pending(), stamp)).rejects.toThrow(/did not come back/);
    expect(existsSync(stamp)).toBe(false);
  });

  it("tells a missing Docker sign-in from other sbx failures", async () => {
    const answer = { current: { code: 1, stdout: "", stderr: "error: not signed in to Docker\n  try: sbx login" } as SbxResult };
    const run: SbxRunner = async () => answer.current;
    await expect(requireDockerSignIn(run)).rejects.toBeInstanceOf(DockerSignInNeeded);
    expect(await dockerSignedIn(run)).toBe(false);
    // Asked to restart with the settings wrong, it says what to do instead of sbx's own words.
    await expect(applyInstanceSettings(async (args) => (args[0] === "settings" ? ok("true") : answer.current), pending())).rejects.toThrow(
      /not signed in to Docker: sign it in on the New sandbox workspace screen/,
    );
    answer.current = { code: 1, stdout: "", stderr: "connection refused" };
    await expect(dockerSignedIn(run)).rejects.toThrow(/connection refused/);
    answer.current = ok("[]");
    expect(await dockerSignedIn(run)).toBe(true);
  });

  it("writes nothing on an sbx ls it cannot read", async () => {
    const sbx = statefulSbx({ "ssh.agentForwardingEnabled": "true", "browser.enabled": "false" });
    sbx.state.ls = JSON.stringify({ sandboxes: [] });
    await expect(applyInstanceSettings(sbx.run, pending())).rejects.toThrow(/unexpected format/);
    sbx.state.ls = "Update available\n[]";
    await expect(applyInstanceSettings(sbx.run, pending())).rejects.toThrow(/sbx ls --json returned invalid JSON: Update available/);
    expect(sbx.state.calls.filter((call) => call.startsWith("settings set") || call === "daemon restart")).toEqual([]);
  });

  it("holds creations until the instance is secured, and refuses them if it could not be", async () => {
    let secure!: () => void;
    setInstanceReady(new Promise<void>((resolve) => (secure = resolve)));
    const run: SbxRunner = async () => ok(rules());
    let done = false;
    const checking = ensureInstance(run).then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    secure();
    await checking;
    setInstanceReady(Promise.reject(new Error("sandboxd did not come back")));
    await expect(ensureInstance(run)).rejects.toThrow(/could not be secured \(sandboxd did not come back\)/);
  });

  it("tries again after a failed attempt", async () => {
    let attempts = 0;
    const secure = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("the keyring is locked");
    };
    setInstanceReady(secure(), secure);
    await expect(instanceReady()).rejects.toThrow(/keyring is locked/);
    await expect(instanceReady()).resolves.toBeUndefined();
    expect(attempts).toBe(2);
    expect(instanceSecured()).toBe(true);
  });

  it("refuses an instance with a global allow", async () => {
    const run: SbxRunner = async (args) =>
      args[0] === "settings"
        ? ok("false")
        : ok(rules([{ id: "x", scope: "global", resource_type: "network", decision: "allow", resources: ["app.example.com"] }]));
    await expect(ensureInstance(run)).rejects.toThrow(/global allow rules.*app\.example\.com/);
  });

  it("refuses an instance without a global deny", async () => {
    const run: SbxRunner = async (args) => (args[0] === "settings" ? ok("false") : ok(JSON.stringify({ rules: [] })));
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
    expect(readGateway(env, root)).toEqual({ baseUrl: "http://172.17.0.1:8317/", token: "sk-real" });
  });

  it("keeps a loopback gateway as it is: the host front calls it from this host", () => {
    const gateway = readGateway(settings({ ANTHROPIC_BASE_URL: "http://127.0.0.1:4000" }), root);
    expect(gateway).toEqual({ baseUrl: "http://127.0.0.1:4000/", token: null });
  });

  it("is null without a base URL or settings", () => {
    expect(readGateway(settings({ ANTHROPIC_AUTH_TOKEN: "x" }), root)).toBeNull();
    expect(readGateway({ CLAUDE_CONFIG_DIR: join(root, "none") }, root)).toBeNull();
  });

  it("refuses unreadable settings and a base URL that is not an http(s) URL", () => {
    const env = settings({});
    writeFileSync(join(env.CLAUDE_CONFIG_DIR, "settings.json"), "{");
    expect(() => readGateway(env, root)).toThrow(/not valid JSON/);
    expect(() => readGateway(settings({ ANTHROPIC_BASE_URL: "not a url" }), root)).toThrow(/not a URL/);
    expect(() => readGateway(settings({ ANTHROPIC_BASE_URL: "ftp://gw.example/" }), root)).toThrow(/not an http\(s\) URL/);
  });

  it("refuses a base URL with credentials", () => {
    expect(() => readGateway(settings({ ANTHROPIC_BASE_URL: "https://me:s3cret@gw.example:8443/" }), root)).toThrow(/ANTHROPIC_AUTH_TOKEN/);
  });
});

describe("network", () => {
  const listed = (rules: object[]) => JSON.stringify({ rules });
  const kit = {
    scope: "sandbox:s",
    resource_type: "network",
    decision: "allow",
    resources: ["api.anthropic.com:443", "deb.debian.org:80"],
    provenance: { created_via: "provisioned" },
  };
  const added = (resource: string, scope = "sandbox:s") => ({
    scope,
    resource_type: "network",
    decision: "allow",
    resources: [resource],
    provenance: { created_via: "added" },
  });

  it("tells the kit's, an old host's gateway, the front's and the repository's rules apart", () => {
    const rules = sandboxRules(
      listed([
        kit,
        added("172.17.0.1:8317"),
        added("localhost:47000"),
        added("registry.npmjs.org:443"),
        added("other.example", "sandbox:t"),
        { scope: "global", resource_type: "network", decision: "deny", resources: ["**"] },
      ]),
      "s",
      { gateway: "172.17.0.1:8317", front: "localhost:47000" },
    );
    expect(rules).toEqual([
      { resource: "api.anthropic.com:443", source: "kit" },
      { resource: "deb.debian.org:80", source: "kit" },
      { resource: "172.17.0.1:8317", source: "gateway" },
      { resource: "localhost:47000", source: "front" },
      { resource: "registry.npmjs.org:443", source: "repository" },
    ]);
  });

  it("never removes the host front's rule as a repository rule", async () => {
    const plugin = { gateway: null, front: "localhost:47000" };
    expect(sandboxRules(listed([added("localhost:47000"), added("x.example")]), "s", plugin)).toEqual([
      { resource: "localhost:47000", source: "front" },
      { resource: "x.example", source: "repository" },
    ]);
    const calls: string[] = [];
    const run: SbxRunner = async (args) => {
      calls.push(args.join(" "));
      return args[1] === "ls" ? ok(listed([added("localhost:47000"), added("x.example")])) : ok();
    };
    expect(await reconcileSandboxRules(run, "s", [], plugin)).toEqual({ added: [], removed: ["x.example"] });
    expect(calls).not.toContain("policy rm network --sandbox s --resource localhost:47000 -f");
  });

  it("adds the repository's missing rules and removes the ones it dropped, one per resource", async () => {
    const calls: string[] = [];
    const run: SbxRunner = async (args) => {
      calls.push(args.join(" "));
      if (args[1] === "ls") return ok(listed([kit, added("localhost:4000"), added("old.example"), added("keep.example")]));
      if (args[1] === "rm") return { code: 1, stdout: "", stderr: "error: remove network rule: remove-resource: not found" };
      return ok();
    };
    const changed = await reconcileSandboxRules(run, "s", ["keep.example", "*.npmjs.org", "deb.debian.org:80", "*.npmjs.org"], { gateway: "localhost:4000", front: null });
    expect(changed).toEqual({ added: ["*.npmjs.org"], removed: ["old.example"] });
    expect(calls).toEqual([
      "policy ls s --json",
      "policy rm network --sandbox s --resource old.example -f",
      "policy allow network --sandbox s *.npmjs.org",
    ]);
    await expect(reconcileSandboxRules(run, "s", ["a b"], NO_PLUGIN_RULES)).rejects.toThrow(/not a network rule/);
    // sbx would read it as an option.
    await expect(reconcileSandboxRules(run, "s", ["--sandbox=other"], NO_PLUGIN_RULES)).rejects.toThrow(/not a network rule/);
  });

  it("removes the dropped rules even when sbx refuses a new one", async () => {
    const calls: string[] = [];
    const run: SbxRunner = async (args) => {
      calls.push(args.join(" "));
      if (args[1] === "ls") return ok(listed([added("old.example")]));
      if (args[1] === "allow") return { code: 1, stdout: "", stderr: "error: invalid resource" };
      return ok();
    };
    await expect(reconcileSandboxRules(run, "s", ["refused.example"], NO_PLUGIN_RULES)).rejects.toThrow(/invalid resource/);
    expect(calls).toContain("policy rm network --sandbox s --resource old.example -f");
  });

  it("reports a removal sbx refuses for another reason", async () => {
    const run: SbxRunner = async (args) =>
      args[1] === "ls" ? ok(listed([added("old.example")])) : { code: 1, stdout: "", stderr: "error: sandboxd is not running" };
    await expect(reconcileSandboxRules(run, "s", [], NO_PLUGIN_RULES)).rejects.toThrow(/sandboxd is not running/);
  });

  it("checks access and reads the blocked destinations of sbx 0.54", async () => {
    const run: SbxRunner = async (args) => {
      // sbx 0.54 exits 1 for a blocked destination, with the JSON on stdout.
      if (args[1] === "check" && args.at(-1) === "example.com:443") {
        return { code: 1, stdout: JSON.stringify({ allowed: false, reason: "No matching allow rule (default deny)", target: "example.com:443" }), stderr: "" };
      }
      if (args[1] === "check" && args.at(-1) === "down.example") return { code: 1, stdout: "", stderr: "error: sandboxd is not running" };
      return ok(
        JSON.stringify({
          allowed: [{ sandbox_id: "s", host: "deb.debian.org:80", count: 1 }],
          blocked: [
            { sandbox_id: "s", host: "registry.npmjs.org:443", count: 1, last_seen: "2026-12-02T22:26:59.25Z", reason: "No matching allow rule (default deny)" },
            { sandbox_id: "s", host: "example.com:443", count: 3, last_seen: "2026-12-02T22:27:10Z", reason: "No matching allow rule (default deny)" },
            // Earlier, though it sorts after as text.
            { sandbox_id: "s", host: "pypi.org:443", count: 2, last_seen: "2026-12-02T22:27:09.5Z", reason: "No matching allow rule (default deny)" },
            { sandbox_id: "t", host: "elsewhere.example:443", count: 1, last_seen: "2026-12-02T23:00:00Z", reason: "" },
          ],
        }),
      );
    };
    await expect(checkAccess(run, "s", "example.com:443")).resolves.toEqual({
      target: "example.com:443",
      allowed: false,
      reason: "No matching allow rule (default deny)",
    });
    await expect(checkAccess(run, "s", "a b")).rejects.toThrow(/not a host/);
    await expect(checkAccess(run, "s", "--sandbox=other")).rejects.toThrow(/not a host/);
    await expect(checkAccess(run, "s", "down.example")).rejects.toThrow(/sandboxd is not running/);
    expect((await blockedDestinations(run, "s")).map((entry) => [entry.host, entry.count])).toEqual([
      ["example.com:443", 3],
      ["pypi.org:443", 2],
      ["registry.npmjs.org:443", 1],
    ]);
  });

  it("finds the repositories whose rules changed, a removed one included", () => {
    const before = { "dir:/src/a": ["a.example"], "/src/b": ["b.example"], "/src/c": ["c.example"] };
    expect(changedKeys(before, { "dir:/src/a": ["a.example"], "/src/b": ["b.example", "x.example"] })).toEqual(new Set(["/src/b", "/src/c"]));
    expect(changedKeys(before, before)).toEqual(new Set());
    expect(changedKeys({}, { "dir:/src/a": [] })).toEqual(new Set());
  });

  it("keeps an old host's gateway rule as created, and guesses it for a host recorded before that", () => {
    expect(gatewayRuleOf({ gatewayBaseUrl: "http://host.docker.internal:4000/", gatewayRule: "host.docker.internal:4000" })).toBe("host.docker.internal:4000");
    expect(gatewayRuleOf({ gatewayBaseUrl: "http://host.docker.internal:4000/" })).toBe("localhost:4000");
    expect(gatewayRuleOf({ gatewayBaseUrl: "http://172.17.0.1:8317/" })).toBe("172.17.0.1:8317");
    expect(gatewayRuleOf({ gatewayBaseUrl: "https://gw.example/" })).toBe("gw.example:443");
    expect(gatewayRuleOf({ gatewayBaseUrl: null })).toBeNull();
    expect(pluginRulesOf({ gatewayBaseUrl: null, front: { rule: "localhost:47000" } })).toEqual({ gateway: null, front: "localhost:47000", endpoints: [] });
    // Its agents' HTTPS endpoints, each once.
    const endpoint = { rule: "api.example.com:8443" };
    expect(pluginRulesOf({ gatewayBaseUrl: null, access: [endpoint, endpoint, { rule: null }] })).toMatchObject({ endpoints: ["api.example.com:8443"] });
  });
});

describe("MCP", () => {
  let calls: string[][];
  let results: Record<string, SbxResult>;
  let run: SbxRunner;
  beforeEach(() => {
    calls = [];
    results = {};
    run = async (args, options) => {
      calls.push(options?.input ? [...args, `<stdin:${options.input.length}>`] : args);
      return results[args.slice(0, 3).join(" ")] ?? results[args.slice(0, 2).join(" ")] ?? ok();
    };
  });

  it("names the fixed set, or none", () => {
    expect(staticMcp([])).toBe("none");
    expect(staticMcp(["exa", "deepwiki", "exa"])).toBe("exa,deepwiki");
  });

  it("lists the instance's servers with how they sign in, and says when sbx's output does not fit", async () => {
    results["mcp ls"] = ok(JSON.stringify([
      { name: "deepwiki", status: "ready" },
      { name: "ctx7", status: "needs-auth", next_step: "sbx mcp auth ctx7" },
    ]));
    results["mcp inspect deepwiki"] = ok(JSON.stringify({ name: "deepwiki", url: "https://mcp.deepwiki.com/mcp", requires_oauth: false }));
    results["mcp inspect ctx7"] = ok(JSON.stringify({ name: "ctx7", url: "https://mcp.context7.com/mcp", requires_oauth: true }));
    const listed = await listHostMcp(run);
    expect(listed.unrecognized).toBeNull();
    expect(listed.servers.map((server) => [server.name, server.auth, server.nextStep])).toEqual([
      ["deepwiki", "none", null],
      ["ctx7", "oauth", "sbx mcp auth ctx7"],
    ]);
    results["mcp ls"] = ok(JSON.stringify({ servers: [] }));
    const unreadable = await listHostMcp(run);
    expect(unreadable.unrecognized).toMatch(/unexpected shape/);
    expect(unreadable.listed).toBe(false);
  });

  it("registers a server without signing in, its API key through stdin only", async () => {
    let listedOnce = false;
    run = async (args, options) => {
      calls.push(options?.input ? [...args, `<stdin:${options.input.length}>`] : args);
      if (args[1] === "ls") {
        const out = listedOnce ? [{ name: "exa", status: "ready" }] : [];
        listedOnce = true;
        return ok(JSON.stringify(out));
      }
      if (args[1] === "inspect") return ok(JSON.stringify({ name: "exa", url: "https://mcp.exa.ai/mcp", headers: [{ name: "x-api-key", value: "${api-key}" }] }));
      return ok();
    };
    const server = await addHostMcp(run, { name: "exa", url: "https://mcp.exa.ai/mcp", apiKey: { header: "x-api-key", value: " key-123 " } });
    expect(server.auth).toBe("api-key");
    expect(calls).toContainEqual(["mcp", "add", "exa", "--url", "https://mcp.exa.ai/mcp", "--skip-auth", "--header", "x-api-key: ${api-key}"]);
    expect(calls).toContainEqual(["secret", "set", "-f", "mcp:exa:api-key", "<stdin:7>"]);
    expect(calls.flat().join(" ")).not.toContain("key-123");
  });

  it("refuses a plain-http server, a bad name and a taken one before calling sbx add", async () => {
    results["mcp ls"] = ok(JSON.stringify([{ name: "exa", status: "ready" }]));
    await expect(addHostMcp(run, { name: "x", url: "http://mcp.example.com", apiKey: null })).rejects.toThrow(/https/);
    await expect(addHostMcp(run, { name: "-x", url: "https://mcp.example.com", apiKey: null })).rejects.toThrow(/letters/);
    await expect(addHostMcp(run, { name: "exa", url: "https://mcp.exa.ai/mcp", apiKey: null })).rejects.toThrow(/already registered/);
    expect(calls.some((args) => args[1] === "add")).toBe(false);
  });

  it("removes the server it registered when its API key cannot be stored", async () => {
    results["mcp ls"] = ok("[]");
    results["secret set -f"] = { code: 1, stdout: "", stderr: "keyring locked for key-fake-0009" };
    const failed = await addHostMcp(run, { name: "exa", url: "https://mcp.exa.ai/mcp", apiKey: { header: "Authorization", value: "key-fake-0009" } }).catch((error: Error) => error);
    expect(String(failed)).toMatch(/keyring locked for \*\*\*/);
    expect(String(failed)).not.toContain("key-fake-0009");
    expect(calls).toContainEqual(["mcp", "add", "exa", "--url", "https://mcp.exa.ai/mcp", "--skip-auth", "--header", "Authorization: Bearer ${api-key}"]);
    expect(calls).toContainEqual(["mcp", "rm", "exa", "--force"]);
  });

  const A = "paseo-host-a-000000aa";

  it("brings the gateway to what the sandbox wants, recording each step in mcpLoaded", async () => {
    writeRecord(paths, record({ name: A, mcp: ["keep", "new"], mcpLoaded: ["old", "keep"] }));
    const changed = await applyHostMcp(run, paths, A);
    expect(changed).toEqual({ loaded: ["new"], unloaded: ["old"] });
    expect(calls).toEqual([
      ["mcp", "unload", "old", "--sandbox", A],
      ["mcp", "load", "new", "--sandbox", A],
    ]);
    expect(readRecord(paths, A)).toMatchObject({ mcp: ["keep", "new"], mcpLoaded: ["keep", "new"] });
  });

  it("keeps what was done when a load fails, shows why, and retries only unsettled hosts at plugin start", async () => {
    writeRecord(paths, record({ name: A, source: "/src/a", mcp: ["new"], mcpLoaded: ["old"] }));
    writeRecord(paths, record({ name: "paseo-host-b-000000bb", source: "/src/b", mcp: ["b"], mcpLoaded: ["b"] }));
    results["mcp load new"] = { code: 1, stdout: "", stderr: 'error: MCP server "new" is not registered' };
    await reconcileMcp({ paths, run });
    expect(readRecord(paths, A)).toMatchObject({ mcp: ["new"], mcpLoaded: [] });
    expect(mcpApplyError(A)).toMatch(/not registered/);
    // The settled host is left alone.
    expect(calls.every((args) => args[4] === A)).toBe(true);
    delete results["mcp load new"];
    calls.length = 0;
    await reconcileMcp({ paths, run });
    expect(calls).toEqual([["mcp", "load", "new", "--sandbox", A]]);
    expect(readRecord(paths, A)?.mcpLoaded).toEqual(["new"]);
    expect(mcpApplyError(A)).toBeNull();
    calls.length = 0;
    await reconcileMcp({ paths, run });
    expect(calls).toEqual([]);
  });

  it("takes an unload of a server the sandbox no longer has as done, and skips hosts without a sandbox", async () => {
    writeRecord(paths, record({ name: A, mcp: [], mcpLoaded: ["gone"], state: "stopped" }));
    writeRecord(paths, record({ name: "paseo-host-c-000000cc", mcp: [], mcpLoaded: ["gone"], state: "failed" }));
    results["mcp unload gone"] = { code: 1, stdout: "", stderr: 'error: MCP server "gone" is not loaded' };
    await reconcileMcp({ paths, run });
    expect(readRecord(paths, A)?.mcpLoaded).toEqual([]);
    expect(calls.map((args) => args[4])).toEqual([A]);
  });

  it("chooses a sandbox's servers: registered ones only, recorded, then applied live", async () => {
    results["mcp ls"] = ok(JSON.stringify([{ name: "exa", status: "ready" }, { name: "deepwiki", status: "ready" }]));
    writeRecord(paths, record({ name: A, mcp: ["deepwiki"], mcpLoaded: ["deepwiki"] }));
    await expect(setHostMcp({ paths, run }, A, ["deepwiki", "nope"])).rejects.toThrow(/not registered: nope/);
    expect(readRecord(paths, A)?.mcp).toEqual(["deepwiki"]);
    expect(await setHostMcp({ paths, run }, A, ["exa", "exa"])).toEqual({ wanted: ["exa"], loaded: ["exa"], applyError: null });
    expect(calls.filter((args) => args[1] !== "ls")).toEqual([
      ["mcp", "unload", "deepwiki", "--sandbox", A],
      ["mcp", "load", "exa", "--sandbox", A],
    ]);
    // A refusal is kept and returned: the choice stays recorded for the retry.
    results["mcp load deepwiki"] = { code: 1, stdout: "", stderr: "error: gateway down" };
    expect(await setHostMcp({ paths, run }, A, ["exa", "deepwiki"])).toEqual({ wanted: ["exa", "deepwiki"], loaded: ["exa"], applyError: expect.stringMatching(/gateway down/) });
    // Nothing for a host being made.
    writeRecord(paths, record({ name: "paseo-host-p-0000aaff", state: "provisioning" }));
    await expect(setHostMcp({ paths, run }, "paseo-host-p-0000aaff", [])).rejects.toThrow(/provisioning/);
  });

  it("refuses to remove a server a sandbox is to have, naming it, and needs no repository's list", async () => {
    results["mcp ls"] = ok(JSON.stringify([{ name: "exa", status: "ready" }]));
    results["secret ls --json"] = ok(JSON.stringify({ secrets: [] }));
    writeRecord(paths, record({ name: A, source: "/src/a", mcp: ["exa"], mcpLoaded: ["exa"] }));
    await expect(removeHostMcp({ paths, run }, "exa")).rejects.toThrow(/turned on for a\/main \(paseo-host-a-000000aa\)/);
    writeRecord(paths, record({ name: A, source: "/src/a", mcp: ["exa"], mcpLoaded: ["exa"], state: "failed" }));
    await expect(removeHostMcp({ paths, run }, "exa")).rejects.toThrow(/which is failed: remove or recreate it/);
    writeRecord(paths, record({ name: A, source: "/src/a", mcp: ["exa"], mcpLoaded: ["exa"] }));
    expect(calls.some((args) => args[1] === "rm" || args[1] === "unload")).toBe(false);
    writeRecord(paths, record({ name: A, source: "/src/a", mcp: [], mcpLoaded: ["exa"] }));
    await removeHostMcp({ paths, run }, "exa");
    expect(calls.slice(-3)).toEqual([
      ["mcp", "unload", "exa", "--sandbox", A],
      ["secret", "ls", "--json"],
      ["mcp", "rm", "exa", "--force"],
    ]);
  });

  it("keeps a server registered when its secrets cannot be listed or removed, so Remove again finishes", async () => {
    results["mcp ls"] = ok(JSON.stringify([{ name: "exa", status: "ready" }]));
    results["secret ls --json"] = { code: 1, stdout: "", stderr: "error: store locked" };
    await expect(removeHostMcp({ paths, run }, "exa")).rejects.toThrow(/store locked/);
    results["secret ls --json"] = ok(JSON.stringify({ secrets: [{ scope: "global", name: "mcp:exa:api-key" }] }));
    results["secret rm mcp:exa:api-key"] = { code: 1, stdout: "", stderr: "error: store locked" };
    await expect(removeHostMcp({ paths, run }, "exa")).rejects.toThrow(/store locked/);
    expect(calls.some((args) => args[0] === "mcp" && args[1] === "rm")).toBe(false);
  });

  it("removes a server whose leftover unload went through even when another server of that sandbox is refused", async () => {
    results["mcp ls"] = ok(JSON.stringify([{ name: "exa", status: "ready" }]));
    results["secret ls --json"] = ok(JSON.stringify({ secrets: [] }));
    results["mcp load gone"] = { code: 1, stdout: "", stderr: 'error: MCP server "gone" is not registered' };
    writeRecord(paths, record({ name: A, source: "/src/a", mcp: ["gone"], mcpLoaded: ["exa"] }));
    await removeHostMcp({ paths, run }, "exa");
    expect(calls).toContainEqual(["mcp", "rm", "exa", "--force"]);
    expect(mcpApplyError(A)).toMatch(/gone/);
  });

  it("removes a server's API key and the other secrets sbx keeps for it, and no one else's", async () => {
    results["mcp ls"] = ok(JSON.stringify([{ name: "exa", status: "ready" }]));
    results["secret ls --json"] = ok(JSON.stringify({
      secrets: [
        { scope: "global", type: "service", name: "mcp:exa:api-key" },
        { scope: "global", type: "service", name: "mcp:exa:api-key:endpoint" },
        { scope: "global", type: "service", name: "mcp:exa2:api-key" },
        { scope: "global", type: "service", name: "github" },
      ],
    }));
    await removeHostMcp({ paths, run }, "exa");
    expect(calls.filter((args) => args[1] === "rm")).toEqual([
      ["secret", "rm", "mcp:exa:api-key", "-f"],
      ["secret", "rm", "mcp:exa:api-key:endpoint", "-f"],
      ["mcp", "rm", "exa", "--force"],
    ]);
  });

  it("loads the others when sbx refuses one, and reports the refusal", async () => {
    writeRecord(paths, record({ name: A, mcp: ["exa", "gone", "zed"] }));
    results["mcp load gone"] = { code: 1, stdout: "", stderr: 'error: MCP server "gone" is not registered' };
    await expect(applyHostMcp(run, paths, A)).rejects.toThrow(/gone/);
    expect(readRecord(paths, A)?.mcpLoaded).toEqual(["exa", "zed"]);
    expect(mcpApplyError(A)).toMatch(/gone/);
  });

  it("keeps a server sbx no longer registers when its unload is refused: it may still be in the gateway", async () => {
    writeRecord(paths, record({ name: A, mcp: [], mcpLoaded: ["exa"] }));
    results["mcp unload exa"] = { code: 1, stdout: "", stderr: 'error: MCP server "exa" is not registered' };
    await expect(applyHostMcp(run, paths, A)).rejects.toThrow(/not registered/);
    expect(readRecord(paths, A)?.mcpLoaded).toEqual(["exa"]);
  });

  it("does not remove a server from sbx while a sandbox could not unload it, naming it", async () => {
    results["mcp ls"] = ok(JSON.stringify([{ name: "exa", status: "ready" }]));
    writeRecord(paths, record({ name: A, source: "/src/a", mcp: [], mcpLoaded: ["exa"] }));
    results["mcp unload exa"] = { code: 1, stdout: "", stderr: "error: docker socket not found" };
    await expect(removeHostMcp({ paths, run }, "exa")).rejects.toThrow(/still loaded in a\/main \(paseo-host-a-000000aa\)/);
    expect(calls.some((args) => args[1] === "rm")).toBe(false);
    expect(readRecord(paths, A)?.mcpLoaded).toEqual(["exa"]);
    expect(mcpApplyError(A)).toMatch(/docker socket/);
  });

  it("refuses a multi-line API key before calling sbx", async () => {
    results["mcp ls"] = ok("[]");
    await expect(addHostMcp(run, { name: "exa", url: "https://mcp.exa.ai/mcp", apiKey: { header: "x-api-key", value: "a\nX-Other: y" } })).rejects.toThrow(/one line/);
    expect(calls.some((args) => args[1] === "add" || args[0] === "secret")).toBe(false);
  });

  it("loads what the sandbox wants even when an unload is refused", async () => {
    writeRecord(paths, record({ name: A, mcp: ["deepwiki"], mcpLoaded: ["exa"] }));
    results["mcp unload exa"] = { code: 1, stdout: "", stderr: 'error: MCP server "exa" is not registered' };
    await expect(applyHostMcp(run, paths, A)).rejects.toThrow(/not registered/);
    expect(calls).toContainEqual(["mcp", "load", "deepwiki", "--sandbox", A]);
    expect(readRecord(paths, A)?.mcpLoaded).toEqual(["exa", "deepwiki"]);
  });

  it("takes only sbx's own answer for a server the sandbox lacks as an unload done", async () => {
    writeRecord(paths, record({ name: A, mcp: [], mcpLoaded: ["exa"] }));
    results["mcp unload exa"] = { code: 1, stdout: "", stderr: "error: docker socket not found" };
    await expect(applyHostMcp(run, paths, A)).rejects.toThrow(/docker socket not found/);
    expect(readRecord(paths, A)?.mcpLoaded).toEqual(["exa"]);
    expect(mcpApplyError(A)).toMatch(/docker socket/);
  });

  it("applies one change at a time to a sandbox, each from the record the last one left", async () => {
    writeRecord(paths, record({ name: A, mcp: ["exa"], mcpLoaded: ["deepwiki"] }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    run = async (args) => {
      calls.push(args);
      if (args[1] === "load" && args[2] === "exa") await held;
      return ok();
    };
    const first = applyHostMcp(run, paths, A);
    await new Promise((resolve) => setTimeout(resolve, 10));
    updateRecord(paths, A, { mcp: [] });
    const second = applyHostMcp(run, paths, A);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all([first, second]);
    expect(calls.map((args) => `${args[1]} ${args[2]}`)).toEqual(["unload deepwiki", "load exa", "unload exa"]);
    expect(readRecord(paths, A)).toMatchObject({ mcp: [], mcpLoaded: [] });
  });

  it("migrates a record from before mcpLoaded: what it had loaded is its mcp", () => {
    writeRecord(paths, record({ name: A, mcp: ["exa"] }));
    const file = join(paths.recordsDir, `${A}.json`);
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    delete raw.mcpLoaded;
    delete raw.skills;
    writeFileSync(file, JSON.stringify(raw));
    expect(readRecord(paths, A)).toMatchObject({ mcp: ["exa"], mcpLoaded: ["exa"], skills: null });
  });

  it("still lists every server when sbx cannot describe one", async () => {
    results["mcp ls"] = ok(JSON.stringify([{ name: "a", status: "ready" }, { name: "b", status: "ready" }]));
    results["mcp inspect a"] = ok(JSON.stringify({ name: "a", url: "https://a.example/mcp" }));
    results["mcp inspect b"] = { code: 1, stdout: "", stderr: "error: b is gone" };
    const listed = await listHostMcp(run);
    expect(listed.servers.map((server) => [server.name, server.url])).toEqual([
      ["a", "https://a.example/mcp"],
      ["b", null],
    ]);
    expect(listed.unrecognized).toMatch(/b is gone/);
  });

  it("says a server stayed registered without its key when the undo fails too", async () => {
    results["mcp ls"] = ok("[]");
    results["secret set -f"] = { code: 1, stdout: "", stderr: "keyring locked" };
    results["mcp rm exa"] = { code: 1, stdout: "", stderr: "sandboxd is not running" };
    await expect(addHostMcp(run, { name: "exa", url: "https://mcp.exa.ai/mcp", apiKey: { header: "x-api-key", value: "k" } })).rejects.toThrow(
      /exa stays registered without its key/,
    );
  });

  it("gives the sign-in commands the instance's environment", () => {
    expect(instanceEnv(paths)).toBe(
      `XDG_STATE_HOME=${paths.sbxStateLink} XDG_CONFIG_HOME=${paths.sbxConfig} XDG_CACHE_HOME=${paths.sbxCache} DBUS_SESSION_BUS_ADDRESS=unix:path=${paths.noBus}`,
    );
  });
});

describe("secrets", () => {
  let calls: string[][];
  let result: SbxResult;
  const run: SbxRunner = async (args, options) => {
    calls.push(options?.input ? [...args, `<stdin:${options.input.length}>`] : args);
    return result;
  };
  beforeEach(() => {
    calls = [];
    result = ok();
  });

  it("lists the service secrets that apply to a sandbox, by scope, without MCP keys or other sandboxes'", async () => {
    result = ok(JSON.stringify({
      secrets: [
        { scope: "global", type: "service", name: "github", secret: "(stored)" },
        { scope: "global", type: "service", name: "openai", secret: "(oauth configured)" },
        { scope: "global", type: "service", name: "mcp:exa:api-key" },
        { scope: "s", type: "service", name: "openai" },
        { scope: "t", type: "service", name: "anthropic" },
      ],
      custom_secrets: [{ scope: "s", env: "ANTHROPIC_AUTH_TOKEN" }],
    }));
    expect(await listHostSecrets(run, "s")).toEqual({ sandbox: ["openai"], global: ["github", "openai"], signIns: ["openai"] });
    result = ok("{}");
    await expect(listHostSecrets(run, "s")).rejects.toThrow(/no secrets list/);
  });

  it("stores a secret for one sandbox through stdin, and refuses a multi-line one", async () => {
    await setHostSecret(run, "s", "github", "  tok-value  ");
    expect(calls).toEqual([["secret", "set", "--sandbox", "s", "-f", "github", "<stdin:9>"]]);
    await expect(setHostSecret(run, "s", "github", "a\nb")).rejects.toThrow(/one line/);
    result = { code: 1, stdout: "", stderr: "error: unknown service" };
    await expect(setHostSecret(run, "s", "github", "v")).rejects.toThrow(/unknown service/);
  });

  it("never repeats a value it was given in the error of the command that got it", async () => {
    result = { code: 1, stdout: "rejected ghp-fake-value-0001", stderr: "error: bad value 'ghp-fake-value-0001'" };
    const set = await setHostSecret(run, "s", "github", " ghp-fake-value-0001 ").catch((error: Error) => error);
    expect(String(set)).toMatch(/bad value '\*\*\*'/);
    expect(String(set)).not.toContain("ghp-fake-value-0001");
    result = { code: 1, stdout: "rejected tok-fake-value-0002", stderr: "" };
    const custom = await setCustomSecret(run, "s", "api.example.com", "sbx-cs-1", "tok-fake-value-0002").catch((error: Error) => error);
    expect(String(custom)).toMatch(/rejected \*\*\*/);
    result = { code: 1, stdout: "", stderr: "tok-fake-value-0002 refused" };
    const again = await setCustomSecret(run, "s", "api.example.com", "sbx-cs-1", "tok-fake-value-0002").catch((error: Error) => error);
    expect(String(again)).toMatch(/\*\*\* refused/);
    expect(`${custom} ${again}`).not.toContain("tok-fake-value-0002");
  });

  it("removes a sandbox's own secret only", async () => {
    await removeHostSecret(run, "s", "openai");
    expect(calls).toEqual([["secret", "rm", "openai", "--sandbox", "s", "-f"]]);
  });
});

describe("dashboard", () => {
  const name = "paseo-host-app-0123abcd";
  // As sbx 0.54 prints them for a running sandbox host.
  const listed = (status = "running", ports: unknown[] | null = [
    { host_ip: "127.0.0.1", host_port: 40123, sandbox_port: 6767, protocol: "tcp4" },
    { host_ip: "127.0.0.1", host_port: 46891, sandbox_port: 3000, protocol: "tcp4" },
  ]) =>
    JSON.stringify([
      { name: "other", status: "running", cpus: 8, memory_mib: 1, ports: [] },
      { name, status, cpus: 2, memory: "2048m", memory_mib: 2048, ...(ports ? { ports } : {}) },
    ]);
  const inspected = JSON.stringify({ name, state: "running", image: "sandbox-kit-assembled:1d95", cpus: 2 });
  const df = JSON.stringify({
    containers: [
      { name: "other", size: 1 },
      { name, size: 40636416, state: "running" },
    ],
    volumes: [{ name: `${name}-docker`, size: 5529600 }],
    images: [{ size: 1606370269 }],
  });
  let calls: string[][];
  let timeouts: Array<number | undefined>;
  let outputs: Record<string, SbxResult>;
  const run: SbxRunner = async (args, options) => {
    calls.push(args);
    timeouts.push(options?.timeoutMs);
    return outputs[args[0]] ?? ok("[]");
  };
  beforeEach(() => {
    calls = [];
    timeouts = [];
    outputs = { ls: ok(listed()), inspect: ok(inspected), df: ok(df), port: ok("[]") };
  });

  it("shows status, resources, image, disk and ports, Paseo's own first, without starting the VM", async () => {
    const details = await hostDetails(run, record());
    expect(details).toEqual({
      exists: true,
      status: "running",
      cpus: 2,
      memoryMiB: 2048,
      image: "sandbox-kit-assembled:1d95",
      disk: { filesystemBytes: 40636416, dockerBytes: 5529600 },
      ports: [
        { hostIp: "127.0.0.1", hostPort: 40123, sandboxPort: 6767, protocol: "tcp4", paseo: true },
        { hostIp: "127.0.0.1", hostPort: 46891, sandboxPort: 3000, protocol: "tcp4", paseo: false },
      ],
      problems: [],
      kubernetes: null,
      launchNotices: [],
    });
    // Only listing commands: none of them starts a stopped VM.
    expect(calls.map((args) => args[0]).sort()).toEqual(["df", "inspect", "ls"]);
    // Each gives up before the daemon drops the RPC (30 s), so a slow one only empties its part.
    expect(timeouts).toEqual([20_000, 20_000, 20_000]);
  });

  it("keeps the rest when one sbx call fails, and tells a sandbox sbx no longer has", async () => {
    outputs.df = { code: 1, stdout: "", stderr: "error: sandboxd is not answering" };
    // sbx lists no ports for a stopped VM.
    outputs.ls = ok(listed("stopped", null));
    const stopped = await hostDetails(run, record({ state: "stopped" }));
    expect(stopped).toMatchObject({ exists: true, status: "stopped", memoryMiB: 2048, disk: null, ports: [] });
    expect(stopped.problems).toEqual([expect.stringMatching(/sbx df failed.*not answering/)]);

    outputs.ls = ok("[]");
    outputs.inspect = { code: 1, stdout: "", stderr: "sandbox not found" };
    const gone = await hostDetails(run, record());
    expect(gone).toMatchObject({ exists: false, status: null, image: null, ports: [] });
    outputs.ls = ok("not json");
    expect((await hostDetails(run, record())).exists).toBeNull();
  });

  it("publishes a port on 127.0.0.1 only, on an active host only, and never Paseo's own", async () => {
    outputs.port = ok(JSON.stringify([{ action: "published", host_ip: "127.0.0.1", host_port: 3100, sandbox_port: 3000, protocol: "tcp4" }]));
    expect(await publishHostPort(run, record(), 3000, 3100)).toEqual({
      hostIp: "127.0.0.1",
      hostPort: 3100,
      sandboxPort: 3000,
      protocol: "tcp4",
      paseo: false,
    });
    expect(calls).toEqual([["port", "publish", name, "127.0.0.1:3100:3000", "--json"]]);
    calls = [];
    // sbx would start the stopped VM to publish.
    await expect(publishHostPort(run, record({ state: "stopped" }), 3000, 3100)).rejects.toThrow(/Start the sandbox host first/);
    await expect(publishHostPort(run, record(), 6767, 3100)).rejects.toThrow(/Paseo's own/);
    await expect(publishHostPort(run, record(), 3000, 40123)).rejects.toThrow(/Paseo's own/);
    await expect(publishHostPort(run, record(), 0, 3100)).rejects.toThrow(/1 to 65535/);
    // Another host's connection port, free on this host while that host is stopped.
    await expect(publishHostPort(run, record(), 3000, 40999, new Set([40999]))).rejects.toThrow(/another sandbox host/);
    expect(calls).toEqual([]);
    outputs.port = { code: 1, stdout: "", stderr: "error: address already in use" };
    await expect(publishHostPort(run, record(), 3000, 3100)).rejects.toThrow(/already in use/);
  });

  it("unpublishes the one publication asked for, never Paseo's own", async () => {
    await unpublishHostPort(run, record(), 3000, 3100);
    expect(calls).toEqual([["port", "unpublish", name, "127.0.0.1:3100:3000"]]);
    outputs.port = { code: 1, stdout: "", stderr: "error: no such publication" };
    await expect(unpublishHostPort(run, record(), 3000, 3100)).rejects.toThrow(/no such publication/);
    await expect(unpublishHostPort(run, record(), 6767, 40123)).rejects.toThrow(/Paseo's own/);
    await expect(unpublishHostPort(run, record({ state: "archived" }), 3000, 3100)).rejects.toThrow(/not running/);
    expect(isPaseoPort(record(), 40123, 6767)).toBe(true);
    expect(isPaseoPort(record(), 3100, 3000)).toBe(false);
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

  it("stops cloning when cancelled", async () => {
    const repo = makeRepo(join(root, "app"));
    const dest = join(root, "staging", "s");
    const controller = new AbortController();
    controller.abort();
    await expect(cloneStaging(await inspectSource(repo), "main", dest, controller.signal)).rejects.toThrow(/cannot clone/);
    expect(existsSync(dest)).toBe(false);
  });

  it("refuses branch names git would expand", async () => {
    await expect(checkBranchName("@{-1}")).rejects.toThrow(/not a valid branch name/);
    await expect(checkBranchName("feat/ok")).resolves.toBeUndefined();
  });

  it("lists local branches", async () => {
    const repo = makeRepo(join(root, "app"));
    gitRun(repo, "branch", "feature");
    expect((await listBranches(repo)).sort()).toEqual(["feature", "main"]);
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

  it("copies remotes without the credentials in their URLs", async () => {
    const repo = makeRepo(join(root, "app"));
    gitRun(repo, "remote", "add", "origin", "https://user:tok123@github.com/me/app.git");
    gitRun(repo, "remote", "add", "bare", "https://tok456@github.com/me/other.git");
    gitRun(repo, "remote", "add", "ssh", "ssh://git:pw789@host.example/me/app.git");
    gitRun(repo, "remote", "set-url", "--add", "ssh", "git@mirror.example:me/app.git");
    gitRun(repo, "remote", "set-url", "--add", "--push", "origin", "https://tokp@github.com/me/fork.git");
    const dest = join(root, "staging", "s");
    await cloneStaging(await inspectSource(repo), "main", dest);
    const remotes = gitRun(dest, "remote", "-v");
    expect(remotes).not.toMatch(/tok123|tok456|tokp|pw789|user/);
    expect(gitRun(dest, "remote", "get-url", "--push", "origin")).toBe("https://github.com/me/fork.git");
    expect(remotes).toContain("https://github.com/me/app.git");
    expect(remotes).toContain("ssh://git@host.example/me/app.git");
    expect(gitRun(dest, "remote", "get-url", "--all", "ssh")).toBe("ssh://git@host.example/me/app.git\ngit@mirror.example:me/app.git");
    expect(remoteUrlForVm("git@github.com:me/app.git")).toBe("git@github.com:me/app.git");
  });

  it("brings a VM's commits into the staging clone by moving refs only, and stops on a branch moved apart", async () => {
    const repo = makeRepo(join(root, "app"));
    const staging = join(root, "staging", "s");
    await cloneStaging(await inspectSource(repo), "main", staging);
    // The VM's clone, as sbx's `sandbox-<name>` remote reaches it.
    const vm = join(root, "vm");
    execFileSync("git", ["clone", "-q", staging, vm]);
    const commit = (dir: string, file: string) => {
      writeFileSync(join(dir, file), `${file}\n`);
      gitRun(dir, "add", file);
      gitRun(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", file);
      return gitRun(dir, "rev-parse", "HEAD");
    };
    const onMain = commit(vm, "a.txt");
    gitRun(vm, "checkout", "-q", "-b", "feature");
    const onFeature = commit(vm, "b.txt");
    gitRun(staging, "remote", "add", "sandbox-s", vm);
    // All or nothing: a branch that cannot move leaves the others where they were.
    const lock = join(staging, gitRun(staging, "rev-parse", "--git-dir"), "refs", "heads", "feature.lock");
    const before = gitRun(staging, "rev-parse", "main");
    writeFileSync(lock, "");
    await expect(saveSandboxCommits(staging, "s", process.env)).rejects.toThrow(/cannot move feature, main|cannot move main, feature/);
    expect(gitRun(staging, "rev-parse", "main")).toBe(before);
    rmSync(lock);
    expect((await saveSandboxCommits(staging, "s", process.env)).sort()).toEqual(["feature", "main"]);
    expect(gitRun(staging, "rev-parse", "main")).toBe(onMain);
    expect(gitRun(staging, "rev-parse", "feature")).toBe(onFeature);
    // Nothing checked out: the clone's files are as they were.
    expect(existsSync(join(staging, "a.txt"))).toBe(false);
    // Again, with nothing new: nothing moves.
    expect(await saveSandboxCommits(staging, "s", process.env)).toEqual([]);
    // A branch the VM deleted goes from the fetched refs, and the clone's own branch stays.
    gitRun(vm, "branch", "-q", "gone");
    expect(await saveSandboxCommits(staging, "s", process.env)).toEqual(["gone"]);
    gitRun(vm, "branch", "-q", "-D", "gone");
    expect(await saveSandboxCommits(staging, "s", process.env)).toEqual([]);
    expect(gitRun(staging, "for-each-ref", "--format=%(refname)", "refs/remotes/sandbox-s/")).not.toMatch(/gone/);
    expect(gitRun(staging, "rev-parse", "gone")).toBe(onFeature);
    // A branch the VM rewrote stops it, before any branch moves.
    gitRun(vm, "checkout", "-q", "main");
    commit(vm, "c.txt");
    gitRun(vm, "checkout", "-q", "feature");
    gitRun(vm, "reset", "-q", "--hard", "HEAD~1");
    commit(vm, "d.txt");
    await expect(saveSandboxCommits(staging, "s", process.env)).rejects.toThrow(/feature moved apart/);
    expect(gitRun(staging, "rev-parse", "main")).toBe(onMain);
    // No remote (a VM sbx no longer has): it cannot tell, and says so.
    gitRun(staging, "remote", "remove", "sandbox-s");
    await expect(saveSandboxCommits(staging, "s", process.env)).rejects.toThrow(/cannot fetch the VM's commits/);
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

  it("reads a Kubernetes host recorded before the host front as one with a front", () => {
    const { front: _front, routes: _routes, kube: _kube, ...rest } = record();
    const old = { ...rest, kube: { port: 47001, placeholder: "sbx-cs-OLD", rule: "localhost:47001" }, kubeAccess: { context: "dev", file: "/k" } };
    mkdirSync(paths.recordsDir, { recursive: true });
    writeFileSync(join(paths.recordsDir, `${old.name}.json`), JSON.stringify(old));
    expect(readRecord(paths, old.name)).toMatchObject({ kube: true, front: { port: 47001, rule: "localhost:47001" }, routes: [] });
    // Hosts without it, and a gateway-only host, read as they are.
    const gatewayOnly = { ...rest, gatewayBaseUrl: "http://172.17.0.1:8317/", gatewayPlaceholder: "sbx-cs-OLD" };
    writeFileSync(join(paths.recordsDir, `${old.name}.json`), JSON.stringify(gatewayOnly));
    expect(readRecord(paths, old.name)).toMatchObject({ kube: false, front: null, routes: [], gatewayPlaceholder: "sbx-cs-OLD" });
    // Hosts made without Kubernetes were all written with `kube: null`.
    writeFileSync(join(paths.recordsDir, `${old.name}.json`), JSON.stringify({ ...gatewayOnly, kube: null }));
    expect(readRecord(paths, old.name)).toMatchObject({ kube: false, front: null, gatewayPlaceholder: "sbx-cs-OLD" });
    writeFileSync(join(paths.recordsDir, "paseo-host-other-0123abce.json"), JSON.stringify({ ...old, name: "paseo-host-other-0123abce" }));
    expect(listRecords(paths).map((entry) => [entry.name, entry.kube])).toEqual([
      [old.name, false],
      ["paseo-host-other-0123abce", true],
    ]);
  });

  it("labels and connects", () => {
    expect(hostLabel("/work/app", "main")).toBe("sbx · app/main");
    expect(hostConnection(4100, "a+b")).toBe("ws://127.0.0.1:4100?password=a%2Bb");
  });
});

describe("B", () => {
  it("runs from the mounted install with nothing from this daemon's environment, and keeps an old host's gateway env", () => {
    process.env.PASEO_SBX_TEST_SECRET = "leak-me";
    const args = daemonArgs(record({ gatewayBaseUrl: "http://172.17.0.1:8317/", gatewayPlaceholder: "sbx-cs-X" }), "/l/paseo-runtime");
    delete process.env.PASEO_SBX_TEST_SECRET;
    expect(args.slice(0, 5)).toEqual(["exec", "-e", "ANTHROPIC_BASE_URL=http://172.17.0.1:8317/", "-e", "ANTHROPIC_AUTH_TOKEN=sbx-cs-X"]);
    expect(args[5]).toBe("paseo-host-app-0123abcd");
    expect(args.at(-1)).toContain('export PATH="/l/paseo-runtime/bin:');
    expect(args.at(-1)).toContain("PASEO_RELAY_ENABLED=false");
    // A B left running in the VM is replaced, not raced: it would hold ~/.paseo.
    expect(args.at(-1)).toMatch(/paseo daemon stop .*exec paseo daemon run$/s);
    expect(args.join(" ")).not.toContain("leak-me");
  });

  it("points Claude at the host front's gateway route, with the key read in the VM", () => {
    const front = { front: { port: 47001, rule: "localhost:47001" }, routes: [{ name: "claude", kind: "claude-gateway" as const }] };
    const args = daemonArgs(record(front), "/l/paseo-runtime");
    expect(args.slice(0, 3)).toEqual(["exec", "-e", "ANTHROPIC_BASE_URL=http://host.docker.internal:47001/r/claude"]);
    expect(args[3]).toBe("paseo-host-app-0123abcd");
    // The key stays off every command line on the host.
    expect(args.at(-1)).toContain('ANTHROPIC_AUTH_TOKEN="$(cat "$HOME/.paseo-sbx-front-key")"; export ANTHROPIC_AUTH_TOKEN');
    expect(args.filter((arg) => arg.startsWith("ANTHROPIC_AUTH_TOKEN="))).toEqual([]);
    // A Kubernetes-only front gives Claude nothing.
    const kubeOnly = daemonArgs(record({ ...front, routes: [], kube: true, kubeAccess: { context: "dev", file: "/k" } }), "/l/paseo-runtime");
    expect(kubeOnly.join(" ")).not.toContain("ANTHROPIC");
    expect(kubeOnly.at(-1)).toContain("export KUBECONFIG=");
  });

  it("starts B's home from scratch with its config on stdin", async () => {
    let seen: { args: string[]; input?: string } | null = null;
    await prepareGuest(
      async (args, options) => {
        seen = { args, input: options?.input };
        return ok();
      },
      "s",
      { codex: { enabled: true }, claude: { enabled: false } },
    );
    expect(seen!.args.slice(0, 3)).toEqual(["exec", "-i", "s"]);
    expect(seen!.args.at(-1)).toContain('rm -rf "$HOME/.paseo"');
    expect(JSON.parse(seen!.input!)).toEqual({ ...GUEST_CONFIG, agents: { providers: { codex: { enabled: true }, claude: { enabled: false } } } });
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
    children[0].emit("close", 1);
    vi.advanceTimersByTime(1000);
    expect(children).toHaveLength(2);
    daemons.stop("paseo-host-app-0123abcd");
    children[1].emit("close", null);
    vi.advanceTimersByTime(60_000);
    expect(children).toHaveLength(2);
  });

  it("restarts B with an agent's MCP as changed while it ran, not as it was started", () => {
    vi.useFakeTimers();
    const launched: string[][] = [];
    const children: EventEmitter[] = [];
    const spawner: Spawner = (args) => {
      launched.push(args);
      const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn() });
      children.push(child);
      return child as never;
    };
    const daemons = new HostDaemons(spawner, "/l", () => undefined);
    const claude = (mcp: boolean) => record({ mix: [{ id: "claude", ref: "r", version: "1" }], skills: [], skillsMount: "per-agent", profiles: [{ id: "claude", skills: [], rules: [], mcp }] });
    daemons.start(claude(true));
    expect(launched[0]!.join(" ")).toContain('psbx_mcp_json "/home/agent/.claude.json" "claude" on');
    daemons.update(claude(false));
    expect(children).toHaveLength(1);
    children[0]!.emit("close", 1);
    vi.advanceTimersByTime(1000);
    expect(launched[1]!.join(" ")).toContain('psbx_mcp_json "/home/agent/.claude.json" "claude" off');
    daemons.stopAll();
  });

  function fakeSpawner(children: EventEmitter[]): Spawner {
    return () => {
      const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn() });
      children.push(child);
      return child as never;
    };
  }

  it("survives sbx failing to run and tries again", () => {
    vi.useFakeTimers();
    const children: EventEmitter[] = [];
    const daemons = new HostDaemons(fakeSpawner(children), "/l", () => undefined);
    daemons.start(record());
    expect(() => children[0].emit("error", new Error("spawn sbx ENOENT"))).not.toThrow();
    expect(daemons.isRunning("paseo-host-app-0123abcd")).toBe(false);
    children[0].emit("close", null);
    vi.advanceTimersByTime(1000);
    expect(children).toHaveLength(2);
    vi.advanceTimersByTime(60_000);
    expect(children).toHaveLength(2);
    daemons.stopAll();
  });

  it("keeps what B's launch reports as notices, for Details, until it launches again", () => {
    vi.useFakeTimers();
    const children: (EventEmitter & { stderr: EventEmitter })[] = [];
    const logged: string[] = [];
    const daemons = new HostDaemons(fakeSpawner(children as EventEmitter[]), "/l", (message) => logged.push(message));
    daemons.start(record());
    children[0].stderr.emit("data", Buffer.from("starting\npaseo-sbx: could not set "));
    children[0].stderr.emit("data", Buffer.from("it\npaseo-sbx: could not set it\nother\n"));
    expect(daemons.notices("paseo-host-app-0123abcd")).toEqual(["could not set it"]);
    expect(logged).toEqual(["paseo-host-app-0123abcd: could not set it"]);
    // B's stderr comes from the VM: five short notices at most.
    children[0].stderr.emit("data", Buffer.from(`${Array.from({ length: 10 }, (_, n) => `paseo-sbx: ${n} ${"x".repeat(400)}`).join("\n")}\n`));
    expect(daemons.notices("paseo-host-app-0123abcd")).toHaveLength(5);
    expect(Math.max(...daemons.notices("paseo-host-app-0123abcd").map((notice) => notice.length))).toBe(300);
    children[0].emit("close", 1);
    vi.advanceTimersByTime(1000);
    expect(children).toHaveLength(2);
    expect(daemons.notices("paseo-host-app-0123abcd")).toEqual([]);
    daemons.stopAll();
    expect(daemons.notices("paseo-host-app-0123abcd")).toEqual([]);
  });

  it("launches no B while the instance is not secured, whoever asks", () => {
    const children: EventEmitter[] = [];
    let secured = false;
    const logged: string[] = [];
    const daemons = new HostDaemons(fakeSpawner(children), "/l", (message) => logged.push(message), () => secured);
    daemons.start(record());
    expect(children).toHaveLength(0);
    expect(logged[0]).toMatch(/not secured yet/);
    secured = true;
    daemons.start(record());
    expect(children).toHaveLength(1);
    daemons.stopAll();
  });

  it("starts once when asked during a pending restart", () => {
    vi.useFakeTimers();
    const children: EventEmitter[] = [];
    const daemons = new HostDaemons(fakeSpawner(children), "/l", () => undefined);
    daemons.start(record());
    children[0].emit("close", 1);
    vi.advanceTimersByTime(500);
    daemons.start(record());
    vi.advanceTimersByTime(60_000);
    expect(children).toHaveLength(2);
    daemons.stopAll();
  });

  it("cuts a health check that never answers", async () => {
    vi.useFakeTimers();
    const hanging = (_url: string, init: { signal: AbortSignal }) =>
      new Promise<{ ok: boolean; status: number }>((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const waiting = waitHealthy(1, 5000, hanging);
    const checked = expect(waiting).rejects.toThrow(/within 5 s \(aborted\)/);
    await vi.advanceTimersByTimeAsync(10_000);
    await checked;
  });
});

describe("Paseo install", () => {
  /** A node prefix at `dir`, with the CLI in it or, given `prefix`, in that separate npm prefix. */
  function fakeInstall(dir: string, version: string, prefix: string = dir): { node: string; cli: string } {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "node"), `node for ${version}`, { mode: 0o755 });
    const cli = join(prefix, "lib", "node_modules", "@getpaseo", "cli");
    mkdirSync(join(cli, "bin"), { recursive: true });
    writeFileSync(join(cli, "bin", "paseo"), version, { mode: 0o755 });
    writeFileSync(join(cli, "package.json"), JSON.stringify({ name: "@getpaseo/cli", version }));
    writeFileSync(join(cli, `only-in-${version}`), "");
    return { node: join(dir, "bin", "node"), cli };
  }

  /** The pinned Node.js as the plugin keeps it (`nodeRuntime`). */
  function pinnedNode(version: string, content = `pinned node ${version}`): RuntimeNode {
    const path = join(root, "pinned", version, "bin", "node");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode: 0o755 });
    return { path, version };
  }

  /** A plugin-process script inside the CLI at `cli`, as the daemon runs it. */
  function pluginProcess(cli: string): string {
    const server = join(cli, "node_modules", "@getpaseo", "server");
    mkdirSync(join(server, "dist"), { recursive: true });
    writeFileSync(join(server, "package.json"), JSON.stringify({ name: "@getpaseo/server" }));
    writeFileSync(join(server, "dist", "plugin-process.js"), "");
    return join(server, "dist", "plugin-process.js");
  }

  it("finds the CLI next to node", () => {
    const install = fakeInstall(join(root, "node", "24.20.0"), "0.18.2");
    expect(findPaseoInstall(install.node, null)).toBe(install.cli);
    // A node with no CLI beside it, such as the desktop app's bundled runtime.
    mkdirSync(join(root, "bundled", "bin"), { recursive: true });
    writeFileSync(join(root, "bundled", "bin", "node"), "");
    expect(() => findPaseoInstall(join(root, "bundled", "bin", "node"), null)).toThrow(/no Paseo CLI install found for .* \(looked above no script/);
  });

  it("finds the CLI the daemon runs from in an npm prefix apart from node's", () => {
    // A system node with `npm config prefix ~/.npm-global`: the plugin process runs a script inside the CLI.
    const install = fakeInstall(join(root, "usr"), "0.19.0", join(root, "npm-global"));
    expect(findPaseoInstall(install.node, pluginProcess(install.cli))).toBe(install.cli);
    // A script outside any CLI falls back to node's prefix, which has none here.
    writeFileSync(join(root, "elsewhere.js"), "");
    expect(() => findPaseoInstall(install.node, join(root, "elsewhere.js"))).toThrow(/no Paseo CLI install/);
  });

  it("falls back to the CLI next to node when the script is outside any CLI", () => {
    const install = fakeInstall(join(root, "node", "24.20.0"), "0.18.2");
    writeFileSync(join(root, "elsewhere.js"), "");
    expect(findPaseoInstall(install.node, join(root, "elsewhere.js"))).toBe(install.cli);
  });

  it("prefers the CLI the daemon runs over another one next to node", () => {
    const stale = fakeInstall(join(root, "usr"), "0.18.2");
    const running = fakeInstall(join(root, "usr"), "0.19.0", join(root, "npm-global"));
    expect(findPaseoInstall(stale.node, pluginProcess(running.cli))).toBe(running.cli);
  });

  it("copies the CLI with the pinned Node.js, never this daemon's node", async () => {
    const install = fakeInstall(join(root, "usr"), "0.19.0", join(root, "npm-global"));
    expect((await syncPaseoRuntime(paths, install.cli, pinnedNode("24.23.0"))).changed).toBe(true);
    expect(readFileSync(join(paths.paseoRuntime, "bin", "node"), "utf8")).toBe("pinned node 24.23.0");
    expect(readFileSync(join(paths.paseoRuntime, "bin", "paseo"), "utf8")).toBe("0.19.0");
    expect(JSON.parse(readFileSync(join(paths.paseoRuntime, ".stamp.json"), "utf8"))).toMatchObject({ node: "nodejs 24.23.0", cliVersion: "0.19.0" });
  });

  it("refreshes the copy when the pinned Node.js changes", async () => {
    const install = fakeInstall(join(root, "node", "24.20.0"), "0.18.2");
    await syncPaseoRuntime(paths, install.cli, pinnedNode("24.23.0"));
    expect((await syncPaseoRuntime(paths, install.cli, pinnedNode("24.23.0"))).changed).toBe(false);
    expect((await syncPaseoRuntime(paths, install.cli, pinnedNode("24.24.0"))).changed).toBe(true);
    expect(readFileSync(join(paths.paseoRuntime, "bin", "node"), "utf8")).toBe("pinned node 24.24.0");
  });

  it("keeps the node a copy has while the pinned one is not downloaded, and refuses a first copy without it", async () => {
    const first = fakeInstall(join(root, "node", "24.20.0"), "0.18.2");
    await expect(syncPaseoRuntime(paths, first.cli, null)).rejects.toThrow(/Node\.js that runs Paseo in the VMs is not downloaded yet/);
    // A copy made before the pinned Node.js (this daemon's node), as after an upgrade.
    mkdirSync(join(paths.paseoRuntime, "bin"), { recursive: true });
    writeFileSync(join(paths.paseoRuntime, "bin", "node"), "the host's node", { mode: 0o755 });
    writeFileSync(join(paths.paseoRuntime, ".stamp.json"), JSON.stringify({ source: "old", cli: "0.18.2", node: "123:456" }));
    // A Paseo upgrade on this host: the CLI follows, the node stays.
    const second = fakeInstall(join(root, "node", "24.21.0"), "0.19.0");
    expect((await syncPaseoRuntime(paths, second.cli, null)).changed).toBe(true);
    expect(readFileSync(join(paths.paseoRuntime, "bin", "node"), "utf8")).toBe("the host's node");
    expect(readFileSync(join(paths.paseoRuntime, "bin", "paseo"), "utf8")).toBe("0.19.0");
    expect((await syncPaseoRuntime(paths, second.cli, null)).changed).toBe(false);
    // Downloaded: every VM gets it.
    expect((await syncPaseoRuntime(paths, second.cli, pinnedNode("24.23.0"))).changed).toBe(true);
    expect(readFileSync(join(paths.paseoRuntime, "bin", "node"), "utf8")).toBe("pinned node 24.23.0");
  });

  it("removes what an unfinished copy of another process left", async () => {
    const install = fakeInstall(join(root, "node", "24.20.0"), "0.18.2");
    mkdirSync(join(paths.paseoRuntime, ".next-99999", "lib"), { recursive: true });
    await syncPaseoRuntime(paths, install.cli, pinnedNode("24.23.0"));
    expect(readdirSync(paths.paseoRuntime).sort()).toEqual([".stamp.json", "bin", "lib"]);
  });

  it("syncs the copy once when asked twice at the same time", async () => {
    const install = fakeInstall(join(root, "node", "24.20.0"), "0.18.2");
    const node = pinnedNode("24.23.0");
    const results = await Promise.all([syncPaseoRuntime(paths, install.cli, node), syncPaseoRuntime(paths, install.cli, node)]);
    expect(results.map((result) => result.changed)).toEqual([true, false]);
    expect(readFileSync(join(paths.paseoRuntime, "bin", "paseo"), "utf8")).toBe("0.18.2");
    expect(readdirSync(paths.paseoRuntime).sort()).toEqual([".stamp.json", "bin", "lib"]);
  });

  it("keeps a copy of the install that follows it, under a name sbx mounts correctly", async () => {
    // The first layout was a link to the install.
    mkdirSync(dirname(paths.paseoRuntime), { recursive: true });
    symlinkSync(root, paths.paseoRuntime);
    const node = pinnedNode("24.23.0");
    const first = fakeInstall(join(root, "node", "24.20.0"), "0.18.2");
    const synced = await syncPaseoRuntime(paths, first.cli, node);
    expect(synced).toEqual({ dir: paths.paseoRuntime, changed: true });
    expect(paths.paseoRuntime).toMatch(/paseo-runtime$/);
    expect(lstatSync(paths.paseoRuntime).isDirectory()).toBe(true);
    expect(readFileSync(join(paths.paseoRuntime, "bin", "paseo"), "utf8")).toBe("0.18.2");
    expect(statSync(join(paths.paseoRuntime, "bin", "node")).mode & 0o111).not.toBe(0);
    expect((await syncPaseoRuntime(paths, first.cli, node)).changed).toBe(false);

    // A node switch on the host: the old prefix is gone, the copy follows the new CLI.
    const second = fakeInstall(join(root, "node", "24.21.0"), "0.19.0");
    rmSync(join(root, "node", "24.20.0"), { recursive: true });
    expect((await syncPaseoRuntime(paths, second.cli, node)).changed).toBe(true);
    expect(readFileSync(join(paths.paseoRuntime, "bin", "paseo"), "utf8")).toBe("0.19.0");
    const cli = join(paths.paseoRuntime, "lib", "node_modules", "@getpaseo", "cli");
    expect(existsSync(join(cli, "only-in-0.18.2"))).toBe(false);
    expect(readdirSync(paths.paseoRuntime).sort()).toEqual([".stamp.json", "bin", "lib"]);
  });
});

describe("provisioning", () => {
  let repo: string;
  /** The settings key of `repo` (`repositoryKey`). */
  const repoKey = () => `git:${realpathSync(join(repo, ".git"))}`;
  let calls: string[][];
  let inspectMounts: object[];
  /** Whether `sbx inspect` shows the sandbox's profiles folder at `GUEST_PROFILES`, as asked. */
  let skillsMounted: boolean;
  /** The skills library `sbx skills ls --json` prints: its store and skills. */
  let library: { store: string; skills: string[] };
  let hostsApi: HostsApi & { added: unknown[]; removed: string[]; status: string; registered: boolean; workspaceCreates: unknown[] };
  let rmResult: SbxResult;
  /** The service secrets `sbx secret ls --json` lists, with their scope (a sandbox's name, or `global`). */
  let sbxSecrets: { name: string; scope: string }[];
  let createHangs: boolean;
  /** What `env` prints in the VM: how sbx gave each credential at create. */
  let credentialEnv: string;
  /** B's config, as the last `prepareGuest` wrote it. */
  let guestConfig: { agents?: { providers: Record<string, { enabled: boolean }> } } | null;
  /** The front keys written into the VM, in order. */
  let frontKeys: string[];
  let daemons: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; stopAll: ReturnType<typeof vi.fn>; isRunning: () => boolean; notices: (name: string) => string[]; lastExit: (name: string) => string | null };
  let deps: HostDeps;
  let kubeSettings: KubernetesSettings;
  /** The image references `sbx df --json` lists as stored: every catalog image unless a test takes one out. */
  let storedRefs: string[];
  /** Whether the pinned Node.js is on this host, and how often the fake downloaded it. */
  let nodeHere: boolean;
  let nodeDownloads: number;
  let node: NodeRuntime;
  /** Work mode: each clone script's stdin, what the check prints (the names not cloned), and what a clone does. */
  let cloneRuns: string[];
  /** What the fake check prints; null: the repositories not cloned yet (`cloned`). */
  let cloneCheck: string | null;
  /** `<vm>/<name>` of each clone the fake clone script made (the work folder keeps them). */
  let cloned: Set<string>;
  let onClone: (vm: string, input: string) => Promise<SbxResult> = async () => ok();

  beforeEach(() => {
    repo = makeRepo(join(root, "app"));
    const prefix = join(root, "install");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    writeFileSync(join(prefix, "bin", "node"), "");
    mkdirSync(join(prefix, "lib", "node_modules", "@getpaseo", "cli", "bin"), { recursive: true });
    writeFileSync(join(prefix, "lib", "node_modules", "@getpaseo", "cli", "package.json"), '{"version":"0.18.2"}');
    const install = join(prefix, "lib", "node_modules", "@getpaseo", "cli");
    // The pinned Node.js, on this host unless a test takes it out (`nodeHere`).
    nodeHere = true;
    nodeDownloads = 0;
    const pinned = join(root, "pinned-node", "bin", "node");
    mkdirSync(dirname(pinned), { recursive: true });
    writeFileSync(pinned, "pinned node", { mode: 0o755 });
    node = {
      build: () => nodeBuild("x64"),
      cached: () => (nodeHere ? pinned : null),
      ensure: async () => {
        if (!nodeHere) {
          nodeDownloads++;
          nodeHere = true;
        }
        return pinned;
      },
    };
    calls = [];
    inspectMounts = [];
    skillsMounted = true;
    library = { store: join(root, "store"), skills: [] };
    mkdirSync(library.store, { recursive: true });
    rmResult = ok();
    sbxSecrets = [];
    createHangs = false;
    // sbx 0.54 sets each declared credential's mode, `none` without one.
    credentialEnv = "SBX_CRED_OPENAI_MODE=none\nSBX_CRED_ANTHROPIC_MODE=none\n";
    guestConfig = null;
    frontKeys = [];
    kubeSettings = { enabled: false, kubeconfig: "/fixture" };
    storedRefs = [WORKLOAD.ref, ...CATALOG.map((agent) => agent.ref)];
    let nextPort = 41234;
    cloneRuns = [];
    cloneCheck = null;
    cloned = new Set();
    const run: SbxRunner = async (args, options) => {
      calls.push(args);
      // Work mode: the clone script and its check, with their values on stdin.
      if (args[0] === "exec" && args.at(-1) === CLONE_SCRIPT) {
        cloneRuns.push(options!.input!);
        const result = await onClone(args[2], options!.input!);
        if (result.code === 0) cloned.add(`${args[2]}/${options!.input!.split("\n")[0]}`);
        return result;
      }
      if (args[0] === "exec" && args.at(-1) === CHECK_SCRIPT) {
        const names = options!.input!.split("\n").filter(Boolean);
        return ok(cloneCheck ?? names.filter((repoName) => !cloned.has(`${args[2]}/${repoName}`)).map((repoName) => `${repoName}\n`).join(""));
      }
      if (args[0] === "exec" && args.at(-1)?.includes("SBX_CRED_")) return ok(credentialEnv);
      if (args[0] === "exec" && args[1] === "-i" && args.at(-1)?.includes(".paseo-sbx-front-key")) frontKeys.push(options!.input!);
      else if (args[0] === "exec" && args[1] === "-i") guestConfig = JSON.parse(options!.input!);
      if (args[0] === "create" && createHangs) {
        // Like a real sbx create: it ends only when the signal kills it.
        return new Promise((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve({ code: 127, stdout: "", stderr: "killed" })),
        );
      }
      if (args[0] === "policy" && args[1] === "ls") {
        return ok(JSON.stringify({ rules: [{ id: "d", scope: "global", resource_type: "network", decision: "deny", resources: ["**"] }] }));
      }
      if (args[0] === "settings") return ok("false");
      // As sbx 0.55 names an image pulled by digest: `<repository>@sha256:<digest>`.
      if (args[0] === "df") return ok(JSON.stringify({ images: storedRefs.map((ref) => ({ id: ref.slice(ref.indexOf("@") + 1), names: [ref.replace(/:[^/:@]+@/, "@")] })) }));
      if (args[0] === "mcp" && args[1] === "ls") return ok(JSON.stringify(["deepwiki", "exa"].map((name) => ({ name, status: "ready" }))));
      if (args[0] === "inspect") {
        const profiles = join(paths.root, "profiles", args[1]);
        const own = skillsMounted ? [{ host_path: profiles, container_target: GUEST_PROFILES, read_only: true }] : [];
        return ok(JSON.stringify({ host_mounts: [...inspectMounts, ...own] }));
      }
      if (args[0] === "skills" && args[1] === "ls") return ok(JSON.stringify(library));
      if (args[0] === "secret" && args[1] === "ls") return ok(JSON.stringify({ secrets: sbxSecrets.map((secret) => ({ ...secret, type: "service", secret: "sk-****" })) }));
      if (args[0] === "secret") return ok("Generated placeholder:  sbx-cs-PH1");
      if (args[0] === "exec" && args.at(-1)?.startsWith("cat ")) return ok("abcdefghijklmnopqrstuv\n");
      if (args[0] === "rm") return rmResult;
      return ok();
    };
    const fakeHosts = {
      added: [] as unknown[],
      removed: [] as string[],
      status: "online",
      registered: true,
      async add(input: unknown) {
        fakeHosts.added.push(input);
        return { registrationId: "hst_1" };
      },
      async list() {
        return {
          self: { serverId: "srv_a", label: "a" },
          hosts: fakeHosts.registered ? [{ registrationId: "hst_1", serverId: "srv_b", status: fakeHosts.status, error: null }] : [],
        };
      },
      async remove(id: string) {
        fakeHosts.removed.push(id);
      },
      async update() {
        return {};
      },
      workspaceCreates: [] as unknown[],
      async client() {
        return {
          workspaces: {
            async create(input: unknown) {
              fakeHosts.workspaceCreates.push(input);
              return { id: "ws_1" };
            },
          },
          async dispose() {},
        };
      },
    };
    hostsApi = fakeHosts as unknown as typeof hostsApi;
    daemons = { start: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), isRunning: () => false, notices: () => [], lastExit: () => null };
    deps = {
      paths,
      run,
      daemons: daemons as never,
      paseoInstall: () => install,
      node,
      readGateway: () => ({ baseUrl: "http://172.17.0.1:8317/", token: "sk-real" }),
      freePort: async () => nextPort++,
      waitHealthy: async () => undefined,
      networkRules: async () => [],
      mcpServers: async () => [],
      fronts: new HostFronts({
        paths, run: (args: string[], options?: RunOptions) => deps.run(args, options), readGateway: () => deps.readGateway(),
        kubeSettings: async () => kubeSettings,
        readKubeconfig: async () => ({
          clusters: [{ name: "cluster", cluster: { server: "https://fixture.example" } }],
          users: [{ name: "operator", user: { token: "fixture" } }],
          contexts: [{ name: "dev", context: { cluster: "cluster", user: "operator" } }],
        }),
      }),
      onlineTimeoutMs: 1500,
    };
  });

  function nameOf(): string {
    return calls.find((args) => args[0] === "create")![3];
  }

  /** `sbx create`'s arguments up to the sandbox's profiles folder, which ends them, read-only at `GUEST_PROFILES`. */
  function beforeSkills(create: string[]): string[] {
    const profiles = join(paths.root, "profiles", create[create.indexOf("--name") + 1]);
    expect(create.slice(-1)).toEqual([`${profiles}:${GUEST_PROFILES}:ro`]);
    expect(create[create.indexOf("--skills") + 1]).toBe("off");
    return create.slice(0, -1);
  }

  /** Puts a skill in the library's store, with one file. */
  function librarySkill(skill: string, body = `# ${skill}\n`): void {
    mkdirSync(join(library.store, skill), { recursive: true });
    writeFileSync(join(library.store, skill, "SKILL.md"), body);
    if (!library.skills.includes(skill)) library.skills.push(skill);
  }

  /** What an agent's skills folder holds (a per-agent host's; else the shared folder of a host made before them). */
  function copied(name: string, agent = "claude"): string[] {
    const own = join(paths.root, "profiles", name, agent, "skills");
    const dir = existsSync(join(paths.root, "profiles", name)) ? own : join(paths.root, "skills", name);
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  }

  it("refuses to create or recreate with an sbx older than the plugin's minimum, before anything is made", async () => {
    const base = deps.run;
    deps.run = async (args, options) => (args[0] === "version" ? ok("sbx version v0.54.1 4bec4a5 (build 1)\n") : base(args, options));
    await expect(createHost(deps, hostsApi, { source: repo })).rejects.toThrow(/needs sbx 0\.55\.0 or later; this host has 0\.54\.1/);
    expect(calls.filter((args) => args[0] !== "version")).toEqual([]);
    expect(listRecords(paths)).toEqual([]);
    deps.run = base;
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    const created = await createHost(deps, hostsApi, { source: repo });
    deps.run = async (args, options) => (args[0] === "version" ? ok("sbx version v0.54.1 4bec4a5 (build 1)\n") : base(args, options));
    const before = calls.length;
    await expect(recreateHost(deps, hostsApi, created.record.name, { agents: ["claude"] })).rejects.toThrow(/needs sbx 0\.55\.0/);
    expect(calls.slice(before).filter((args) => args[0] !== "version")).toEqual([]);
  });

  it("creates, verifies, starts and registers a sandbox host", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    const created = await createHost(deps, hostsApi, { source: repo, memoryMiB: 2048 });
    const name = nameOf();
    const create = calls.find((args) => args[0] === "create")!;
    expect(create).toEqual(
      expect.arrayContaining(["--clone", "--static-mcp", "none", "-p", "127.0.0.1:41234:6767", "--memory", "2048m"]),
    );
    expect(beforeSkills(create).slice(-3)).toEqual([WORKLOAD.ref, join(paths.stagingDir, name, "app"), `${paths.paseoRuntime}:ro`]);
    // Claude when no agent was chosen, with the gateway as its credential: no Anthropic binding.
    expect(create.filter((_, index) => create[index - 1] === "--kit")).toEqual([catalogAgent("claude")!.ref]);
    expect(existsSync(bindingsFile(paths))).toBe(false);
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
      // The gateway through the host front: a port and rule of its own, and no custom secret.
      front: { port: 41235, rule: "localhost:41235" },
      routes: [{ name: "claude", kind: "claude-gateway" }],
      kube: false,
      gatewayPlaceholder: null,
      gatewayBaseUrl: null,
      workspaceId: "ws_1",
      step: null,
      workload: WORKLOAD.ref,
      mix: [{ id: "claude", ref: catalogAgent("claude")!.ref, version: catalogAgent("claude")!.version }],
      agents: [{ id: "claude", enabled: true, reason: null }],
    });
    expect(hostsApi.workspaceCreates).toEqual([
      { source: { kind: "directory", path: join(paths.stagingDir, name, "app") }, title: "app/main" },
    ]);
    expect(readRecord(paths, name)?.state).toBe("active");
    expect(daemons.start).toHaveBeenCalledOnce();
    expect(calls.some((args) => args[0] === "secret")).toBe(false);
    expect(calls).toContainEqual(["policy", "allow", "network", "--sandbox", name, "localhost:41235"]);
    // The key: 0600 on this host, written in the VM over stdin, on no command line.
    const keyFile = join(paths.root, "front", `${name}.key`);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(keyFile)).mode & 0o777).toBe(0o700);
    const key = readFileSync(keyFile, "utf8").trim();
    expect(key.length).toBeGreaterThanOrEqual(32);
    expect(frontKeys).toEqual([`${key}\n`]);
    expect(calls.flat().join(" ")).not.toContain(key);
    expect(reservedPorts(listRecords(paths), name).has(41235)).toBe(true);

    // Recreate keeps the front's port and rotates the key; Remove drops it.
    const base = deps.run;
    deps.run = async (args, options) => (args[0] === "ls" ? ok("[]") : base(args, options));
    const after = await recreateHost(deps, hostsApi, name, { agents: ["claude"] });
    expect(after.front).toEqual({ port: 41235, rule: "localhost:41235" });
    expect(readFileSync(keyFile, "utf8").trim()).not.toBe(key);
    expect(frontKeys.at(-1)).toBe(readFileSync(keyFile, "utf8"));
    await removeHost(deps, hostsApi, name);
    expect(existsSync(keyFile)).toBe(false);
  });

  describe("agent endpoints", () => {
    const TOKEN = "fake-endpoint-token-0001";
    let inputs: Map<string, string>;

    beforeEach(() => {
      inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
      inputs = new Map();
      const base = deps.run;
      deps.run = async (args, options) => {
        if (options?.input !== undefined) inputs.set(args.join(" "), options.input);
        return base(args, options);
      };
    });

    const indexOf = (match: (args: string[]) => boolean) => calls.findIndex(match);

    it("gives an HTTPS endpoint its token through an sbx custom secret before the VM, and its rule after", async () => {
      const created = await createHost(deps, hostsApi, {
        source: repo,
        agents: ["codex"],
        access: { codex: { mode: "endpoint", url: "https://api.example.com:8443/v1", token: TOKEN, model: "gpt-x" } },
      });
      const name = nameOf();
      const entry = created.record.access[0];
      expect(entry).toMatchObject({ id: "codex", mode: "endpoint", url: "https://api.example.com:8443/v1", token: "sbx", rule: "api.example.com:8443", model: "gpt-x" });
      const setCustom = indexOf((args) => args[1] === "set-custom");
      expect(calls[setCustom]).toEqual(["secret", "set-custom", "--sandbox", name, "--host", "api.example.com", "--placeholder", entry.placeholder, "--value-stdin"]);
      expect(inputs.get(calls[setCustom].join(" "))).toBe(TOKEN);
      const create = indexOf((args) => args[0] === "create");
      const rule = indexOf((args) => args.join(" ") === `policy allow network --sandbox ${name} api.example.com:8443`);
      expect(setCustom).toBeLessThan(create);
      expect(rule).toBeGreaterThan(create);
      // The token on no command line and in no record; no openai binding for Codex; no front needed.
      expect(calls.flat()).not.toContain(TOKEN);
      expect(readFileSync(join(paths.recordsDir, `${name}.json`), "utf8")).not.toContain(TOKEN);
      expect(existsSync(bindingsFile(paths))).toBe(false);
      expect(created.record.front).toBeNull();
      expect(created.record.agents).toEqual([{ id: "codex", enabled: true, reason: null }]);
      expect(guestConfig?.agents?.providers.codex).toEqual({ enabled: false });
      expect(guestConfig?.agents?.providers["codex-endpoint"]).toEqual({
        enabled: true,
        extends: "codex",
        label: "Codex (endpoint)",
        env: { OPENAI_BASE_URL: "https://api.example.com:8443/v1", OPENAI_API_KEY: entry.placeholder },
        models: [{ id: "gpt-x", label: "gpt-x", isDefault: true }],
      });
      // Repository rules leave the endpoint's rule alone.
      expect((await import("../server/hosts/gateway")).pluginRulesOf(readRecord(paths, name)!).endpoints).toEqual(["api.example.com:8443"]);
    });

    it("removes an HTTPS endpoint's secret when the VM is never made, and its rule too once it was", async () => {
      const base = deps.run;
      let recordedFirst: unknown = null;
      deps.run = async (args, options) => {
        // Remove finds the secret by its placeholder even if the plugin stops right after setting it.
        if (args[1] === "set-custom") recordedFirst = readRecord(paths, args[3])?.access.map((entry) => entry.placeholder);
        return args[0] === "create" ? { code: 1, stdout: "", stderr: "no VM today" } : base(args, options);
      };
      const access = { claude: { mode: "endpoint" as const, url: "https://api.example.com", token: TOKEN } };
      await expect(createHost(deps, hostsApi, { source: repo, access })).rejects.toThrow(/no VM today/);
      const first = calls.find((args) => args[1] === "set-custom")![3];
      const placeholder = calls.find((args) => args[1] === "set-custom")![7];
      expect(first).toMatch(/^paseo-host-app-/);
      expect(recordedFirst).toEqual([placeholder]);
      expect(calls).toContainEqual(["secret", "rm", "--placeholder", placeholder, "--sandbox", first, "-f"]);
      expect(listRecords(paths)).toEqual([]);

      deps.run = base;
      calls.length = 0;
      deps.waitHealthy = async () => {
        throw new Error("B never answered");
      };
      await expect(createHost(deps, hostsApi, { source: repo, access })).rejects.toThrow(/B never answered/);
      const second = nameOf();
      const again = calls.find((args) => args[1] === "set-custom")![7];
      expect(calls).toContainEqual(["policy", "rm", "network", "--sandbox", second, "--resource", "api.example.com:443", "-f"]);
      expect(calls).toContainEqual(["secret", "rm", "--placeholder", again, "--sandbox", second, "-f"]);
      expect(calls).toContainEqual(["rm", "-f", second]);
      expect(listRecords(paths)).toEqual([]);
    });

    it("reaches a plain-HTTP endpoint through the host front, its token kept on this host", async () => {
      const created = await createHost(deps, hostsApi, {
        source: repo,
        agents: ["antigravity"],
        access: { antigravity: { mode: "endpoint", url: "http://127.0.0.1:4000", token: TOKEN } },
      });
      const { name, front } = created.record;
      expect(front).toEqual({ port: 41235, rule: "localhost:41235" });
      expect(created.record.routes).toEqual([{ name: "antigravity", kind: "endpoint" }]);
      expect(created.record.access[0]).toMatchObject({ mode: "endpoint", token: "host", placeholder: null, rule: null });
      const file = hostCredentialsFile(paths, name);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ secrets: {}, endpoints: { antigravity: { url: "http://127.0.0.1:4000/", token: TOKEN } } });
      // The VM gets the front's route and its key; never the token, and no sbx secret.
      const key = frontKeys[0].trim();
      expect(guestConfig?.agents?.providers.antigravity).toEqual({
        enabled: true,
        env: { GOOGLE_GEMINI_BASE_URL: "http://host.docker.internal:41235/r/antigravity", GEMINI_API_KEY: key },
      });
      expect([...inputs.values()].join("\n")).not.toContain(TOKEN);
      expect(calls.some((args) => args[0] === "secret")).toBe(false);
      // Recreate asks for no token: the new VM gets the same front route with its own new key, the
      // front still adds the token kept on this host, and the VM never sees it.
      const base = deps.run;
      deps.run = async (args, options) => (args[0] === "ls" ? ok("[]") : base(args, options));
      const again = await recreateHost(deps, hostsApi, name, { agents: ["antigravity"] });
      expect(again.front?.port).toBe(41235);
      expect(again.access[0]).toMatchObject({ mode: "endpoint", url: "http://127.0.0.1:4000/", token: "host" });
      const newKey = frontKeys.at(-1)!.trim();
      expect(newKey).not.toBe(key);
      expect(guestConfig?.agents?.providers.antigravity).toEqual({ enabled: true, env: { GOOGLE_GEMINI_BASE_URL: "http://host.docker.internal:41235/r/antigravity", GEMINI_API_KEY: newKey } });
      expect(frontToken(paths, name, "antigravity", "http://127.0.0.1:4000/")).toBe(TOKEN);
      expect([...inputs.values()].join("\n")).not.toContain(TOKEN);
      await removeHost(deps, hostsApi, name);
      expect(existsSync(file)).toBe(false);
    });

    it("writes Pi's endpoint files after its kit's settings", async () => {
      await createHost(deps, hostsApi, {
        source: repo,
        agents: ["pi"],
        access: { pi: { mode: "endpoint", url: "https://api.example.com/v1", token: TOKEN, apiType: "openai-completions", model: "m-1" } },
      });
      const written = calls.find((args) => args[0] === "exec" && args.at(-1)?.includes(".pi/agent"))!;
      const files = JSON.parse(inputs.get(written.join(" "))!);
      expect(files.settings).toEqual({ defaultProvider: "paseo-sbx", defaultModel: "m-1" });
      expect(files.models.providers["paseo-sbx"]).toMatchObject({ baseUrl: "https://api.example.com/v1", api: "openai-completions" });
      expect(files.models.providers["paseo-sbx"].apiKey).toMatch(/^sbx-cs-/);
    });

    it("Recreates an HTTPS endpoint with the token kept on this host, and refuses one of a host that kept none, before anything changes", async () => {
      const created = await createHost(deps, hostsApi, { source: repo, access: { claude: { mode: "endpoint", url: "https://api.example.com", token: TOKEN, auth: "api-key" } } });
      const name = created.record.name;
      const base = deps.run;
      deps.run = async (args, options) => (args[0] === "ls" ? ok("[]") : base(args, options));
      // A host made before the plugin kept a copy: refused, named.
      const kept = readFileSync(hostCredentialsFile(paths, name), "utf8");
      rmSync(hostCredentialsFile(paths, name));
      const before = calls.length;
      await expect(recreateHost(deps, hostsApi, name, { agents: ["claude"] })).rejects.toThrow(/Claude Code's endpoint token is not kept on this host/);
      expect(calls.slice(before).filter((args) => args[0] !== "version")).toEqual([]);
      expect(readRecord(paths, name)).toMatchObject({ state: "active", recreating: false });
      // With its copy, no token is asked again: the endpoint is kept with a new placeholder and the same token.
      writeFileSync(hostCredentialsFile(paths, name), kept);
      const again = await recreateHost(deps, hostsApi, name, { agents: ["claude"] });
      expect(again.access[0]).toMatchObject({ mode: "endpoint", auth: "api-key", token: "sbx" });
      expect(again.access[0].placeholder).not.toBe(created.record.access[0].placeholder);
      const stored = calls.filter((args) => args[1] === "set-custom");
      expect(stored).toHaveLength(2);
      expect(inputs.get(stored[1].join(" "))).toBe(TOKEN);
      const keyed = await recreateHost(deps, hostsApi, created.record.name, { agents: ["claude"], access: { claude: { mode: "key" } } });
      expect(keyed.access).toEqual([expect.objectContaining({ id: "claude", mode: "key", url: null, rule: null })]);
    });
  });

  describe("Kubernetes", () => {
    let kubeAccess: KubeSelection;

    beforeEach(async () => {
      inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
      kubeSettings = { ...kubeSettings, enabled: true };
      let next = 41234;
      deps.freePort = async () => next++;
      const { contexts, file } = await deps.fronts.listContexts("/fixture", [], null);
      kubeAccess = { context: "dev", file, ticket: contexts[0].ticket! };
    });

    it("gives only an opted-in sandbox the kubectl kit, its front's key, rule and port", async () => {
      const created = await createHost(deps, hostsApi, { source: repo, kubeAccess, confirmedDownloads: [KUBECTL.image] });
      const { name, port } = created.record;
      const create = calls.find((args) => args[0] === "create")!;
      expect(create.filter((_, index) => create[index - 1] === "--kit")).toEqual([catalogAgent("claude")!.ref, ensureKubectlKit(paths.root)]);
      const front = created.record.front!;
      expect(front).toEqual({ port: 41235, rule: "localhost:41235" });
      expect(front.port).not.toBe(port);
      expect(created.record.kube).toBe(true);
      // Claude's gateway shares the front.
      expect(created.record.routes).toEqual([{ name: "claude", kind: "claude-gateway" }]);
      expect(created.record.kubeAccess).toEqual({ context: kubeAccess.context, file: kubeAccess.file });
      expect(created.record.kubeBinding).toBeTruthy();
      expect(calls.some((args) => args[0] === "secret")).toBe(false);
      expect(calls).toContainEqual(["policy", "allow", "network", "--sandbox", name, "localhost:41235"]);
      const token = join(paths.root, "front", `${name}.key`);
      expect(statSync(token).mode & 0o777).toBe(0o600);
      expect(calls.flat().join(" ")).not.toContain(readFileSync(token, "utf8").trim());
      // Its port is held for it like a published one, its own host's included.
      expect(reservedPorts(listRecords(paths), name).has(41235)).toBe(true);

      // Recreate keeps the port and makes a new token; Remove takes the token away.
      const before = readFileSync(token, "utf8");
      const base = deps.run;
      let heldAtCreate: boolean | null = null;
      deps.run = async (args, options) => {
        if (args[0] === "create") heldAtCreate = reservedPorts(listRecords(paths)).has(41235);
        return args[0] === "ls" ? ok("[]") : base(args, options);
      };
      // Kubernetes kept from the record: its kubectl kit is confirmed again, as sbx may build it again.
      await expect(recreateHost(deps, hostsApi, name, { agents: ["claude"] })).rejects.toThrow(/Nothing was changed: .*registry\.k8s\.io\/kubectl/);
      const after = await recreateHost(deps, hostsApi, name, { agents: ["claude"], confirmedDownloads: [KUBECTL.image] });
      expect(after.front).toEqual(front);
      expect(after.kube).toBe(true);
      // While the VM is made again, no other host can take the front's port.
      expect(heldAtCreate).toBe(true);
      expect(readFileSync(token, "utf8")).not.toBe(before);
      kubeSettings = { ...kubeSettings, enabled: false };
      await expect(recreateHost(deps, hostsApi, name, { agents: ["claude"], kubeAccess })).rejects.toThrow(/disabled/);
      // Without Kubernetes, the front stays for Claude's gateway, with a new key.
      const withoutKube = await recreateHost(deps, hostsApi, name, { agents: ["claude"], kubeAccess: null });
      expect([withoutKube.kube, withoutKube.front, withoutKube.kubeAccess]).toEqual([false, front, null]);
      expect(existsSync(token)).toBe(true);
      // Without Claude either, there is no front, and no key.
      deps.readGateway = () => null;
      const bare = await recreateHost(deps, hostsApi, name, { agents: ["codex"], kubeAccess: null });
      expect([bare.front, bare.routes]).toEqual([null, []]);
      expect(existsSync(token)).toBe(false);
      kubeSettings = { ...kubeSettings, enabled: true };
      await recreateHost(deps, hostsApi, name, { agents: ["claude"], kubeAccess, confirmedDownloads: [KUBECTL.image] });
      expect(existsSync(token)).toBe(true);
      await removeHost(deps, hostsApi, name);
      expect(existsSync(token)).toBe(false);
    });

    it("does not grant access to another sandbox of the same repository without opt-in", async () => {
      await createHost(deps, hostsApi, { source: repo, kubeAccess, confirmedDownloads: [KUBECTL.image] });
      calls.length = 0;
      const created = await createHost(deps, hostsApi, { source: repo });
      expect(created.record.kube).toBe(false);
      expect(created.record.kubeAccess).toBeNull();
      expect(created.record.kubeBinding).toBeUndefined();
      const create = calls.find((args) => args[0] === "create")!;
      expect(create.filter((_, index) => create[index - 1] === "--kit")).toEqual([catalogAgent("claude")!.ref]);
    });
    it("rejects disabled, missing or stale-file selections before creating a VM", async () => {
      await expect(createHost(deps, hostsApi, { source: repo, kubeAccess: { ...kubeAccess, context: "missing" } })).rejects.toThrow(/not in the kubeconfig/);
      await expect(createHost(deps, hostsApi, { source: repo, kubeAccess: { ...kubeAccess, file: "/previous" } })).rejects.toThrow(/kubeconfig changed/);
      kubeSettings = { ...kubeSettings, enabled: false };
      await expect(createHost(deps, hostsApi, { source: repo, kubeAccess })).rejects.toThrow(/disabled/);
      expect(calls.some(([operation]) => operation === "create")).toBe(false);
    });
  });

  describe("agents", () => {
    const codex = () => catalogAgent("codex")!;
    const kits = () => {
      const create = calls.find((args) => args[0] === "create")!;
      return create.filter((_, index) => create[index - 1] === "--kit");
    };
    const bindings = () => JSON.parse(readFileSync(bindingsFile(paths), "utf8"));

    beforeEach(() => {
      inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    });

    it("makes or recreates no VM that would download a kit not confirmed, and goes on once it is", async () => {
      storedRefs = storedRefs.filter((ref) => ref !== codex().ref);
      await expect(createHost(deps, hostsApi, { source: repo, agents: ["claude", "codex"] })).rejects.toThrow(/^Nothing was created: .*codex-mixin/);
      // Refused before the record, the staging clone or the VM.
      expect(listRecords(paths)).toEqual([]);
      expect(existsSync(paths.stagingDir) ? readdirSync(paths.stagingDir) : []).toEqual([]);
      expect(calls.some((args) => args[0] === "create")).toBe(false);
      await createHost(deps, hostsApi, { source: repo, agents: ["claude", "codex"], confirmedDownloads: [codex().ref] });
      expect(kits()).toEqual([catalogAgent("claude")!.ref, codex().ref]);
      storedRefs.push(codex().ref);

      // A Recreate that adds an agent whose kit is not stored: refused before anything changes.
      const name = nameOf();
      storedRefs = storedRefs.filter((ref) => ref !== catalogAgent("pi")!.ref);
      deps.run = ((base) => async (args: string[], options?: RunOptions) => (args[0] === "ls" ? ok("[]") : base(args, options)))(deps.run);
      calls.length = 0;
      await expect(recreateHost(deps, hostsApi, name, { agents: ["codex", "pi"] })).rejects.toThrow(/^Nothing was changed: .*pi-mixin/);
      expect(readRecord(paths, name)).toMatchObject({ state: "active", mix: [{ id: "claude" }, { id: "codex" }] });
      expect(calls.filter((args) => !["version", "settings", "policy", "secret", "skills", "mcp", "df"].includes(args[0]))).toEqual([]);
      const recreated = await recreateHost(deps, hostsApi, name, { agents: ["codex", "pi"], confirmedDownloads: [catalogAgent("pi")!.ref] });
      expect(recreated.mix.map((entry) => entry.id)).toEqual(["codex", "pi"]);
    });

    it("makes or recreates no VM before the VMs' Node.js download is confirmed, and downloads it once it is", async () => {
      nodeHere = false;
      const pinned = nodeDownload(nodeBuild("x64")).ref;
      await expect(createHost(deps, hostsApi, { source: repo, agents: ["claude"] })).rejects.toThrow(/^Nothing was created: .*Node\.js 24\.23\.0/);
      expect(nodeDownloads).toBe(0);
      expect(listRecords(paths)).toEqual([]);
      expect(calls.some((args) => args[0] === "create")).toBe(false);
      await createHost(deps, hostsApi, { source: repo, agents: ["claude"], confirmedDownloads: [pinned] });
      expect(nodeDownloads).toBe(1);
      expect(readFileSync(join(paths.paseoRuntime, "bin", "node"), "utf8")).toBe("pinned node");

      // Gone again (say, removed by hand): a Recreate asks too.
      const name = nameOf();
      nodeHere = false;
      deps.run = ((base) => async (args: string[], options?: RunOptions) => (args[0] === "ls" ? ok("[]") : base(args, options)))(deps.run);
      await expect(recreateHost(deps, hostsApi, name, { agents: ["claude"] })).rejects.toThrow(/^Nothing was changed: .*nodejs\.org/);
      expect(nodeDownloads).toBe(1);
      await recreateHost(deps, hostsApi, name, { agents: ["claude"], confirmedDownloads: [pinned] });
      expect(nodeDownloads).toBe(2);
    });

    it("says why B ended when a creation's wait for it runs out", async () => {
      daemons.lastExit = () => "B exited (code 127): node: error while loading shared libraries: libatomic.so.1";
      deps.waitHealthy = async () => {
        throw new Error("B did not answer on 127.0.0.1:1 within 60 s (fetch failed)");
      };
      await expect(createHost(deps, hostsApi, { source: repo, agents: ["claude"] })).rejects.toThrow(
        "B did not answer on 127.0.0.1:1 within 60 s (fetch failed); B exited (code 127): node: error while loading shared libraries: libatomic.so.1",
      );
    });

    it("gives a Codex-only host no gateway, binds the OpenAI key and ChatGPT sign-in, and leaves Codex off without either", async () => {
      const created = await createHost(deps, hostsApi, { source: repo, agents: ["codex"] });
      expect(kits()).toEqual([codex().ref]);
      // No front, rule or environment: the host has no Claude.
      expect(calls.some((args) => args[0] === "secret")).toBe(false);
      expect(calls.some((args) => args[0] === "policy" && args[1] === "allow")).toBe(false);
      expect(created.record).toMatchObject({ front: null, routes: [], gatewayPlaceholder: null, gatewayBaseUrl: null, gatewayRule: null });
      expect(frontKeys).toEqual([]);
      expect(bindings()).toEqual({
        bindings: { openai: { apiKey: { domains: ["api.openai.com", "openai.com"] }, oauth: { domains: ["auth.openai.com", "chatgpt.com"] } } },
      });
      expect(created.record.agents).toEqual([{ id: "codex", enabled: false, reason: "no OpenAI API key or ChatGPT sign-in when it was created" }]);
      expect(guestConfig?.agents?.providers).toMatchObject({ codex: { enabled: false }, claude: { enabled: false }, copilot: { enabled: false } });
    });

    it("stores the sandbox's secrets before its VM, and turns on an agent sbx gave its credential to", async () => {
      credentialEnv = "SBX_CRED_OPENAI_MODE=apikey\nSBX_CRED_ANTHROPIC_MODE=none\n";
      const created = await createHost(deps, hostsApi, { source: repo, agents: ["claude", "codex"], secrets: [{ service: "openai", value: "sk-test-1" }] });
      const name = nameOf();
      const stored = calls.findIndex((args) => args.join(" ") === `secret set --sandbox ${name} -f openai`);
      expect(stored).toBeGreaterThan(-1);
      expect(stored).toBeLessThan(calls.findIndex((args) => args[0] === "create"));
      expect(calls.flat()).not.toContain("sk-test-1");
      expect(kits()).toEqual([catalogAgent("claude")!.ref, codex().ref]);
      // Claude has the gateway: only OpenAI is bound.
      expect(Object.keys(bindings().bindings)).toEqual(["openai"]);
      expect(created.record.agents).toEqual([
        { id: "claude", enabled: true, reason: null },
        { id: "codex", enabled: true, reason: null },
      ]);
      expect(guestConfig?.agents?.providers).toMatchObject({ claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: false } });
    });

    it("binds the Anthropic key for Claude without a gateway, and keeps Claude off without one", async () => {
      deps.readGateway = () => null;
      const created = await createHost(deps, hostsApi, { source: repo, agents: ["claude"] });
      expect(bindings().bindings).toEqual({ anthropic: { apiKey: { domains: ["api.anthropic.com", "mcp-proxy.anthropic.com"] } } });
      expect(created.record.front).toBeNull();
      expect(created.record.agents).toEqual([{ id: "claude", enabled: false, reason: "no Anthropic API key when it was created" }]);
    });

    it("refuses conflicting kits on Create before reading the gateway or provisioning", async () => {
      const readGateway = vi.fn(deps.readGateway);
      deps.readGateway = readGateway;
      await expect(createHost(deps, hostsApi, { source: repo, agents: ["claude", "pi"] })).rejects.toThrow(/Claude Code and Pi.*anthropic/);
      expect(readGateway).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(listRecords(paths)).toEqual([]);
      expect(existsSync(bindingsFile(paths))).toBe(false);
    });

    it("refuses no agent, an unknown one, and a secret of a service sbx does not keep, before creating anything", async () => {
      await expect(createHost(deps, hostsApi, { source: repo, agents: [] })).rejects.toThrow(/at least one agent/);
      await expect(createHost(deps, hostsApi, { source: repo, agents: ["muse"] })).rejects.toThrow(/not an agent/);
      // Checked against sbx's services, apart from the agents' access: a `github` token for git passes, a made-up service does not.
      await expect(
        createHost(deps, hostsApi, { source: repo, agents: ["claude"], secrets: [{ service: "nosuch", value: "k" }] }),
      ).rejects.toThrow(/not a service sbx keeps secrets for/);
      await expect(
        createHost(deps, hostsApi, { source: repo, agents: ["codex"], secrets: [{ service: "openai", value: "a\nb" }] }),
      ).rejects.toThrow(/one line/);
      expect(calls).toEqual([]);
      expect(listRecords(paths)).toEqual([]);
    });

    it("creates a host without Claude when the Claude settings cannot be read, and refuses one with Claude", async () => {
      deps.readGateway = () => {
        throw new Error("settings.json is not valid JSON");
      };
      await expect(createHost(deps, hostsApi, { source: repo, agents: ["claude"] })).rejects.toThrow(/not valid JSON/);
      expect(calls).toEqual([]);
      const created = await createHost(deps, hostsApi, { source: repo, agents: ["codex"] });
      expect(created.record.state).toBe("active");
    });

    it("removes the sandbox's secrets when its creation fails", async () => {
      inspectMounts = [];
      await expect(
        createHost(deps, hostsApi, { source: repo, agents: ["codex"], secrets: [{ service: "openai", value: "sk-test-2" }] }),
      ).rejects.toThrow(/differently than asked/);
      const name = nameOf();
      const removed = calls.findIndex((args) => args.join(" ") === `secret rm openai --sandbox ${name} -f`);
      expect(removed).toBeGreaterThan(calls.findIndex((args) => args[0] === "rm"));
      expect(listRecords(paths)).toEqual([]);
      // Its credentials' copy goes with the undo of a first creation.
      expect(existsSync(hostCredentialsFile(paths, name))).toBe(false);
    });
  });

  it("undoes everything when sbx mounts differently than asked", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: "/mangled", read_only: false }];
    await expect(createHost(deps, hostsApi, { source: repo })).rejects.toThrow(/differently than asked/);
    const name = nameOf();
    expect(calls).toContainEqual(["rm", "-f", name]);
    expect(existsSync(join(paths.stagingDir, name))).toBe(false);
    expect(readRecord(paths, name)).toBeNull();
    expect(hostsApi.added).toEqual([]);
    expect(daemons.start).not.toHaveBeenCalled();
  });

  it("removes the registration when B never comes online", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    hostsApi.status = "error";
    await expect(createHost(deps, hostsApi, { source: repo })).rejects.toThrow(/did not come online/);
    expect(hostsApi.removed).toEqual(["hst_1"]);
    expect(daemons.stop).toHaveBeenCalled();
    expect(calls.some((args) => args[0] === "rm")).toBe(true);
    expect(listRecords(paths)).toEqual([]);
  });

  it("keeps the record failed when the undo cannot remove the VM", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: "/mangled", read_only: false }];
    rmResult = { code: 1, stdout: "", stderr: "timed out" };
    await expect(createHost(deps, hostsApi, { source: repo, cpus: 0 })).rejects.toThrow(/differently than asked/);
    const name = nameOf();
    expect(calls.find((args) => args[0] === "create")).not.toContain("--cpus");
    expect(readRecord(paths, name)).toMatchObject({ state: "failed", error: expect.stringContaining("timed out") });
  });

  it("downloads nothing at plugin start: without the pinned Node.js, the copy keeps its node and the host comes up", async () => {
    nodeHere = false;
    mkdirSync(join(paths.paseoRuntime, "bin"), { recursive: true });
    writeFileSync(join(paths.paseoRuntime, "bin", "node"), "the node the copy had", { mode: 0o755 });
    writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b", state: "active" }));
    await bringUpHosts(deps);
    expect(nodeDownloads).toBe(0);
    expect(readFileSync(join(paths.paseoRuntime, "bin", "node"), "utf8")).toBe("the node the copy had");
    expect(daemons.start).toHaveBeenCalledWith(expect.objectContaining({ name: "paseo-host-app-0123abcd" }));
  });

  it("removes and starts a recorded sandbox host", async () => {
    const staging = join(paths.stagingDir, "paseo-host-app-0123abcd");
    mkdirSync(staging, { recursive: true });
    writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b", gatewayPlaceholder: "sbx-cs-PH1", state: "stopped" }));
    const started = await startHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(started.state).toBe("active");
    await removeHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(hostsApi.removed).toEqual(["hst_1"]);
    expect(calls).toContainEqual(["rm", "-f", "paseo-host-app-0123abcd"]);
    expect(existsSync(staging)).toBe(false);
    expect(listRecords(paths)).toEqual([]);
  });

  it("refreshes a host's skills at Start and plugin start without waiting for the library, and Remove takes its folder", async () => {
    librarySkill("one", "v1");
    const staging = join(paths.stagingDir, "paseo-host-app-0123abcd");
    mkdirSync(staging, { recursive: true });
    writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b", state: "stopped", skills: ["one"] }));
    const copy = () => readFileSync(join(paths.root, "skills", "paseo-host-app-0123abcd", "one", "SKILL.md"), "utf8");
    await startHost(deps, hostsApi, "paseo-host-app-0123abcd");
    // Queued behind the refresh Start set off.
    await syncSkills(deps, "paseo-host-app-0123abcd");
    expect(copy()).toBe("v1");
    librarySkill("one", "v2");
    await bringUpHosts(deps);
    await syncSkills(deps, "paseo-host-app-0123abcd");
    expect(copy()).toBe("v2");
    // A library change under way (a slow `sbx skills add`) does not hold Start.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const run = deps.run;
    deps.run = async (args, options) => (args[0] === "skills" && args[1] === "add" ? (await held, ok()) : run(args, options));
    const adding = addSkills(deps, { repository: "owner/repo" });
    await stopHost(deps, hostsApi, "paseo-host-app-0123abcd");
    await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).resolves.toMatchObject({ state: "active" });
    release();
    await adding;
    deps.run = run;
    // A skill the library lost does not keep the host down: its last copy stays.
    library = { store: library.store, skills: ["gone"] };
    await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).resolves.toMatchObject({ state: "active" });
    await syncSkills(deps, "paseo-host-app-0123abcd").catch(() => undefined);
    await removeHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(existsSync(join(paths.root, "skills", "paseo-host-app-0123abcd"))).toBe(false);
  });

  it("keeps a host it could not remove as failed, for another Remove", async () => {
    const staging = join(paths.stagingDir, "paseo-host-app-0123abcd");
    mkdirSync(staging, { recursive: true });
    writeRecord(paths, record({ registrationId: "hst_1", gatewayPlaceholder: "sbx-cs-PH1" }));
    rmResult = { code: 1, stdout: "", stderr: "daemon not running" };
    await expect(removeHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/daemon not running/);
    expect(readRecord(paths, "paseo-host-app-0123abcd")).toMatchObject({ state: "failed", registrationId: null });
    expect(existsSync(staging)).toBe(true);
    rmResult = ok();
    hostsApi.registered = false;
    await removeHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(hostsApi.removed).toEqual(["hst_1"]);
    expect(listRecords(paths)).toEqual([]);
  });

  it("removes the keys stored for a host whose VM never came to exist", async () => {
    // Left provisioning by a plugin that stopped between storing its key and creating its VM.
    const codex = catalogAgent("codex")!;
    writeRecord(paths, record({ state: "failed", mix: [{ id: "codex", ref: codex.ref, version: codex.version }] }));
    rmResult = { code: 1, stdout: "", stderr: "sandbox 'paseo-host-app-0123abcd' not found" };
    await removeHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(calls).toContainEqual(["secret", "rm", "openai", "--sandbox", "paseo-host-app-0123abcd", "-f"]);
    expect(listRecords(paths)).toEqual([]);
  });

  it("leaves a running creation to Cancel, which undoes it", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    let healthy!: () => void;
    deps.waitHealthy = () => new Promise<void>((resolve) => (healthy = resolve));
    const creation = createHost(deps, hostsApi, { source: repo });
    await vi.waitFor(() => expect(healthy).toBeTypeOf("function"));
    const name = nameOf();
    expect(readRecord(paths, name)).toMatchObject({ state: "provisioning", step: "Starting Paseo in the VM" });
    await expect(removeHost(deps, hostsApi, name)).rejects.toThrow(/still being created/);
    expect(cancelCreation(name)).toBe(true);
    await expect(creation).rejects.toThrow(/Cancelled/);
    expect(calls).toContainEqual(["rm", "-f", name]);
    expect(daemons.stop).toHaveBeenCalledWith(name);
    expect(readRecord(paths, name)).toBeNull();
    expect(cancelCreation(name)).toBe(false);
  });

  it("leaves no B health check unhandled when cancelled just before it", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      deps.waitHealthy = async () => {
        cancelCreation(nameOf());
        throw new Error("B did not answer");
      };
      await expect(createHost(deps, hostsApi, { source: repo })).rejects.toThrow(/Cancelled/);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("kills sbx create on Cancel", async () => {
    createHangs = true;
    const creation = createHost(deps, hostsApi, { source: repo });
    await vi.waitFor(() => expect(calls.some((args) => args[0] === "create")).toBe(true));
    const name = nameOf();
    expect(readRecord(paths, name)?.step).toBe("Creating the VM");
    cancelCreation(name);
    await expect(creation).rejects.toThrow("Cancelled: everything created for it was removed");
    expect(calls).toContainEqual(["rm", "-f", name]);
    expect(existsSync(join(paths.stagingDir, name))).toBe(false);
    expect(readRecord(paths, name)).toBeNull();
  });

  it("removes the staging folder only once git, killed by Cancel, has let go of it", async () => {
    const bin = join(root, "fake-bin");
    mkdirSync(bin);
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    // A clone that runs until killed and, like git checking out, writes into the folder once more
    // after the signal. Everything else goes to the real git.
    writeFileSync(
      join(bin, "git"),
      `#!/usr/bin/env bash
for a in "$@"; do
  if [ "$a" = clone ]; then
    dest="\${@: -1}"
    mkdir -p "$dest"
    trap 'sleep 0.3; mkdir -p "$dest/late"; exit 1' TERM
    while :; do sleep 0.05; done
  fi
done
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const creation = createHost(deps, hostsApi, { source: repo });
      let name = "";
      await vi.waitFor(() => {
        name = listRecords(paths)[0]?.name ?? "";
        expect(name).not.toBe("");
        expect(existsSync(join(paths.stagingDir, name, "app"))).toBe(true);
      });
      expect(readRecord(paths, name)?.step).toBe("Cloning the repository");
      cancelCreation(name);
      await expect(creation).rejects.toThrow(/Cancelled/);
      // Longer than the fake git's last write: removing the folder before git exits shows up here.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(existsSync(join(paths.stagingDir, name))).toBe(false);
      expect(readRecord(paths, name)).toBeNull();
      expect(calls.filter((args) => !["policy", "settings", "version", "skills", "df"].includes(args[0]))).toEqual([]);
    } finally {
      process.env.PATH = path;
    }
  });

  it("refuses a new branch named like its base before creating anything", async () => {
    await expect(createHost(deps, hostsApi, { source: repo, newBranch: "main" })).rejects.toThrow(/is the base branch/);
    expect(calls).toEqual([]);
    expect(listRecords(paths)).toEqual([]);
  });

  it("removes a provisioning record no creation owns", async () => {
    writeRecord(paths, record({ state: "provisioning" }));
    await removeHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(calls).toContainEqual(["rm", "-f", "paseo-host-app-0123abcd"]);
    expect(listRecords(paths)).toEqual([]);
  });

  it("cuts a new branch in the clone only, and names the host after it", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    const created = await createHost(deps, hostsApi, { source: repo, newBranch: "feat/try" });
    expect(created.record.branch).toBe("feat/try");
    expect(gitRun(created.record.staging!, "branch", "--show-current")).toBe("feat/try");
    expect(gitRun(repo, "branch", "--list", "feat/try")).toBe("");
    expect(hostsApi.added).toMatchObject([{ label: "sbx · app/feat/try" }]);
    await expect(createHost(deps, hostsApi, { source: repo, newBranch: "bad..name" })).rejects.toThrow(/not a valid branch name/);
  });

  it("takes only sbx's own 'not found' for a VM already gone", async () => {
    rmResult = { code: 1, stdout: "", stderr: "error: sandbox 'paseo-host-app-0123abcd' not found\n  try: sbx ls\n" };
    await expect(removeSandbox(deps.run, "paseo-host-app-0123abcd")).resolves.toBeUndefined();
    rmResult = { code: 1, stdout: "", stderr: "error: docker socket not found\n" };
    await expect(removeSandbox(deps.run, "paseo-host-app-0123abcd")).rejects.toThrow(/docker socket not found/);
  });

  it("removes the registration when the record cannot take it", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    const add = hostsApi.add.bind(hostsApi);
    hostsApi.add = async (input) => {
      const added = await add(input);
      rmSync(paths.recordsDir, { recursive: true, force: true });
      return added;
    };
    await expect(createHost(deps, hostsApi, { source: repo })).rejects.toThrow(/no sandbox host/);
    expect(hostsApi.removed).toEqual(["hst_1"]);
  });

  it("keeps a host failed, not active, when its staging clone cannot be deleted", async () => {
    const staging = join(paths.stagingDir, "paseo-host-app-0123abcd", "app");
    mkdirSync(join(staging, "sub"), { recursive: true });
    writeFileSync(join(staging, "sub", "f"), "");
    writeRecord(paths, record({ staging }));
    chmodSync(join(staging, "sub"), 0o500);
    try {
      await expect(removeHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow();
      expect(readRecord(paths, "paseo-host-app-0123abcd")?.state).toBe("failed");
    } finally {
      chmodSync(join(staging, "sub"), 0o700);
    }
  });

  it("leaves a B that was already running alone when Start fails", async () => {
    writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b" }));
    daemons.isRunning = () => true;
    hostsApi.update = async () => {
      throw new Error("no such host");
    };
    await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/no such host/);
    expect(daemons.stop).not.toHaveBeenCalled();
    expect(readRecord(paths, "paseo-host-app-0123abcd")?.state).toBe("active");
  });

  it("starts the other hosts when one record cannot be written at plugin start", async () => {
    writeRecord(paths, record({ name: "paseo-host-a-0000000a", state: "provisioning" }));
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active" }));
    chmodSync(paths.recordsDir, 0o500);
    try {
      await expect(startHostRuntime(deps)).resolves.toBeUndefined();
    } finally {
      chmodSync(paths.recordsDir, 0o700);
    }
    expect(daemons.start.mock.calls.map((call) => call[0].name)).toEqual(["paseo-host-b-0000000b"]);
  });

  it("starts only complete hosts, and stops B when it does not come up", async () => {
    for (const state of ["failed", "provisioning"] as const) {
      writeRecord(paths, record({ state, registrationId: "hst_1" }));
      await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/remove it and create it again/);
    }
    expect(daemons.start).not.toHaveBeenCalled();
    writeRecord(paths, record({ state: "stopped", registrationId: "hst_1", serverId: "srv_b" }));
    deps.waitHealthy = async () => {
      throw new Error("B did not answer");
    };
    await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/did not answer/);
    expect(daemons.stop).toHaveBeenCalledWith("paseo-host-app-0123abcd");
    expect(readRecord(paths, "paseo-host-app-0123abcd")).toMatchObject({ state: "stopped", error: expect.stringContaining("did not answer") });
  });

  it("refuses to start a host with an sbx older than the plugin's minimum", async () => {
    writeRecord(paths, record({ state: "stopped", registrationId: "hst_1", serverId: "srv_b" }));
    const prior = deps.run;
    deps.run = async (args, options) => (args[0] === "version" ? { code: 0, stdout: "sbx version v0.54.1 4bec4a5 (build 1)\n", stderr: "" } : prior(args, options));
    await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow("This plugin needs sbx 0.55.0 or later; this host has 0.54.1. Update sbx.");
    expect(daemons.start).not.toHaveBeenCalled();
  });

  it("stops a host: its VM, B and registration, keeping its workspace", async () => {
    const updates: unknown[] = [];
    hostsApi.update = async (...args: unknown[]) => {
      updates.push(args);
      return {} as never;
    };
    writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b", workspaceId: "ws_1" }));
    const stopped = await stopHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(stopped).toMatchObject({ state: "stopped", workspaceId: "ws_1" });
    expect(daemons.stop).toHaveBeenCalledWith("paseo-host-app-0123abcd");
    expect(calls).toContainEqual(["stop", "paseo-host-app-0123abcd"]);
    expect(updates).toEqual([["hst_1", { enabled: false }]]);
    await expect(stopHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/only a running one stops/);
    expect((await stopHost(deps, hostsApi, "paseo-host-app-0123abcd", "archived")).workspaceId).toBeNull();
  });

  it("keeps a stopped host's published ports, and publishes again on Start the ones sbx did not bring back", async () => {
    const name = "paseo-host-app-0123abcd";
    const base = deps.run;
    let listedPorts = [
      { host_ip: "127.0.0.1", host_port: 40123, sandbox_port: 6767, protocol: "tcp4" },
      { host_ip: "127.0.0.1", host_port: 46891, sandbox_port: 3000, protocol: "tcp4" },
      { host_ip: "127.0.0.1", host_port: 46892, sandbox_port: 4000, protocol: "tcp4" },
    ];
    deps.run = async (args, options) => {
      if (args[0] === "ls" && args[1] === "--json") {
        calls.push(args);
        return ok(JSON.stringify([{ name, status: "running", ports: listedPorts }]));
      }
      if (args[0] === "port" && args[3] === "127.0.0.1:46892:4000") {
        calls.push(args);
        return { code: 1, stdout: "", stderr: "error: address already in use" };
      }
      return base(args, options);
    };
    writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b" }));
    const stopped = await stopHost(deps, hostsApi, name);
    expect(stopped.ports).toEqual([
      { hostPort: 46891, sandboxPort: 3000 },
      { hostPort: 46892, sandboxPort: 4000 },
    ]);
    // sbx brought one back; the other's port was taken meanwhile.
    listedPorts = listedPorts.slice(0, 2);
    calls.length = 0;
    const started = await startHost(deps, hostsApi, name);
    expect(calls).toContainEqual(["port", "publish", name, "127.0.0.1:46892:4000", "--json"]);
    expect(calls).not.toContainEqual(["port", "publish", name, "127.0.0.1:46891:3000", "--json"]);
    expect(started).toMatchObject({ state: "active", ports: [{ hostPort: 46891, sandboxPort: 3000 }] });
    expect(started.error).toMatch(/46892.*already in use/);
  });

  it("keeps a host's ports when its VM is already down at Stop, and says so when Start cannot check them", async () => {
    const name = "paseo-host-app-0123abcd";
    const kept = [{ hostPort: 46891, sandboxPort: 3000 }];
    const base = deps.run;
    let listing: SbxResult = ok(JSON.stringify([{ name, status: "stopped", ports: [] }]));
    deps.run = async (args, options) => (args[0] === "ls" && args[1] === "--json" ? listing : base(args, options));
    writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b", ports: kept }));
    expect((await stopHost(deps, hostsApi, name)).ports).toEqual(kept);
    listing = ok("[]");
    writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b", ports: kept }));
    expect((await stopHost(deps, hostsApi, name)).ports).toEqual(kept);

    listing = { code: 1, stdout: "", stderr: "timed out after 20 s" };
    const started = await startHost(deps, hostsApi, name);
    expect(started).toMatchObject({ state: "active", ports: kept });
    expect(started.error).toMatch(/ports not checked after Start: .*timed out/);
  });

  it("skips a host from before the repository key while git cannot tell, then applies its rules and records the key", async () => {
    const bin = join(root, "fake-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeRecord(paths, record({ source: repo }));
    deps.run = async (args) => {
      calls.push(args);
      return args[1] === "ls" ? ok(JSON.stringify({ rules: [] })) : ok();
    };
    const rules = (repository: string) => (repository === repoKey() ? ["shared.example"] : []);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      await reconcileNetwork(deps, rules);
    } finally {
      process.env.PATH = path;
    }
    expect(calls).toEqual([]);
    expect(readRecord(paths, "paseo-host-app-0123abcd")?.repository).toBeNull();
    await reconcileNetwork(deps, rules);
    expect(calls.filter((args) => args[1] === "allow").map((args) => args[5])).toEqual(["shared.example"]);
    // Kept on the record, so the host keeps its repository's rules once its worktree is gone.
    expect(readRecord(paths, "paseo-host-app-0123abcd")?.repository).toBe(repoKey());
  });

  it("never gives a new host a port another host holds, even a stopped one", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    writeRecord(paths, record({ name: "paseo-host-old-0000000a", port: 41001, state: "stopped", ports: [{ hostPort: 41002, sandboxPort: 3000 }] }));
    const draws = [41001, 41002, 41003, 41001, 41003, 41004];
    deps.freePort = async () => draws.shift()!;
    const created = await createHost(deps, hostsApi, { source: repo });
    expect(created.record.port).toBe(41003);
    // Nor its own port to its front.
    expect(created.record.front?.port).toBe(41004);
  });

  it("gives every worktree of a repository the same rules", async () => {
    const worktree = join(root, "app-feature");
    gitRun(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    writeRecord(paths, record({ name: "paseo-host-a-0000000a", source: repo }));
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", source: worktree }));
    writeRecord(paths, record({ name: "paseo-host-c-0000000c", source: "/src/other" }));
    deps.run = async (args) => {
      calls.push(args);
      if (args[0] === "skills") return ok(JSON.stringify(library));
      return args[1] === "ls" ? ok(JSON.stringify({ rules: [] })) : ok();
    };
    const key = repoKey();
    expect((await prepareHost({ source: worktree }, deps)).repository).toBe(key);
    await reconcileNetwork(deps, (repository) => (repository === key ? ["shared.example"] : ["other.example"]), new Set([key]));
    const allows = calls.filter((args) => args[1] === "allow").map((args) => [args[4], args[5]]);
    expect(allows).toEqual([
      ["paseo-host-a-0000000a", "shared.example"],
      ["paseo-host-b-0000000b", "shared.example"],
    ]);
  });

  it("starts an archived host: registration enabled, online, then its workspace opened again", async () => {
    const steps: string[] = [];
    hostsApi.status = "offline";
    hostsApi.update = async (...args: unknown[]) => {
      steps.push(`update ${JSON.stringify(args)}`);
      hostsApi.status = "online";
      return {} as never;
    };
    hostsApi.client = (async () => ({
      workspaces: {
        async open(input: unknown) {
          steps.push(`open ${JSON.stringify(input)}`);
          return { id: "ws_2" };
        },
      },
      async dispose() {},
    })) as never;
    writeRecord(paths, record({ state: "archived", registrationId: "hst_1", serverId: "srv_b" }));
    const started = await startHost(deps, hostsApi, "paseo-host-app-0123abcd");
    expect(started).toMatchObject({ state: "active", workspaceId: "ws_2" });
    expect(steps).toEqual([`update ["hst_1",{"enabled":true}]`, `open {"cwd":"${record().staging}"}`]);
    expect(daemons.start).toHaveBeenCalledOnce();
  });

  it("takes a host whose Start failed down again, keeping its state", async () => {
    const updates: unknown[] = [];
    hostsApi.update = async (...args: unknown[]) => {
      updates.push(args);
      return {} as never;
    };
    hostsApi.client = (async () => {
      throw new Error("B is not answering");
    }) as never;
    writeRecord(paths, record({ state: "archived", registrationId: "hst_1", serverId: "srv_b" }));
    await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/not answering/);
    expect(readRecord(paths, "paseo-host-app-0123abcd")).toMatchObject({ state: "archived", error: expect.stringContaining("not answering") });
    expect(calls).toContainEqual(["stop", "paseo-host-app-0123abcd"]);
    expect(updates.at(-1)).toEqual(["hst_1", { enabled: false }]);

    calls.length = 0;
    writeRecord(paths, record({ state: "stopped", registrationId: "hst_1", serverId: "srv_b" }));
    deps.waitHealthy = async () => {
      throw new Error("no answer");
    };
    await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/no answer/);
    expect(calls).toContainEqual(["stop", "paseo-host-app-0123abcd"]);
    expect(readRecord(paths, "paseo-host-app-0123abcd")?.state).toBe("stopped");

    // An active host whose B was not running (between restarts) becomes stopped, so Start is offered.
    calls.length = 0;
    updates.length = 0;
    writeRecord(paths, record({ state: "active", registrationId: "hst_1", serverId: "srv_b" }));
    await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/no answer/);
    expect(readRecord(paths, "paseo-host-app-0123abcd")?.state).toBe("stopped");
    expect(calls).toContainEqual(["stop", "paseo-host-app-0123abcd"]);
    expect(updates.at(-1)).toEqual(["hst_1", { enabled: false }]);
  });

  it("keeps a host whose failed Start could not stop its VM active and supervised", async () => {
    writeRecord(paths, record({ state: "stopped", registrationId: "hst_1", serverId: "srv_b" }));
    deps.waitHealthy = async () => {
      throw new Error("no answer");
    };
    deps.run = async (args) => {
      calls.push(args);
      return args[0] === "stop" ? { code: 1, stdout: "", stderr: "timed out after 120 s" } : ok();
    };
    await expect(startHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/no answer/);
    expect(readRecord(paths, "paseo-host-app-0123abcd")).toMatchObject({ state: "active", error: expect.stringContaining("stopping the VM") });
    expect(daemons.start).toHaveBeenCalledTimes(2);
  });

  it("keeps supervising a host whose VM would not stop", async () => {
    writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b" }));
    deps.run = async (args) => {
      calls.push(args);
      return args[0] === "stop" ? { code: 1, stdout: "", stderr: "timed out after 120 s" } : ok();
    };
    await expect(stopHost(deps, hostsApi, "paseo-host-app-0123abcd")).rejects.toThrow(/timed out/);
    expect(readRecord(paths, "paseo-host-app-0123abcd")).toMatchObject({ state: "active", error: expect.stringContaining("stopping the VM") });
    expect(daemons.start).toHaveBeenCalledOnce();
  });

  it("leaves a creation that started meanwhile alone at plugin start", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    let healthy!: () => void;
    deps.waitHealthy = () => new Promise<void>((resolve) => (healthy = resolve));
    const creation = createHost(deps, hostsApi, { source: repo });
    await vi.waitFor(() => expect(healthy).toBeTypeOf("function"));
    await startHostRuntime(deps);
    const name = nameOf();
    expect(readRecord(paths, name)?.state).toBe("provisioning");
    healthy();
    await expect(creation).resolves.toMatchObject({ record: { state: "active" } });
  });

  it("marks an interrupted creation failed, refreshes the Paseo copy and resumes active hosts at start", async () => {
    writeRecord(paths, record({ name: "paseo-host-a-0000000a", state: "provisioning" }));
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active" }));
    await startHostRuntime(deps);
    expect(existsSync(join(paths.paseoRuntime, ".stamp.json"))).toBe(true);
    expect(readRecord(paths, "paseo-host-a-0000000a")?.state).toBe("failed");
    expect(daemons.start).toHaveBeenCalledTimes(1);
    expect(daemons.start.mock.calls[0][0].name).toBe("paseo-host-b-0000000b");
  });

  it("tells, at start, a Recreate stopped before its VM went from one stopped after", async () => {
    writeRecord(paths, record({ name: "paseo-host-a-0000000a", state: "provisioning", recreating: true, step: CAPTURING_COMMITS }));
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "provisioning", recreating: true, step: "Creating the VM" }));
    await startHostRuntime(deps);
    const capturing = readRecord(paths, "paseo-host-a-0000000a")!;
    expect(capturing.state).toBe("failed");
    expect(capturing.error).toMatch(/the VM was not removed.*Recreate again/);
    expect(capturing.error).not.toMatch(/in the staging clone|Remove/);
    expect(readRecord(paths, "paseo-host-b-0000000b")?.error).toMatch(/the VM's commits are in the staging clone/);
  });

  describe("Recreate", () => {
    let vm: string;
    let listed: object[];

    beforeEach(() => {
      inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
      listed = [];
      const base = deps.run;
      deps.run = async (args, options) => {
        if (args[0] === "ls" && args[1] === "--json") {
          calls.push(args);
          return ok(JSON.stringify(listed));
        }
        return base(args, options);
      };
    });

    /** A Claude host, with its VM's clone a commit ahead of the staging clone. */
    async function hostWithWork() {
      const created = await createHost(deps, hostsApi, { source: repo });
      const { name } = created.record;
      const staging = created.record.staging!;
      vm = join(root, "vm");
      execFileSync("git", ["clone", "-q", staging, vm]);
      writeFileSync(join(vm, "work.txt"), "from the VM\n");
      gitRun(vm, "add", "work.txt");
      gitRun(vm, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "work");
      gitRun(staging, "remote", "add", `sandbox-${name}`, vm);
      listed = [{ name, status: "running", memory_mib: 4096, cpus: 2, ports: [] }];
      calls = [];
      hostsApi.added.length = 0;
      daemons.start.mockClear();
      return created.record;
    }

    it("refuses conflicting kits before stopping or changing an active host", async () => {
      const before = await hostWithWork();
      const refs = gitRun(before.staging!, "show-ref");
      daemons.stop.mockClear();
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["claude", "pi"] })).rejects.toThrow(/Claude Code and Pi.*anthropic/);
      expect(calls).toEqual([]);
      expect(daemons.stop).not.toHaveBeenCalled();
      expect(hostsApi.removed).toEqual([]);
      expect(readRecord(paths, before.name)).toEqual(before);
      expect(gitRun(before.staging!, "show-ref")).toBe(refs);
    });

    it("keeps its own MCP servers and skills, never the repository's list, unless new ones are given", async () => {
      librarySkill("one");
      librarySkill("two");
      deps.mcpServers = async () => ["deepwiki"];
      const before = await hostWithWork();
      const created = { record: updateRecord(paths, before.name, { skills: ["one"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }] }) };
      deps.mcpServers = async () => ["exa"];
      calls = [];
      await recreateHost(deps, hostsApi, created.record.name, { agents: ["claude"] });
      let create = calls.find((args) => args[0] === "create")!;
      expect(create[create.indexOf("--static-mcp") + 1]).toBe("deepwiki");
      expect(readRecord(paths, created.record.name)).toMatchObject({ mcp: ["deepwiki"], mcpLoaded: ["deepwiki"], skills: ["one"] });
      expect(copied(created.record.name)).toEqual(["one"]);
      calls = [];
      await recreateHost(deps, hostsApi, created.record.name, { agents: ["claude"], mcp: ["exa"], skills: ["two"] });
      create = calls.find((args) => args[0] === "create")!;
      expect(create[create.indexOf("--static-mcp") + 1]).toBe("exa");
      expect(readRecord(paths, created.record.name)).toMatchObject({ mcp: ["exa"], mcpLoaded: ["exa"], skills: ["two"] });
      expect(copied(created.record.name)).toEqual(["two"]);
      await expect(recreateHost(deps, hostsApi, created.record.name, { agents: ["claude"], mcp: ["nope"] })).rejects.toThrow(/not registered: nope/);
    });

    it("keeps a choice made in the MCP or Skills tab while Recreate got ready", async () => {
      librarySkill("one");
      librarySkill("two");
      const before = await hostWithWork();
      updateRecord(paths, before.name, { mcp: ["deepwiki"], skills: ["one"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }] });
      const install = deps.paseoInstall;
      // While Recreate syncs the Paseo copy, a change lands from the host's tabs.
      deps.paseoInstall = () => {
        updateRecord(paths, before.name, { mcp: ["exa"], skills: ["two"], profiles: [{ id: "claude", skills: ["two"], rules: [], mcp: true }] });
        return install();
      };
      await recreateHost(deps, hostsApi, before.name, { agents: ["claude"] });
      expect(readRecord(paths, before.name)).toMatchObject({ mcp: ["exa"], mcpLoaded: ["exa"], skills: ["two"] });
    });

    it("gives a host from before per-sandbox skills every library skill, and refuses when the library cannot be read", async () => {
      librarySkill("one");
      librarySkill("two");
      const before = await hostWithWork();
      const old = updateRecord(paths, before.name, { skills: null, profiles: null, skillsMount: "shared" });
      rmSync(join(paths.root, "skills", before.name), { recursive: true, force: true });
      daemons.stop.mockClear();
      const run = deps.run;
      deps.run = async (args, options) =>
        args[0] === "skills" ? (calls.push(args), ok("skills: experimental output\n")) : run(args, options);
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["claude"] })).rejects.toThrow(/skills library cannot be read.*nothing was changed/);
      expect(calls.filter((args) => !["version", "skills", "settings", "policy", "df"].includes(args[0]))).toEqual([]);
      expect(daemons.stop).not.toHaveBeenCalled();
      expect(readRecord(paths, before.name)).toEqual(old);
      deps.run = run;
      await recreateHost(deps, hostsApi, before.name, { agents: ["claude"] });
      expect(readRecord(paths, before.name)?.skills).toEqual(["one", "two"]);
      expect(copied(before.name)).toEqual(["one", "two"]);
    });

    it("gives each agent of the new mix a profile: its own, one given or like another, else every skill the sandbox has", async () => {
      librarySkill("one");
      librarySkill("two");
      const before = await hostWithWork();
      updateRecord(paths, before.name, { skills: ["one"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }] });
      credentialEnv = "SBX_CRED_OPENAI_MODE=apikey\nSBX_CRED_ANTHROPIC_MODE=none\n";
      const secrets = [{ service: "openai", value: "sk-test-2" }];
      // Refused before anything changes.
      const refused: [{ id: string; skills?: string[]; rules?: string[]; mcp?: boolean; like?: string }[], RegExp][] = [
        [[{ id: "pi", skills: [], rules: [], mcp: true }], /profile was given for pi, which is not one of the agents asked for/],
        [[{ id: "codex", like: "pi" }], /codex cannot be like pi, which the sandbox does not have/],
        [[{ id: "codex" }], /codex's profile needs skills, rules or MCP, or another agent to be like/],
        [[{ id: "codex", skills: [], like: "claude" }], /codex's profile has its own choices and another agent to be like: give one of them/],
        [[{ id: "codex", mcp: false, like: "claude" }], /codex's profile has its own choices and another agent to be like: give one of them/],
        [[{ id: "codex", skills: ["nope"], rules: [], mcp: true }], /not in the skills library: nope/],
        [[{ id: "codex", rules: ["nope"] }], /not in the rules library: nope/],
      ];
      for (const [profiles, why] of refused) {
        await expect(recreateHost(deps, hostsApi, before.name, { agents: ["claude", "codex"], secrets, profiles })).rejects.toThrow(why);
      }
      expect(calls.filter((args) => !["version", "skills", "settings", "policy", "secret", "mcp", "df"].includes(args[0]))).toEqual([]);
      // An agent added and not given gets every skill the sandbox has.
      await recreateHost(deps, hostsApi, before.name, { agents: ["claude", "codex"], secrets });
      expect(readRecord(paths, before.name)).toMatchObject({ skills: ["one"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }, { id: "codex", skills: ["one"], rules: [], mcp: true }], skillsMount: "per-agent" });
      // Given skills, and like another agent.
      await recreateHost(deps, hostsApi, before.name, { agents: ["claude", "codex"], secrets, profiles: [{ id: "claude", skills: ["one", "two"], rules: [], mcp: true }, { id: "codex", skills: [], rules: [], mcp: true }] });
      expect(readRecord(paths, before.name)?.profiles).toEqual([{ id: "claude", skills: ["one", "two"], rules: [], mcp: true }, { id: "codex", skills: [], rules: [], mcp: true }]);
      expect(copied(before.name, "claude")).toEqual(["one", "two"]);
      expect(copied(before.name, "codex")).toEqual([]);
      await recreateHost(deps, hostsApi, before.name, { agents: ["claude", "codex"], secrets, profiles: [{ id: "codex", like: "claude" }] });
      expect(readRecord(paths, before.name)?.profiles).toEqual([{ id: "claude", skills: ["one", "two"], rules: [], mcp: true }, { id: "codex", skills: ["one", "two"], rules: [], mcp: true }]);
      // `skills` given is every agent's; a removed agent's profile and folder go.
      await recreateHost(deps, hostsApi, before.name, { agents: ["codex"], secrets, skills: ["two"] });
      expect(readRecord(paths, before.name)).toMatchObject({ skills: ["two"], profiles: [{ id: "codex", skills: ["two"], rules: [], mcp: true }] });
      expect(existsSync(join(paths.root, "profiles", before.name, "claude"))).toBe(false);
      expect(copied(before.name, "codex")).toEqual(["two"]);
      // Rules and MCP: given for one, every rule the sandbox had for an agent added (none here), `like` copies them.
      await saveRule(deps, "style", "---\npaths:\n  - src/**\n---\nTabs.\n");
      await recreateHost(deps, hostsApi, before.name, { agents: ["claude", "codex"], secrets, profiles: [{ id: "codex", rules: ["style"], mcp: false }] });
      expect(readRecord(paths, before.name)?.profiles).toEqual([
        { id: "claude", skills: ["two"], rules: [], mcp: true },
        { id: "codex", skills: ["two"], rules: ["style"], mcp: false },
      ]);
      expect(readdirSync(join(paths.root, "profiles", before.name, "claude", "rules"))).toEqual([]);
      expect(readFileSync(join(paths.root, "profiles", before.name, "codex", "RULES.md"), "utf8")).toBe("Tabs.\n");
      const launch = daemonArgs(readRecord(paths, before.name)!, paths.paseoRuntime).at(-1)!;
      expect(launch).toContain('psbx_link "/home/agent/.claude/rules" "/home/agent/.paseo-sbx/profiles/claude/rules" "claude" rules "claude-rules"');
      expect(launch).toContain("psbx_codex_rules");
      expect(launch).toContain('psbx_mcp_toml "/home/agent/.codex/config.toml" "codex" off');
      expect(launch).toContain('psbx_mcp_json "/home/agent/.claude.json" "claude" on');
      await recreateHost(deps, hostsApi, before.name, { agents: ["claude", "codex"], secrets, profiles: [{ id: "claude", like: "codex" }] });
      expect(readRecord(paths, before.name)?.profiles?.[0]).toEqual({ id: "claude", skills: ["two"], rules: ["style"], mcp: false });
      // Claude Code gets the rule as it is, its frontmatter kept.
      expect(readFileSync(join(paths.root, "profiles", before.name, "claude", "rules", "style.md"), "utf8")).toContain("paths:");
      // Removed and added again with nothing given: every rule the sandbox has.
      await recreateHost(deps, hostsApi, before.name, { agents: ["codex"], secrets });
      await recreateHost(deps, hostsApi, before.name, { agents: ["codex", "claude"], secrets });
      expect(readRecord(paths, before.name)?.profiles?.[1]).toEqual({ id: "claude", skills: ["two"], rules: ["style"], mcp: true });
    });

    it("moves a host made before profiles to per-agent skills, each agent with the skills it saw", async () => {
      librarySkill("one");
      const before = await hostWithWork();
      // As a host made before profiles: one shared folder, every agent with its skills.
      updateRecord(paths, before.name, { skills: ["one"], profiles: null, skillsMount: "shared" });
      rmSync(join(paths.root, "profiles", before.name), { recursive: true, force: true });
      mkdirSync(join(paths.root, "skills", before.name, "one"), { recursive: true });
      expect(daemonArgs(readRecord(paths, before.name)!, paths.paseoRuntime).at(-1)).not.toContain("psbx_link");
      await recreateHost(deps, hostsApi, before.name, { agents: ["claude"] });
      expect(readRecord(paths, before.name)).toMatchObject({ skills: ["one"], profiles: [{ id: "claude", skills: ["one"], rules: [], mcp: true }], skillsMount: "per-agent" });
      expect(copied(before.name, "claude")).toEqual(["one"]);
      // Its shared folder goes once the per-agent copies are made.
      expect(existsSync(join(paths.root, "skills", before.name))).toBe(false);
    });

    it("refuses, before the old VM goes, an extra folder that would hide the profiles mount or an agent's skills link", async () => {
      const before = await hostWithWork();
      const libs = join(root, "libs");
      mkdirSync(libs, { recursive: true });
      daemons.stop.mockClear();
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["claude"], mounts: [{ path: libs, target: "/home/agent/.codex" }] })).rejects.toThrow(
        /where the sandbox's skills or rules are mounted or linked/,
      );
      expect(daemons.stop).not.toHaveBeenCalled();
      expect(calls.filter((args) => args[0] === "rm" || args[0] === "create")).toEqual([]);
    });

    it("keeps the VM's commits, then builds the VM again with the new mix, name, port and resources", async () => {
      const before = await hostWithWork();
      credentialEnv = "SBX_CRED_OPENAI_MODE=apikey\n";
      const after = await recreateHost(deps, hostsApi, before.name, { agents: ["codex"], secrets: [{ service: "openai", value: "sk-test-2" }] });
      expect(gitRun(before.staging!, "rev-parse", "main")).toBe(gitRun(vm, "rev-parse", "HEAD"));
      const verbs = calls.map((args) => args.slice(0, 2).join(" "));
      // The old VM goes before the new one's secret is stored (it would take it along), then the new VM.
      expect(verbs.indexOf("rm -f")).toBeLessThan(verbs.indexOf("secret set"));
      expect(verbs.indexOf("secret set")).toBeLessThan(verbs.indexOf("create --clone"));
      const create = calls.find((args) => args[0] === "create")!;
      expect(create).toEqual(expect.arrayContaining(["--name", before.name, "-p", `127.0.0.1:${before.port}:6767`, "--memory", "4096m", "--cpus", "2"]));
      expect(create.filter((_, index) => create[index - 1] === "--kit")).toEqual([catalogAgent("codex")!.ref]);
      expect(beforeSkills(create).slice(-3)).toEqual([WORKLOAD.ref, before.staging!, `${paths.paseoRuntime}:ro`]);
      expect(calls.flat()).not.toContain("sk-test-2");
      expect(hostsApi.removed).toEqual(["hst_1"]);
      expect(hostsApi.added).toHaveLength(1);
      expect(after).toMatchObject({
        name: before.name,
        port: before.port,
        staging: before.staging!,
        state: "active",
        step: null,
        error: null,
        mix: [{ id: "codex", ref: catalogAgent("codex")!.ref, version: catalogAgent("codex")!.version }],
        agents: [{ id: "codex", enabled: true, reason: null }],
        front: null,
        routes: [],
        gatewayPlaceholder: null,
        gatewayRule: null,
        memoryMiB: 4096,
        cpus: 2,
        workspaceId: "ws_1",
      });
      expect(guestConfig?.agents?.providers).toMatchObject({ codex: { enabled: true }, claude: { enabled: false } });
    });

    it("starts a stopped host's VM to bring its commits in, and stops it again if that fails", async () => {
      const before = await hostWithWork();
      writeRecord(paths, { ...readRecord(paths, before.name)!, state: "stopped" });
      listed = [{ name: before.name, status: "stopped" }];
      const after = await recreateHost(deps, hostsApi, before.name, { agents: ["claude"] });
      expect(calls[calls.findIndex((args) => args[0] === "ls") + 1]).toEqual(["exec", before.name, "true"]);
      expect(gitRun(before.staging!, "rev-parse", "main")).toBe(gitRun(vm, "rev-parse", "HEAD"));
      expect(after.state).toBe("active");

      writeRecord(paths, { ...readRecord(paths, before.name)!, state: "stopped" });
      gitRun(before.staging!, "remote", "remove", `sandbox-${before.name}`);
      calls = [];
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["claude"] })).rejects.toThrow(/Nothing was changed/);
      expect(calls.filter((args) => args[0] === "exec" || args[0] === "stop" || args[0] === "rm")).toEqual([
        ["exec", before.name, "true"],
        ["stop", before.name],
      ]);
      expect(readRecord(paths, before.name)?.state).toBe("stopped");
    });

    it("moves an old-base host to the shell workload", async () => {
      const before = await hostWithWork();
      writeRecord(paths, { ...readRecord(paths, before.name)!, workload: null, mix: [], agents: [] });
      const after = await recreateHost(deps, hostsApi, before.name, { agents: ["claude"] });
      expect(after).toMatchObject({ workload: WORKLOAD.ref, mix: [{ id: "claude" }], agents: [{ id: "claude", enabled: true }], state: "active" });
      expect(after.routes).toEqual([{ name: "claude", kind: "claude-gateway" }]);
    });

    it("changes nothing when the VM's commits cannot be brought in", async () => {
      const before = await hostWithWork();
      // The staging clone moved on its own: the VM's main is apart from it.
      writeFileSync(join(before.staging!, "other.txt"), "x\n");
      gitRun(before.staging!, "add", "other.txt");
      gitRun(before.staging!, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "other");
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["codex"] })).rejects.toThrow(/Nothing was changed: .*main moved apart/);
      expect(calls.some((args) => args[0] === "rm" || args[0] === "create")).toBe(false);
      expect(hostsApi.removed).toEqual([]);
      expect(daemons.start).toHaveBeenCalledOnce();
      expect(readRecord(paths, before.name)).toMatchObject({ state: "active", mix: before.mix, error: null, step: null, recreating: false });
    });

    it("leaves a failed host with its staging clone when the new VM cannot be built, and Recreate builds it later", async () => {
      const before = await hostWithWork();
      const base = deps.run;
      deps.run = async (args, options) => (args[0] === "create" ? { code: 1, stdout: "", stderr: "no space left" } : base(args, options));
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["codex"], secrets: [{ service: "openai", value: "sk-test-3" }] })).rejects.toThrow(
        /Recreate failed: sbx create failed .*no space left.*Recreate again, or Remove/,
      );
      const failed = readRecord(paths, before.name)!;
      expect(failed).toMatchObject({ state: "failed", registrationId: null, serverId: null, step: null, recreating: true });
      // Its access was written before sbx said how Codex is given: not marked as what B got.
      expect(failed.access.map((entry) => [entry.id, entry.mode, entry.derived])).toEqual([["codex", "key", undefined]]);
      expect(existsSync(before.staging!)).toBe(true);
      expect(gitRun(before.staging!, "rev-parse", "main")).toBe(gitRun(vm, "rev-parse", "HEAD"));
      // Its new secret went again with the undo.
      expect(calls).toContainEqual(["secret", "rm", "openai", "--sandbox", before.name, "-f"]);
      // sbx has no VM for it now: nothing to bring in, Recreate builds it.
      deps.run = base;
      listed = [];
      const after = await recreateHost(deps, hostsApi, before.name, { agents: ["claude"] });
      expect(after).toMatchObject({ state: "active", error: null, memoryMiB: 4096, cpus: 2, recreating: false });
      expect(after.access.map((entry) => entry.derived)).toEqual([false]);
    });

    it("undoes a Recreate cancelled while its VM is made, and refuses Remove meanwhile", async () => {
      const before = await hostWithWork();
      const base = deps.run;
      let removing: Promise<void> | null = null;
      deps.run = async (args, options) => {
        if (args[0] !== "create") return base(args, options);
        calls.push(args);
        expect(readRecord(paths, before.name)).toMatchObject({ state: "provisioning", recreating: true });
        removing = removeHost(deps, hostsApi, before.name);
        removing.catch(() => undefined);
        cancelCreation(before.name);
        return { code: 1, stdout: "", stderr: "interrupted" };
      };
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["claude"] })).rejects.toThrow(/Recreate was cancelled.*Recreate again, or Remove/);
      await expect(removing).rejects.toThrow(/still being created/);
      expect(calls).toContainEqual(["rm", "-f", before.name]);
      expect(readRecord(paths, before.name)).toMatchObject({ state: "failed", recreating: true, step: null });
      expect(gitRun(before.staging!, "rev-parse", "main")).toBe(gitRun(vm, "rev-parse", "HEAD"));
    });

    it("keeps the host's credentials through a failed Recreate, gives them to the next without asking, and replaces them once the new VM is up", async () => {
      const before = await hostWithWork();
      const { name } = before;
      // A sandbox-only secret its Secrets tab set: in sbx, and in the copy.
      writeHostCredentials(paths, name, { secrets: { github: "ghp-fake-0001" }, endpoints: {} });
      sbxSecrets = [{ name: "github", scope: name }];
      const base = deps.run;
      const inputs = new Map<string, string>();
      deps.run = async (args, options) => {
        if (options?.input !== undefined) inputs.set(args.join(" "), options.input);
        return args[0] === "create" ? (calls.push(args), { code: 1, stdout: "", stderr: "no space left" }) : base(args, options);
      };
      const endpoint = { codex: { mode: "endpoint" as const, url: "http://127.0.0.1:4000/v1", token: "tok-fake-0003" } };
      await expect(recreateHost(deps, hostsApi, name, { agents: ["codex"], access: endpoint })).rejects.toThrow(/Recreate failed/);
      // Nothing it held is gone; the new VM's token joined it (the front reads it when B starts).
      expect(readHostCredentials(paths, name)).toEqual({
        secrets: { github: "ghp-fake-0001" },
        endpoints: { codex: { url: "http://127.0.0.1:4000/v1", token: "tok-fake-0003" } },
      });
      // The VM went with its secrets; Recreate again asks for nothing: the copy gives them.
      sbxSecrets = [];
      listed = [];
      deps.run = async (args, options) => {
        if (options?.input !== undefined) inputs.set(args.join(" "), options.input);
        return base(args, options);
      };
      const after = await recreateHost(deps, hostsApi, name, { agents: ["codex"] });
      expect(after).toMatchObject({ state: "active", access: [expect.objectContaining({ id: "codex", mode: "endpoint", token: "host" })] });
      expect(inputs.get(`secret set --sandbox ${name} -f github`)).toBe("ghp-fake-0001");
      expect(frontToken(paths, name, "codex", "http://127.0.0.1:4000/v1")).toBe("tok-fake-0003");
      // Up with Claude alone: the copy holds exactly the new VM's tokens (none), and its secrets.
      await recreateHost(deps, hostsApi, name, { agents: ["claude"] });
      expect(readHostCredentials(paths, name)).toEqual({ secrets: { github: "ghp-fake-0001" }, endpoints: {} });
      // Remove takes it away.
      await removeHost(deps, hostsApi, name);
      expect(existsSync(hostCredentialsFile(paths, name))).toBe(false);
    });

    it("never keeps an old token for an endpoint URL a failed Recreate replaced, a legacy one included", async () => {
      const before = await hostWithWork();
      const { name } = before;
      const old = "http://127.0.0.1:4000/v1";
      updateRecord(paths, name, {
        mix: [{ id: "codex", ref: catalogAgent("codex")!.ref, version: catalogAgent("codex")!.version }],
        access: [{ id: "codex", mode: "endpoint", url: old, auth: null, apiType: null, model: null, token: "host", placeholder: null, rule: null }],
      });
      // The front's old file: the token without its URL.
      mkdirSync(join(paths.root, "endpoints"), { recursive: true });
      writeFileSync(join(paths.root, "endpoints", `${name}.json`), JSON.stringify({ codex: "tok-legacy-0001" }));
      const base = deps.run;
      deps.run = async (args, options) => (args[0] === "create" ? (calls.push(args), { code: 1, stdout: "", stderr: "no space left" }) : base(args, options));
      const moved = "http://127.0.0.1:5000/v1";
      await expect(recreateHost(deps, hostsApi, name, { agents: ["codex"], access: { codex: { mode: "endpoint", url: moved } } })).rejects.toThrow(/Recreate failed/);
      expect(frontToken(paths, name, "codex", moved)).toBeNull();
      expect(readHostCredentials(paths, name).endpoints).toEqual({});
    });

    it("refuses a change in the Secrets tab while the host is being made", async () => {
      const before = await hostWithWork();
      const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
      registerHostHandlers({ handle: (contract: { name: string }, handler: (input: unknown) => Promise<unknown>) => handlers.set(contract.name, handler) } as never, deps, new HostObserver(deps, async () => 30), () => {
        throw new Error("not in this test");
      });
      updateRecord(paths, before.name, { state: "provisioning", step: CAPTURING_COMMITS });
      calls = [];
      await expect(handlers.get("hosts.secret-set")!({ name: before.name, service: "github", value: "ghp-fake-7" })).rejects.toThrow(/is being made/);
      await expect(handlers.get("hosts.secret-remove")!({ name: before.name, service: "github" })).rejects.toThrow(/is being made/);
      expect(calls).toEqual([]);
    });

    it("refuses a Recreate before anything changes when a secret sbx has is neither kept nor given, or the copy cannot be read", async () => {
      const before = await hostWithWork();
      const { name } = before;
      sbxSecrets = [{ name: "openai", scope: name }, { name: "github", scope: "global" }];
      daemons.stop.mockClear();
      await expect(recreateHost(deps, hostsApi, name, { agents: ["claude"] })).rejects.toThrow(
        /own openai secret is not kept on this host \(set before the plugin kept a copy\): give it again, or remove it in its Secrets tab first/,
      );
      expect(calls.filter((args) => !["version", "skills", "settings", "policy", "secret", "df"].includes(args[0]))).toEqual([]);
      expect(daemons.stop).not.toHaveBeenCalled();
      expect(readRecord(paths, name)).toEqual(before);
      mkdirSync(dirname(hostCredentialsFile(paths, name)), { recursive: true });
      writeFileSync(hostCredentialsFile(paths, name), "{broken");
      await expect(recreateHost(deps, hostsApi, name, { agents: ["claude"], secrets: [{ service: "openai", value: "sk-fake-4" }] })).rejects.toThrow(
        /Nothing was changed: the credentials kept in .* are not valid JSON/,
      );
      expect(daemons.stop).not.toHaveBeenCalled();
      // Given, it goes to the new VM, and into the copy.
      rmSync(hostCredentialsFile(paths, name));
      await recreateHost(deps, hostsApi, name, { agents: ["claude"], secrets: [{ service: "openai", value: "sk-fake-4" }] });
      expect(readHostCredentials(paths, name).secrets).toEqual({ openai: "sk-fake-4" });
    });

    it("changes nothing when cancelled while it brings the commits in", async () => {
      const before = await hostWithWork();
      writeRecord(paths, { ...readRecord(paths, before.name)!, state: "stopped" });
      listed = [{ name: before.name, status: "stopped" }];
      const base = deps.run;
      deps.run = async (args, options) => {
        if (args[0] === "exec") {
          expect(readRecord(paths, before.name)).toMatchObject({ state: "provisioning", step: "Bringing in the VM's commits", recreating: true });
          cancelCreation(before.name);
        }
        return base(args, options);
      };
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["codex"] })).rejects.toThrow(/Recreate was cancelled: nothing was changed/);
      expect(calls.some((args) => args[0] === "rm" || args[0] === "create")).toBe(false);
      expect(calls).toContainEqual(["stop", before.name]);
      expect(readRecord(paths, before.name)).toMatchObject({ state: "stopped", step: null, recreating: false, mix: before.mix });
    });

    it("refuses a host that failed while being created or removed", async () => {
      const before = await hostWithWork();
      writeRecord(paths, { ...readRecord(paths, before.name)!, state: "failed", error: "removing it" });
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["claude"] })).rejects.toThrow(/failed while being created or removed: remove it/);
      expect(calls.some((args) => args[0] === "rm" || args[0] === "exec")).toBe(false);
    });

    it("refuses while it is being created, or without its staging clone", async () => {
      const before = await hostWithWork();
      writeRecord(paths, { ...readRecord(paths, before.name)!, state: "provisioning" });
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["claude"] })).rejects.toThrow(/being created/);
      writeRecord(paths, { ...readRecord(paths, before.name)!, state: "active" });
      rmSync(before.staging!, { recursive: true, force: true });
      await expect(recreateHost(deps, hostsApi, before.name, { agents: ["claude"] })).rejects.toThrow(/staging clone .* is gone/);
      expect(calls.some((args) => args[0] === "rm")).toBe(false);
    });
  });

  describe("observer", () => {
    function observe(activity: Record<string, HostActivity | Error>, keepAlive = 30) {
      const stops: Array<[string, string]> = [];
      const observer = new HostObserver(
        deps,
        async () => keepAlive,
        async (_hosts, serverId) => {
          const found = activity[serverId];
          if (found instanceof Error) throw found;
          return found;
        },
        60_000,
        () => undefined,
      );
      deps.run = async (args) => {
        calls.push(args);
        if (args[0] === "stop") stops.push([args[1], readRecord(paths, args[1])?.state ?? "?"]);
        return ok();
      };
      observer.attach(hostsApi);
      observer.stop();
      return { observer, stops };
    }

    it("archives a host left without workspaces once the grace is over", async () => {
      writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b", workspaceId: "ws_1" }));
      const { observer } = observe({ srv_b: { workspaces: 0, agents: 0 } });
      await observer.tick(0);
      expect(readRecord(paths, "paseo-host-app-0123abcd")?.state).toBe("active");
      await observer.tick(ARCHIVE_GRACE_MS);
      expect(readRecord(paths, "paseo-host-app-0123abcd")).toMatchObject({ state: "archived", workspaceId: null });
    });

    it("stops a host without agents after the keep-alive, and never with 0", async () => {
      writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b" }));
      const activity: Record<string, HostActivity | Error> = { srv_b: { workspaces: 1, agents: 0 } };
      const { observer } = observe(activity, 30);
      await observer.tick(0);
      activity.srv_b = { workspaces: 1, agents: 2 };
      await observer.tick(29 * 60_000);
      activity.srv_b = { workspaces: 1, agents: 0 };
      await observer.tick(30 * 60_000);
      await observer.tick(59 * 60_000);
      expect(readRecord(paths, "paseo-host-app-0123abcd")?.state).toBe("active");
      await observer.tick(60 * 60_000);
      expect(readRecord(paths, "paseo-host-app-0123abcd")?.state).toBe("stopped");

      writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b" }));
      const never = observe({ srv_b: { workspaces: 1, agents: 0 } }, 0).observer;
      await never.tick(0);
      await never.tick(10 * 60 * 60_000);
      expect(readRecord(paths, "paseo-host-app-0123abcd")?.state).toBe("active");
    });

    it("keeps watching when a round fails", async () => {
      vi.useFakeTimers();
      writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b" }));
      const logged: string[] = [];
      const observer = new HostObserver(
        deps,
        async () => {
          throw new Error("settings are invalid");
        },
        async () => ({ workspaces: 1, agents: 0 }),
        60_000,
        (message) => logged.push(message),
      );
      observer.attach(hostsApi);
      await vi.advanceTimersByTimeAsync(60_000);
      observer.stop();
      expect(logged).toEqual(["watching the sandbox hosts: settings are invalid"]);
    });

    it("gives up on a host that does not answer and goes on with the others", async () => {
      vi.useFakeTimers();
      writeRecord(paths, record({ name: "paseo-host-a-0000000a", registrationId: "hst_1", serverId: "srv_hung" }));
      writeRecord(paths, record({ name: "paseo-host-b-0000000b", registrationId: "hst_1", serverId: "srv_b" }));
      const observer = new HostObserver(
        deps,
        async () => 30,
        async (_hosts, serverId) => (serverId === "srv_hung" ? new Promise<HostActivity>(() => undefined) : { workspaces: 0, agents: 0 }),
        60_000,
        () => undefined,
      );
      observer.attach(hostsApi);
      observer.stop();
      const first = observer.tick(0);
      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
      await first;
      const second = observer.tick(ARCHIVE_GRACE_MS);
      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
      await second;
      expect(readRecord(paths, "paseo-host-b-0000000b")?.state).toBe("archived");
      expect(readRecord(paths, "paseo-host-a-0000000a")?.state).toBe("active");
    });

    it("opens one client to a B that does not answer, and logs its failure once", async () => {
      vi.useFakeTimers();
      writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b" }));
      let probes = 0;
      const logged: string[] = [];
      const observer = new HostObserver(
        deps,
        async () => 30,
        async () => {
          probes += 1;
          return new Promise<HostActivity>(() => undefined);
        },
        60_000,
        (message) => logged.push(message),
      );
      observer.attach(hostsApi);
      observer.stop();
      for (let round = 0; round < 3; round++) {
        const tick = observer.tick(round * 60_000);
        await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
        await tick;
      }
      expect(probes).toBe(1);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatch(/cannot tell what runs on it/);
    });

    it("leaves a host it cannot reach alone", async () => {
      writeRecord(paths, record({ registrationId: "hst_1", serverId: "srv_b" }));
      const { observer } = observe({ srv_b: new Error("offline") });
      await observer.tick(0);
      await observer.tick(10 * 60 * 60_000);
      expect(readRecord(paths, "paseo-host-app-0123abcd")?.state).toBe("active");
    });
  });

  it("starts no B until the instance is secured at plugin start", async () => {
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active", registrationId: "hst_1", serverId: "srv_b" }));
    const order: string[] = [];
    let restartFails = true;
    deps.run = async (args) => {
      calls.push(args);
      if (args[0] === "settings" && args[1] === "get") return ok("true");
      if (args[0] === "ls") return ok("[]");
      if (args[0] === "daemon") {
        order.push("daemon restart");
        return restartFails ? { code: 1, stdout: "", stderr: "sandboxd did not come back" } : ok();
      }
      return ok();
    };
    daemons.start.mockImplementation(() => order.push("B started"));
    await startHostRuntime(deps);
    expect(daemons.start).not.toHaveBeenCalled();
    expect(readRecord(paths, "paseo-host-b-0000000b")?.error).toMatch(/could not be secured, so this host was not started.*did not come back/);
    // Start tries the settings again; still failing, it is refused.
    await expect(startHost(deps, hostsApi, "paseo-host-b-0000000b")).rejects.toThrow(/could not be secured/);
    expect(order).toEqual(["daemon restart", "daemon restart"]);

    // Once a retry succeeds, Start goes on.
    restartFails = false;
    await expect(startHost(deps, hostsApi, "paseo-host-b-0000000b")).resolves.toMatchObject({ state: "active", error: null });
    expect(order).toEqual(["daemon restart", "daemon restart", "daemon restart", "B started"]);
  });

  it("holds the hosts back until the instance is signed in to Docker, then brings them up", async () => {
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active", registrationId: "hst_1", serverId: "srv_b" }));
    let signedIn = false;
    const base = deps.run;
    deps.run = async (args, options) => {
      if (args[0] === "ls") {
        calls.push(args);
        return signedIn ? ok("[]") : { code: 1, stdout: "", stderr: "error: not signed in to Docker\n  try: sbx login" };
      }
      return base(args, options);
    };
    await startHostRuntime(deps);
    expect(daemons.start).not.toHaveBeenCalled();
    expect(readRecord(paths, "paseo-host-b-0000000b")?.error).toMatch(/not started: the sandbox instance is not signed in to Docker/);
    expect(instanceSecured()).toBe(false);
    signedIn = true;
    await bringUpHosts(deps);
    expect(instanceSecured()).toBe(true);
    expect(daemons.start).toHaveBeenCalledTimes(1);
    expect(readRecord(paths, "paseo-host-b-0000000b")?.error).toBeNull();
    // The first bring-up with this environment restarted sandboxd, which then started with it.
    expect(calls.filter((args) => args[0] === "daemon")).toEqual([["daemon", "restart"]]);
  });

  it("holds the hosts back on an sbx older than the minimum, then brings them up once it is updated", async () => {
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active", registrationId: "hst_1", serverId: "srv_b" }));
    let version = "v0.54.1";
    const base = deps.run;
    deps.run = async (args, options) => (args[0] === "version" ? ok(`sbx version ${version} 4bec4a5 (build 1)\n`) : base(args, options));
    await bringUpHosts(deps);
    expect(daemons.start).not.toHaveBeenCalled();
    expect(readRecord(paths, "paseo-host-b-0000000b")?.error).toBe("this host was not started: This plugin needs sbx 0.55.0 or later; this host has 0.54.1. Update sbx.");
    version = "v0.55.0";
    await bringUpHosts(deps);
    expect(daemons.start).toHaveBeenCalledTimes(1);
    expect(readRecord(paths, "paseo-host-b-0000000b")?.error).toBeNull();
  });

  it("holds a Start until the instance is secured, and lets Cancel end a creation's wait", async () => {
    let secure!: () => void;
    setInstanceReady(new Promise<void>((resolve) => (secure = resolve)));
    writeRecord(paths, record({ state: "stopped", registrationId: "hst_1", serverId: "srv_b" }));
    let started = false;
    const starting = startHost(deps, hostsApi, "paseo-host-app-0123abcd").then(() => (started = true));
    const prepared = await prepareHost({ source: repo }, deps);
    const creation = createHost(deps, hostsApi, { source: repo }, prepared);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(started).toBe(false);
    expect(daemons.start).not.toHaveBeenCalled();
    // Waiting, the creation has written nothing yet; Cancel ends the wait.
    expect(readRecord(paths, prepared.name)).toBeNull();
    expect(cancelCreation(prepared.name)).toBe(true);
    await expect(creation).rejects.toThrow(/Cancelled/);
    expect(calls.filter((args) => !["settings", "version", "skills", "df"].includes(args[0]))).toEqual([]);
    secure();
    await starting;
    expect(started).toBe(true);
  });

  it("opens the repository's network rules at creation, after the front's", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    deps.networkRules = async (key) => (key === repoKey() ? ["registry.npmjs.org:443"] : []);
    await createHost(deps, hostsApi, { source: repo });
    const name = nameOf();
    const allows = calls.filter((args) => args[0] === "policy" && args[1] === "allow").map((args) => args.at(-1));
    expect(allows).toEqual(["localhost:41235", "registry.npmjs.org:443"]);
    expect(calls).toContainEqual(["policy", "allow", "network", "--sandbox", name, "registry.npmjs.org:443"]);
    expect(readRecord(paths, name)?.front?.rule).toBe("localhost:41235");
  });

  it("finishes a creation whose repository rule sbx refuses, and shows why on the host", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    deps.networkRules = async () => ["refused.example"];
    const run = deps.run;
    deps.run = async (args, options) =>
      args[1] === "allow" && args.at(-1) === "refused.example"
        ? (calls.push(args), { code: 1, stdout: "", stderr: "error: invalid resource" })
        : run(args, options);
    await createHost(deps, hostsApi, { source: repo });
    const name = nameOf();
    expect(readRecord(paths, name)?.state).toBe("active");
    expect(rulesApplyError(name)).toMatch(/invalid resource/);
  });

  it("gives a new sandbox its repository's MCP servers as its fixed set", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    deps.mcpServers = async (key) => (key === repoKey() ? ["deepwiki", "exa"] : []);
    await createHost(deps, hostsApi, { source: repo });
    const name = nameOf();
    const create = calls.find((args) => args[0] === "create")!;
    expect(create[create.indexOf("--static-mcp") + 1]).toBe("deepwiki,exa");
    expect(readRecord(paths, name)).toMatchObject({ mcp: ["deepwiki", "exa"], mcpLoaded: ["deepwiki", "exa"] });
    expect(calls.some((args) => args[0] === "mcp" && args[1] !== "ls")).toBe(false);
  });

  it("keeps only the registered servers of the repository's pre-selection", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    deps.mcpServers = async () => ["deepwiki", "gone"];
    await createHost(deps, hostsApi, { source: repo });
    const name = nameOf();
    const create = calls.find((args) => args[0] === "create")!;
    expect(create[create.indexOf("--static-mcp") + 1]).toBe("deepwiki");
    expect(readRecord(paths, name)).toMatchObject({ state: "active", mcp: ["deepwiki"], mcpLoaded: ["deepwiki"] });
    expect(calls.some((args) => args[1] === "load")).toBe(false);
    expect(mcpApplyError(name)).toBeNull();
  });

  it("takes the servers given over the pre-selection, and refuses one not registered before anything is made", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    deps.mcpServers = async () => ["deepwiki"];
    await expect(createHost(deps, hostsApi, { source: repo, mcp: ["exa", "nope"] })).rejects.toThrow(/not registered: nope/);
    expect(calls.some((args) => args[0] === "create")).toBe(false);
    expect(listRecords(paths)).toEqual([]);
    await createHost(deps, hostsApi, { source: repo, mcp: ["exa"] });
    const create = calls.find((args) => args[0] === "create")!;
    expect(create[create.indexOf("--static-mcp") + 1]).toBe("exa");
    expect(readRecord(paths, nameOf())).toMatchObject({ mcp: ["exa"], mcpLoaded: ["exa"] });
  });

  it("creates the sandbox with no fixed set when sbx cannot list its servers, and tries them after", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    deps.mcpServers = async () => ["deepwiki"];
    const run = deps.run;
    deps.run = async (args, options) =>
      args[0] === "mcp" && args[1] === "ls" ? (calls.push(args), { code: 1, stdout: "", stderr: "error: sandboxd busy" }) : run(args, options);
    await createHost(deps, hostsApi, { source: repo });
    const name = nameOf();
    const create = calls.find((args) => args[0] === "create")!;
    expect(create[create.indexOf("--static-mcp") + 1]).toBe("none");
    expect(calls).toContainEqual(["mcp", "load", "deepwiki", "--sandbox", name]);
    expect(readRecord(paths, name)).toMatchObject({ state: "active", mcp: ["deepwiki"], mcpLoaded: ["deepwiki"] });
  });

  it("gives a new sandbox the skills given, or every skill of the library, copied into its own folder", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    librarySkill("one");
    librarySkill("two");
    await expect(createHost(deps, hostsApi, { source: repo, skills: ["one", "nope"] })).rejects.toThrow(/not in the skills library: nope/);
    expect(calls.some((args) => args[0] === "create")).toBe(false);
    const chosen = await createHost(deps, hostsApi, { source: repo, skills: ["two"] });
    expect(chosen.record.skills).toEqual(["two"]);
    expect(copied(chosen.record.name)).toEqual(["two"]);
    expect(readFileSync(join(paths.root, "profiles", chosen.record.name, "claude", "skills", "two", "SKILL.md"), "utf8")).toBe("# two\n");
    expect(chosen.record).toMatchObject({ profiles: [{ id: "claude", skills: ["two"], rules: [], mcp: true }], skillsMount: "per-agent" });
    const all = await createHost(deps, hostsApi, { source: repo });
    expect(all.record.skills).toEqual(["one", "two"]);
    expect(copied(all.record.name)).toEqual(["one", "two"]);
  });

  it("gives each agent its own skills, in its own folder of the profiles mount, and refuses a profile it cannot give", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    librarySkill("one");
    librarySkill("two");
    credentialEnv = "SBX_CRED_OPENAI_MODE=apikey\nSBX_CRED_ANTHROPIC_MODE=none\n";
    const secrets = [{ service: "openai", value: "sk-test-1" }];
    await expect(createHost(deps, hostsApi, { source: repo, agents: ["claude"], profiles: [{ id: "codex", skills: [], rules: [], mcp: true }] })).rejects.toThrow(
      /profile was given for codex, which is not one of the sandbox's agents/,
    );
    await expect(
      createHost(deps, hostsApi, { source: repo, agents: ["claude", "codex"], secrets, profiles: [{ id: "codex", skills: ["nope"], rules: [], mcp: true }] }),
    ).rejects.toThrow(/not in the skills library: nope/);
    expect(calls.some((args) => args[0] === "create")).toBe(false);
    // Claude gets the sandbox's skills; Codex, a reviewer here, none.
    const created = await createHost(deps, hostsApi, { source: repo, agents: ["claude", "codex"], secrets, skills: ["one", "two"], profiles: [{ id: "codex", skills: [], rules: [], mcp: true }] });
    expect(created.record).toMatchObject({
      skills: ["one", "two"],
      profiles: [
        { id: "claude", skills: ["one", "two"], rules: [], mcp: true },
        { id: "codex", skills: [], rules: [], mcp: true },
      ],
      skillsMount: "per-agent",
    });
    expect(copied(created.record.name, "claude")).toEqual(["one", "two"]);
    expect(copied(created.record.name, "codex")).toEqual([]);
    expect(existsSync(join(paths.root, "profiles", created.record.name, "codex", "skills"))).toBe(true);
    // Nothing in the shared folder, which no per-agent VM mounts.
    expect(existsSync(join(paths.root, "skills", created.record.name))).toBe(false);
    // B's launch links each agent's skills folder into the profiles mount.
    const launch = daemonArgs(created.record, paths.paseoRuntime).at(-1)!;
    expect(launch).toContain('psbx_link "/home/agent/.claude/skills" "/home/agent/.paseo-sbx/profiles/claude/skills" "claude"');
    expect(launch).toContain('psbx_link "/home/agent/.codex/skills/paseo-sbx" "/home/agent/.paseo-sbx/profiles/codex/skills" "codex"');
    // Rules and MCP per agent: a rule not in the library is refused before anything is made; the
    // rules files are written before B's launch links them.
    await expect(
      createHost(deps, hostsApi, { source: repo, agents: ["claude", "codex"], secrets, profiles: [{ id: "codex", rules: ["nope"] }] }),
    ).rejects.toThrow(/not in the rules library: nope/);
    await saveRule(deps, "review", "Review well.\n");
    const reviewer = await createHost(deps, hostsApi, { source: repo, agents: ["claude", "codex"], secrets, profiles: [{ id: "claude", rules: ["review"] }, { id: "codex", skills: [], mcp: false }] });
    expect(reviewer.record.profiles).toEqual([
      { id: "claude", skills: ["one", "two"], rules: ["review"], mcp: true },
      { id: "codex", skills: [], rules: [], mcp: false },
    ]);
    expect(readFileSync(join(paths.root, "profiles", reviewer.record.name, "claude", "rules", "review.md"), "utf8")).toBe("Review well.\n");
    expect(readFileSync(join(paths.root, "profiles", reviewer.record.name, "codex", "RULES.md"), "utf8")).toBe("");
    expect(daemonArgs(reviewer.record, paths.paseoRuntime).at(-1)).toContain('psbx_mcp_toml "/home/agent/.codex/config.toml" "codex" off');
  });

  it("refuses a creation without skills given when the library cannot be read, before anything is made", async () => {
    const run = deps.run;
    deps.run = async (args, options) => (args[0] === "skills" ? (calls.push(args), ok("not json")) : run(args, options));
    await expect(createHost(deps, hostsApi, { source: repo })).rejects.toThrow(/skills library cannot be read.*none of its skills/);
    expect(calls.some((args) => args[0] === "create")).toBe(false);
    expect(listRecords(paths)).toEqual([]);
  });

  it("removes a failed creation's skills folder with the rest", async () => {
    librarySkill("one");
    // sbx shows nothing at the skills paths: the mount check fails the creation.
    skillsMounted = false;
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    await expect(createHost(deps, hostsApi, { source: repo })).rejects.toThrow(/profiles\/paseo-host-app-[0-9a-f]+ is not mounted/);
    expect(existsSync(join(paths.root, "profiles", nameOf()))).toBe(false);
    expect(readRecord(paths, nameOf())).toBeNull();
  });

  it("resolves the repository's pre-selection once: a change to it while the host is made does not reach the host", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    const reads: string[][] = [["deepwiki"], ["exa"]];
    deps.mcpServers = async () => reads.shift() ?? ["exa"];
    const created = await createHost(deps, hostsApi, { source: repo });
    expect(reads).toEqual([["exa"]]);
    expect(calls.some((args) => args[1] === "load" || args[1] === "unload")).toBe(false);
    expect(created.record).toMatchObject({ mcp: ["deepwiki"], mcpLoaded: ["deepwiki"] });
  });

  it("catches up with rules changed while the host was being created", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    const reads: string[][] = [[], ["a.example"]];
    deps.networkRules = async () => reads.shift() ?? ["a.example"];
    await createHost(deps, hostsApi, { source: repo });
    const name = nameOf();
    expect(reads).toEqual([]);
    expect(calls).toContainEqual(["policy", "allow", "network", "--sandbox", name, "a.example"]);
    expect(readRecord(paths, name)?.state).toBe("active");
  });

  it("retries a host whose rules could not be applied with the next change, and shows why", async () => {
    writeRecord(paths, record({ name: "paseo-host-a-000000aa", source: "/src/a" }));
    writeRecord(paths, record({ name: "paseo-host-b-000000bb", source: "/src/b" }));
    let down = true;
    deps.run = async (args) => {
      calls.push(args);
      if (args[1] === "ls" && args[2] === "paseo-host-a-000000aa" && down) return { code: 1, stdout: "", stderr: "error: sandboxd is not running" };
      if (args[1] === "ls") return ok(JSON.stringify({ rules: [] }));
      return ok();
    };
    const rules = (source: string) => (source === "dir:/src/a" ? ["a.example"] : ["b.example"]);
    await reconcileNetwork(deps, rules, new Set(["dir:/src/a"]));
    expect(rulesApplyError("paseo-host-a-000000aa")).toMatch(/sandboxd is not running/);
    // Another repository's change: the failed host is tried again.
    down = false;
    calls.length = 0;
    await reconcileNetwork(deps, rules, new Set(["dir:/src/b"]));
    const allows = calls.filter((args) => args[1] === "allow").map((args) => [args[4], args[5]]);
    expect(allows).toEqual([
      ["paseo-host-a-000000aa", "a.example"],
      ["paseo-host-b-000000bb", "b.example"],
    ]);
    expect(rulesApplyError("paseo-host-a-000000aa")).toBeNull();
  });

  it("brings only the changed repositories' hosts with a sandbox to their rules", async () => {
    writeRecord(paths, record({ name: "paseo-host-a-0000000a", source: "/src/a", state: "stopped" }));
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", source: "/src/b" }));
    writeRecord(paths, record({ name: "paseo-host-c-0000000c", source: "/src/a", state: "failed" }));
    await reconcileNetwork(deps, (source) => (source === "dir:/src/a" ? ["a.example"] : ["b.example"]), new Set(["dir:/src/a"]));
    const allows = calls.filter((args) => args[1] === "allow").map((args) => [args[4], args[5]]);
    expect(allows).toEqual([["paseo-host-a-0000000a", "a.example"]]);
  });

  it("brings the held-back hosts up when the Docker sign-in ends, and tells the sign-in state", async () => {
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active", registrationId: "hst_1", serverId: "srv_b" }));
    let signedIn = false;
    let lsFails: string | null = null;
    const base = deps.run;
    deps.run = async (args, options) => {
      if (args[0] === "version") return ok("sbx version v0.56.0 abc (build 1)\n");
      if (args[0] === "ls") {
        if (lsFails) return { code: 1, stdout: "", stderr: lsFails };
        return signedIn ? ok("[]") : { code: 1, stdout: "", stderr: "error: not signed in to Docker" };
      }
      return base(args, options);
    };
    const handlers = new Map<string, (input: object, context: object) => Promise<unknown>>();
    const login = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
    registerHostHandlers(
      { handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never,
      deps,
      new HostObserver(deps, async () => 30),
      () => login as never,
    );
    await startHostRuntime(deps);
    expect(daemons.start).not.toHaveBeenCalled();
    expect(await handlers.get("hosts.docker-status")!({}, {})).toMatchObject({ signedIn: false, problem: null, signIn: null, sbx: { version: "0.56.0", state: "unvalidated" } });

    const shown = handlers.get("hosts.docker-sign-in")!({}, {});
    login.stdout.emit("data", Buffer.from("Your one-time device confirmation code is: ABCD-EF12\nOpen this URL to sign in: https://login.docker.com/activate?user_code=ABCD-EF12\n"));
    expect(await shown).toMatchObject({ state: "waiting", code: "ABCD-EF12" });
    signedIn = true;
    login.emit("close", 0);
    await vi.waitFor(() => expect(daemons.start).toHaveBeenCalledTimes(1));
    expect(instanceSecured()).toBe(true);
    expect(await handlers.get("hosts.docker-status")!({}, {})).toMatchObject({ signedIn: true, signIn: { state: "done" }, sbx: { version: "0.56.0", state: "unvalidated" } });
    lsFails = "connection refused";
    expect(await handlers.get("hosts.docker-status")!({}, {})).toMatchObject({
      signedIn: null,
      problem: expect.stringMatching(/connection refused/),
      sbx: { version: "0.56.0", state: "unvalidated" },
    });
  });

  it("shares one securing between two bring-ups at once (one stop, one sandboxd restart)", async () => {
    let releaseStop!: () => void;
    const stopping = new Promise<void>((resolve) => (releaseStop = resolve));
    const base = deps.run;
    deps.run = async (args, options) => {
      if (args[0] === "ls") return ok(JSON.stringify([{ name: "paseo-host-a-0000000a", status: "running" }]));
      if (args[0] === "stop") await stopping;
      return base(args, options);
    };
    const first = bringUpHosts(deps);
    const second = bringUpHosts(deps);
    releaseStop();
    await Promise.all([first, second]);
    expect(calls.filter((args) => args[0] === "daemon")).toHaveLength(1);
    expect(calls.filter((args) => args[0] === "stop")).toHaveLength(1);
    expect(instanceSecured()).toBe(true);
  });

  it("secures again after a sign-in even while a check from before it is still running", async () => {
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active", registrationId: "hst_1", serverId: "srv_b" }));
    let signedIn = false;
    let releaseLs!: () => void;
    const lsHeld = new Promise<void>((resolve) => (releaseLs = resolve));
    let holdLs = true;
    const base = deps.run;
    deps.run = async (args, options) => {
      if (args[0] === "ls") {
        // The first check reads "not signed in", then waits: the sign-in ends meanwhile.
        const answer: SbxResult = signedIn ? ok("[]") : { code: 1, stdout: "", stderr: "error: not signed in to Docker" };
        if (holdLs) {
          holdLs = false;
          await lsHeld;
        }
        return answer;
      }
      return base(args, options);
    };
    const before = bringUpHosts(deps);
    await new Promise((resolve) => setTimeout(resolve, 10));
    signedIn = true;
    const after = bringUpHosts(deps, true);
    releaseLs();
    await Promise.all([before, after]);
    expect(daemons.start).toHaveBeenCalledTimes(1);
    expect(instanceSecured()).toBe(true);
    expect(readRecord(paths, "paseo-host-b-0000000b")?.error).toBeNull();
  });

  it("brings the hosts up after a sign-in confirmed on Docker's page and cancelled here", async () => {
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active", registrationId: "hst_1", serverId: "srv_b" }));
    let signedIn = false;
    const base = deps.run;
    deps.run = async (args, options) =>
      args[0] === "ls" ? (signedIn ? ok("[]") : { code: 1, stdout: "", stderr: "error: not signed in to Docker" }) : base(args, options);
    const handlers = new Map<string, (input: object, context: object) => Promise<unknown>>();
    const login = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
    registerHostHandlers(
      { handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never,
      deps,
      new HostObserver(deps, async () => 30),
      () => login as never,
    );
    await startHostRuntime(deps);
    void handlers.get("hosts.docker-sign-in")!({}, {});
    signedIn = true;
    expect(await handlers.get("hosts.docker-sign-in-cancel")!({}, {})).toEqual({ cancelled: true });
    await vi.waitFor(() => expect(daemons.start).toHaveBeenCalledTimes(1));
  });

  it("shows in Details what B's launch reported", async () => {
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active", registrationId: "hst_1", serverId: "srv_b" }));
    daemons.notices = (name) => (name === "paseo-host-b-0000000b" ? ["could not set Antigravity's modelProvider"] : []);
    const handlers = new Map<string, (input: object, context: object) => Promise<unknown>>();
    registerHostHandlers(
      { handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never,
      deps,
      new HostObserver(deps, async () => 30),
      () => {
        throw new Error("no sign-in here");
      },
    );
    const details = (await handlers.get("hosts.details")!({ name: "paseo-host-b-0000000b" }, {})) as { problems: string[]; launchNotices: string[] };
    // Apart from the plugin's own problems: the VM writes them.
    expect(details.launchNotices).toEqual(["could not set Antigravity's modelProvider"]);
    expect(details.problems).not.toContain("could not set Antigravity's modelProvider");
  });

  it("brings nothing up when the plugin unloads during a sign-in", async () => {
    const base = deps.run;
    deps.run = async (args, options) => (args[0] === "ls" ? ok("[]") : base(args, options));
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", state: "active", registrationId: "hst_1", serverId: "srv_b" }));
    const handlers = new Map<string, (input: object, context: object) => Promise<unknown>>();
    const login = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
    registerHostHandlers(
      { handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never,
      deps,
      new HostObserver(deps, async () => 30),
      () => login as never,
    );
    void handlers.get("hosts.docker-sign-in")!({}, {});
    // What the plugin's unload does.
    expect(cancelDockerSignIn(false)).toBe(true);
    deps.daemons.stopAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(daemons.start).not.toHaveBeenCalled();
  });

  it("keeps the gateway in the agents' credentials when the global secrets cannot be listed", async () => {
    const base = deps.run;
    deps.run = async (args, options) => (args[0] === "secret" && args[1] === "ls" ? { code: 1, stdout: "", stderr: "sandboxd is not running" } : base(args, options));
    deps.readGateway = () => ({ baseUrl: "http://172.17.0.1:8317/", token: "sk-real" });
    const handlers = new Map<string, (input: object, context: object) => Promise<unknown>>();
    registerHostHandlers(
      { handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never,
      deps,
      new HostObserver(deps, async () => 30),
      () => {
        throw new Error("not in this test");
      },
    );
    const listed = (await handlers.get("hosts.agent-credentials")!({}, {})) as { agents: Array<{ id: string; modes: unknown[]; defaultMode: string | null }> };
    expect(listed).toMatchObject({
      gateway: true,
      gatewayError: null,
      global: null,
      signIns: null,
      globalError: expect.stringMatching(/sandboxd is not running/),
    });
    // The cards' modes: Claude's gateway by default; the sign-in cannot be offered without the list.
    expect(listed.agents.find((agent) => agent.id === "claude")).toMatchObject({ defaultMode: "gateway" });
    expect(listed.agents.find((agent) => agent.id === "codex")).toEqual({
      id: "codex",
      modes: [
        { mode: "signin", available: false, reason: "the instance's secrets could not be listed" },
        { mode: "key", available: true, reason: null },
        { mode: "endpoint", available: true, reason: null },
      ],
      defaultMode: "key",
    });
    deps.readGateway = () => {
      throw new Error("settings.json is not valid JSON");
    };
    deps.run = async (args, options) => (args[0] === "secret" && args[1] === "ls" ? { code: 0, stdout: '{"secrets":[{"type":"service","name":"openai"}]}', stderr: "" } : base(args, options));
    const broken = (await handlers.get("hosts.agent-credentials")!({}, {})) as { agents: Array<{ id: string; modes: Array<{ mode: string; available: boolean }>; defaultMode: string | null }> };
    expect(broken).toMatchObject({
      gateway: false,
      gatewayError: "settings.json is not valid JSON",
      global: ["openai"],
      signIns: [],
      globalError: null,
    });
    // A broken Claude settings file closes only the gateway: Claude's endpoint and key stay open, with no default.
    const claude = broken.agents.find((agent) => agent.id === "claude")!;
    expect(claude.defaultMode).toBeNull();
    expect(claude.modes.map(({ mode, available }) => [mode, available])).toEqual([["gateway", false], ["endpoint", true], ["key", true]]);
  });

  it("refuses to publish on another host's connection port, through the RPC", async () => {
    const publishes: string[][] = [];
    const base = deps.run;
    deps.run = async (args, options) => {
      if (args[0] === "port") {
        publishes.push(args);
        return ok("[]");
      }
      return base(args, options);
    };
    writeRecord(paths, record({ name: "paseo-host-a-0000000a", port: 41001 }));
    writeRecord(paths, record({ name: "paseo-host-b-0000000b", port: 41002, state: "stopped" }));
    const handlers = new Map<string, (input: object, context: object) => Promise<unknown>>();
    registerHostHandlers(
      { handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never,
      deps,
      new HostObserver(deps, async () => 30),
      () => {
        throw new Error("not in this test");
      },
    );
    const publish = handlers.get("hosts.port-publish")!;
    const refused = (await publish({ name: "paseo-host-a-0000000a", sandboxPort: 3000, hostPort: 41002 }, {})) as { status: string; error: string };
    expect(refused).toMatchObject({ status: "failed", error: expect.stringMatching(/another sandbox host/) });
    expect(publishes).toEqual([]);
    const done = (await publish({ name: "paseo-host-a-0000000a", sandboxPort: 3000, hostPort: 3100 }, {})) as { status: string };
    expect(done.status).toBe("done");
    expect(publishes).toEqual([["port", "publish", "paseo-host-a-0000000a", "127.0.0.1:3100:3000", "--json"]]);
    expect(readRecord(paths, "paseo-host-a-0000000a")?.ports).toEqual([{ hostPort: 3100, sandboxPort: 3000 }]);
    // A port another host keeps while stopped is held for it too.
    writeRecord(paths, { ...readRecord(paths, "paseo-host-b-0000000b")!, ports: [{ hostPort: 3200, sandboxPort: 8080 }] });
    const kept = (await publish({ name: "paseo-host-a-0000000a", sandboxPort: 8080, hostPort: 3200 }, {})) as { status: string; error: string };
    expect(kept).toMatchObject({ status: "failed", error: expect.stringMatching(/another sandbox host/) });
    const unpublish = handlers.get("hosts.port-unpublish")!;
    expect(((await unpublish({ name: "paseo-host-a-0000000a", sandboxPort: 3000, hostPort: 3100 }, {})) as { status: string }).status).toBe("done");
    expect(readRecord(paths, "paseo-host-a-0000000a")?.ports).toEqual([]);
  });

  it("creates from a template through hosts.create, and keeps the host's copy in step with its Secrets tab", async () => {
    inspectMounts = [{ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true }];
    const handlers = new Map<string, (input: unknown, context?: unknown) => Promise<unknown>>();
    const observer = new HostObserver(deps, async () => 30);
    registerHostHandlers(
      { handle: (contract: { name: string }, handler: (input: unknown, context?: unknown) => Promise<unknown>) => handlers.set(contract.name, handler) } as never,
      deps,
      observer,
      () => {
        throw new Error("not in this test");
      },
    );
    const url = "http://127.0.0.1:4000/v1";
    writeTemplate(
      paths,
      {
        id: "t-0123456789ab", name: "Base", from: null, agents: ["codex"], secrets: ["github"], skills: [], profiles: [], mcp: [], memoryMiB: 2048, cpus: null,
        access: [{ id: "codex", mode: "endpoint", url, auth: null, apiType: null, model: null, token: "host" }],
        kubeAccess: null, mode: "clone", mounts: [], createdAt: 1, updatedAt: 1,
      },
      { secrets: { github: "ghp-fake-0001" }, endpoints: { codex: { url, token: "tok-fake-0003" } } },
    );
    const inputs = new Map<string, string>();
    const base = deps.run;
    deps.run = async (args, options) => {
      if (options?.input !== undefined) inputs.set(args.join(" "), options.input);
      return base(args, options);
    };
    try {
      const operation = await handlers.get("hosts.create")!({ source: repo, template: "t-0123456789ab" }, { paseo: { hosts: hostsApi } });
      expect(operation).toMatchObject({ status: "done" });
      const name = nameOf();
      expect(readRecord(paths, name)).toMatchObject({
        template: { id: "t-0123456789ab", name: "Base" },
        memoryMiB: 2048,
        mix: [expect.objectContaining({ id: "codex" })],
        access: [expect.objectContaining({ id: "codex", mode: "endpoint", url, token: "host" })],
      });
      expect(inputs.get(`secret set --sandbox ${name} -f github`)).toBe("ghp-fake-0001");
      expect(readHostCredentials(paths, name)).toEqual({ secrets: { github: "ghp-fake-0001" }, endpoints: { codex: { url, token: "tok-fake-0003" } } });
      expect(JSON.stringify(readRecord(paths, name))).not.toContain("tok-fake-0003");
      await handlers.get("hosts.secret-set")!({ name, service: "openai", value: " sk-fake-5 " });
      await handlers.get("hosts.secret-remove")!({ name, service: "github" });
      expect(readHostCredentials(paths, name).secrets).toEqual({ openai: "sk-fake-5" });
      // A copy that cannot be read refuses the change before sbx is asked.
      writeFileSync(hostCredentialsFile(paths, name), "{broken");
      const before = calls.length;
      await expect(handlers.get("hosts.secret-set")!({ name, service: "openai", value: "sk-fake-6" })).rejects.toThrow(/not valid JSON/);
      await expect(handlers.get("hosts.secret-remove")!({ name, service: "openai" })).rejects.toThrow(/not valid JSON/);
      expect(calls.slice(before).filter((args) => args[0] === "secret")).toEqual([]);
    } finally {
      observer.stop();
    }
  });

  it("registers its RPCs", () => {
    const handled: string[] = [];
    registerHostHandlers(
      { handle: (contract: { name: string }) => handled.push(contract.name) } as never,
      deps,
      new HostObserver(deps, async () => 30),
      () => {
        throw new Error("not in this test");
      },
    );
    expect(handled).toEqual([
      "operation.get",
      "hosts.docker-status",
      "hosts.docker-sign-in",
      "hosts.docker-sign-in-cancel",
      "hosts.chatgpt-sign-in-status",
      "hosts.chatgpt-sign-in",
      "hosts.chatgpt-sign-in-finish",
      "hosts.chatgpt-sign-in-cancel",
      "hosts.chatgpt-sign-out",
      "hosts.create",
      "hosts.cancel",
      "hosts.branches",
      "hosts.agent-credentials",
      "hosts.downloads",
      "hosts.list",
      "hosts.reconcile",
      "hosts.start",
      "hosts.stop",
      "hosts.recreate",
      "hosts.network",
      "hosts.kube-contexts",
      "hosts.details",
      "hosts.port-publish",
      "hosts.port-unpublish",
      "hosts.check-access",
      "hosts.mcp",
      "hosts.mcp-registry",
      "hosts.mcp-add",
      "hosts.mcp-remove",
      "hosts.mcp-set",
      "hosts.skills-library",
      "hosts.skills-add",
      "hosts.skills-import",
      "hosts.skills-update",
      "hosts.skills-remove",
      "hosts.host-skills",
      "hosts.skills-set",
      "hosts.rules-library",
      "hosts.rules-read",
      "hosts.rules-save",
      "hosts.rules-import",
      "hosts.rules-remove",
      "hosts.host-profiles",
      "hosts.rules-set",
      "hosts.agent-mcp-set",
      "hosts.secrets",
      "hosts.secret-set",
      "hosts.secret-remove",
      "templates.list",
      "templates.save-from-host",
      "templates.save",
      "templates.edit",
      "templates.remove",
      "projects.list",
      "projects.save",
      "projects.remove",
      "hosts.fetch-commits",
      "hosts.remove",
    ]);
  });
  describe("workspace mode and extra folders", () => {
    let multi: string;
    let libs: string;
    let lone: string;
    const runtimeMount = () => ({ host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true });
    const own = (path: string, readOnly = false) => ({ host_path: path, container_target: path, read_only: readOnly });
    const createArgs = () => calls.filter((args) => args[0] === "create").at(-1)!;

    beforeEach(() => {
      multi = join(root, "multi");
      makeRepo(join(multi, "api"));
      writeFileSync(join(multi, ".env"), "FAKE=1\n");
      libs = join(root, "libs");
      mkdirSync(libs);
      lone = makeRepo(join(root, "lone"));
    });

    it("creates a direct-mode host over a folder outside git, with its extras, and Remove leaves the folder", async () => {
      inspectMounts = [own(multi), own(libs, true), { host_path: lone, container_target: "/work/lone", read_only: false }, runtimeMount()];
      const created = await createHost(deps, hostsApi, {
        source: multi,
        mode: "direct",
        mounts: [{ path: libs, readOnly: true }, { path: lone, target: "/work/lone/" }],
      });
      const name = created.record.name;
      expect(createArgs()).not.toContain("--clone");
      expect(beforeSkills(createArgs()).slice(-5)).toEqual([WORKLOAD.ref, multi, `${libs}:ro`, `${lone}:/work/lone`, `${paths.paseoRuntime}:ro`]);
      expect(created.uncommitted).toBe(0);
      expect(created.record).toMatchObject({
        mode: "direct",
        source: multi,
        staging: null,
        branch: null,
        gitDir: null,
        state: "active",
        mounts: [
          { path: libs, target: null, readOnly: true },
          { path: lone, target: "/work/lone", readOnly: false },
        ],
      });
      expect(hostsApi.added).toMatchObject([{ label: "sbx · multi" }]);
      expect(hostsApi.workspaceCreates).toEqual([{ source: { kind: "directory", path: multi }, title: "multi" }]);
      expect(existsSync(join(paths.stagingDir, name))).toBe(false);

      await removeHost(deps, hostsApi, name);
      expect(readRecord(paths, name)).toBeNull();
      expect(readFileSync(join(multi, ".env"), "utf8")).toBe("FAKE=1\n");
      expect(existsSync(join(multi, "api", "README.md"))).toBe(true);
      expect(existsSync(join(lone, "README.md"))).toBe(true);
    });

    it("undoes a direct-mode creation sbx mounted wrong, and leaves the folder", async () => {
      inspectMounts = [own(multi), own(libs, false), runtimeMount()];
      await expect(createHost(deps, hostsApi, { source: multi, mode: "direct", mounts: [{ path: libs, readOnly: true }] })).rejects.toThrow(
        `${libs} is mounted writable`,
      );
      expect(listRecords(paths)).toEqual([]);
      expect(readFileSync(join(multi, ".env"), "utf8")).toBe("FAKE=1\n");
    });

    it("mounts a direct worktree's git folder, and names the host after its branch", async () => {
      const worktree = join(root, "lone-wt");
      gitRun(lone, "worktree", "add", "-q", worktree, "-b", "wt");
      inspectMounts = [own(worktree), own(join(lone, ".git")), runtimeMount()];
      const created = await createHost(deps, hostsApi, { source: worktree, mode: "direct" });
      expect(beforeSkills(createArgs()).slice(-3)).toEqual([worktree, join(lone, ".git"), `${paths.paseoRuntime}:ro`]);
      expect(created.record).toMatchObject({ branch: "wt", gitDir: join(lone, ".git"), staging: null });
      expect(hostsApi.added).toMatchObject([{ label: "sbx · lone-wt/wt" }]);
    });

    it("gives a clone-mode host its extras next to the clone", async () => {
      inspectMounts = [own(libs), runtimeMount()];
      const created = await createHost(deps, hostsApi, { source: repo, mounts: [{ path: libs }] });
      expect(createArgs()).toContain("--clone");
      expect(beforeSkills(createArgs()).slice(-3)).toEqual([created.record.staging, libs, `${paths.paseoRuntime}:ro`]);
      expect(created.record).toMatchObject({ mode: "clone", branch: "main", mounts: [{ path: libs, target: null, readOnly: false }] });
    });

    it("refuses, before anything is made, a branch in direct mode and the folders no VM may get", async () => {
      mkdirSync(paths.root, { recursive: true });
      mkdirSync(join(root, "home"), { recursive: true });
      const app = makeRepo(join(root, "project", "app"));
      symlinkSync(paths.root, join(root, "plugin-link"));
      const refused: [Parameters<typeof createHost>[2], RegExp][] = [
        [{ source: multi, mode: "direct", branch: "main" }, /choose no branch/],
        [{ source: multi, mode: "direct", newBranch: "x" }, /choose no branch/],
        [{ source: repo, mounts: [{ path: join(root, "plugin-link") }] }, /is the plugin's state/],
        [{ source: app, mounts: [{ path: join(root, "project") }] }, /holds the workspace folder .* such as \.env/],
        [{ source: multi, mode: "direct", mounts: [{ path: libs, target: "/home/agent/.paseo/libs" }] }, /empties it/],
        [{ source: join(root, "home"), mode: "direct" }, /your home folder/],
        [{ source: paths.root, mode: "direct" }, /plugin's state/],
      ];
      for (const [input, error] of refused) await expect(createHost(deps, hostsApi, input)).rejects.toThrow(error);
      expect(calls.some((args) => args[0] === "create" || args[0] === "rm")).toBe(false);
      expect(listRecords(paths)).toEqual([]);
    });

    it("recreates a direct-mode host with other extras and no commits to save, and refuses one that is gone before anything changes", async () => {
      inspectMounts = [own(multi), own(libs, true), runtimeMount()];
      const created = await createHost(deps, hostsApi, { source: multi, mode: "direct", mounts: [{ path: libs, readOnly: true }] });
      const name = created.record.name;
      const base = deps.run;
      deps.run = async (args, options) =>
        args[0] === "ls" && args[1] === "--json" ? ok(JSON.stringify([{ name, status: "stopped", memory_mib: 4096, cpus: 2, ports: [] }])) : base(args, options);
      inspectMounts = [own(multi), { host_path: lone, container_target: "/work/lone", read_only: false }, runtimeMount()];
      calls = [];
      const after = await recreateHost(deps, hostsApi, name, { agents: ["claude"], mounts: [{ path: lone, target: "/work/lone" }] });
      // A stopped clone-mode VM is started to read its commits; a direct one has none to read.
      expect(calls.some((args) => args[0] === "exec" && args.at(-1) === "true")).toBe(false);
      expect(createArgs()).not.toContain("--clone");
      expect(beforeSkills(createArgs()).slice(-3)).toEqual([multi, `${lone}:/work/lone`, `${paths.paseoRuntime}:ro`]);
      expect(after).toMatchObject({ mode: "direct", state: "active", mounts: [{ path: lone, target: "/work/lone", readOnly: false }] });

      // Omitted mounts are the recorded ones, checked again: one that is gone stops it before B or the VM.
      rmSync(lone, { recursive: true, force: true });
      daemons.stop.mockClear();
      calls = [];
      await expect(recreateHost(deps, hostsApi, name, { agents: ["claude"] })).rejects.toThrow(`${lone} does not exist`);
      expect(daemons.stop).not.toHaveBeenCalled();
      expect(calls.some((args) => args[0] === "rm" || args[0] === "create")).toBe(false);
      expect(readRecord(paths, name)).toMatchObject({ state: "active", error: null });
    });

    it("mounts the git folder of an extra that is a worktree, with its mode, and finds it again on Recreate", async () => {
      const worktree = join(root, "lone-wt");
      gitRun(lone, "worktree", "add", "-q", worktree, "-b", "wt");
      const gitDir = join(lone, ".git");
      inspectMounts = [own(multi), own(worktree, true), own(gitDir, true), runtimeMount()];
      const created = await createHost(deps, hostsApi, { source: multi, mode: "direct", mounts: [{ path: worktree, readOnly: true }] });
      expect(beforeSkills(createArgs()).slice(-4)).toEqual([multi, `${worktree}:ro`, `${gitDir}:ro`, `${paths.paseoRuntime}:ro`]);
      expect(created.record).toMatchObject({ gitDir: null, extraGitDirs: [{ path: gitDir, readOnly: true }] });
      const base = deps.run;
      deps.run = async (args, options) => (args[0] === "ls" && args[1] === "--json" ? ok("[]") : base(args, options));
      // Writable now: its git folder too. Without the worktree: no git folder.
      inspectMounts = [own(multi), own(worktree), own(gitDir), runtimeMount()];
      const writable = await recreateHost(deps, hostsApi, created.record.name, { agents: ["claude"], mounts: [{ path: worktree }] });
      expect(beforeSkills(createArgs()).slice(-4)).toEqual([multi, worktree, gitDir, `${paths.paseoRuntime}:ro`]);
      expect(writable.extraGitDirs).toEqual([{ path: gitDir, readOnly: false }]);
      inspectMounts = [own(multi), own(libs), runtimeMount()];
      const without = await recreateHost(deps, hostsApi, created.record.name, { agents: ["claude"], mounts: [{ path: libs }] });
      expect(beforeSkills(createArgs()).slice(-3)).toEqual([multi, libs, `${paths.paseoRuntime}:ro`]);
      expect(without.extraGitDirs).toEqual([]);
    });

    it("refuses to start a host whose folder is gone, naming it, before B or the VM", async () => {
      const name = "paseo-host-multi-0000000c";
      const gone = join(root, "gone");
      writeRecord(paths, record({ name, mode: "direct", source: multi, staging: null, branch: null, mounts: [{ path: gone, target: null, readOnly: false }], state: "stopped", registrationId: "hst_1", serverId: "srv_b" }));
      await expect(startHost(deps, hostsApi, name)).rejects.toThrow(`cannot start ${name}: ${gone} (an extra folder) is gone: put it back, or Recreate the host without it`);
      rmSync(multi, { recursive: true, force: true });
      await expect(startHost(deps, hostsApi, name)).rejects.toThrow(`${multi} (its workspace folder) is gone; ${gone} (an extra folder) is gone: put it back, or remove the host`);
      // Recreate cannot leave out the git folder either.
      mkdirSync(multi);
      mkdirSync(gone);
      writeRecord(paths, { ...readRecord(paths, name)!, gitDir: join(root, "moved", ".git") });
      await expect(startHost(deps, hostsApi, name)).rejects.toThrow(`${join(root, "moved", ".git")} (its repository's git folder) is gone: put it back, or remove the host`);
      expect(daemons.start).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    });

    it("never takes the git folder from the folder the VM writes, and checks the one found at creation", async () => {
      // Creation: a `.git` file pointing at another repository (as a VM that had the folder may
      // write) is refused, and so is a real worktree whose git folder is inside the plugin's state.
      const pointing = join(root, "pointing");
      mkdirSync(pointing);
      writeFileSync(join(pointing, ".git"), `gitdir: ${join(lone, ".git")}\n`);
      await expect(createHost(deps, hostsApi, { source: pointing, mode: "direct" })).rejects.toThrow(/does not name .* back as its working tree/);
      const inside = makeRepo(join(paths.root, "evil"));
      gitRun(inside, "worktree", "add", "-q", join(root, "evil-wt"), "-b", "wt");
      await expect(createHost(deps, hostsApi, { source: join(root, "evil-wt"), mode: "direct" })).rejects.toThrow(/is inside the plugin's state/);
      expect(calls.some((args) => args[0] === "create")).toBe(false);

      // Recreate: the VM turns the folder into a "worktree" of another repository; nothing of it is mounted.
      inspectMounts = [own(multi), runtimeMount()];
      const created = await createHost(deps, hostsApi, { source: multi, mode: "direct" });
      writeFileSync(join(multi, ".git"), `gitdir: ${join(lone, ".git")}\n`);
      const base = deps.run;
      deps.run = async (args, options) => (args[0] === "ls" && args[1] === "--json" ? ok("[]") : base(args, options));
      calls = [];
      const after = await recreateHost(deps, hostsApi, created.record.name, { agents: ["claude"] });
      expect(after.gitDir).toBeNull();
      expect(beforeSkills(createArgs()).slice(-2)).toEqual([multi, `${paths.paseoRuntime}:ro`]);
      expect(calls.flat()).not.toContain(join(lone, ".git"));
    });

    it("refuses to Recreate a host whose recorded git folder now leads elsewhere, before anything changes", async () => {
      const worktree = join(root, "lone-wt");
      gitRun(lone, "worktree", "add", "-q", worktree, "-b", "wt");
      inspectMounts = [own(worktree), { host_path: lone, container_target: "/main", read_only: false }, own(join(lone, ".git")), runtimeMount()];
      const created = await createHost(deps, hostsApi, { source: worktree, mode: "direct", mounts: [{ path: lone, target: "/main" }] });
      const name = created.record.name;
      const base = deps.run;
      deps.run = async (args, options) =>
        args[0] === "ls" && args[1] === "--json" ? ok(JSON.stringify([{ name, status: "stopped", memory_mib: 4096, cpus: 2, ports: [] }])) : base(args, options);
      // Intact, the recorded path is the one mounted.
      calls = [];
      await recreateHost(deps, hostsApi, name, { agents: ["claude"] });
      expect(beforeSkills(createArgs()).slice(-4)).toEqual([worktree, `${lone}:/main`, join(lone, ".git"), `${paths.paseoRuntime}:ro`]);

      // The VM, through /main, swaps the git folder for a symlink to another repository's, or the plugin's state.
      const other = makeRepo(join(root, "other"));
      renameSync(join(lone, ".git"), join(lone, ".git.old"));
      for (const [target, error] of [
        [join(other, ".git"), `the repository's git folder ${join(lone, ".git")} now leads to ${join(other, ".git")}`],
        [paths.root, `now leads to ${paths.root}`],
      ]) {
        rmSync(join(lone, ".git"), { force: true });
        symlinkSync(target, join(lone, ".git"));
        daemons.stop.mockClear();
        calls = [];
        await expect(recreateHost(deps, hostsApi, name, { agents: ["claude"] })).rejects.toThrow(error);
        expect(daemons.stop).not.toHaveBeenCalled();
        expect(calls.some((args) => args[0] === "rm" || args[0] === "create")).toBe(false);
      }
      // Start and the plugin's start refuse it too: sbx would mount what the path leads to now.
      writeRecord(paths, { ...readRecord(paths, name)!, state: "stopped" });
      daemons.start.mockClear();
      await expect(startHost(deps, hostsApi, name)).rejects.toThrow(`${join(lone, ".git")} (its repository's git folder) now leads to ${paths.root}: put it back, or remove the host`);
      writeRecord(paths, { ...readRecord(paths, name)!, state: "active" });
      await bringUpHosts(deps);
      expect(daemons.start).not.toHaveBeenCalled();
      expect(readRecord(paths, name)?.error).toMatch(/now leads to/);
    });

    it("brings up no host whose folder is gone at plugin start, and says why", async () => {
      const name = "paseo-host-multi-0000000d";
      const gone = join(root, "gone");
      writeRecord(paths, record({ name, mode: "direct", source: multi, staging: null, branch: null, mounts: [{ path: gone, target: null, readOnly: true }], state: "active", registrationId: "hst_1", serverId: "srv_b" }));
      await bringUpHosts(deps);
      expect(daemons.start).not.toHaveBeenCalled();
      expect(readRecord(paths, name)?.error).toBe(`this host was not started, a folder its VM mounts is unavailable: ${gone} (an extra folder) is gone: put it back and Start it, or Recreate the host without it`);
      mkdirSync(gone);
      await bringUpHosts(deps);
      expect(daemons.start).toHaveBeenCalledOnce();
      expect(readRecord(paths, name)?.error).toBeNull();
    });

    it("answers hosts.branches for folders outside git or with no commit only when asked", async () => {
      const handlers = new Map<string, (input: object, context: object) => Promise<unknown>>();
      registerHostHandlers(
        { handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never,
        deps,
        new HostObserver(deps, async () => 30),
        () => {
          throw new Error("not in this test");
        },
      );
      const branches = handlers.get("hosts.branches")!;
      await expect(branches({ source: multi }, {})).rejects.toThrow(/not a git repository/);
      expect(await branches({ source: multi, folders: true }, {})).toEqual({
        root: multi,
        git: false,
        gitDirOutside: false,
        top: true,
        repository: `dir:${multi}`,
        current: null,
        branches: [],
        uncommitted: 0,
      });
      const fresh = join(root, "fresh");
      mkdirSync(fresh);
      gitRun(fresh, "init", "-q", "-b", "main");
      await expect(branches({ source: fresh }, {})).rejects.toThrow(/has no commit yet/);
      expect(await branches({ source: fresh, folders: true }, {})).toMatchObject({ git: true, branches: [], current: "main" });
      gitRun(lone, "worktree", "add", "-q", join(root, "lone-wt"), "-b", "wt");
      expect(await branches({ source: join(root, "lone-wt"), folders: true }, {})).toMatchObject({ git: true, gitDirOutside: true, top: true, current: "wt" });
      // Its top reached through a symlink is its top; a folder inside it is not.
      symlinkSync(join(root, "lone-wt"), join(root, "lone-link"));
      mkdirSync(join(root, "lone-wt", "sub"));
      expect(await branches({ source: join(root, "lone-link"), folders: true }, {})).toMatchObject({ gitDirOutside: true, top: true });
      expect(await branches({ source: join(root, "lone-wt", "sub"), folders: true }, {})).toMatchObject({ gitDirOutside: true, top: false });
      // Without `folders` (the UI before direct mode) nothing more is asked of git.
      expect(await branches({ source: join(root, "lone-wt") }, {})).toMatchObject({ git: true, gitDirOutside: false, current: "wt" });
      expect(await branches({ source: repo }, {})).toMatchObject({ git: true, gitDirOutside: false, branches: ["main"], current: "main" });
    });
  });

  describe("work folder", () => {
    let beta: string;
    let betaWt: string;
    let projectId: string;
    const keyOf = (dir: string) => `git:${realpathSync(join(dir, ".git"))}`;
    const folderOf = (name: string) => join(paths.workDir, name);
    const mirrorOf = (name: string, repoName: string) => join(paths.mirrorsDir, name, `${repoName}.git`);
    /** Whether the work folder was still there each time `sbx rm` ran. */
    let atRm: boolean[];
    /** What `sbx ls --json` lists. */
    let listed: object[];
    /** Whether `sbx rm` fails. */
    let rmFails: boolean;

    beforeEach(async () => {
      onClone = async () => ok();
      atRm = [];
      listed = [];
      rmFails = false;
      gitRun(repo, "remote", "add", "origin", "https://user:tok3n@github.com/acme/app.git");
      beta = makeRepo(join(root, "beta"));
      betaWt = join(root, "beta-wt");
      gitRun(beta, "worktree", "add", "-q", "-b", "feat", betaWt);
      projectId = (await saveProject(paths, { name: "Shop", repos: [{ name: "a", path: repo }, { name: "b", path: betaWt }] })).id;
      const base = deps.run;
      deps.run = async (args, options) => {
        // sbx mounts what a work-folder VM asks for.
        if (args[0] === "inspect") {
          const folder = folderOf(args[1]);
          inspectMounts = [
            { host_path: paths.paseoRuntime, container_target: paths.paseoRuntime, read_only: true },
            { host_path: folder, container_target: folder, read_only: false },
            { host_path: folder, container_target: "/workspaces", read_only: false },
            ...["a", "b"].map((name) => ({ host_path: mirrorOf(args[1], name), container_target: `/run/paseo-sbx/sources/${name}.git`, read_only: true })),
          ];
        }
        if (args[0] === "rm") {
          atRm.push(existsSync(folderOf(args[2])));
          if (rmFails) return { code: 1, stdout: "", stderr: "sbx: daemon not answering" };
        }
        if (args[0] === "ls" && args[1] === "--json") {
          calls.push(args);
          return ok(JSON.stringify(listed));
        }
        return base(args, options);
      };
    });

    it("copies each repository, makes the VM over the work folder, clones them there before B and opens the first", async () => {
      deps.networkRules = async (key) => (key === keyOf(repo) ? ["github.com"] : key === keyOf(beta) ? ["pypi.org", "github.com"] : []);
      const created = await createHost(deps, hostsApi, { project: projectId, newBranch: "task-1" });
      const name = created.record.name;
      expect(name).toMatch(/^paseo-host-shop-[0-9a-f]{8}$/);
      const folder = folderOf(name);
      const create = calls.find((args) => args[0] === "create")!;
      expect(create).not.toContain("--clone");
      expect(beforeSkills(create).slice(-6)).toEqual([
        WORKLOAD.ref,
        folder,
        `${folder}:/workspaces`,
        `${mirrorOf(name, "a")}:/run/paseo-sbx/sources/a.git:ro`,
        `${mirrorOf(name, "b")}:/run/paseo-sbx/sources/b.git:ro`,
        `${paths.paseoRuntime}:ro`,
      ]);
      // Clean bare copies: the worktree's branch from its repository, no credentials, the source untouched.
      expect(gitRun(mirrorOf(name, "a"), "rev-parse", "--is-bare-repository")).toBe("true");
      expect(gitRun(mirrorOf(name, "b"), "rev-parse", "refs/heads/feat")).toBe(gitRun(betaWt, "rev-parse", "HEAD"));
      expect(readFileSync(join(mirrorOf(name, "a"), "config"), "utf8")).not.toContain("tok3n");
      expect(gitRun(repo, "branch", "--list", "task-1")).toBe("");
      // The check, one clone script per missing repository, then the check again, all before B's setup.
      expect(cloneRuns).toEqual(["a\nmain\ntask-1\norigin\nurl origin https://github.com/acme/app.git\n", "b\nfeat\ntask-1\n\n"]);
      const at = (match: (args: string[]) => boolean) => calls.findIndex(match);
      const cloneAt = at((args) => args.at(-1) === CLONE_SCRIPT);
      const firstCheck = at((args) => args.at(-1) === CHECK_SCRIPT);
      const lastCheck = calls.findLastIndex((args) => args.at(-1) === CHECK_SCRIPT);
      const guest = at((args) => args[0] === "exec" && Boolean(args.at(-1)?.includes("/dev/urandom")));
      expect(at((args) => args[0] === "inspect")).toBeLessThan(firstCheck);
      expect(firstCheck).toBeLessThan(cloneAt);
      expect(cloneAt).toBeLessThan(lastCheck);
      expect(lastCheck).toBeLessThan(guest);
      expect(calls[cloneAt].slice(0, 3)).toEqual(["exec", "-i", name]);
      expect(hostsApi.workspaceCreates).toEqual([{ source: { kind: "directory", path: "/workspaces/a" }, title: "app/task-1" }]);
      expect(created.record).toMatchObject({
        mode: "work",
        staging: null,
        source: repo,
        repository: keyOf(repo),
        branch: "task-1",
        workFolder: folder,
        openRepo: "a",
        state: "active",
        project: {
          id: projectId,
          name: "Shop",
          repos: [
            { name: "a", source: repo, gitDir: realpathSync(join(repo, ".git")), repository: keyOf(repo), base: "main", newBranch: "task-1", mirror: mirrorOf(name, "a") },
            { name: "b", source: betaWt, gitDir: realpathSync(join(beta, ".git")), repository: keyOf(beta), base: "feat", newBranch: "task-1", mirror: mirrorOf(name, "b") },
          ],
        },
      });
      // Every repository's network rules, once each.
      expect(calls.filter((args) => args[0] === "policy" && args[1] === "allow" && args[4] === name).map((args) => args[5])).toEqual(["localhost:41235", "github.com", "pypi.org"]);
    });

    it("opens the repository asked for, on the branches given", async () => {
      gitRun(repo, "branch", "develop");
      const created = await createHost(deps, hostsApi, { project: projectId, openRepo: "b", branches: { a: "develop" } });
      expect(cloneRuns.map((input) => input.split("\n").slice(0, 3))).toEqual([["a", "develop", ""], ["b", "feat", ""]]);
      expect(hostsApi.workspaceCreates).toEqual([{ source: { kind: "directory", path: "/workspaces/b" }, title: "beta-wt/feat" }]);
      expect(created.record).toMatchObject({ source: betaWt, repository: keyOf(beta), branch: "feat", openRepo: "b" });
    });

    it("refuses a project, branch or folder that does not fit, before anything is made", async () => {
      gitRun(beta, "branch", "taken");
      const docs = join(root, "docs");
      mkdirSync(docs);
      const refusals: [CreateHostInput, RegExp][] = [
        [{ project: projectId, branches: { a: "nope" } }, /a: .* has no branch nope/],
        [{ project: projectId, newBranch: "taken" }, /b: .* already has a branch taken/],
        [{ project: projectId, newBranch: "main" }, /a: main is its base branch/],
        [{ project: projectId, newBranch: "bad..name" }, /not a valid branch name/],
        [{ project: projectId, openRepo: "c" }, /Shop has no repository c to open/],
        [{ project: projectId, branches: { c: "main" } }, /Shop has no repository c$/],
        [{ project: projectId, source: repo }, /takes a project, not a source folder/],
        [{ project: projectId, branch: "main" }, /in branches, not branch/],
        [{ mode: "clone", source: repo, project: projectId }, /choose the work mode/],
        [{ mode: "work" }, /needs a project/],
        [{ project: "p-000000" }, /no project p-000000/],
        [{ project: projectId, mounts: [{ path: repo }] }, /is the project's repository a/],
        [{ project: projectId, mounts: [{ path: docs, target: "/workspaces/docs" }] }, /overlaps \/workspaces/],
      ];
      for (const [input, error] of refusals) await expect(createHost(deps, hostsApi, input)).rejects.toThrow(error);
      expect(calls.filter((args) => args[0] === "create" || args[0] === "exec")).toEqual([]);
      expect(listRecords(paths)).toEqual([]);
      expect(existsSync(paths.workDir)).toBe(false);
      expect(existsSync(paths.mirrorsDir)).toBe(false);
    });

    it("removes the work folder and the copies of a failed creation the way Remove does, after the VM", async () => {
      const outside = join(root, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.txt"), "keep\n");
      // The VM leaves a folder at mode 000 and links out of the work folder, then b is not a clone.
      onClone = async (vm) => {
        const folder = folderOf(vm);
        mkdirSync(join(folder, "a", "locked"), { recursive: true });
        chmodSync(join(folder, "a", "locked"), 0o000);
        if (!existsSync(join(folder, "link-out"))) symlinkSync(outside, join(folder, "link-out"));
        if (!existsSync(join(folder, "link-root"))) symlinkSync("/", join(folder, "link-root"));
        return ok();
      };
      cloneCheck = "b\n";
      await expect(createHost(deps, hostsApi, { project: projectId })).rejects.toThrow("/workspaces/b is not a git clone in the VM");
      // The build's undo removes the VM, and the work folder's undo makes sure of it first.
      expect(atRm).toEqual([true, true]);
      expect(listRecords(paths)).toEqual([]);
      expect(readdirSync(paths.workDir)).toEqual([]);
      expect(readdirSync(paths.mirrorsDir)).toEqual([]);
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
      expect(daemons.start).not.toHaveBeenCalled();
    });

    it("names the VM of a project with a / after its whole name", async () => {
      const slashed = await saveProject(paths, { name: "Shop/Back", repos: [{ name: "a", path: repo }] });
      const created = await createHost(deps, hostsApi, { project: slashed.id });
      expect(created.record.name).toMatch(/^paseo-host-shop-back-[0-9a-f]{8}$/);
    });

    it("runs no git in a repository inside the plugin's state, whatever the way in", async () => {
      // A clone in a VM's work folder, with a clean filter the VM wrote: it must never run here.
      const inState = makeRepo(join(paths.root, "work", "paseo-host-x-1", "app"));
      const marker = join(root, "filter-ran");
      gitRun(inState, "config", "filter.evil.clean", `touch '${marker}'; cat`);
      writeFileSync(join(inState, ".gitattributes"), "* filter=evil\n");
      writeFileSync(join(inState, "README.md"), "changed\n");
      // A project file that points there (saving it would be refused first).
      const id = "p-instate1";
      writeFileSync(join(paths.root, "projects", `${id}.json`), JSON.stringify({ id, name: "In state", repos: [{ name: "app", path: inState, branch: "main" }], createdAt: 1, updatedAt: 1 }));
      await expect(createHost(deps, hostsApi, { project: id })).rejects.toThrow(/app: .* is inside the plugin's state/);
      await expect(createHost(deps, hostsApi, { source: inState })).rejects.toThrow(/is inside the plugin's state/);
      const handlers = new Map<string, (input: object, context: object) => Promise<unknown>>();
      registerHostHandlers({ handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never, deps, new HostObserver(deps, async () => 30), () => {
        throw new Error("not in this test");
      });
      await expect(handlers.get("hosts.branches")!({ source: inState }, {})).rejects.toThrow(/is inside the plugin's state/);
      expect(existsSync(marker)).toBe(false);
      expect(calls.filter((args) => args[0] === "create")).toEqual([]);
    });

    it("keeps the work folder and the copies of a failed creation whose VM could not be removed", async () => {
      cloneCheck = "b\n";
      rmFails = true;
      await expect(createHost(deps, hostsApi, { project: projectId })).rejects.toThrow("/workspaces/b is not a git clone in the VM");
      const [failed] = listRecords(paths);
      expect(failed).toMatchObject({ state: "failed" });
      expect(failed.error).toMatch(/not undone: .*its work folder and mirrors are kept, as the VM was not removed/);
      expect(existsSync(folderOf(failed.name))).toBe(true);
      expect(existsSync(mirrorOf(failed.name, "a"))).toBe(true);
    });

    it("a Start whose /workspaces/<name> is not a clone stops the VM and leaves B down, named", async () => {
      const created = await createHost(deps, hostsApi, { project: projectId });
      const name = created.record.name;
      updateRecord(paths, name, { state: "stopped" });
      daemons.start.mockClear();
      cloneCheck = "b\n";
      const before = calls.length;
      await expect(startHost(deps, hostsApi, name)).rejects.toThrow("/workspaces/b is not a git clone in the VM");
      expect(readRecord(paths, name)).toMatchObject({ state: "stopped", error: expect.stringContaining("/workspaces/b is not a git clone") });
      expect(calls.slice(before).some((args) => args[0] === "stop" && args[1] === name)).toBe(true);
      expect(daemons.start).not.toHaveBeenCalled();
    });

    it("Recreate makes the VM again over the same work folder and copies, fetching nothing", async () => {
      const created = await createHost(deps, hostsApi, { project: projectId });
      const name = created.record.name;
      const folder = folderOf(name);
      mkdirSync(join(folder, "a"), { recursive: true });
      writeFileSync(join(folder, "a", "wip.txt"), "uncommitted\n");
      // A VM sbx lists as stopped: a clone-mode host would be started for its commits.
      listed = [{ name, status: "stopped" }];
      cloneRuns = [];
      const before = calls.length;
      const after = await recreateHost(deps, hostsApi, name, { agents: ["claude", "codex"] });
      const recreated = calls.slice(before);
      expect(recreated.some((args) => args[0] === "exec" && args.at(-1) === "true")).toBe(false);
      expect(readFileSync(join(folder, "a", "wip.txt"), "utf8")).toBe("uncommitted\n");
      expect(existsSync(mirrorOf(name, "a"))).toBe(true);
      const create = recreated.find((args) => args[0] === "create")!;
      expect(beforeSkills(create).slice(-6, -1)).toEqual([WORKLOAD.ref, folder, `${folder}:/workspaces`, `${mirrorOf(name, "a")}:/run/paseo-sbx/sources/a.git:ro`, `${mirrorOf(name, "b")}:/run/paseo-sbx/sources/b.git:ro`]);
      // The clones are in the work folder: only the check runs, after the old VM went.
      expect(cloneRuns).toEqual([]);
      expect(recreated.findIndex((args) => args[0] === "rm")).toBeLessThan(recreated.findIndex((args) => args.at(-1) === CHECK_SCRIPT));
      expect(hostsApi.workspaceCreates.at(-1)).toEqual({ source: { kind: "directory", path: "/workspaces/a" }, title: "app/main" });
      expect(after).toMatchObject({ state: "active", mode: "work", workFolder: folder, project: created.record.project, mix: [{ id: "claude" }, { id: "codex" }] });

      // A copy that is gone leaves nothing to build from: refused before anything changes.
      rmSync(mirrorOf(name, "b"), { recursive: true });
      const refused = calls.length;
      await expect(recreateHost(deps, hostsApi, name, { agents: ["claude"] })).rejects.toThrow(/its copy of b .* is gone: nothing to build from, remove the host/);
      expect(calls.slice(refused).filter((args) => args[0] === "rm" || args[0] === "create")).toEqual([]);
    });

    it("Remove takes the VM, then the work folder (following no link) and the copies, fetching nothing", async () => {
      const created = await createHost(deps, hostsApi, { project: projectId });
      const name = created.record.name;
      const folder = folderOf(name);
      const outside = join(root, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.txt"), "keep\n");
      mkdirSync(join(folder, "a", "locked", "deep"), { recursive: true });
      chmodSync(join(folder, "a", "locked"), 0o000);
      symlinkSync(outside, join(folder, "a", "link-out"));
      symlinkSync(join(repo, ".git"), join(folder, "repo-git"));
      await removeHost(deps, hostsApi, name);
      expect(atRm).toEqual([true]);
      expect(existsSync(folder)).toBe(false);
      expect(existsSync(join(paths.mirrorsDir, name))).toBe(false);
      expect(readRecord(paths, name)).toBeNull();
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
      expect(gitRun(repo, "rev-parse", "--verify", "main")).toMatch(/^[0-9a-f]{40}$/);
      expect(calls.some((args) => args.includes("git-upload-pack"))).toBe(false);
    });

    it("Start clones what is missing before B, and an archived host opens /workspaces/<openRepo>", async () => {
      const created = await createHost(deps, hostsApi, { project: projectId, openRepo: "b" });
      const name = created.record.name;
      updateRecord(paths, name, { state: "archived", workspaceId: null });
      const order: string[] = [];
      onClone = async (_vm, input) => {
        order.push(`clone ${input.split("\n")[0]}`);
        return ok();
      };
      // a is still cloned there; b was moved aside in the VM.
      cloned.delete(`${name}/b`);
      daemons.start.mockImplementation(() => order.push("B"));
      const opened: unknown[] = [];
      hostsApi.client = (async () => ({
        workspaces: {
          async open(input: unknown) {
            opened.push(input);
            return { id: "ws_2" };
          },
        },
        async dispose() {},
      })) as never;
      await expect(startHost(deps, hostsApi, name)).resolves.toMatchObject({ state: "active", workspaceId: "ws_2" });
      expect(order).toEqual(["clone b", "B"]);
      expect(opened).toEqual([{ cwd: "/workspaces/b" }]);

      // Every clone there: the check alone, then B.
      updateRecord(paths, name, { state: "stopped" });
      order.length = 0;
      await startHost(deps, hostsApi, name);
      expect(order).toEqual(["B"]);

      // A work folder that is gone stops the Start, named.
      updateRecord(paths, name, { state: "stopped" });
      await removeTree(folderOf(name));
      await expect(startHost(deps, hostsApi, name)).rejects.toThrow(/\(its work folder\) is gone/);
    });

    it("Fetch commits runs only on a running work-folder host", async () => {
      const created = await createHost(deps, hostsApi, { project: projectId });
      const name = created.record.name;
      await expect(fetchHostCommits(deps, name)).rejects.toThrow(`${name}'s VM is not running: start it first`);
      updateRecord(paths, name, { state: "stopped" });
      await expect(fetchHostCommits(deps, name)).rejects.toThrow(/is stopped: start it first/);
      writeRecord(paths, record());
      await expect(fetchHostCommits(deps, "paseo-host-app-0123abcd")).rejects.toThrow(/not a work-folder sandbox/);
      expect(calls.some((args) => args.includes("git-upload-pack"))).toBe(false);
    });

    it("gets the rules of every repository of its project when any of them changes", async () => {
      const created = await createHost(deps, hostsApi, { project: projectId });
      const name = created.record.name;
      writeRecord(paths, record({ name: "paseo-host-c-0000000c", source: "/src/other", repository: "git:/src/other/.git" }));
      deps.run = async (args) => {
        calls.push(args);
        return args[1] === "ls" ? ok(JSON.stringify({ rules: [] })) : ok();
      };
      const rules = (key: string) => (key === keyOf(repo) ? ["github.com"] : key === keyOf(beta) ? ["pypi.org"] : ["other.example"]);
      const before = calls.length;
      await reconcileNetwork(deps, rules, new Set([keyOf(beta)]));
      const allows = calls.slice(before).filter((args) => args[1] === "allow").map((args) => [args[4], args[5]]);
      expect(allows).toEqual([
        [name, "github.com"],
        [name, "pypi.org"],
      ]);
    });

    it("is turned into a template without its project, and a template keeps the work mode asked for", async () => {
      const created = await createHost(deps, hostsApi, { project: projectId });
      const template = await saveTemplateFromHost(deps, { host: created.record.name, name: "From work" });
      expect(template.mode).toBe("clone");
      expect(JSON.stringify(template)).not.toContain(projectId);
      const applied = await applyTemplate(deps, { template: template.id, project: projectId, kubeAccess: null });
      expect(applied).toMatchObject({ mode: "work", project: projectId });
      const direct = await applyTemplate(deps, { template: template.id, source: repo, mode: "direct", kubeAccess: null });
      expect(direct.mode).toBe("direct");
    });
  });

});


describe("Docker sign-in", () => {
  function fakeLogin() {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(() => {
        child.emit("close", null);
        return true;
      }),
    });
    return child;
  }
  const PROMPT =
    "Your one-time device confirmation code is: ABCD-EF12\nComplete sign-in in your browser, then return to this terminal.\nOpen this URL to sign in: https://login.docker.com/activate?user_code=ABCD-EF12\n\nWaiting for authentication...\n";

  afterEach(() => {
    cancelDockerSignIn();
  });

  it("shows Docker's page and code, follows the sign-in to the end, and runs one at a time", async () => {
    const child = fakeLogin();
    const spawnLogin = vi.fn(() => child as never);
    const onSignedIn = vi.fn();
    const starting = startDockerSignIn(spawnLogin, onSignedIn);
    child.stdout.emit("data", Buffer.from(PROMPT));
    const view = await starting;
    expect(view).toMatchObject({ state: "waiting", code: "ABCD-EF12", url: "https://login.docker.com/activate?user_code=ABCD-EF12" });
    expect(await startDockerSignIn(spawnLogin, onSignedIn)).toMatchObject({ id: view.id, state: "waiting" });
    expect(spawnLogin).toHaveBeenCalledTimes(1);
    child.emit("close", 0);
    expect(dockerSignInView()).toMatchObject({ id: view.id, state: "done", error: null });
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(onSignedIn).toHaveBeenCalledWith("done");
  });

  it("runs sbx login without a display, so it prints the page and code", () => {
    const env = loginEnv(paths, { PATH: "/bin", DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", BROWSER: "firefox" });
    expect(env.DISPLAY).toBeUndefined();
    expect(env.WAYLAND_DISPLAY).toBeUndefined();
    expect(env.BROWSER).toBeUndefined();
    expect(env.SBX_NO_BROWSER_OPEN).toBe("1");
    expect(env.XDG_STATE_HOME).toBe(paths.sbxStateLink);
  });

  it("runs sbx login itself without a display, through the state link", async () => {
    const script = join(root, "fake-sbx");
    const out = join(root, "login-env");
    writeFileSync(
      script,
      `#!/bin/sh\necho "args=$*|display=\${DISPLAY-unset}|nobrowser=$SBX_NO_BROWSER_OPEN|state=$XDG_STATE_HOME" > "${out}"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("DISPLAY", ":0");
    try {
      const child = sbxLoginSpawner(paths, script)();
      await new Promise((resolve) => child.on("close", resolve));
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(out, "utf8").trim()).toBe(`args=login|display=unset|nobrowser=1|state=${paths.sbxStateLink}`);
    expect(realpathSync(paths.sbxStateLink)).toBe(paths.sbxState);

    // A refused link ends the sign-in at once, with why.
    rmSync(paths.sbxStateLink);
    writeFileSync(paths.sbxStateLink, "");
    expect(await startDockerSignIn(sbxLoginSpawner(paths, script), vi.fn())).toMatchObject({
      state: "failed",
      error: expect.stringMatching(/is not the sandbox instance's state link/),
    });
  });

  it("reports sbx's error, a Cancel, and a code nobody confirms", async () => {
    vi.useFakeTimers();
    const failing = fakeLogin();
    const failed = startDockerSignIn(() => failing as never, vi.fn());
    failing.stderr.emit("data", Buffer.from("error: auth login failed: access denied\n"));
    failing.emit("exit", 1);
    // The process has exited, but its error line is read until the pipes close.
    expect(dockerSignInView()).toMatchObject({ state: "waiting" });
    failing.emit("close", 1);
    expect(await failed).toMatchObject({ state: "failed", error: "auth login failed: access denied" });

    // Cancelled before sbx showed any page: the start ends too.
    const cancelled = fakeLogin();
    const waiting = startDockerSignIn(() => cancelled as never, vi.fn());
    expect(cancelDockerSignIn()).toBe(true);
    expect(await waiting).toMatchObject({ state: "cancelled" });
    expect(cancelled.kill).toHaveBeenCalled();

    const idle = fakeLogin();
    const onSignedIn = vi.fn();
    const started = startDockerSignIn(() => idle as never, onSignedIn);
    idle.stdout.emit("data", Buffer.from(PROMPT));
    await started;
    vi.advanceTimersByTime(SIGN_IN_TIMEOUT_MS);
    expect(dockerSignInView()).toMatchObject({ state: "failed", error: expect.stringMatching(/within 15 minutes/) });
    expect(idle.kill).toHaveBeenCalled();
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(onSignedIn).toHaveBeenCalledWith("failed");
  });
});

describe("listedSandbox", () => {
  it("reads a VM's status and resources from sbx's list, keeping whole positive numbers only", async () => {
    const run: SbxRunner = async () => ({
      code: 0,
      stdout: JSON.stringify([
        { name: "a", status: "running", memory_mib: 4096, cpus: 2 },
        { name: "b", status: "stopped", memory_mib: 3891.5, cpus: 0 },
      ]),
      stderr: "",
    });
    expect(await listedSandbox(run, "a")).toEqual({ status: "running", memoryMiB: 4096, cpus: 2 });
    expect(await listedSandbox(run, "b")).toEqual({ status: "stopped", memoryMiB: null, cpus: null });
    expect(await listedSandbox(run, "c")).toBeNull();
  });
});
