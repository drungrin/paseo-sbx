import { describe, expect, it } from "vitest";
import { dynamicUnsupported, jwtExpiry, KubeCredentials, parseExecCredential, runCommand, type CommandRunner, type RunResult } from "../server/hosts/kube-credentials";
import type { KubeDoc } from "../server/hosts/kubeconfig";

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
const execCredential = (status: Record<string, unknown>) => JSON.stringify({ apiVersion: "client.authentication.k8s.io/v1", kind: "ExecCredential", status });

function docWith(user: Record<string, unknown>): KubeDoc {
  return {
    clusters: [{ name: "c", cluster: { server: "https://k.example:6443", "certificate-authority-data": "Y2E=" } }],
    users: [{ name: "u", user }],
    contexts: [{ name: "dev", context: { cluster: "c", user: "u" } }],
  };
}

const exec = (extra: Record<string, unknown> = {}) => ({
  exec: { apiVersion: "client.authentication.k8s.io/v1", command: "get-token", args: ["--cluster", "c"], env: [{ name: "PROFILE", value: "dev" }], ...extra },
});

describe("credentials got with a command", () => {
  it("tells which plugins and providers cannot be used", () => {
    expect(dynamicUnsupported(exec())).toBeNull();
    expect(dynamicUnsupported({ exec: { apiVersion: "client.authentication.k8s.io/v1beta1", command: "x" } })).toBeNull();
    expect(dynamicUnsupported({ exec: { apiVersion: "client.authentication.k8s.io/v1alpha1", command: "x" } })).toMatch(/speaks .*v1alpha1/);
    expect(dynamicUnsupported({ exec: { command: "x" } })).toBe("its exec plugin (x) names no apiVersion");
    expect(dynamicUnsupported({ exec: { apiVersion: "client.authentication.k8s.io/v1" } })).toMatch(/names no command/);
    expect(dynamicUnsupported(exec({ interactiveMode: "Always" }))).toMatch(/always asks for input/);
    expect(dynamicUnsupported(exec({ interactiveMode: "IfAvailable" }))).toBeNull();
    expect(dynamicUnsupported({ "auth-provider": { name: "gcp" } })).toMatch(/legacy gcp auth provider.*non-interactive exec/);
    expect(dynamicUnsupported({ token: "t" })).toBeNull();
  });

  it("reads what a plugin prints: a token or a client certificate, and when it expires", () => {
    expect(parseExecCredential(execCredential({ token: "t", expirationTimestamp: "2030-01-01T00:00:00Z" }))).toEqual({
      authorization: "Bearer t",
      cert: null,
      key: null,
      expires: Date.parse("2030-01-01T00:00:00Z"),
    });
    expect(parseExecCredential(execCredential({ token: jwt(2_000_000_000) })).expires).toBe(2_000_000_000_000);
    const cert = parseExecCredential(execCredential({ clientCertificateData: "CERT", clientKeyData: "KEY" }));
    expect([cert.authorization, String(cert.cert), String(cert.key), cert.expires]).toEqual([null, "CERT", "KEY", null]);
    expect(() => parseExecCredential("Please sign in")).toThrow(/not JSON/);
    expect(() => parseExecCredential(execCredential({ clientCertificateData: "CERT" }))).toThrow(/no token and no client certificate/);
    expect(parseExecCredential(execCredential({ token: "opaque" })).expires).toBeNull();
    expect(() => parseExecCredential(execCredential({ token: "opaque", expirationTimestamp: "invalid" }))).toThrow(/expirationTimestamp/);
    expect(jwtExpiry("opaque")).toBeNull();
    expect(() => parseExecCredential(execCredential({ token: "abc\n" }))).toThrow(/control characters/);
  });

  it("runs the plugin without a terminal, keeps its credential until it expires, and runs it once for every request waiting", async () => {
    let now = 1_000_000;
    const runs: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    let release: (result: RunResult) => void = () => undefined;
    const run: CommandRunner = (command, args, env) => {
      runs.push({ command, args, env });
      return new Promise((resolve) => (release = resolve));
    };
    const credentials = new KubeCredentials({ run, now: () => now, env: { PATH: "/bin" } });
    const doc = docWith(exec({ provideClusterInfo: true }));
    const source = credentials.source(doc, "dev", "/k")!;
    // Read again at a refresh, the same context keeps its source and what it holds.
    expect(credentials.source(docWith(exec({ provideClusterInfo: true })), "dev", "/k")).toBe(source);

    const waiting = [source.get(), source.get(), source.get()];
    expect(runs).toHaveLength(1);
    release({ code: 0, stdout: execCredential({ token: "t1", expirationTimestamp: new Date(now + 600_000).toISOString() }), stderr: "" });
    expect((await Promise.all(waiting)).map((credential) => credential.authorization)).toEqual(["Bearer t1", "Bearer t1", "Bearer t1"]);
    expect(runs[0].command).toBe("get-token");
    expect(runs[0].args).toEqual(["--cluster", "c"]);
    expect(runs[0].env.PROFILE).toBe("dev");
    expect(runs[0].env.PATH).toBe("/bin");
    expect(JSON.parse(runs[0].env.KUBERNETES_EXEC_INFO!)).toEqual({
      apiVersion: "client.authentication.k8s.io/v1",
      kind: "ExecCredential",
      spec: { interactive: false, cluster: { server: "https://k.example:6443", "certificate-authority-data": "Y2E=" } },
    });

    now += 300_000;
    expect((await source.get()).authorization).toBe("Bearer t1");
    expect(runs).toHaveLength(1);
    // A minute before it expires, it is got again.
    now += 250_000;
    const renewed = source.get();
    expect(runs).toHaveLength(2);
    release({ code: 0, stdout: execCredential({ token: "t2" }), stderr: "" });
    expect((await renewed).authorization).toBe("Bearer t2");
    // With no expiry it is kept until the cluster refuses it.
    now += 10_000_000;
    await source.get();
    expect(runs).toHaveLength(2);
    const refused = await source.get();
    source.invalidate(refused);
    const again = source.get();
    expect(runs).toHaveLength(3);
    release({ code: 0, stdout: execCredential({ token: "t3" }), stderr: "" });
    expect((await again).authorization).toBe("Bearer t3");
    source.invalidate(refused);
    expect((await source.get()).authorization).toBe("Bearer t3");
    expect(runs).toHaveLength(3);
  });

  it("says why a plugin gave nothing, and tries again at the next request", async () => {
    const results: RunResult[] = [
      { code: null, stdout: "", stderr: "", error: { code: "ENOENT", message: "spawn get-token ENOENT" } },
      { code: 1, stdout: "", stderr: "line 1\nerror: the SSO session expired\nrun: aws sso login\n" },
      // Node's message holds the command line: never passed on, it may carry a secret argument.
      { code: null, stdout: "", stderr: "", error: { message: "Command failed: get-token --client-secret=s3cr3t" } },
      { code: 0, stdout: "Open https://login.example to sign in", stderr: "" },
      { code: 0, stdout: execCredential({ token: "ok" }), stderr: "" },
    ];
    let runs = 0;
    const credentials = new KubeCredentials({ run: async () => results[runs++] });
    const source = credentials.source(docWith(exec()), "dev", "/k")!;
    await expect(source.get()).rejects.toThrow("get-token is not on the PATH of Paseo's daemon");
    expect(await source.get().catch((error: Error) => error.message)).toBe("get-token failed (exit 1): check its sign-in on this host");
    const timedOut = await source.get().catch((error: Error) => error.message);
    expect(timedOut).toBe("get-token did not finish in time");
    await expect(source.get()).rejects.toThrow("get-token: it printed no ExecCredential (not JSON)");
    expect((await source.get()).authorization).toBe("Bearer ok");
    expect(runs).toBe(5);
  });

  it("closes the real runner's stdin", async () => {
    const result = await runCommand(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end', () => console.log('EOF'));"], process.env, 2000);
    expect(result).toMatchObject({ code: 0, stdout: "EOF\n" });
  });

  it("supplies the current cluster CA to an exec plugin", async () => {
    const seen: string[] = [];
    const credentials = new KubeCredentials({
      run: async (_cmd, _args, env) => {
        seen.push(JSON.parse(env.KUBERNETES_EXEC_INFO!).spec.cluster["certificate-authority-data"]);
        return { code: 0, stdout: execCredential({ token: "ok" }), stderr: "" };
      },
    });
    const first = docWith(exec({ provideClusterInfo: true }));
    const second = structuredClone(first);
    second.clusters![0].cluster["certificate-authority-data"] = "bmV3";
    await credentials.source(first, "dev", "/k")!.get();
    await credentials.source(second, "dev", "/k")!.get();
    expect(seen).toEqual(["Y2E=", "bmV3"]);
  });

  it("has nothing to get for a credential in the kubeconfig, and refuses what cannot run", () => {
    const credentials = new KubeCredentials({ run: async () => ({ code: 0, stdout: "", stderr: "" }) });
    expect(credentials.source(docWith({ token: "t" }), "dev", "/k")).toBeNull();
    expect(() => credentials.source(docWith(exec({ interactiveMode: "Always" })), "dev", "/k")).toThrow(/always asks/);
  });
});
