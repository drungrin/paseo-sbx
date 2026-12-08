import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { HostRecord } from "../shared/hosts";
import type { KubernetesSettings } from "../shared/settings";
import { askCluster, forwardedHeaders, gate, HostFront, injectionGate, WATCH_IDLE_MS, WATCH_QUIET_MS, type FrontConfig, type Injection } from "../server/hosts/host-front";
import { KubeCredentials, type Credential, type CredentialSource } from "../server/hosts/kube-credentials";
import { ensureKubectlKit, KUBECTL } from "../server/hosts/kube-kit";
import { guestKubeconfig, hostContexts, hostKubeconfigPath, routeId, upstreamOf, type KubeDoc, type Upstream } from "../server/hosts/kubeconfig";
import { HostFronts, installFront, KubeContexts, removeFrontKey, writeFrontKey } from "../server/hosts/kubernetes";
import { daemonArgs, HostDaemons } from "../server/hosts/daemon";
import { hostPaths, type HostPaths } from "../server/hosts/paths";
import { readRecord, writeRecord } from "../server/hosts/records";
import type { RunOptions, SbxResult, SbxRunner } from "../server/hosts/sbx";
import { EventEmitter, once } from "node:events";

import { kubernetesSave } from "../client/kube-texts";

const TOKEN = "front-token-0123456789abcdef";
const GATEWAY_TOKEN = "sk-gateway-real";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

it("requires a completed preview of an edited kubeconfig to save access, but always allows turning access off", () => {
  const saved = { enabled: true, kubeconfig: "/existing" };
  const draft = { enabled: true, kubeconfig: "/candidate" };
  expect(kubernetesSave(saved, draft, "/existing", true)).toBeNull();
  expect(kubernetesSave(saved, draft, "/candidate", false)).toBeNull();
  expect(kubernetesSave(saved, draft, "/candidate", true)).toEqual(draft);
  expect(kubernetesSave(saved, { ...draft, enabled: false }, "/candidate", false)).toEqual({ ...saved, enabled: false });
  expect(kubernetesSave(saved, { ...draft, enabled: false }, "/existing", true)).toEqual({ ...saved, enabled: false });
});

describe("Host kubeconfig", () => {
  it("finds the kubeconfig: the setting, else KUBECONFIG, else ~/.kube/config", () => {
    expect(hostKubeconfigPath("~/k", {}, "/home/u")).toBe("/home/u/k");
    expect(hostKubeconfigPath("", { KUBECONFIG: "/x" }, "/home/u")).toBe("/x");
    expect(hostKubeconfigPath(" ", {}, "/home/u")).toBe("/home/u/.kube/config");
  });
});

const CA = Buffer.from("ca").toString("base64");
const doc: KubeDoc = {
  "current-context": "prod",
  clusters: [
    { name: "k3d", cluster: { server: "https://127.0.0.1:6443", "certificate-authority-data": CA } },
    { name: "rancher", cluster: { server: "https://rancher.example/k8s/clusters/c-1", "tls-server-name": "rancher" } },
    { name: "proxied", cluster: { server: "https://x.example", "proxy-url": "http://proxy:3128" } },
  ],
  users: [
    { name: "admin", user: { "client-certificate-data": Buffer.from("cert").toString("base64"), "client-key-data": Buffer.from("key").toString("base64") } },
    { name: "tok", user: { token: "t0ken" } },
    { name: "file", user: { tokenFile: "/run/token" } },
    { name: "eks", user: { exec: { command: "aws" } } },
  ],
  contexts: [
    { name: "dev", context: { cluster: "k3d", user: "admin", namespace: "default" } },
    { name: "prod", context: { cluster: "rancher", user: "tok" } },
    { name: "filed", context: { cluster: "k3d", user: "file" } },
    { name: "aws", context: { cluster: "k3d", user: "eks" } },
    { name: "behind", context: { cluster: "proxied", user: "tok" } },
    { name: "lost", context: { cluster: "gone", user: "tok" } },
  ],
};

describe("the host kubeconfig", () => {
  it("tells how each context signs in, and why one cannot be used", () => {
    expect(hostContexts(doc).map(({ name, auth, unsupported }) => [name, auth, unsupported])).toEqual([
      ["dev", "client-certificate", null],
      ["prod", "token", null],
      ["filed", "token-file", null],
      ["aws", "exec", "its exec plugin (aws) names no apiVersion"],
      ["behind", "token", expect.stringMatching(/proxy-url/)],
      ["lost", "token", expect.stringMatching(/cluster gone is not in the kubeconfig/)],
    ]);
  });

  it("gives the front each cluster with this host's credential", () => {
    const dev = upstreamOf(doc, "dev");
    expect(dev).toMatchObject({ servername: null, insecure: false, authorization: null });
    expect(dev.url.href).toBe("https://127.0.0.1:6443/");
    expect(dev.ca?.toString()).toBe("ca");
    expect(dev.cert?.toString()).toBe("cert");
    expect(upstreamOf(doc, "prod")).toMatchObject({ servername: "rancher", authorization: "Bearer t0ken" });
    expect(upstreamOf(doc, "filed", () => "from-file\n").authorization).toBe("Bearer from-file");
    expect(() => upstreamOf(doc, "aws")).toThrow(/exec plugin \(aws\) names no apiVersion/);
  });

  it("leaves legacy OIDC contexts out even when they have credentials, and recommends an exec plugin", () => {
    const claims = Buffer.from(JSON.stringify({ iss: "https://issuer.example", sub: "fixture", exp: 4102444800 })).toString("base64url");
    const legacy: KubeDoc = {
      clusters: [{ name: "local", cluster: { server: "https://cluster.example" } }],
      users: [{ name: "legacy", user: { "auth-provider": { name: "oidc", config: { "id-token": `e30.${claims}.fixture`, "refresh-token": "fixture-refresh" } } } }],
      contexts: [{ name: "legacy", context: { cluster: "local", user: "legacy" } }],
    };
    const guidance = /legacy oidc auth provider.*configure a non-interactive exec credential plugin/;
    expect(hostContexts(legacy)).toMatchObject([{ name: "legacy", auth: "auth-provider", unsupported: expect.stringMatching(guidance) }]);
    expect(() => upstreamOf(legacy, "legacy")).toThrow(guidance);
    const guest = guestKubeconfig(legacy, { names: ["legacy"], port: 47001, token: TOKEN });
    expect(guest.contexts).toEqual([]);
    expect(guest.skipped).toEqual([{ name: "legacy", reason: expect.stringMatching(guidance) }]);
  });

  it("gives the VM the chosen contexts at the front, with the front key as as: and no credential", () => {
    const guest = guestKubeconfig(doc, {
      names: ["aws", "dev", "prod", "missing"],
      port: 47000,
      token: TOKEN,
      namespaces: { prod: "team" },
      current: null,
    });
    expect(guest.contexts.map((context) => context.name)).toEqual(["dev", "prod"]);
    expect(guest.skipped).toEqual([
      { name: "aws", reason: expect.stringMatching(/aws/) },
      { name: "missing", reason: "not in this host's kubeconfig" },
    ]);
    expect(guest.config).toEqual({
      apiVersion: "v1",
      kind: "Config",
      preferences: {},
      "current-context": "prod",
      clusters: [
        { name: "dev", cluster: { server: `http://host.docker.internal:47000/c/${routeId(TOKEN, "dev")}` } },
        { name: "prod", cluster: { server: `http://host.docker.internal:47000/c/${routeId(TOKEN, "prod")}` } },
      ],
      users: [{ name: "paseo-sbx", user: { as: TOKEN } }],
      contexts: [
        { name: "dev", context: { cluster: "dev", user: "paseo-sbx", namespace: "default" } },
        { name: "prod", context: { cluster: "prod", user: "paseo-sbx", namespace: "team" } },
      ],
    });
    expect(JSON.stringify(guest.config)).not.toMatch(/t0ken|Y2E|cert|key|rancher/);
    expect(guestKubeconfig(doc, { names: ["dev", "prod"], port: 1, token: TOKEN, current: "dev" }).config["current-context"]).toBe("dev");
    expect(guestKubeconfig(doc, { names: ["dev", "prod"], port: 1, token: TOKEN, noDefault: true }).config["current-context"]).toBeUndefined();
    expect(routeId(TOKEN, "dev")).toMatch(/^[0-9a-f]{16}$/);
    expect(routeId("other", "dev")).not.toBe(routeId(TOKEN, "dev"));
  });
});

const upstream = (url: string, authorization: string | null = "Bearer cluster-token"): Upstream => ({
  context: "dev",
  credential: null,
  url: new URL(url),
  ca: null,
  servername: null,
  insecure: false,
  cert: null,
  key: null,
  authorization,
});

describe("the front's gate", () => {
  const id = "0123456789abcdef";
  const config: FrontConfig = { token: TOKEN, secrets: [TOKEN, GATEWAY_TOKEN], routes: new Map([[id, upstream("https://c.example/prefix/")]]) };
  const request = (url: string, headers: Record<string, string> = {}) => ({
    url,
    headers: { host: "host.docker.internal:47000", "impersonate-user": TOKEN, ...headers },
  });

  it("lets a request with the token through to its context, with the listed headers only", () => {
    const decided = gate(
      request(`/c/${id}/api/v1/pods?watch=1&labelSelector=app%3Dx`, {
        accept: "application/json",
        authorization: "Bearer from-the-vm",
        "impersonate-group": "system:masters",
        cookie: "c=1",
        "x-forwarded-for": "1.2.3.4",
        "sec-websocket-protocol": `v5.channel.k8s.io, base64url.bearer.authorization.k8s.io.${Buffer.from(TOKEN).toString("base64url")}`,
      }),
      47000,
      config,
      "starting",
    );
    expect(decided).toEqual({
      route: id,
      upstream: config.routes.get(id),
      path: "/prefix/api/v1/pods?watch=1&labelSelector=app%3Dx",
      // The VM's Authorization goes: the host's credential is set when the request is sent.
      headers: { accept: "application/json", "sec-websocket-protocol": "v5.channel.k8s.io" },
    });
    // The bearer form works too, and the absolute form a proxy sends.
    expect("upstream" in gate({ url: `http://host.docker.internal:47000/c/${id}/version`, headers: { host: "localhost:47000", authorization: `Bearer ${TOKEN}` } }, 47000, config, "")).toBe(true);
  });

  it("refuses browsers, other hosts, a wrong token, unknown routes and odd paths", () => {
    const refused = (req: ReturnType<typeof request>, ready: FrontConfig | null = config) => {
      const decided = gate(req, 47000, ready, "the front is starting");
      return "status" in decided ? [decided.status, decided.reason] : null;
    };
    expect(refused(request(`/c/${id}/api`, { origin: "http://evil.example" }))).toEqual([403, "requests from a browser are refused"]);
    expect(refused(request(`/c/${id}/api`, { host: "evil.example:47000" }))).toEqual([403, "unexpected Host evil.example:47000"]);
    expect(refused(request(`/c/${id}/api`), null)).toEqual([503, "the front is starting"]);
    expect(refused(request(`/c/${id}/api`, { "impersonate-user": "sbx-cs-PLACEHOLDER" }))).toEqual([401, "not this sandbox's front key"]);
    expect(refused(request(`/c/${id}/api`, { "impersonate-user": "" }))?.[0]).toBe(401);
    expect(refused(request("/c/ffffffffffffffff/api"))?.[0]).toBe(404);
    expect(refused(request(`/c/${id.toUpperCase()}/api`))?.[0]).toBe(404);
    for (const path of ["/api/../secret", "/api//x", "/api/%2e%2e/x", "/api/.", "/a\\b"]) expect(refused(request(`/c/${id}${path}`))?.[0]).toBe(400);
  });

  it("refuses a request whose forwarded headers or URL hold a credential of this host", () => {
    const refused = (req: ReturnType<typeof request>) => {
      const decided = gate(req, 47000, config, "");
      return "status" in decided ? [decided.status, decided.reason] : null;
    };
    expect(refused(request(`/c/${id}/api`, { "user-agent": `kubectl ${GATEWAY_TOKEN}` }))).toEqual([403, "the user-agent header holds a credential of this host"]);
    expect(refused(request(`/c/${id}/api`, { accept: TOKEN }))?.[0]).toBe(403);
    expect(refused(request(`/c/${id}/api?q=${GATEWAY_TOKEN}`))).toEqual([403, "the URL holds a credential of this host"]);
    // A header that is not forwarded may hold anything: it is dropped.
    expect(refused(request(`/c/${id}/api`, { "x-other": GATEWAY_TOKEN }))).toBeNull();
    expect(forwardedHeaders({ "sec-websocket-protocol": "base64url.bearer.authorization.k8s.io.abc" }, [])).toEqual({});
  });
});

describe("an injection route's gate", () => {
  const claude = { resolve: () => ({ url: new URL("http://gw.example/"), headers: {} }) };
  const config: FrontConfig = { token: TOKEN, secrets: [TOKEN], routes: new Map(), injections: new Map([["claude", claude]]) };
  const request = (url: string, headers: Record<string, string> = {}) => ({ url, headers: { host: "host.docker.internal:47000", ...headers } });
  const decide = (req: ReturnType<typeof request>, ready: FrontConfig | null = config): unknown => {
    const decided = injectionGate(req, 47000, ready, "the front is starting");
    return decided && "status" in decided ? [decided.status, decided.reason] : decided;
  };
  const status = (req: ReturnType<typeof request>) => (decide(req) as [number, string])[0];

  it("takes the key from Authorization, x-api-key or Impersonate-User, and drops every credential header", () => {
    const decided = decide(
      request("/r/claude/v1/messages?beta=true", {
        authorization: `Bearer ${TOKEN}`,
        "x-api-key": "sk-from-the-vm",
        cookie: "c=1",
        "proxy-authorization": "Basic x",
        "impersonate-group": "system:masters",
        "x-forwarded-for": "1.2.3.4",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "fine-grained-tool-streaming",
        "content-type": "application/json",
        accept: "text/event-stream",
      }),
    );
    expect(decided).toEqual({
      name: "claude",
      injection: claude,
      path: "/v1/messages?beta=true",
      headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "fine-grained-tool-streaming", "content-type": "application/json", accept: "text/event-stream" },
    });
    expect(decide(request("/r/claude/v1/models", { "x-api-key": TOKEN }))).toMatchObject({ name: "claude" });
    expect(decide(request("/r/claude", { "impersonate-user": TOKEN }))).toMatchObject({ path: "" });
  });

  it("leaves other paths to the Kubernetes gate, and refuses what that gate refuses", () => {
    expect(decide(request(`/c/0123456789abcdef/api`, { authorization: `Bearer ${TOKEN}` }))).toBeNull();
    expect(decide(request("/r/claude/v1", { authorization: `Bearer ${TOKEN}`, origin: "http://evil.example" }))).toEqual([403, "requests from a browser are refused"]);
    expect(decide(request("/r/claude/v1", { authorization: `Bearer ${TOKEN}`, host: "evil.example" }))).toEqual([403, "unexpected Host evil.example"]);
    expect(decide(request("/r/claude/v1", { authorization: `Bearer ${TOKEN}` }), null)).toEqual([503, "the front is starting"]);
    expect(decide(request("/r/claude/v1", { authorization: "Bearer sk-ant-something-else" }))).toEqual([401, "not this sandbox's front key"]);
    expect(status(request("/r/claude/v1"))).toBe(401);
    expect(status(request("/r/other/v1", { authorization: `Bearer ${TOKEN}` }))).toBe(404);
    for (const path of ["/v1/../x", "/v1//x", "/v1/%2e%2e", "/a\\b"]) expect(status(request(`/r/claude${path}`, { authorization: `Bearer ${TOKEN}` }))).toBe(400);
    // The key may not ride on to the upstream in another header or in the URL.
    expect(decide(request("/r/claude/v1", { authorization: `Bearer ${TOKEN}`, "user-agent": `claude ${TOKEN}` }))).toEqual([403, "the user-agent header holds a credential of this host"]);
    expect(decide(request(`/r/claude/v1?k=${TOKEN}`, { authorization: `Bearer ${TOKEN}` }))).toEqual([403, "the URL holds a credential of this host"]);
  });
});

/** A cluster stand-in that echoes what it got, and answers WebSocket upgrades. */
/** `received`: what the cluster got from the client after its 101, piece by piece. */
function echoServer(server: http.Server, seen: IncomingMessage[], received: string[] = []) {
  server.on("request", (req, res) => {
    seen.push(req);
    if (req.url?.endsWith("/redirect")) {
      res.writeHead(302, { location: "https://10.0.0.1:6443/elsewhere" }).end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: req.url, headers: req.headers, body })));
  });
  server.on("upgrade", (req: IncomingMessage, socket: net.Socket, head: Buffer) => {
    seen.push(req);
    if (req.url?.endsWith("/refuse")) {
      socket.end("HTTP/1.1 400 Bad Request\r\ncontent-length: 2\r\n\r\nno");
      return;
    }
    if (req.url?.endsWith("/moved")) {
      socket.end("HTTP/1.1 302 Found\r\nlocation: https://10.0.0.1:6443/elsewhere\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    if (req.url?.endsWith("/forbidden")) {
      // A Status that arrives in two pieces, on a connection the cluster keeps open.
      const body = '{"kind":"Status","code":403}';
      socket.write(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body.slice(0, 10)}`);
      setTimeout(() => socket.write(body.slice(10)), 30);
      socket.on("end", () => socket.end());
      return;
    }
    if (req.url?.endsWith("/huge")) {
      socket.write(`HTTP/1.1 403 Forbidden\r\ncontent-length: 70000\r\n\r\n${"x".repeat(70_000)}`);
      socket.on("end", () => socket.end());
      return;
    }
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
    if (head.length > 0) {
      received.push(String(head));
      socket.write(`echo:${head}`);
    }
    socket.on("data", (chunk) => {
      received.push(String(chunk));
      socket.write(`echo:${chunk}`);
    });
    // An http server's sockets stay half open: end this side when the front ends its own.
    socket.on("end", () => socket.end());
  });
}

function listen(server: http.Server | https.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function ask(port: number, path: string, headers: Record<string, string> = {}, method = "GET", body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method, headers: { host: `host.docker.internal:${port}`, "impersonate-user": TOKEN, ...headers } },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Sends an upgrade through the front, then `send`; resolves with everything read once `until` matches. */
function upgrade(port: number, path: string, kind: string, send: string, until: RegExp, early = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nhost: host.docker.internal:${port}\r\nimpersonate-user: ${TOKEN}\r\nconnection: Upgrade\r\nupgrade: ${kind}\r\nsec-websocket-key: abc\r\nsec-websocket-version: 13\r\n\r\n${early}`,
      );
    });
    let text = "";
    let sent = false;
    socket.on("data", (chunk) => {
      text += chunk;
      if (!sent && text.includes("\r\n\r\n") && / 101 /.test(text)) {
        sent = true;
        socket.write(send);
      }
      if (until.test(text)) {
        socket.destroy();
        resolve(text);
      }
    });
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
}

describe("the front", () => {
  const closing: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close();
  });

  async function frontTo(cluster: Upstream): Promise<{ port: number; id: string; front: HostFront }> {
    const port = await freePort();
    const front = new HostFront(port);
    await front.listen();
    closing.push(() => front.close());
    const id = routeId(TOKEN, "dev");
    front.configure({ token: TOKEN, secrets: [TOKEN, GATEWAY_TOKEN], routes: new Map([[id, cluster]]) });
    return { port, id, front };
  }

  it("streams an injection route's answer as it comes, with the route's credential, and refuses its upgrades", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const seen: IncomingMessage[] = [];
    let redirect = false;
    const gateway = http.createServer((req, res) => {
      seen.push(req);
      if (redirect) return void res.writeHead(302, { location: "http://elsewhere.example/" }).end();
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${body}\n\n`);
        void held.then(() => res.end("event: message_stop\ndata: {}\n\n"));
      });
    });
    const gatewayPort = await listen(gateway);
    closing.push(() => { gateway.closeAllConnections(); gateway.close(); });
    const port = await freePort();
    const front = new HostFront(port);
    await front.listen();
    closing.push(() => front.close());
    let token: string | null = "sk-real-gateway";
    const injections = new Map<string, Injection>([
      ["claude", { resolve: () => ({ url: new URL(`http://127.0.0.1:${gatewayPort}/base/`), headers: token ? { authorization: `Bearer ${token}` } : ({} as Record<string, string>) }) }],
    ]);
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map(), injections });

    const first = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; chunk: string; rest: Promise<string> }>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: "/r/claude/v1/messages", method: "POST", headers: { host: `host.docker.internal:${port}`, "x-api-key": TOKEN, "content-type": "application/json" } },
        (res) => {
          res.once("data", (chunk) => {
            let rest = "";
            res.on("data", (more) => (rest += more));
            resolve({ status: res.statusCode ?? 0, headers: res.headers, chunk: String(chunk), rest: new Promise((done) => res.on("end", () => done(rest))) });
          });
        },
      );
      req.on("error", reject);
      req.end('{"stream":true}');
    });
    // The first event came while the gateway still held the rest.
    expect([first.status, first.chunk]).toEqual([200, 'event: message_start\ndata: {"stream":true}\n\n']);
    release();
    expect(await first.rest).toBe("event: message_stop\ndata: {}\n\n");
    expect(seen[0].url).toBe("/base/v1/messages");
    expect(seen[0].headers.authorization).toBe("Bearer sk-real-gateway");
    expect(seen[0].headers["x-api-key"]).toBeUndefined();

    // A redirect is neither followed nor handed on (its target would be the endpoint's own address).
    redirect = true;
    const moved = await ask(port, "/r/claude/v1/models", { "impersonate-user": TOKEN });
    expect([moved.status, moved.headers.location, seen.length]).toEqual([302, undefined, 2]);
    redirect = false;
    seen.splice(1);
    // A gateway that takes no token gets none.
    token = null;
    await ask(port, "/r/claude/v1/models", { "impersonate-user": TOKEN });
    expect(seen[1].headers.authorization).toBeUndefined();
    expect(await upgrade(port, "/r/claude/v1", "websocket", "", /\r\n\r\n/)).toMatch(/^HTTP\/1.1 400 .*this route takes no upgrades/s);
    // An endpoint that cannot be reached is a 502 in the Messages API's error shape.
    gateway.closeAllConnections();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    const down = await ask(port, "/r/claude/v1/models", { "impersonate-user": TOKEN });
    expect(down.status).toBe(502);
    expect(JSON.parse(down.body)).toMatchObject({ type: "error", error: { type: "paseo_sbx_front", message: expect.stringMatching(/^paseo-sbx: cannot reach the claude endpoint/) } });
  });

  it("cuts the VM's stream when the endpoint drops the connection mid-answer", async () => {
    const gateway = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\n\n", () => setTimeout(() => res.socket?.destroy(), 50));
    });
    const gatewayPort = await listen(gateway);
    closing.push(() => { gateway.closeAllConnections(); gateway.close(); });
    const port = await freePort();
    const front = new HostFront(port);
    await front.listen();
    closing.push(() => front.close());
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map(), injections: new Map([["claude", { resolve: () => ({ url: new URL(`http://127.0.0.1:${gatewayPort}/`), headers: {} }) }]]) });
    const ended = new Promise<string>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/r/claude/v1/messages", headers: { host: `localhost:${port}`, "x-api-key": TOKEN } }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("error", () => undefined);
        res.on("close", () => resolve(`${res.complete ? "complete" : "cut"}: ${text}`));
      });
      req.on("error", reject);
      req.end();
    });
    const outcome = await Promise.race([ended, new Promise<string>((resolve) => setTimeout(() => resolve("still open"), 2000))]);
    expect(outcome).toBe("cut: event: message_start\n\n");
  });

  it("ends an injection route's open streams when its key changes or the route goes", async () => {
    const gateway = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: ping\n\n");
    });
    const gatewayPort = await listen(gateway);
    closing.push(() => { gateway.closeAllConnections(); gateway.close(); });
    const port = await freePort();
    const front = new HostFront(port);
    await front.listen();
    closing.push(() => front.close());
    const injections = new Map([["claude", { resolve: () => ({ url: new URL(`http://127.0.0.1:${gatewayPort}/`), headers: {} }) }]]);
    // The stream's end, once its first event came (wrapped: a promise resolved with a promise waits for it).
    const open = () =>
      new Promise<{ ended: Promise<void> }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: "/r/claude/v1/messages", headers: { host: `localhost:${port}`, "x-api-key": TOKEN } }, (res) => {
          res.once("data", () => resolve({ ended: new Promise((ended) => res.on("close", () => ended())) }));
          res.on("error", () => undefined);
        });
        req.on("error", reject);
        req.end();
      });
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map(), injections });
    let stream = await open();
    // The same key and route again (a refresh) leave it open.
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map(), injections });
    front.configure({ token: "another-key-0123456789", secrets: ["another-key-0123456789"], routes: new Map(), injections });
    await stream.ended;
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map(), injections });
    stream = await open();
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map(), injections: new Map() });
    await stream.ended;
    stream = await open();
    front.configure(null);
    await stream.ended;
  });

  it("calls the cluster with the host's credential and the allowed headers, and keeps redirects from the VM", async () => {
    const seen: IncomingMessage[] = [];
    const cluster = http.createServer();
    echoServer(cluster, seen);
    const clusterPort = await listen(cluster);
    closing.push(() => new Promise<void>((resolve) => cluster.close(() => resolve())));
    const { port, id, front } = await frontTo(upstream(`http://127.0.0.1:${clusterPort}/base`));

    const got = await ask(port, `/c/${id}/api/v1/namespaces?limit=5`, { accept: "application/json", cookie: "x" }, "POST", '{"a":1}');
    expect(got.status).toBe(200);
    const echoed = JSON.parse(got.body) as { url: string; headers: Record<string, string>; body: string };
    expect(echoed.url).toBe("/base/api/v1/namespaces?limit=5");
    expect(echoed.body).toBe('{"a":1}');
    expect(echoed.headers).toMatchObject({ authorization: "Bearer cluster-token", accept: "application/json", host: `127.0.0.1:${clusterPort}` });
    expect(echoed.headers).not.toHaveProperty("impersonate-user");
    expect(echoed.headers).not.toHaveProperty("cookie");

    const redirect = await ask(port, `/c/${id}/redirect`);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBeUndefined();

    // SPDY, its Upgrade header dropped by the proxy, is told why rather than passed on.
    const spdy = await ask(port, `/c/${id}/api/v1/namespaces/default/pods/p/exec`, { "x-stream-protocol-version": "v4.channel.k8s.io" }, "POST");
    expect(spdy.status).toBe(400);
    expect(JSON.parse(spdy.body).message).toMatch(/SPDY streams do not pass the sandbox's proxy/);

    const refused = await ask(port, `/c/${id}/api`, { "impersonate-user": "wrong" });
    expect(refused.status).toBe(401);
    expect(JSON.parse(refused.body)).toMatchObject({ kind: "Status", code: 401 });

    front.configure(null, "Kubernetes is not available in this sandbox: kubectl is missing");
    const down = await ask(port, `/c/${id}/api`);
    expect(down.status).toBe(503);
    expect(JSON.parse(down.body).message).toMatch(/kubectl is missing/);
    expect(seen).toHaveLength(2);
  });

  it("ends an informer's watch once its events stop, or after a while with none, so the proxy sends what it holds, and no other stream", async () => {
    const event = '{"type":"MODIFIED","object":{}}\n';
    const closed: string[] = [];
    const cluster = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.includes("idle")) {
        res.flushHeaders();
        res.on("close", () => closed.push(req.url ?? ""));
        return;
      }
      res.write(event);
      const timers = [setTimeout(() => res.write(event), 100), setTimeout(() => res.write(event), WATCH_QUIET_MS + 300), setTimeout(() => res.end(), WATCH_QUIET_MS + 400)];
      res.on("close", () => {
        timers.forEach(clearTimeout);
        if (!res.writableFinished) closed.push(req.url ?? "");
      });
    });
    const clusterPort = await listen(cluster);
    closing.push(() => new Promise<void>((resolve) => cluster.close(() => resolve())));
    const { port, id } = await frontTo(upstream(`http://127.0.0.1:${clusterPort}`));

    const informer = ["/api/v1/namespaces/default/pods?allowWatchBookmarks=true&fieldSelector=x&watch=true", "/api/v1/watch/pods?allowWatchBookmarks=true"];
    for (const path of informer) expect((await ask(port, `/c/${id}${path}`)).body).toBe(`${event}${event}`);
    // kubectl get -w asks for no bookmarks and stops when the watch ends: left open, as is any other stream.
    expect((await ask(port, `/c/${id}/api/v1/pods?watch=true`)).body).toBe(`${event}${event}${event}`);
    expect((await ask(port, `/c/${id}/api/v1/pods/p/log?follow=true`)).body).toBe(`${event}${event}${event}`);
    // With no event at all, after a longer wait: kubectl waits for its watch to return before it exits.
    const started = Date.now();
    expect((await ask(port, `/c/${id}/api/v1/pods?allowWatchBookmarks=true&watch=true&idle`)).body).toBe("");
    expect(Date.now() - started).toBeGreaterThanOrEqual(WATCH_IDLE_MS - 50);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toEqual([...informer, "/api/v1/pods?allowWatchBookmarks=true&watch=true&idle"]);
  });

  it("pipes a WebSocket upgrade after the cluster's 101, and refuses SPDY", async () => {
    const seen: IncomingMessage[] = [];
    const received: string[] = [];
    const cluster = http.createServer();
    echoServer(cluster, seen, received);
    const clusterPort = await listen(cluster);
    closing.push(() => new Promise<void>((resolve) => {
      cluster.closeAllConnections();
      cluster.close(() => resolve());
    }));
    const { port, id } = await frontTo(upstream(`http://127.0.0.1:${clusterPort}`));

    const piped = await upgrade(port, `/c/${id}/api/v1/namespaces/default/pods/p/exec?command=sh`, "websocket", "hello", /echo:hello/);
    expect(piped).toMatch(/^HTTP\/1\.1 101 /);
    // The cluster gets the client's bytes and nothing else, also those sent along with the request.
    expect(received).toEqual(["hello"]);
    received.length = 0;
    expect(await upgrade(port, `/c/${id}/exec`, "websocket", "", /echo:early/, "early")).toMatch(/^HTTP\/1\.1 101 /);
    expect(received).toEqual(["early"]);
    expect(seen[0].headers).toMatchObject({ authorization: "Bearer cluster-token", upgrade: "websocket", "sec-websocket-key": "abc" });
    expect(seen[0].headers).not.toHaveProperty("impersonate-user");

    const notUpgraded = await upgrade(port, `/c/${id}/refuse`, "websocket", "", /no$/);
    expect(notUpgraded).toMatch(/^HTTP\/1\.1 400 [\s\S]*no$/);
    // A refusal reaches the VM whole, with the headers of any response: no redirect target.
    const moved = await upgrade(port, `/c/${id}/moved`, "websocket", "", /\r\n\r\n$/);
    expect(moved).toMatch(/^HTTP\/1\.1 302 /);
    expect(moved).not.toMatch(/location/i);
    const forbidden = await upgrade(port, `/c/${id}/forbidden`, "websocket", "", /\}$/);
    expect(forbidden).toMatch(/^HTTP\/1\.1 403 [\s\S]*content-length: 28\r\n[\s\S]*\r\n\r\n\{"kind":"Status","code":403\}$/);
    const huge = await upgrade(port, `/c/${id}/huge`, "websocket", "", /\}$/);
    expect(huge).toMatch(/^HTTP\/1\.1 502 [\s\S]*refused the upgrade \(403\) with a body over 65536 bytes/);

    const spdy = await upgrade(port, `/c/${id}/api/v1/namespaces/default/pods/p/exec`, "SPDY/3.1", "", /\}$/);
    expect(spdy).toMatch(/^HTTP\/1\.1 400 /);
    expect(spdy).toMatch(/SPDY streams do not pass the sandbox's proxy/);
    const badToken = await new Promise<string>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () =>
        socket.write(`GET /c/${id}/x HTTP/1.1\r\nhost: localhost:${port}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n`),
      );
      let text = "";
      socket.on("data", (chunk) => (text += chunk));
      socket.on("close", () => resolve(text));
    });
    expect(badToken).toMatch(/^HTTP\/1\.1 401 /);
    expect(seen).toHaveLength(6);
  });

  it("signs in with a credential got when needed, gets it again once refused, and says when it cannot", async () => {
    const seen: IncomingMessage[] = [];
    const cluster = http.createServer();
    echoServer(cluster, seen);
    const echo = cluster.listeners("request")[0] as (req: IncomingMessage, res: http.ServerResponse) => void;
    cluster.removeAllListeners("request");
    cluster.on("request", (req: IncomingMessage, res: http.ServerResponse) => {
      if (req.url?.endsWith("/expired")) res.writeHead(401, { "content-type": "application/json" }).end('{"kind":"Status","code":401}');
      else echo(req, res);
    });
    const clusterPort = await listen(cluster);
    closing.push(() => new Promise<void>((resolve) => {
      cluster.closeAllConnections();
      cluster.close(() => resolve());
    }));
    let token = "dyn-1";
    let failing: Error | null = null;
    let invalidated = 0;
    const credential: CredentialSource = {
      get: async () => {
        if (failing) throw failing;
        return { authorization: `Bearer ${token}`, cert: null, key: null, expires: null };
      },
      invalidate: () => void invalidated++,
    };
    const { port, id } = await frontTo({ ...upstream(`http://127.0.0.1:${clusterPort}`, null), credential });

    const got = await ask(port, `/c/${id}/version`);
    expect(JSON.parse(got.body).headers.authorization).toBe("Bearer dyn-1");
    expect((await ask(port, `/c/${id}/expired`)).status).toBe(401);
    expect(invalidated).toBe(1);
    token = "dyn-2";
    expect(await upgrade(port, `/c/${id}/exec`, "websocket", "hi", /echo:hi/)).toMatch(/^HTTP\/1\.1 101 /);
    expect(seen.at(-1)!.headers.authorization).toBe("Bearer dyn-2");

    // A credential Node will not put in a header: refused, not left hanging.
    token = "a\nb";
    const assertPrepared = (body: string) => expect(JSON.parse(body)).toMatchObject({ kind: "Status", code: 502, message: expect.stringContaining("could not prepare the request") });
    const unprepared = await ask(port, `/c/${id}/version`);
    expect(unprepared.status).toBe(502);
    assertPrepared(unprepared.body);
    const unpreparedUpgrade = await upgrade(port, `/c/${id}/exec`, "websocket", "", /\}$/);
    expect(unpreparedUpgrade).toMatch(/^HTTP\/1\.1 502 /);
    assertPrepared(unpreparedUpgrade.split("\r\n\r\n")[1]);
    failing = new Error("aws failed: token expired, run aws sso login");
    const refused = await ask(port, `/c/${id}/version`);
    expect(refused.status).toBe(502);
    expect(JSON.parse(refused.body).message).toBe("paseo-sbx: cannot sign in to dev on this host: check its credentials on the host");
    const refusedUpgrade = await upgrade(port, `/c/${id}/exec`, "websocket", "", /\}$/);
    expect(refusedUpgrade).toMatch(/^HTTP\/1\.1 502 [\s\S]*cannot sign in to dev on this host/);
    expect(refusedUpgrade).not.toContain("run aws sso login");
    // Without a credential, nothing reached the cluster.
    expect(seen).toHaveLength(2);
  });

  it.each(["HTTP", "WebSocket"])("does not forward a %s request after its route changes while signing in", async (transport) => {
    const seen: IncomingMessage[] = [];
    const cluster = http.createServer();
    echoServer(cluster, seen);
    const clusterPort = await listen(cluster);
    closing.push(() => new Promise<void>((resolve) => cluster.close(() => resolve())));
    const url = `http://127.0.0.1:${clusterPort}`;
    for (const changed of ["removed", "replaced"]) {
      let started!: () => void;
      let release!: (credential: Credential) => void;
      const waiting = new Promise<void>((resolve) => (started = resolve));
      const credential: CredentialSource = {
        get: () => new Promise((resolve) => { release = resolve; started(); }),
        invalidate: () => undefined,
      };
      const { port, id, front } = await frontTo({ ...upstream(url), credential });
      const answer = transport === "HTTP"
        ? ask(port, `/c/${id}/version`).then(({ status }) => status)
        : upgrade(port, `/c/${id}/exec`, "websocket", "", /\}$/).then((text) => Number(text.split(" ")[1]));
      await waiting;
      front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map(changed === "removed" ? [] : [[id, upstream(url)]]) });
      release({ authorization: "Bearer fake", cert: null, key: null, expires: null });
      expect(await answer).toBe(changed === "removed" ? 404 : 503);
    }
    expect(seen).toEqual([]);
  });

  it.each(["HTTP", "WebSocket"])("closes an open %s stream when its route is revoked", async (transport) => {
    let remoteOpened!: (socket: net.Socket) => void;
    const opened = new Promise<net.Socket>((resolve) => (remoteOpened = resolve));
    let sendEvent: () => void;
    const cluster = http.createServer((req, res) => {
      sendEvent = () => res.write("event\n");
      sendEvent();
      remoteOpened(req.socket);
    });
    cluster.on("upgrade", (_req, socket: net.Socket) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n");
      sendEvent = () => socket.write("event\n");
      socket.on("end", () => socket.end());
      remoteOpened(socket);
    });
    const clusterPort = await listen(cluster);
    closing.push(() => new Promise<void>((resolve) => cluster.close(() => resolve())));
    const route = upstream(`http://127.0.0.1:${clusterPort}`);
    const { port, id, front } = await frontTo(route);
    const vm = net.connect(port, "127.0.0.1", () => {
      const extra = transport === "WebSocket" ? "Connection: Upgrade\r\nUpgrade: websocket\r\n" : "";
      vm.write(`GET /c/${id}/stream HTTP/1.1\r\nHost: localhost:${port}\r\nImpersonate-User: ${TOKEN}\r\n${extra}\r\n`);
    });
    const first = once(vm, "data");
    const remote = await opened;
    const remoteClosed = once(remote, "close");
    const vmClosed = once(vm, "close");
    const [response] = await first;
    expect(response.toString()).toMatch(transport === "HTTP" ? /^HTTP\/1.1 200/ : /^HTTP\/1.1 101/);
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map([[id, { ...route }]]) });
    const next = once(vm, "data");
    sendEvent!();
    expect((await next)[0].toString()).toContain("event");
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map() });
    await Promise.all([remoteClosed, vmClosed]);
  });

  it("keeps a cluster's connections across a refresh that still serves it", async () => {
    const sockets = new Set<number>();
    const cluster = http.createServer((req, res) => {
      sockets.add(req.socket.remotePort!);
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const clusterPort = await listen(cluster);
    closing.push(() => new Promise<void>((resolve) => {
      cluster.closeAllConnections();
      cluster.close(() => resolve());
    }));
    const { port, id, front } = await frontTo(upstream(`http://127.0.0.1:${clusterPort}`));
    await ask(port, `/c/${id}/version`);
    // The same cluster, read again from the kubeconfig: the connection stays.
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map([[id, upstream(`http://127.0.0.1:${clusterPort}`)]]) });
    await ask(port, `/c/${id}/version`);
    expect(sockets.size).toBe(1);
    const otherId = routeId(TOKEN, "other");
    const other = { ...upstream(`http://127.0.0.1:${clusterPort}`), context: "other" };
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map([[id, upstream(`http://127.0.0.1:${clusterPort}`)], [otherId, other]]) });
    await ask(port, `/c/${otherId}/version`);
    expect(sockets.size).toBe(2);
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map([[otherId, other]]) });
    await ask(port, `/c/${otherId}/version`);
    expect(sockets.size).toBe(2);
    // Another cluster: the first one's connections close.
    front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map([[id, upstream(`http://127.0.0.1:${clusterPort}/other`)]]) });
    await ask(port, `/c/${id}/version`);
    expect(sockets.size).toBe(3);
  });

  it("holds an informer's watch back while the VM reads slowly, and ends it only once it has read everything", async () => {
    const size = 8 * 1024 * 1024;
    let closedEarly = false;
    const cluster = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.on("close", () => (closedEarly = !res.writableFinished));
      const block = Buffer.alloc(64 * 1024, "x");
      let sent = 0;
      const pump = () => {
        while (sent < size) {
          sent += block.length;
          if (!res.write(block)) return void res.once("drain", pump);
        }
        res.end();
      };
      pump();
    });
    const clusterPort = await listen(cluster);
    closing.push(() => new Promise<void>((resolve) => {
      cluster.closeAllConnections();
      cluster.close(() => resolve());
    }));
    const { port, id } = await frontTo(upstream(`http://127.0.0.1:${clusterPort}`));
    const read = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: `/c/${id}/api/v1/pods?allowWatchBookmarks=true&watch=true`, headers: { host: `host.docker.internal:${port}`, "impersonate-user": TOKEN } },
        (res) => {
          let length = 0;
          res.pause();
          setTimeout(() => res.resume(), WATCH_IDLE_MS + 500);
          res.on("data", (chunk: Buffer) => (length += chunk.length));
          res.on("end", () => resolve(length));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(read).toBe(size);
    expect(closedEarly).toBe(false);
  });

  describe("over TLS", () => {
    let pki: string;
    beforeAll(() => {
      pki = mkdtempSync(join(tmpdir(), "kube-pki-"));
      const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: pki, stdio: "ignore" });
      ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=test-ca");
      for (const [name, subject, ext] of [
        ["server", "/CN=kube", "subjectAltName=DNS:kube.test"],
        ["client", "/CN=admin", "extendedKeyUsage=clientAuth"],
        ["client2", "/CN=other", "extendedKeyUsage=clientAuth"],
      ]) {
        ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", subject);
        writeFileSync(join(pki, `${name}.ext`), `${ext}\n`);
        ssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.crt`, "-days", "1", "-extfile", `${name}.ext`);
      }
      return () => rmSync(pki, { recursive: true, force: true });
    });

    it("checks the cluster's certificate against its CA and name, and signs in with the client certificate", async () => {
      const file = (name: string) => readFileSync(join(pki, name));
      const seen: IncomingMessage[] = [];
      const cluster = https.createServer({ key: file("server.key"), cert: file("server.crt"), ca: file("ca.crt"), requestCert: true, rejectUnauthorized: true });
      echoServer(cluster as unknown as http.Server, seen);
      const clusterPort = await listen(cluster);
      closing.push(() => new Promise<void>((resolve) => {
        cluster.closeAllConnections();
        cluster.close(() => resolve());
      }));
      const tlsUpstream: Upstream = {
        ...upstream(`https://127.0.0.1:${clusterPort}`, null),
        ca: file("ca.crt"),
        servername: "kube.test",
        cert: file("client.crt"),
        key: file("client.key"),
      };
      const { port, id, front } = await frontTo(tlsUpstream);
      const got = await ask(port, `/c/${id}/version`);
      expect(got.status).toBe(200);
      expect((seen[0].socket as import("node:tls").TLSSocket).getPeerCertificate().subject.CN).toBe("admin");
      expect(await upgrade(port, `/c/${id}/exec`, "websocket", "tls", /echo:tls/)).toMatch(/^HTTP\/1\.1 101 /);

      // A client certificate that a command gives works the same.
      const credential: CredentialSource = { get: async () => ({ authorization: null, cert: file("client.crt"), key: file("client.key"), expires: null }), invalidate: () => undefined };
      front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map([[id, { ...tlsUpstream, cert: null, key: null, credential }]]) });
      expect((await ask(port, `/c/${id}/version`)).status).toBe(200);
      expect((seen.at(-1)!.socket as import("node:tls").TLSSocket).getPeerCertificate().subject.CN).toBe("admin");
      expect(await upgrade(port, `/c/${id}/exec`, "websocket", "tls", /echo:tls/)).toMatch(/^HTTP\/1\.1 101 /);
      seen.length = 2;

      // Two contexts of the same cluster whose commands give each its own certificate keep a pool each.
      let handshakes = 0;
      cluster.on("secureConnection", () => handshakes++);
      const signer = (cert: string, key: string): CredentialSource => ({
        get: async () => ({ authorization: null, cert: file(cert), key: file(key), expires: null }),
        invalidate: () => undefined,
      });
      const other = routeId(TOKEN, "other");
      front.configure({
        token: TOKEN,
        secrets: [TOKEN],
        routes: new Map([
          [id, { ...tlsUpstream, cert: null, key: null, credential: signer("client.crt", "client.key") }],
          [other, { ...tlsUpstream, context: "other", cert: null, key: null, credential: signer("client2.crt", "client2.key") }],
        ]),
      });
      const before = handshakes;
      for (const route of [id, other, id, other]) expect((await ask(port, `/c/${route}/version`)).status).toBe(200);
      expect(handshakes - before).toBeLessThanOrEqual(2);
      expect((seen.at(-1)!.socket as import("node:tls").TLSSocket).getPeerCertificate().subject.CN).toBe("other");
      seen.length = 2;

      // The cluster requires mTLS. A dynamic bearer is not allowed to reuse the static identity.
      const bearer: CredentialSource = { get: async () => ({ authorization: "Bearer fake", cert: null, key: null, expires: null }), invalidate: () => undefined };
      front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map([[id, { ...tlsUpstream, credential: bearer }]]) });
      expect((await ask(port, `/c/${id}/version`)).status).toBe(502);
      expect(await upgrade(port, `/c/${id}/exec`, "websocket", "", /\}$/)).toMatch(/^HTTP\/1\.1 502 /);

      // The wrong name: the certificate does not pass, and nothing reaches the cluster.
      front.configure({ token: TOKEN, secrets: [TOKEN], routes: new Map([[id, { ...tlsUpstream, servername: "other.test" }]]) });
      const wrong = await ask(port, `/c/${id}/version`);
      expect(wrong.status).toBe(502);
      expect(JSON.parse(wrong.body).message).toMatch(/cannot reach the cluster/);
      expect(seen).toHaveLength(2);
    });
  });
});

describe("the contexts the settings show", () => {
  it("lists the host's contexts and asks each chosen usable one's cluster whether it is an admin, a few minutes at a time", async () => {
    const reviews: Array<{ authorization: string | undefined; body: string }> = [];
    let decision: { allowed?: boolean; evaluationError?: string } = { allowed: true };
    const cluster = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        if (req.url !== "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews" || req.method !== "POST") return void res.writeHead(404).end();
        reviews.push({ authorization: req.headers.authorization, body });
        if (req.headers.authorization === "Bearer nobody") {
          return void res.writeHead(401, { "content-type": "application/json" }).end('{"kind":"Status","message":"Unauthorized"}');
        }
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ status: decision }));
      });
    });
    const port = await listen(cluster);
    const local: KubeDoc = {
      "current-context": "admin",
      clusters: [{ name: "k", cluster: { server: `http://127.0.0.1:${port}` } }],
      users: [
        { name: "plugin", user: { exec: { command: "fake", apiVersion: "client.authentication.k8s.io/v1" } } },
        { name: "root", user: { token: "root-token" } },
        { name: "nobody", user: { token: "nobody" } },
      ],
      contexts: [
        { name: "admin", context: { cluster: "k", user: "root", namespace: "ops" } },
        { name: "stranger", context: { cluster: "k", user: "nobody" } },
        { name: "plugin", context: { cluster: "k", user: "plugin" } },
        { name: "aws", context: { cluster: "k", user: "missing" } },
      ],
    };
    let now = 0;
    let runs = 0;
    const credentials = new KubeCredentials({ run: async () => {
      runs++;
      return { code: 0, stdout: '{"kind":"ExecCredential","status":{"token":"fake"}}', stderr: "" };
    } });
    const contexts = new KubeContexts(credentials, async () => local, () => now);
    try {
      const ask = ["admin", "stranger", "aws"];
      // Not chosen: listed, never asked (asking would run its sign-in command).
      expect((await contexts.list("/k/config")).contexts.map((context) => context.admin)).toEqual([null, null, null, null]);
      expect(reviews).toEqual([]);
      expect(runs).toBe(0);
      const listed = await contexts.list("/k/config", ask);
      expect(listed).toMatchObject({ file: "/k/config", error: null, current: "admin" });
      expect(listed.contexts).toEqual([
        { name: "admin", server: `http://127.0.0.1:${port}`, namespace: "ops", auth: "token", unsupported: null, admin: true, adminError: null },
        { name: "stranger", server: `http://127.0.0.1:${port}`, namespace: null, auth: "token", unsupported: null, admin: null, adminError: "could not ask the cluster: the cluster answered 401: Unauthorized" },
        { name: "plugin", server: `http://127.0.0.1:${port}`, namespace: null, auth: "exec", unsupported: null, admin: null, adminError: null },
        { name: "aws", server: `http://127.0.0.1:${port}`, namespace: null, auth: "none", unsupported: "its user missing is not in the kubeconfig", admin: null, adminError: null },
      ]);
      expect(JSON.parse(reviews[0].body).spec).toEqual({ resourceAttributes: { verb: "*", group: "*", resource: "*" } });
      decision = { allowed: false };
      await contexts.list("/k/config", ask);
      // The admin's answer is kept; the failure is asked again.
      expect(reviews.map((review) => review.authorization).sort()).toEqual(["Bearer nobody", "Bearer nobody", "Bearer root-token"]);
      now += 5 * 60_000;
      expect((await contexts.list("/k/config", ask)).contexts[0].admin).toBe(false);
      for (const inconclusive of [{}, { allowed: false, evaluationError: "an authorizer failed" }]) {
        now += 5 * 60_000;
        decision = inconclusive;
        expect((await contexts.list("/k/config", ["admin"])).contexts[0]).toMatchObject({
          admin: null, adminError: expect.stringContaining("no conclusive permissions decision"),
        });
      }
      expect(runs).toBe(0);
      await contexts.list("/k/config", ["plugin"]);
      expect(runs).toBe(1);
      const unreadable = new KubeContexts(new KubeCredentials(), async () => {
        throw new Error("kubectl is not on the PATH of Paseo's daemon");
      });
      expect(await unreadable.list("")).toMatchObject({ error: /kubectl is not on the PATH/, contexts: [] });
    } finally {
      await new Promise<void>((resolve) => cluster.close(() => resolve()));
    }
  });
});

it("does not reuse a negative admin decision after the contents of a token file change", async () => {
  const root = mkdtempSync(join(tmpdir(), "kube-token-file-"));
  try {
    const tokenFile = join(root, "token");
    const doc: KubeDoc = {
      clusters: [{ name: "c", cluster: { server: "https://cluster.example" } }],
      contexts: [{ name: "dev", context: { cluster: "c", user: "u" } }],
      users: [{ name: "u", user: { tokenFile } }],
    };
    const tested: Array<string | null> = [];
    const contexts = new KubeContexts(new KubeCredentials(), async () => doc, () => 0, async (target) => {
      tested.push(target.authorization);
      return target.authorization === "Bearer admin-fixture";
    });
    writeFileSync(tokenFile, "limited-fixture");
    expect((await contexts.list("/k/config", ["dev"])).contexts[0].admin).toBe(false);
    writeFileSync(tokenFile, "admin-fixture");
    expect((await contexts.list("/k/config", ["dev"])).contexts[0].admin).toBe(true);
    expect(tested).toEqual(["Bearer limited-fixture", "Bearer admin-fixture"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("rechecks permissions when the same certificate is configured with a different private key", async () => {
  const doc: KubeDoc = {
    clusters: [{ name: "c", cluster: { server: "https://cluster.example" } }],
    contexts: [{ name: "dev", context: { cluster: "c", user: "u" } }],
    users: [{ name: "u", user: { "client-certificate-data": "Y2VydA==", "client-key-data": "azE=" } }],
  };
  const checked: string[] = [];
  const contexts = new KubeContexts(new KubeCredentials(), async () => doc, () => 0, async (target) => {
    checked.push(target.key!.toString());
    return true;
  });
  await contexts.list("/k/config", ["dev"]);
  await contexts.list("/k/config", ["dev"]);
  doc.users![0].user["client-key-data"] = "azI=";
  await contexts.list("/k/config", ["dev"]);
  expect(checked).toEqual(["k1", "k2"]);
});

it("bounds admin response size and duration, including credential wait", async () => {
  let seen = 0;
  const cluster = http.createServer((req, res) => {
    seen++;
    if (req.url === "/large") return void res.end("x".repeat(128 * 1024));
    const interval = setInterval(() => res.write("x"), 5);
    res.on("close", () => clearInterval(interval));
  });
  const port = await listen(cluster);
  const route = upstream(`http://127.0.0.1:${port}`);
  try {
    await expect(askCluster(route, "POST", "/large", {})).rejects.toThrow(/too large/);
    await expect(askCluster(route, "POST", "/slow", {}, 80)).rejects.toThrow(/timed out/);
    expect(seen).toBe(2);
    let finish!: (credential: Credential) => void;
    const credential: CredentialSource = { get: () => new Promise((resolve) => (finish = resolve)), invalidate: () => undefined };
    await expect(askCluster({ ...route, credential }, "POST", "/large", {}, 20)).rejects.toThrow(/timed out/);
    finish({ authorization: "Bearer fake", cert: null, key: null, expires: null });
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toBe(2);
  } finally {
    cluster.closeAllConnections();
    await new Promise<void>((resolve) => cluster.close(() => resolve()));
  }
});

describe("the kubectl kit", () => {
  it("is a local mixin pinned by digest, written once per version", () => {
    const root = mkdtempSync(join(tmpdir(), "kube-kit-"));
    try {
      const dir = ensureKubectlKit(root);
      expect(dir).toBe(join(root, "kits", `kubectl-${KUBECTL.version}`, "paseo-sbx-kubectl"));
      expect(readFileSync(join(dir, "paseo-sbx-kubectl.yaml"), "utf8")).toMatch(/^# syntax=docker\/sandbox-kit:3\n[\s\S]*kind: mixin/);
      expect(readFileSync(join(dir, "paseo-sbx-kubectl.dockerfile"), "utf8")).toContain(`FROM ${KUBECTL.image} AS kubectl`);
      expect(KUBECTL.image).toMatch(/^registry\.k8s\.io\/kubectl:v[0-9.]+@sha256:[0-9a-f]{64}$/);
      const before = statSync(join(dir, "paseo-sbx-kubectl.yaml")).mtimeMs;
      expect(ensureKubectlKit(root)).toBe(dir);
      expect(statSync(join(dir, "paseo-sbx-kubectl.yaml")).mtimeMs).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a host's front", () => {
  let root: string;
  let paths: HostPaths;
  let calls: Array<{ args: string[]; input?: string }>;
  let choice: KubernetesSettings;
  let fronts: HostFronts;
  let gatewayToken: string | null;
  let gatewayBase: string;
  let logged: string[];
  let frontDoc: KubeDoc;
  let readFailure: Error | null;
  const closing: Array<() => void> = [];

  const run: SbxRunner = async (args: string[], options?: RunOptions): Promise<SbxResult> => {
    calls.push({ args, input: options?.input });
    return { code: 0, stdout: "", stderr: "" };
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "kube-front-"));
    paths = hostPaths({ XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: root }, join(root, "home"));
    calls = [];
    choice = { enabled: true, kubeconfig: "/fixture" };
    gatewayToken = GATEWAY_TOKEN;
    gatewayBase = "http://127.0.0.1:9/";
    logged = [];
    frontDoc = structuredClone(doc);
    frontDoc.contexts = frontDoc.contexts!.filter(({ name }) => name === "dev" || name === "prod");
    readFailure = null;
    fronts = new HostFronts(
      {
        paths,
        run,
        readGateway: () => readGateway(),
        kubeSettings: async () => choice,
        readKubeconfig: async () => {
          if (readFailure) throw readFailure;
          return frontDoc;
        },
      },
      (message) => logged.push(message),
    );
    closing.push(() => fronts.stopAll());
  });
  afterEach(() => {
    for (const close of closing.splice(0)) close();
    rmSync(root, { recursive: true, force: true });
  });

  /** The Claude settings as the fronts read them: "broken" stands for a settings file that cannot be read. */
  const readGateway = () => {
    if (gatewayBase === "broken") throw new Error("settings.json is not valid JSON");
    return gatewayBase ? { baseUrl: gatewayBase, token: gatewayToken } : null;
  };
  const keyOf = (name: string) => readFileSync(join(paths.root, "front", `${name}.key`), "utf8").trim();

  async function host(overrides: Partial<HostRecord> = {}): Promise<HostRecord> {
    const name = overrides.name ?? "paseo-host-app-0123abcd";
    const kubeAccess = overrides.kubeAccess === undefined ? { context: "dev", file: "/fixture" } : overrides.kubeAccess;
    const { contexts } = await fronts.listContexts("/fixture", [], null);
    const access = kubeAccess ? await fronts.validateAccess({
      ...kubeAccess, ticket: contexts.find(({ name }) => name === kubeAccess.context)!.ticket!,
    }) : null;
    const { front, key } = await installFront(run, paths, name, await freePort());
    const fields = {
      front,
      routes: [{ name: "claude", kind: "claude-gateway" as const }],
      access: [],
      kube: access !== null,
      ...(access ? { kubeBinding: access.bind(key) } : {}),
    };
    return writeRecord(paths, {
      name,
      source: "/src/app",
      repository: "git:/src/app/.git",
      branch: "main",
      mode: "clone",
      staging: join(root, "staging"),
      project: null,
      workFolder: null,
      openRepo: null,
      mounts: [],
      gitDir: null,
      extraGitDirs: [],
      port: 40123,
      registrationId: "hst_1",
      serverId: "srv_b",
      gatewayPlaceholder: null,
      gatewayBaseUrl: null,
      gatewayRule: null,
      workload: null,
      mix: [],
      agents: [],
      memoryMiB: null,
      cpus: null,
      ...fields,
      kubeAccess,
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
    });
  }

  it("gives the host a key only this user reads and its network rule, writes it in the VM over stdin, and drops it", async () => {
    const record = await host();
    const file = join(paths.root, "front", `${record.name}.key`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(paths.root, "front")).mode & 0o777).toBe(0o700);
    const key = keyOf(record.name);
    expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(record.front).toEqual({ port: record.front!.port, rule: `localhost:${record.front!.port}` });
    expect(calls.map((call) => call.args)).toEqual([["policy", "allow", "network", "--sandbox", record.name, `localhost:${record.front!.port}`]]);
    calls = [];
    await writeFrontKey(run, record.name, key);
    expect(calls).toEqual([{ args: ["exec", "-i", record.name, "sh", "-c", 'umask 077; cat > "$HOME/.paseo-sbx-front-key"'], input: `${key}\n` }]);
    // A Kubernetes host made before the host front keeps its key in the old file.
    const legacy = join(paths.root, "kube", record.name + ".token");
    mkdirSync(join(paths.root, "kube"), { recursive: true });
    writeFileSync(legacy, "legacy-key-0123456789abcdef\n", { mode: 0o600 });
    rmSync(file);
    fronts.start(record);
    await fronts.settled(record.name);
    expect(JSON.parse(calls.at(-1)!.input!).users).toEqual([{ name: "paseo-sbx", user: { as: "legacy-key-0123456789abcdef" } }]);
    fronts.stop(record.name);
    removeFrontKey(paths, record.name);
    expect([existsSync(file), existsSync(legacy)]).toEqual([false, false]);
  });

  it("writes the VM's kubeconfig with the key as as:, and serves the usable contexts", async () => {
    const record = await host();
    calls = [];
    fronts.start(record);
    await fronts.settled(record.name);
    expect(calls).toHaveLength(1);
    const write = calls[0];
    expect(write.args.slice(0, 4)).toEqual(["exec", "-i", record.name, "sh"]);
    const key = keyOf(record.name);
    const written = JSON.parse(write.input!) as { users: unknown; contexts: Array<{ name: string }> };
    expect(written.users).toEqual([{ name: "paseo-sbx", user: { as: key } }]);
    expect(written.contexts.map((context) => context.name)).toEqual(["dev"]);
    expect(write.input).not.toContain(GATEWAY_TOKEN);
    const view = fronts.view(record.name)!;
    expect(view).toMatchObject({ state: "ready", port: record.front!.port, skipped: [], error: null });
    expect(view.contexts).toEqual([{ name: "dev", namespace: "default", url: expect.stringMatching(new RegExp(`^http://host.docker.internal:${record.front!.port}/c/[0-9a-f]{16}$`)) }]);

    // It answers on its port: the key in a forwarded header is refused before any cluster.
    const id = view.contexts[0].url.split("/c/")[1];
    const refused = await ask(record.front!.port, `/c/${id}/api`, { "impersonate-user": key, "user-agent": `kubectl ${key}` });
    expect(refused.status).toBe(403);

    fronts.stop(record.name);
    expect(fronts.view(record.name)).toBeNull();
    await expect(ask(record.front!.port, "/c/x")).rejects.toThrow();
  });

  it("serves the Host gateway next to Kubernetes, with the real token added on this host", async () => {
    const seen: IncomingMessage[] = [];
    const gateway = http.createServer((req, res) => {
      seen.push(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("event: ping\ndata: {}\n\n");
    });
    gatewayBase = `http://127.0.0.1:${await listen(gateway)}/gw/`;
    closing.push(() => { gateway.closeAllConnections(); gateway.close(); });
    const record = await host();
    fronts.start(record);
    await fronts.settled(record.name);
    const key = keyOf(record.name);
    const answer = await ask(record.front!.port, "/r/claude/v1/messages?beta=true", { "impersonate-user": "", authorization: `Bearer ${key}` }, "POST", "{}");
    expect([answer.status, answer.body]).toEqual([200, "event: ping\ndata: {}\n\n"]);
    expect(seen[0].url).toBe("/gw/v1/messages?beta=true");
    expect(seen[0].headers.authorization).toBe(`Bearer ${GATEWAY_TOKEN}`);
    expect(seen[0].headers.host).toBe(new URL(gatewayBase).host);
    expect(JSON.stringify(seen[0].headers)).not.toContain(key);
    // Kubernetes failing leaves the gateway served.
    choice = { ...choice, enabled: false };
    fronts.refreshAll(true);
    await fronts.settled(record.name);
    expect((await ask(record.front!.port, "/r/claude/v1/models", { "impersonate-user": key })).status).toBe(200);
    // The gateway is read on each request: gone from the settings, the route says so.
    gatewayBase = "broken";
    for (let i = 0; i < 2; i++) {
      const broken = await ask(record.front!.port, "/r/claude/v1/models", { "impersonate-user": key });
      expect([broken.status, JSON.parse(broken.body).error.message]).toEqual([503, "paseo-sbx: the Claude settings on this host cannot be read: see the plugin's log on this host"]);
    }
    // Why, on this host's log only, once until it changes.
    expect(logged.filter((line) => line.includes("cannot read the Claude settings"))).toEqual([
      `${record.name}: host front: the Host gateway's route cannot read the Claude settings: settings.json is not valid JSON`,
    ]);
    gatewayBase = "";
    const gone = await ask(record.front!.port, "/r/claude/v1/models", { "impersonate-user": key });
    expect([gone.status, JSON.parse(gone.body).error.message]).toEqual([503, "paseo-sbx: there is no gateway in the Claude settings on this host now"]);
  });

  it("serves only the Host gateway for a host made without Kubernetes", async () => {
    const record = await host({ kubeAccess: null });
    expect(record.kube).toBe(false);
    calls = [];
    fronts.start(record);
    await fronts.settled(record.name);
    expect(fronts.view(record.name)).toMatchObject({ state: "ready", contexts: [], error: null });
    // No kubeconfig is written into a VM that has no Kubernetes.
    expect(calls).toEqual([]);
    const key = keyOf(record.name);
    const kube = await ask(record.front!.port, "/c/0123456789abcdef/api", { "impersonate-user": key });
    expect([kube.status, JSON.parse(kube.body).message]).toEqual([503, "paseo-sbx: this sandbox was made without Kubernetes"]);
    expect((await ask(record.front!.port, "/r/claude/v1/models", { "impersonate-user": "wrong-key-0123456789" })).status).toBe(401);
  });

  it("revokes immediately, resumes a stored grant, and never rebinds it to another kubeconfig", async () => {
    const record = await host();
    fronts.start(record);
    await fronts.settled(record.name);
    const port = record.front!.port;
    expect(fronts.view(record.name)?.contexts.map(({ name }) => name)).toEqual(["dev"]);
    choice = { ...choice, enabled: false };
    calls = [];
    fronts.refreshAll(true);
    expect(fronts.view(record.name)?.contexts).toEqual([]);
    // The key still opens the front (Claude's gateway stays), but no context.
    expect((await ask(port, "/c/0123456789abcdef/api", { "impersonate-user": keyOf(record.name) })).status).toBe(503);
    await fronts.settled(record.name);
    expect(JSON.parse(calls.at(-1)!.input!).contexts).toEqual([]);
    expect(fronts.view(record.name)).toMatchObject({ state: "ready", contexts: [], error: expect.stringMatching(/off in the plugin settings/) });
    choice = { ...choice, enabled: true };
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect(fronts.view(record.name)?.contexts.map(({ name }) => name)).toEqual(["dev"]);
    choice = { ...choice, kubeconfig: "/other" };
    fronts.refreshAll(true);
    await fronts.settled(record.name);
    expect(fronts.view(record.name)).toMatchObject({ contexts: [], error: expect.stringMatching(/kubeconfig changed/) });
  });

  it.each(["missing", "empty"])("invalidates a changed kubeconfig path even when the front token is %s", async (problem) => {
    const record = await host();
    fronts.start(record);
    await fronts.settled(record.name);
    expect(fronts.view(record.name)?.contexts.map(({ name }) => name)).toEqual(["dev"]);

    const file = join(paths.root, "front", `${record.name}.key`);
    const token = readFileSync(file);
    if (problem === "missing") rmSync(file);
    else writeFileSync(file, "");
    choice = { ...choice, kubeconfig: "/other" };
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect(fronts.view(record.name)).toMatchObject({ contexts: [], error: expect.stringMatching(/key is missing/) });
    expect(readRecord(paths, record.name)?.kubeBinding).toBeUndefined();

    writeFileSync(file, token, { mode: 0o600 });
    choice = { ...choice, kubeconfig: "/fixture" };
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect(fronts.view(record.name)).toMatchObject({ contexts: [], error: expect.stringMatching(/choose the context again/) });
  });

  it.each(["cluster server", "token file"])("requires explicit reselection after changing only the selected %s", async (change) => {
    const local = http.createServer((_req, res) => res.end("{}"));
    const port = await listen(local);
    closing.push(() => { local.closeAllConnections(); local.close(); });
    const cluster = frontDoc.clusters![0].cluster;
    cluster.server = `http://127.0.0.1:${port}`;
    const tokenFile = join(root, "fixture-token");
    writeFileSync(tokenFile, "initial-fixture");
    frontDoc.users![0].user = { tokenFile };
    const saved = await host();
    const sibling = await host({ name: "paseo-host-sibling-0123abcd", kubeAccess: { context: "prod", file: "/fixture" } });
    fronts.start(saved);
    fronts.start(sibling);
    await Promise.all([fronts.settled(saved.name), fronts.settled(sibling.name)]);
    const old = (await fronts.listContexts("/fixture", [], saved)).contexts[0].ticket!;
    const selection = { context: "dev", file: "/fixture", ticket: old };
    // A keep request must match the record being recreated, not just any valid picker ticket.
    await expect(fronts.validateAccess(selection, sibling)).rejects.toThrow(/choose the context again in Recreate/);
    const secret = keyOf(saved.name);
    const request = () => ask(saved.front!.port, `/c/${routeId(secret, "dev")}/version`, { "impersonate-user": secret });
    expect((await request()).status).toBe(200);

    if (change === "cluster server") cluster.server = `http://127.0.0.1:${port}/new-target`;
    else writeFileSync(tokenFile, "renewed-fixture");
    await expect(fronts.validateAccess(selection)).rejects.toThrow(/out of date/);
    await expect(fronts.validateAccess(saved)).rejects.toThrow(/choose the context again in Recreate/);
    if (change === "cluster server") {
      fronts.refreshAll();
      await Promise.all([fronts.settled(saved.name), fronts.settled(sibling.name)]);
    }
    const changed = await fronts.listContexts("/fixture", [], saved);
    expect(changed.retained).toBeNull();
    expect((await request()).status).toBe(503); // Either a front refresh or opening the picker revokes access.
    fronts.refreshAll();
    await fronts.settled(saved.name);
    expect(fronts.view(saved.name)).toMatchObject({ contexts: [], error: expect.stringMatching(/choose the context again in Recreate/) });
    expect(fronts.view(sibling.name)?.contexts.map(({ name }) => name)).toEqual(["prod"]);
    expect(readRecord(paths, saved.name)?.kubeBinding).toBeUndefined();
    await expect(fronts.validateAccess({ ...selection, ticket: changed.contexts[0].ticket! })).resolves.toMatchObject({ access: saved.kubeAccess });

    cluster.server = `http://127.0.0.1:${port}`;
    writeFileSync(tokenFile, "initial-fixture");
    fronts.refreshAll();
    await fronts.settled(saved.name);
    expect(fronts.view(saved.name)?.contexts).toEqual([]); // A detected change needs an explicit choice even if reverted.
  });

  it.each(["picker", "front refresh"])("preserves a missing context's binding when detected by the %s", async (detector) => {
    const original = frontDoc;
    const record = await host();
    fronts.start(record);
    await fronts.settled(record.name);
    expect(fronts.view(record.name)?.contexts.map(({ name }) => name)).toEqual(["dev"]);

    frontDoc = {}; // A missing kubeconfig can appear as a successful empty read.
    if (detector === "picker") {
      expect(await fronts.listContexts("/fixture", [], record)).toMatchObject({
        error: null, contexts: [], retained: null, retentionError: expect.stringMatching(/context is unavailable/),
      });
    } else {
      fronts.refreshAll();
      await fronts.settled(record.name);
      expect(fronts.view(record.name)?.error).toMatch(/not in the kubeconfig/);
    }
    expect(fronts.view(record.name)?.contexts).toEqual([]);
    expect(readRecord(paths, record.name)?.kubeBinding).toBe(record.kubeBinding);

    frontDoc = original;
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect(fronts.view(record.name)?.contexts.map(({ name }) => name)).toEqual(["dev"]);
  });

  it("leaves a live grant alone after a failed picker read but closes it on refresh", async () => {
    const cluster = http.createServer((_req, res) => res.end("{}"));
    const port = await listen(cluster);
    closing.push(() => { cluster.closeAllConnections(); cluster.close(); });
    frontDoc.clusters![0].cluster = { server: `http://127.0.0.1:${port}` };
    const record = await host();
    fronts.start(record);
    await fronts.settled(record.name);

    readFailure = new Error("fixture certificate could not be read");
    expect(await fronts.listContexts("/fixture", [], record)).toMatchObject({ error: readFailure.message });
    expect(fronts.view(record.name)?.contexts.map(({ name }) => name)).toEqual(["dev"]);
    expect(readRecord(paths, record.name)?.kubeBinding).toBe(record.kubeBinding);
    const token = keyOf(record.name);
    const version = () => ask(record.front!.port, `/c/${routeId(token, "dev")}/version`, { "impersonate-user": token });
    expect((await version()).status).toBe(200);

    fronts.refreshAll();
    await fronts.settled(record.name);
    expect((await version()).status).toBe(503);
    expect(readRecord(paths, record.name)?.kubeBinding).toBe(record.kubeBinding);
  });

  it.each([
    ["cluster", "missing"], ["cluster", "empty"], ["front", "missing"], ["front", "empty"],
  ])("suspends access without forgetting the grant when the %s token is %s", async (which, problem) => {
    const tokenFile = join(root, "fixture-token");
    writeFileSync(tokenFile, "original-fixture");
    frontDoc.users![0].user = { tokenFile };
    const record = await host();
    fronts.start(record);
    await fronts.settled(record.name);
    expect(fronts.view(record.name)?.contexts.map(({ name }) => name)).toEqual(["dev"]);

    const file = which === "cluster" ? tokenFile : join(paths.root, "front", `${record.name}.key`);
    const before = readFileSync(file);
    if (problem === "empty") writeFileSync(file, "");
    else rmSync(file);
    if (which === "cluster") {
      fronts.refreshAll();
      await fronts.settled(record.name);
      expect(fronts.view(record.name)).toMatchObject({ contexts: [], error: expect.stringMatching(problem === "empty" ? /token file is empty/ : /ENOENT/) });
      expect(readRecord(paths, record.name)?.kubeBinding).toBe(record.kubeBinding);
    }
    const picker = await fronts.listContexts("/fixture", [], record);
    expect(picker).toMatchObject({ retained: null, retentionError: expect.stringMatching(/could not be read/) });
    expect(fronts.view(record.name)?.contexts).toEqual([]);
    expect(readRecord(paths, record.name)?.kubeBinding).toBe(record.kubeBinding);

    writeFileSync(file, before, { mode: 0o600 });
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect(fronts.view(record.name)?.contexts.map(({ name }) => name)).toEqual(["dev"]);
  });

  it("does not serve an older explicit selection without a binding", async () => {
    const record = await host({ kubeBinding: undefined });
    fronts.start(record);
    await fronts.settled(record.name);
    expect(fronts.view(record.name)).toMatchObject({ contexts: [], error: expect.stringMatching(/choose the context again in Recreate/) });
  });

  it("serves no context and advertises no VM kubeconfig for a previously inherited grant", async () => {
    const record = await host();
    record.kubeAccess = null;
    delete record.kubeBinding;
    writeRecord(paths, record);
    calls = [];
    fronts.start(record);
    await fronts.settled(record.name);
    // Its front serves Claude's gateway only.
    expect(fronts.view(record.name)).toMatchObject({ state: "ready", contexts: [] });
    expect(calls).toEqual([]);
    expect(daemonArgs(record, "/l").at(-1)).not.toContain("KUBECONFIG");
  });

  it("keeps serving when the VM's kubeconfig cannot be written, and says so", async () => {
    const record = await host();
    const base = run;
    let failExec = false;
    fronts = new HostFronts(
      {
        paths,
        run: async (args, options) => {
          if (args[0] === "exec" && failExec) {
            failExec = false;
            return { code: 1, stdout: "", stderr: "sandbox is not running" };
          }
          return base(args, options);
        },
        readGateway: () => readGateway(),
        kubeSettings: async () => choice,
        readKubeconfig: async () => frontDoc,
      },
      (message) => logged.push(message),
    );
    closing.push(() => fronts.stopAll());
    fronts.start(record);
    await fronts.settled(record.name);
    const view = fronts.view(record.name)!;
    expect(view).toMatchObject({ state: "ready", error: null });
    const id = view.contexts[0].url.split("/c/")[1];
    const token = keyOf(record.name);
    choice = { ...choice, enabled: false };
    failExec = true;
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect(fronts.view(record.name)).toMatchObject({ state: "ready", contexts: [], error: expect.stringMatching(/^the VM's kubeconfig was not written: .*sandbox is not running/) });
    expect((await ask(record.front!.port, `/c/${id}/x`, { "impersonate-user": token })).status).toBe(503);
    expect(logged).toEqual([expect.stringMatching(/kubeconfig was not written/)]);
  });

  it("renews an unchanged exec credential, but does not run a changed exec definition for a stale selection", async () => {
    const seen: IncomingMessage[] = [];
    const cluster = http.createServer();
    echoServer(cluster, seen);
    const clusterPort = await listen(cluster);
    closing.push(() => {
      cluster.closeAllConnections();
      cluster.close();
    });
    const exec = { apiVersion: "client.authentication.k8s.io/v1", command: "get-token" };
    const signed: KubeDoc = {
      clusters: [{ name: "c", cluster: { server: `http://127.0.0.1:${clusterPort}` } }],
      users: [
        { name: "plugin", user: { exec } },
        { name: "asks", user: { exec: { ...exec, interactiveMode: "Always" } } },
      ],
      contexts: [
        { name: "eks", context: { cluster: "c", user: "plugin" } },
        { name: "sso", context: { cluster: "c", user: "asks" } },
      ],
    };
    const runs: string[] = [];
    let now = 0;
    const credentials = new KubeCredentials({
      now: () => now,
      run: async (command) => {
        runs.push(command);
        const status = { token: `from-plugin-${runs.length}`, expirationTimestamp: new Date(now + 180_000).toISOString() };
        return { code: 0, stdout: JSON.stringify({ kind: "ExecCredential", status }), stderr: "" };
      },
    });
    fronts = new HostFronts(
      {
        paths,
        run,
        readGateway: () => readGateway(),
        kubeSettings: async () => choice,
        readKubeconfig: async () => signed,
        credentials,
      },
      (message) => logged.push(message),
    );
    closing.push(() => fronts.stopAll());
    await expect(fronts.validateAccess({ context: "sso", file: "/fixture", ticket: "fixture" })).rejects.toThrow(/always asks for input/);
    const record = await host({ kubeAccess: { context: "eks", file: "/fixture" } });
    fronts.start(record);
    await fronts.settled(record.name);
    const view = fronts.view(record.name)!;
    expect(view.contexts.map((context) => context.name)).toEqual(["eks"]);
    expect(view.skipped).toEqual([]);
    const token = keyOf(record.name);
    const id = view.contexts[0].url.split("/c/")[1];
    const request = () => ask(record.front!.port, `/c/${id}/version`, { host: `localhost:${record.front!.port}`, "impersonate-user": token });
    expect((await request()).status).toBe(200);
    expect(seen[0].headers.authorization).toBe("Bearer from-plugin-1");
    const listing = await fronts.listContexts("/fixture", [], record);
    expect(listing.retained).toBe("eks");
    now += 180_000;
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect((await request()).status).toBe(200);
    expect(seen[1].headers.authorization).toBe("Bearer from-plugin-2");

    signed.users![0].user.exec = { ...exec, args: ["different-identity"] };
    const changed = await fronts.listContexts("/fixture", ["eks"], record, listing.contexts[0].ticket);
    expect(changed.retained).toBeNull();
    expect(changed.contexts[0]).toMatchObject({ admin: null, adminError: null });
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect((await request()).status).toBe(503);
    expect(runs).toEqual(["get-token", "get-token"]);
  });

  it("tries the front's port again on each refresh while another process holds it", async () => {
    const record = await host();
    const squatter = net.createServer();
    await new Promise<void>((resolve) => squatter.listen(record.front!.port, "127.0.0.1", () => resolve()));
    fronts.start(record);
    await fronts.settled(record.name);
    expect(fronts.view(record.name)).toMatchObject({ state: "failed", error: expect.stringMatching(/cannot listen/) });
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect(fronts.view(record.name)).toMatchObject({ state: "failed", error: expect.stringMatching(/cannot listen/) });

    await new Promise<void>((resolve) => squatter.close(() => resolve()));
    fronts.refreshAll();
    await fronts.settled(record.name);
    expect(fronts.view(record.name)?.state).toBe("ready");
    const id = fronts.view(record.name)!.contexts[0].url.split("/c/")[1];
    expect((await ask(record.front!.port, `/c/${id}/x`, { host: `localhost:${record.front!.port}`, "impersonate-user": "wrong" })).status).toBe(401);
  });

  it("serves nothing once the front's key is gone, and says to Recreate", async () => {
    const record = await host();
    removeFrontKey(paths, record.name);
    fronts.start(record);
    await fronts.settled(record.name);
    expect(fronts.view(record.name)).toMatchObject({ state: "failed", error: expect.stringMatching(/key is missing.*Recreate/) });
    expect(calls.some((call) => call.args[0] === "exec")).toBe(false);
    for (const path of ["/c/0123456789abcdef/api", "/r/claude/v1/models"]) {
      expect((await ask(record.front!.port, path, { host: `localhost:${record.front!.port}` })).status).toBe(503);
    }
    // No word of Kubernetes for the gateway's route: the whole front is down.
    const down = await ask(record.front!.port, "/r/claude/v1/models", { host: `localhost:${record.front!.port}` });
    expect(JSON.parse(down.body).error.message).toBe("paseo-sbx: this sandbox's host front is not available: the front's key is missing on this host: Recreate the host to make a new one");
    expect(logged).toEqual([expect.stringMatching(/host front: .*key is missing/)]);
  });

  it("does nothing for a host with neither Claude's gateway nor Kubernetes, and follows B through HostDaemons", async () => {
    const without = await host({ kubeAccess: null, routes: [] });
    fronts.start(without);
    expect(fronts.view(without.name)).toBeNull();

    const record = await host();
    const started: string[] = [];
    const daemons = new HostDaemons(
      () => Object.assign(new EventEmitter(), { stderr: null, kill: () => true }) as never,
      "/l",
      () => undefined,
      () => true,
      { start: (entry) => started.push(entry.name), stop: (name) => started.push(`-${name}`) },
    );
    daemons.start(record);
    daemons.stop(record.name);
    expect(started).toEqual([record.name, `-${record.name}`]);
    expect(daemonArgs(record, "/l").at(-1)).toContain('export KUBECONFIG="/home/agent/.kube/config:/home/agent/.kube/paseo-sbx.json"');
    expect(daemonArgs(without, "/l").at(-1)).not.toContain("KUBECONFIG");
  });
});
