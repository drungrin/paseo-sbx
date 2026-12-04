import { createHash, timingSafeEqual } from "node:crypto";
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net, { type Socket } from "node:net";
import tls from "node:tls";
import type { Credential } from "./kube-credentials";
import type { Upstream } from "./kubeconfig";

/**
 * A sandbox host's Kubernetes front: an HTTP server on this host's loopback that its VM reaches at
 * `http://host.docker.internal:<port>/c/<id>`, through sbx's proxy. The VM's kubeconfig holds no
 * credential: its `as:` is a placeholder the proxy swaps for the front's token, which kubectl sends
 * as `Impersonate-User` (kubectl sends no bearer token over http). The front checks that token,
 * then calls the context's cluster with this host's credential.
 *
 * - One gate for requests and upgrades: no `Origin` (a browser), `Host` from a closed list, the
 *   token compared in constant time, a route id from the host's closed map, and a path with no
 *   `..`, `//`, backslash or encoded character. The target is built from the cluster's server URL;
 *   redirects are not followed.
 * - Headers: the proxy swaps every placeholder it knows for this host in every header, so an agent
 *   could make it write the front's token, or the Claude gateway's, into one. Only a fixed list of
 *   headers is forwarded, and a request whose forwarded headers (or URL) hold either token is
 *   refused. `Authorization`, `Impersonate-*` and the bearer WebSocket subprotocol never pass.
 * - Upgrades: WebSocket only (SPDY does not pass sbx's proxy), piped only after the cluster's `101`.
 */

/** Headers a kubectl request may carry to the cluster; any other is dropped. */
const FORWARDED = new Set([
  "accept",
  "accept-encoding",
  "content-type",
  "content-length",
  "content-encoding",
  "user-agent",
  "kubectl-command",
  "kubectl-session",
  "x-stream-protocol-version",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
]);

/** kubectl may put a bearer token in a WebSocket subprotocol; it never reaches the cluster. */
const BEARER_PROTOCOL = "base64url.bearer.authorization.k8s.io.";

const ROUTE = /^\/c\/([0-9a-f]{16})(\/[^?#]*)?(\?[^#]*)?$/;

export const SPDY_REFUSED =
  "paseo-sbx: SPDY streams do not pass the sandbox's proxy. Use kubectl 1.30 or newer (WebSocket) for exec and attach, and kubectl and the cluster at 1.31 or newer for port-forward.";

/**
 * sbx's proxy sends a response to the VM in 4096-byte blocks, each only once it is full or the
 * response ends (measured with sbx 0.54.0), headers included. A watch's last event then waits for
 * more bytes, and Go's HTTP client, inside a chunk the proxy holds the end of, returns none of it:
 * `kubectl wait`, `rollout status` and `run -i` would hang, and a watch with no event yet holds
 * kubectl's exit until the next bookmark. An informer's watch (client-go asks for bookmarks) starts
 * again from its last event when the response ends, so the front ends one shortly after its last
 * event, or after a while with none; the end makes the proxy send what it holds. A watch shorter
 * than a second with no event counts as an error to client-go, hence the longer idle wait. Drop
 * this once sbx's proxy flushes.
 */
export const WATCH_QUIET_MS = 250;
export const WATCH_IDLE_MS = 1500;

/** A watch from client-go's informers, which resume on their own when the response ends. */
function resumable(path: string, incoming: IncomingMessage): boolean {
  const [pathname = "", query = ""] = path.split("?", 2);
  const params = new URLSearchParams(query);
  const watch = /\/watch\//.test(pathname) || ["true", "1"].includes(params.get("watch") ?? "");
  return watch && params.get("allowWatchBookmarks") === "true" && incoming.statusCode === 200;
}

/** Pipes a resumable watch, and ends it `WATCH_QUIET_MS` after its last event, or `WATCH_IDLE_MS` with none. */
function endWhenQuiet(incoming: IncomingMessage, res: ServerResponse): void {
  let timer: NodeJS.Timeout | undefined;
  const endIn = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      res.end();
      incoming.destroy();
    }, ms);
  };
  endIn(WATCH_IDLE_MS);
  incoming.on("data", (chunk: Buffer) => {
    // A VM that reads slowly holds the cluster back, as a pipe would.
    if (!res.write(chunk)) {
      // Not quiet while the VM catches up: the wait starts again once it has.
      incoming.pause();
      clearTimeout(timer);
      res.once("drain", () => {
        incoming.resume();
        endIn(WATCH_QUIET_MS);
      });
      return;
    }
    endIn(WATCH_QUIET_MS);
  });
  incoming.on("end", () => {
    clearTimeout(timer);
    res.end();
  });
  incoming.on("error", () => {
    clearTimeout(timer);
    res.destroy();
  });
  res.on("close", () => clearTimeout(timer));
}

export interface FrontConfig {
  /** The front's token, as the proxy writes it in for the placeholder. */
  token: string;
  /** Credentials of this host the proxy may write into a header: none may reach a cluster. */
  secrets: readonly string[];
  routes: ReadonlyMap<string, Upstream>;
}

type Gate = { status: number; reason: string } | { route: string; upstream: Upstream; path: string; headers: Record<string, string | string[]> };

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Constant time, whatever the lengths. */
function sameToken(given: string, token: string): boolean {
  return timingSafeEqual(digest(given), digest(token));
}

function holdsSecret(value: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => secret !== "" && value.includes(secret));
}

/** The forwarded headers, or why the request is refused. */
export function forwardedHeaders(headers: IncomingHttpHeaders, secrets: readonly string[]): Record<string, string | string[]> | string {
  const kept: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || !FORWARDED.has(name)) continue;
    let next: string | string[] = value;
    if (name === "sec-websocket-protocol") {
      next = String(value)
        .split(",")
        .map((protocol) => protocol.trim())
        .filter((protocol) => protocol && !protocol.startsWith(BEARER_PROTOCOL))
        .join(", ");
      if (!next) continue;
    }
    if ((Array.isArray(next) ? next : [next]).some((item) => holdsSecret(item, secrets))) {
      return `the ${name} header holds a credential of this host`;
    }
    kept[name] = next;
  }
  return kept;
}

/** Whether a request may go through, and where. `port` is the front's own. */
export function gate(req: Pick<IncomingMessage, "headers" | "url">, port: number, config: FrontConfig | null, notReady: string): Gate {
  if (req.headers.origin !== undefined) return { status: 403, reason: "requests from a browser are refused" };
  const host = String(req.headers.host ?? "").toLowerCase();
  if (![`host.docker.internal:${port}`, `localhost:${port}`, `127.0.0.1:${port}`].includes(host)) {
    return { status: 403, reason: `unexpected Host ${host || "(none)"}` };
  }
  if (!config) return { status: 503, reason: notReady };
  // kubectl sends the token as Impersonate-User (it sends no bearer token over http); a client
  // that sends it as a bearer token works too.
  const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""));
  const given = String(req.headers["impersonate-user"] ?? "") || (bearer ? bearer[1] : "");
  if (!given || !sameToken(given, config.token)) return { status: 401, reason: "not this sandbox's Kubernetes token" };
  let url = req.url ?? "";
  if (holdsSecret(url, config.secrets)) return { status: 403, reason: "the URL holds a credential of this host" };
  // A proxy may send the absolute form.
  if (/^[a-z]+:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      url = parsed.pathname + parsed.search;
    } catch {
      return { status: 400, reason: "not a URL" };
    }
  }
  const match = ROUTE.exec(url);
  const upstream = match ? config.routes.get(match[1]) : undefined;
  if (!match || !upstream) return { status: 404, reason: "no such context on this sandbox's front" };
  const path = match[2] ?? "/";
  if (/\/\/|\/\.\.?(\/|$)|%|\\/.test(path)) return { status: 400, reason: "the path has .., //, a backslash or an encoded character" };
  const headers = forwardedHeaders(req.headers, config.secrets);
  if (typeof headers === "string") return { status: 403, reason: headers };
  const prefix = upstream.url.pathname.replace(/\/+$/, "");
  return { route: match[1], upstream, path: `${prefix}${path}${match[3] ?? ""}`, headers };
}

function tlsOptions(upstream: Upstream, signed?: Signed): tls.ConnectionOptions {
  const name = upstream.servername ?? upstream.url.hostname.replace(/^\[(.*)\]$/, "$1");
  const cert = signed ? signed.cert : upstream.credential ? null : upstream.cert;
  const key = signed ? signed.key : upstream.credential ? null : upstream.key;
  return {
    ...(upstream.ca ? { ca: upstream.ca } : {}),
    ...(cert ? { cert } : {}),
    ...(key ? { key } : {}),
    // An address is no server name: the certificate is then checked against the address itself.
    ...(net.isIP(name) ? {} : { servername: name }),
    rejectUnauthorized: !upstream.insecure,
  };
}

/** How the front signs in to a cluster for one request: the kubeconfig's credential, or the one a command or an auth provider gave. */
interface Signed {
  authorization: string | null;
  cert: Buffer | null;
  key: Buffer | null;
  credential?: Credential;
}

async function signIn(upstream: Upstream): Promise<Signed> {
  if (!upstream.credential) return { authorization: upstream.authorization, cert: upstream.cert, key: upstream.key };
  const credential = await upstream.credential.get();
  return { authorization: credential.authorization, cert: credential.cert, key: credential.key, credential };
}

const hash = (value: Buffer | null) => (value ? createHash("sha256").update(value).digest("hex") : "");

/** The transport identity a pool is keyed by within its route. */
function poolKey(upstream: Upstream, signed?: Signed): string {
  return JSON.stringify([upstream.url.href, hash(upstream.ca), upstream.servername, upstream.insecure, hash(signed ? signed.cert : upstream.credential ? null : upstream.cert), hash(signed ? signed.key : upstream.credential ? null : upstream.key)]);
}

/** A context's route as configured: the pools a refresh keeps, and those a renewed certificate replaces. */
const routeKey = (upstream: Upstream) => JSON.stringify([upstream.context, poolKey(upstream)]);

// Sign-in commands can put credentials and login URLs in their diagnostics. Never send them to the VM.
const signInFailed = (upstream: Upstream) => `cannot sign in to ${upstream.context} on this host: check its credentials on the host`;
const sendFailed = "could not prepare the request to the cluster";

/** One bounded request to a context's cluster for the settings' permissions check. */
export async function askCluster(upstream: Upstream, method: string, path: string, body: unknown, timeoutMs = 8000): Promise<{ status: number; body: string }> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("permission check timed out"));
      controller.abort();
    }, timeoutMs);
  });
  const request = async () => {
    const signed = await signIn(upstream);
    // Do not cancel a shared sign-in, but do not send a late admin review either.
    if (controller.signal.aborted) throw new Error("permission check timed out");
    const payload = JSON.stringify(body);
    const send = upstream.url.protocol === "https:" ? https.request : http.request;
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const outgoing = send(
        {
          ...(upstream.url.protocol === "https:" ? tlsOptions(upstream, signed) : {}),
          protocol: upstream.url.protocol,
          hostname: upstream.url.hostname.replace(/^\[(.*)\]$/, "$1"),
          port: portOf(upstream.url),
          method,
          path: `${upstream.url.pathname.replace(/\/+$/, "")}${path}`,
          headers: {
            accept: "application/json",
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
            ...(signed.authorization ? { authorization: signed.authorization } : {}),
          },
          signal: controller.signal,
          agent: false,
        },
        (incoming) => {
          if (incoming.statusCode === 401 && signed.credential) upstream.credential?.invalidate(signed.credential);
          const chunks: Buffer[] = [];
          let size = 0;
          incoming.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size <= REFUSAL_LIMIT) chunks.push(chunk);
            else {
              reject(new Error("permission check response is too large"));
              outgoing.destroy();
            }
          });
          incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          incoming.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(payload);
    });
  };
  try {
    return await Promise.race([request(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The cluster's response headers the VM gets: a redirect is not followed, nor handed to the VM (it would name the cluster's own address). */
function responseHeaders(incoming: IncomingMessage): http.OutgoingHttpHeaders {
  const response = { ...incoming.headers };
  delete response.connection;
  delete response["keep-alive"];
  if ((incoming.statusCode ?? 0) >= 300 && (incoming.statusCode ?? 0) < 400) delete response.location;
  return response;
}

/** The largest refused upgrade's body the front hands on (a Kubernetes Status is a few hundred bytes); past it, a 502. */
const REFUSAL_LIMIT = 65_536;

function portOf(url: URL): number {
  return Number(url.port) || (url.protocol === "https:" ? 443 : 80);
}

function status(body: string, code: number) {
  return JSON.stringify({ kind: "Status", apiVersion: "v1", status: "Failure", message: `paseo-sbx: ${body}`, code });
}

export class KubeFront {
  private readonly server: http.Server;
  private config: FrontConfig | null = null;
  private notReady = "the front is starting";
  /** Connection pools by `poolKey`, kept across a refresh while a route still uses them. */
  private agents = new Map<string, { agent: http.Agent; upstream: string }>();
  private readonly sockets = new Set<Socket>();
  private readonly active = new Set<{ route: string; upstream: Upstream; abort(): void }>();
  private readonly protectedSecrets = new Set<string>();

  constructor(readonly port: number) {
    this.server = http.createServer((req, res) => this.request(req, res));
    this.server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => this.upgrade(req, socket, head));
    this.server.on("clientError", (_error, socket) => socket.destroy());
    this.server.on("connection", (socket: Socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
  }

  /** Filter both sides of a proxy-token rotation, including requests already in transit. */
  protectSecret(secret: string): void {
    if (this.protectedSecrets.has(secret)) return;
    this.protectedSecrets.add(secret);
    if (this.config) this.config = { ...this.config, secrets: [...this.protectedSecrets] };
  }

  /** Routes and tokens, or none (the front then answers 503 with `why`). */
  configure(config: FrontConfig | null, why = "the front is starting"): void {
    const sameToken = this.config?.token === config?.token;
    if (config) {
      this.protectedSecrets.add(config.token);
      for (const secret of config.secrets) this.protectedSecrets.add(secret);
    }
    this.config = config && { ...config, secrets: [...this.protectedSecrets] };
    this.notReady = why;
    for (const stream of this.active) {
      const next = config?.routes.get(stream.route);
      const previous = stream.upstream;
      // Re-reading equivalent configuration need not break an ongoing stream. Removing the route
      // or replacing its endpoint or identity must break it, even after an upgrade took over.
      if (next && sameToken && routeKey(previous) === routeKey(next) && previous.authorization === next.authorization && previous.credential === next.credential) continue;
      this.active.delete(stream);
      stream.abort();
    }
    // A refresh keeps the pools of the clusters it still serves: their requests go on.
    const serving = new Set([...(config?.routes.values() ?? [])].map(routeKey));
    for (const [key, entry] of this.agents) {
      if (serving.has(entry.upstream)) continue;
      entry.agent.destroy();
      this.agents.delete(key);
    }
  }

  private track(route: string, upstream: Upstream, owner: ServerResponse | Socket, abort: () => void): void {
    const stream = { route, upstream, abort };
    this.active.add(stream);
    owner.once("close", () => this.active.delete(stream));
  }

  /** The pool for a request; a credential command that gave a new client certificate gets a new one. */
  private agentFor(upstream: Upstream, signed: Signed): http.Agent {
    const base = routeKey(upstream);
    const key = JSON.stringify([base, poolKey(upstream, signed)]);
    const found = this.agents.get(key);
    if (found) return found.agent;
    // The pool of this context's certificate that was replaced closes once its requests have had time to end.
    for (const [other, entry] of this.agents) {
      if (entry.upstream !== base || !signed.cert) continue;
      this.agents.delete(other);
      setTimeout(() => entry.agent.destroy(), 60_000).unref();
    }
    const agent = upstream.url.protocol === "https:" ? new https.Agent({ ...tlsOptions(upstream, signed), keepAlive: true }) : new http.Agent({ keepAlive: true });
    this.agents.set(key, { agent, upstream: base });
    return agent;
  }

  close(): Promise<void> {
    this.configure(null, "the front is closed");
    for (const socket of this.sockets) socket.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private request(req: IncomingMessage, res: ServerResponse): void {
    const decided = gate(req, this.port, this.config, this.notReady);
    if ("status" in decided) {
      res.writeHead(decided.status, { "content-type": "application/json" }).end(status(decided.reason, decided.status));
      return;
    }
    // An SPDY stream (old kubectl, or port-forward against a cluster before 1.31) reaches the front
    // without its Upgrade header, which sbx's proxy drops: it would only get the cluster's
    // "Upgrade request required".
    if (req.headers["x-stream-protocol-version"] !== undefined) {
      res.writeHead(400, { "content-type": "application/json" }).end(status(SPDY_REFUSED.replace(/^paseo-sbx: /, ""), 400));
      return;
    }
    const { upstream } = decided;
    const refuse = (code: number, reason: string) => {
      if (res.destroyed) return;
      if (res.headersSent) return void res.destroy();
      res.writeHead(code, { "content-type": "application/json", connection: "close" }).end(status(reason, code));
    };
    void signIn(upstream).then((signed) => {
      const latest = gate(req, this.port, this.config, this.notReady);
      if ("status" in latest) return refuse(latest.status, latest.reason);
      if (latest.upstream !== upstream) return refuse(503, "the context changed while signing in; try again");
      this.forward(req, res, latest.route, upstream, latest.path, latest.headers, signed);
    }, () => refuse(502, signInFailed(upstream))).catch(() => refuse(502, sendFailed));
  }

  private forward(req: IncomingMessage, res: ServerResponse, route: string, upstream: Upstream, path: string, headers: Record<string, string | string[]>, signed: Signed): void {
    if (res.destroyed) return;
    const send = upstream.url.protocol === "https:" ? https.request : http.request;
    const outgoing = send(
      {
        protocol: upstream.url.protocol,
        hostname: upstream.url.hostname.replace(/^\[(.*)\]$/, "$1"),
        port: portOf(upstream.url),
        method: req.method,
        path,
        headers: { ...headers, ...(signed.authorization ? { authorization: signed.authorization } : {}), host: upstream.url.host },
        agent: this.agentFor(upstream, signed),
      },
      (incoming) => {
        // Refused: a credential a command gave is got again for the next request.
        if (incoming.statusCode === 401 && signed.credential) upstream.credential?.invalidate(signed.credential);
        res.writeHead(incoming.statusCode ?? 502, responseHeaders(incoming));
        // At once, as the cluster sent them: a watch may wait long for its first event.
        res.flushHeaders();
        if (resumable(path, incoming)) endWhenQuiet(incoming, res);
        else incoming.pipe(res);
      },
    );
    outgoing.on("error", (error) => {
      if (res.destroyed) return;
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(status(`cannot reach the cluster: ${error.message}`, 502));
      else res.destroy();
    });
    this.track(route, upstream, res, () => {
      res.destroy();
      outgoing.destroy();
    });
    res.on("close", () => outgoing.destroy());
    req.pipe(outgoing);
  }

  private upgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const refuse = (code: number, reason: string) => {
      if (socket.destroyed) return;
      const body = status(reason, code);
      socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code] ?? ""}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    };
    socket.on("error", () => socket.destroy());
    const decided = gate(req, this.port, this.config, this.notReady);
    if ("status" in decided) return refuse(decided.status, decided.reason);
    const kind = String(req.headers.upgrade ?? "").toLowerCase();
    if (kind !== "websocket") return refuse(400, kind.startsWith("spdy") ? SPDY_REFUSED.replace(/^paseo-sbx: /, "") : `cannot upgrade to ${kind || "(none)"}`);
    const { upstream } = decided;
    void signIn(upstream).then((signed) => {
      if (socket.destroyed) return;
      const latest = gate(req, this.port, this.config, this.notReady);
      if ("status" in latest) return refuse(latest.status, latest.reason);
      if (latest.upstream !== upstream) return refuse(503, "the context changed while signing in; try again");
      this.pipeUpgrade(req, socket, head, latest.route, upstream, latest.path, latest.headers, signed, refuse);
    }, () => refuse(502, signInFailed(upstream))).catch(() => refuse(502, sendFailed));
  }

  private pipeUpgrade(
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
    route: string,
    upstream: Upstream,
    path: string,
    headers: Record<string, string | string[]>,
    signed: Signed,
    refuse: (code: number, reason: string) => void,
  ): void {
    if (signed.authorization) headers = { ...headers, authorization: signed.authorization };
    const send = upstream.url.protocol === "https:" ? https.request : http.request;
    const outgoing = send({
      ...(upstream.url.protocol === "https:" ? tlsOptions(upstream, signed) : {}),
      protocol: upstream.url.protocol,
      hostname: upstream.url.hostname.replace(/^\[(.*)\]$/, "$1"),
      port: portOf(upstream.url),
      method: req.method,
      path,
      headers: { ...headers, host: upstream.url.host, connection: "Upgrade", upgrade: "websocket" },
      agent: false,
    });
    outgoing.setTimeout(15_000, () => outgoing.destroy(new Error("the cluster did not answer")));
    let answered = false;
    outgoing.on("error", (error) => {
      if (!answered) refuse(502, `cannot reach the cluster: ${error.message}`);
      socket.destroy();
    });
    let upgraded: Socket | undefined;
    this.track(route, upstream, socket, () => {
      socket.destroy();
      outgoing.destroy();
      upgraded?.destroy();
    });
    socket.on("close", () => outgoing.destroy());
    outgoing.on("upgrade", (incoming: IncomingMessage, cluster: Socket, clusterHead: Buffer) => {
      answered = true;
      if (socket.destroyed) return void cluster.destroy();
      upgraded = cluster;
      outgoing.setTimeout(0);
      let response = `HTTP/1.1 101 ${incoming.statusMessage || "Switching Protocols"}\r\n`;
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) response += `${incoming.rawHeaders[i]}: ${incoming.rawHeaders[i + 1]}\r\n`;
      socket.write(`${response}\r\n`);
      if (clusterHead.length > 0) socket.write(clusterHead);
      // What the client sent past its request (none from kubectl) goes to the cluster once it upgraded.
      if (head.length > 0) cluster.write(head);
      cluster.on("error", () => socket.destroy());
      socket.on("close", () => cluster.destroy());
      cluster.on("close", () => socket.destroy());
      cluster.pipe(socket);
      socket.pipe(cluster);
    });
    // Refused: the cluster's status and whole body, with the same headers as any response.
    outgoing.on("response", (incoming: IncomingMessage) => {
      answered = true;
      if (incoming.statusCode === 401 && signed.credential) upstream.credential?.invalidate(signed.credential);
      const chunks: Buffer[] = [];
      let size = 0;
      incoming.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= REFUSAL_LIMIT) chunks.push(chunk);
        else if (!incoming.destroyed) {
          incoming.destroy();
          refuse(502, `the cluster refused the upgrade (${incoming.statusCode}) with a body over ${REFUSAL_LIMIT} bytes`);
          outgoing.destroy();
        }
      });
      incoming.on("end", () => {
        const body = Buffer.concat(chunks);
        const response = responseHeaders(incoming);
        delete response["transfer-encoding"];
        delete response["content-length"];
        let lines = `HTTP/1.1 ${incoming.statusCode ?? 502} ${incoming.statusMessage ?? ""}\r\n`;
        for (const [name, value] of Object.entries(response)) for (const item of [value ?? []].flat()) lines += `${name}: ${item}\r\n`;
        socket.end(Buffer.concat([Buffer.from(`${lines}content-length: ${body.length}\r\nconnection: close\r\n\r\n`), body]));
        outgoing.destroy();
      });
      incoming.on("error", () => socket.destroy());
    });
    outgoing.end();
  }
}
