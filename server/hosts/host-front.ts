import { createHash, timingSafeEqual } from "node:crypto";
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net, { type Socket } from "node:net";
import tls from "node:tls";
import type { Credential } from "./kube-credentials";
import type { Upstream } from "./kubeconfig";

/**
 * A sandbox host's front: an HTTP server on this host's loopback that its VM, and only its VM (the
 * network rule `localhost:<port>` is scoped to that sandbox), reaches at
 * `http://host.docker.internal:<port>`, through sbx's proxy. sbx 0.55 and later substitute
 * credentials only over HTTPS, so nothing is swapped on the way: the VM sends a random key of its
 * own (never a real credential), and the front adds the real credential here.
 *
 * - `/c/<id>`: a Kubernetes context (`token` is the key; kubectl sends it as `Impersonate-User`,
 *   from the kubeconfig's `as:`, since it sends no bearer token over http). The front calls the
 *   context's cluster with this host's credential.
 * - `/r/<name>`: an injection route (the Claude gateway, an agent's endpoint): the key comes in the
 *   agent's own header (a bearer token, `X-Api-Key` or `X-Goog-Api-Key`); the front forwards to the
 *   route's base URL with the route's credential headers, and streams the answer back as it comes.
 *
 * - One gate for requests and upgrades: no `Origin` (a browser), `Host` from a closed list, the key
 *   compared in constant time, a route from the host's closed map, and a path with no `..`, `//`,
 *   backslash or encoded character. Targets are built from the route's URL; redirects are not
 *   followed.
 * - Headers: credential headers never pass (`Authorization`, `X-Api-Key`, `X-Goog-Api-Key`, `Cookie`,
 *   `Impersonate-*`, the bearer WebSocket subprotocol), and a request whose forwarded headers (or
 *   URL) hold the key is refused, so the key never leaves this host. Kubernetes requests forward a
 *   fixed list of headers; injection routes forward any other header.
 * - Upgrades: Kubernetes only, WebSocket only (SPDY does not pass sbx's proxy), piped only after the
 *   cluster's `101`.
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
const INJECTION = /^\/r\/([a-z][a-z0-9-]{0,31})(\/[^?#]*)?(\?[^#]*)?$/;

/** Request headers an injection route never forwards: credentials, hop-by-hop, and where it came from. */
const NOT_INJECTED = new Set([
  "host",
  "origin",
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "cookie",
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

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

/** Where an injection route sends a request, and the credential headers the front adds. */
export interface InjectionTarget {
  url: URL;
  headers: Record<string, string>;
}

/** An injection route: resolved on each request, so a changed credential on this host applies at once. */
export interface Injection {
  resolve(): InjectionTarget | { error: string };
}

export interface FrontConfig {
  /** The sandbox's front key, as the VM sends it. */
  token: string;
  /** Values that must never leave this host in a forwarded header or URL (the key, past keys). */
  secrets: readonly string[];
  /** Kubernetes contexts by route id. */
  routes: ReadonlyMap<string, Upstream>;
  /** Why Kubernetes is not served now (its routes are then empty); injection routes still are. */
  kubeUnavailable?: string | null;
  /** Injection routes by name. */
  injections?: ReadonlyMap<string, Injection>;
}

type Gate = { status: number; reason: string } | { route: string; upstream: Upstream; path: string; headers: Record<string, string | string[]> };
type InjectionGate = { status: number; reason: string } | { name: string; injection: Injection; path: string; headers: Record<string, string | string[]> };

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

/**
 * The key a request presents: kubectl's `Impersonate-User`, else a bearer token, else `X-Api-Key`,
 * else `X-Goog-Api-Key` (an agent sends it in its own protocol's header).
 */
function presentedKey(headers: IncomingHttpHeaders): string {
  const bearer = /^Bearer (.+)$/.exec(String(headers.authorization ?? ""));
  return (
    String(headers["impersonate-user"] ?? "") ||
    (bearer ? bearer[1] : "") ||
    String(headers["x-api-key"] ?? "") ||
    String(headers["x-goog-api-key"] ?? "")
  );
}

/** The checks every request passes first; the request's path (origin form) when it may go on. */
function admit(req: Pick<IncomingMessage, "headers" | "url">, port: number, config: FrontConfig | null, notReady: string): { status: number; reason: string } | { url: string; config: FrontConfig } {
  if (req.headers.origin !== undefined) return { status: 403, reason: "requests from a browser are refused" };
  const host = String(req.headers.host ?? "").toLowerCase();
  if (![`host.docker.internal:${port}`, `localhost:${port}`, `127.0.0.1:${port}`].includes(host)) {
    return { status: 403, reason: `unexpected Host ${host || "(none)"}` };
  }
  if (!config) return { status: 503, reason: notReady };
  const given = presentedKey(req.headers);
  if (!given || !sameToken(given, config.token)) return { status: 401, reason: "not this sandbox's front key" };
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
  return { url, config };
}

const UNSAFE_PATH = /\/\/|\/\.\.?(\/|$)|%|\\/;

/** Whether a request may go through to a Kubernetes context, and where. `port` is the front's own. */
export function gate(req: Pick<IncomingMessage, "headers" | "url">, port: number, config: FrontConfig | null, notReady: string): Gate {
  const admitted = admit(req, port, config, notReady);
  if ("status" in admitted) return admitted;
  const match = ROUTE.exec(admitted.url);
  const upstream = match ? admitted.config.routes.get(match[1]) : undefined;
  if (!match || !upstream) {
    if (admitted.config.kubeUnavailable) return { status: 503, reason: admitted.config.kubeUnavailable };
    return { status: 404, reason: "no such context on this sandbox's front" };
  }
  const path = match[2] ?? "/";
  if (UNSAFE_PATH.test(path)) return { status: 400, reason: "the path has .., //, a backslash or an encoded character" };
  const headers = forwardedHeaders(req.headers, admitted.config.secrets);
  if (typeof headers === "string") return { status: 403, reason: headers };
  const prefix = upstream.url.pathname.replace(/\/+$/, "");
  return { route: match[1], upstream, path: `${prefix}${path}${match[3] ?? ""}`, headers };
}

/** Whether a request is for an injection route (`/r/<name>`): null when it is not one. */
export function injectionGate(req: Pick<IncomingMessage, "headers" | "url">, port: number, config: FrontConfig | null, notReady: string): InjectionGate | null {
  const raw = req.url ?? "";
  let pathname = raw;
  if (/^[a-z]+:\/\//i.test(raw)) {
    try {
      pathname = new URL(raw).pathname;
    } catch {
      pathname = "";
    }
  }
  if (!pathname.startsWith("/r/")) return null;
  const admitted = admit(req, port, config, notReady);
  if ("status" in admitted) return admitted;
  const match = INJECTION.exec(admitted.url);
  const injection = match ? admitted.config.injections?.get(match[1]) : undefined;
  if (!match || !injection) return { status: 404, reason: "no such route on this sandbox's front" };
  const path = match[2] ?? "";
  if (UNSAFE_PATH.test(path)) return { status: 400, reason: "the path has .., //, a backslash or an encoded character" };
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || NOT_INJECTED.has(name) || name.startsWith("impersonate-")) continue;
    if ((Array.isArray(value) ? value : [value]).some((item) => holdsSecret(item, admitted.config.secrets))) {
      return { status: 403, reason: `the ${name} header holds a credential of this host` };
    }
    headers[name] = value;
  }
  return { name: match[1], injection, path: `${path}${match[3] ?? ""}`, headers };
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

/** How the front signs in to a cluster for one request: the kubeconfig's credential, or the one an exec plugin gave. */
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

export class HostFront {
  private readonly server: http.Server;
  private config: FrontConfig | null = null;
  private notReady = "the front is starting";
  /** Connection pools by `poolKey`, kept across a refresh while a route still uses them. */
  private agents = new Map<string, { agent: http.Agent; upstream: string }>();
  private readonly sockets = new Set<Socket>();
  private readonly active = new Set<{ route: string; upstream: Upstream; abort(): void }>();
  /** Streams on injection routes: a changed key, or a route taken away, ends them. */
  private readonly injected = new Set<{ name: string; abort(): void }>();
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

  /** Routes and the key, or none (the front then answers 503 with `why`). */
  configure(config: FrontConfig | null, why = "the front is starting"): void {
    const sameToken = this.config?.token === config?.token;
    if (config) {
      this.protectedSecrets.add(config.token);
      for (const secret of config.secrets) this.protectedSecrets.add(secret);
    }
    this.config = config && { ...config, secrets: [...this.protectedSecrets] };
    this.notReady = why;
    for (const stream of this.injected) {
      if (config && sameToken && config.injections?.has(stream.name)) continue;
      this.injected.delete(stream);
      stream.abort();
    }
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
    const injected = injectionGate(req, this.port, this.config, this.notReady);
    if (injected) return this.inject(req, res, injected);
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

  /** An injection route: the route's credential headers added here, the answer streamed back as it comes. */
  private inject(req: IncomingMessage, res: ServerResponse, decided: InjectionGate): void {
    const reply = (code: number, reason: string) => {
      if (res.destroyed) return;
      if (res.headersSent) return void res.destroy();
      res.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ type: "error", error: { type: "paseo_sbx_front", message: `paseo-sbx: ${reason}` } }));
    };
    if ("status" in decided) return reply(decided.status, decided.reason);
    let target: InjectionTarget | { error: string };
    try {
      target = decided.injection.resolve();
    } catch {
      target = { error: "the route's credential could not be read on this host" };
    }
    if ("error" in target) return reply(503, target.error);
    const { url } = target;
    const send = url.protocol === "https:" ? https.request : http.request;
    const prefix = url.pathname.replace(/\/+$/, "");
    const path = `${prefix}${decided.path}`;
    const outgoing = send(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[(.*)\]$/, "$1"),
        port: portOf(url),
        method: req.method,
        path: path.startsWith("/") ? path : `/${path}`,
        headers: { ...decided.headers, ...target.headers, host: url.host },
      },
      (incoming) => {
        res.writeHead(incoming.statusCode ?? 502, responseHeaders(incoming));
        // At once, and each chunk as it comes: a streamed answer (SSE) must not wait for the rest.
        res.flushHeaders();
        // An endpoint that drops the connection mid-answer: the VM sees the cut, not an endless stream.
        incoming.on("close", () => {
          if (!incoming.complete) res.destroy();
        });
        incoming.pipe(res);
      },
    );
    outgoing.on("error", (error) => reply(502, `cannot reach the ${decided.name} endpoint: ${error.message}`));
    const stream = {
      name: decided.name,
      abort: () => {
        res.destroy();
        outgoing.destroy();
      },
    };
    this.injected.add(stream);
    res.once("close", () => {
      this.injected.delete(stream);
      outgoing.destroy();
    });
    req.pipe(outgoing);
  }

  private upgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const refuse = (code: number, reason: string) => {
      if (socket.destroyed) return;
      const body = status(reason, code);
      socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code] ?? ""}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    };
    socket.on("error", () => socket.destroy());
    const injected = injectionGate(req, this.port, this.config, this.notReady);
    if (injected) return refuse("status" in injected ? injected.status : 400, "status" in injected ? injected.reason : "this route takes no upgrades");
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
