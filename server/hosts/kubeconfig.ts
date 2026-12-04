import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dynamicUnsupported, type CredentialSource } from "./kube-credentials";

/**
 * This host's kubeconfig, as the Kubernetes front uses it: read through this host's kubectl
 * (merged and flattened, so the plugin needs no YAML reader), the contexts it offers and how each
 * one signs in, what the front needs to reach a cluster with its credentials, and the kubeconfig a
 * VM gets, which points at the front and holds no credential.
 */

type Fields = Record<string, unknown>;

/** A kubeconfig as `kubectl config view -o json` prints it. */
export interface KubeDoc {
  "current-context"?: string;
  clusters?: { name: string; cluster: Fields }[] | null;
  users?: { name: string; user: Fields }[] | null;
  contexts?: { name: string; context: Fields }[] | null;
}

export type KubeAuth = "client-certificate" | "token" | "token-file" | "basic" | "exec" | "auth-provider" | "none";

export interface HostContext {
  name: string;
  server: string | null;
  /** The namespace the host kubeconfig gives it. */
  namespace: string | null;
  auth: KubeAuth;
  /** Why a sandbox host cannot use it; null when it can. */
  unsupported: string | null;
}

/** How the front reaches a context's cluster, with the host's credential. Never leaves this process. */
export interface Upstream {
  /** The context it serves, for messages. */
  context: string;
  url: URL;
  ca: Buffer | null;
  /** The name the server's certificate is checked against (`tls-server-name`), else the URL's host. */
  servername: string | null;
  /** `insecure-skip-tls-verify`: the host's own kubectl does not check the certificate either. */
  insecure: boolean;
  cert: Buffer | null;
  key: Buffer | null;
  /** The `Authorization` value the front sets: `Bearer <token>` or `Basic <...>`. */
  authorization: string | null;
  /** For a context that signs in with an exec plugin: its credential, got when needed. */
  credential: CredentialSource | null;
}

const string = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function entries<Key extends "clusters" | "users" | "contexts">(doc: KubeDoc, key: Key): NonNullable<KubeDoc[Key]> {
  return (Array.isArray(doc[key]) ? doc[key] : []) as NonNullable<KubeDoc[Key]>;
}

export function authOf(user: Fields | undefined): KubeAuth {
  if (!user) return "none";
  if (user["auth-provider"]) return "auth-provider";
  if (user.exec) return "exec";
  if (string(user["client-certificate-data"])) return "client-certificate";
  if (string(user.token)) return "token";
  if (string(user.tokenFile)) return "token-file";
  if (string(user.username)) return "basic";
  return "none";
}

function lookup(doc: KubeDoc, name: string): { context: Fields; cluster: Fields | undefined; clusterName: string; user: Fields | undefined; userName: string | null } | null {
  const entry = entries(doc, "contexts").find((item) => item.name === name);
  if (!entry) return null;
  const context = entry.context ?? {};
  const clusterName = string(context.cluster) ?? "";
  const userName = string(context.user);
  return {
    context,
    cluster: entries(doc, "clusters").find((item) => item.name === clusterName)?.cluster,
    clusterName,
    user: userName ? entries(doc, "users").find((item) => item.name === userName)?.user : undefined,
    userName,
  };
}

function unsupportedOf(found: NonNullable<ReturnType<typeof lookup>>): string | null {
  const { cluster, clusterName, user, userName } = found;
  if (!cluster) return `its cluster ${clusterName || "(none)"} is not in the kubeconfig`;
  const server = string(cluster.server);
  if (!server) return "its cluster has no server";
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return `its server ${server} is not a URL`;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return `its server ${server} is not http or https`;
  if (string(cluster["proxy-url"])) return "it goes through a proxy (proxy-url), which the front does not";
  if (userName && !user) return `its user ${userName} is not in the kubeconfig`;
  const dynamic = dynamicUnsupported(user);
  if (dynamic) return dynamic;
  if (!user?.exec && string(user?.["client-certificate-data"]) && !string(user?.["client-key-data"])) return "its client certificate has no key";
  return null;
}

/** The host's contexts, in the kubeconfig's order, with how each signs in and why one cannot be used. */
export function hostContexts(doc: KubeDoc): HostContext[] {
  return entries(doc, "contexts").map(({ name }) => {
    const found = lookup(doc, name)!;
    return {
      name,
      server: string(found.cluster?.server),
      namespace: string(found.context.namespace),
      auth: authOf(found.user),
      unsupported: unsupportedOf(found),
    };
  });
}

const base64 = (value: unknown): Buffer | null => (string(value) ? Buffer.from(value as string, "base64") : null);

/**
 * What the front needs to reach a usable context's cluster. A token file is read now; a changed
 * value no longer matches the saved grant. `readFile` is for tests. A context that signs in with a
 * command needs `credentials` (`KubeCredentials.source` for the kubeconfig's file).
 */
export function upstreamOf(
  doc: KubeDoc,
  name: string,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
  credentials?: (doc: KubeDoc, name: string) => CredentialSource | null,
): Upstream {
  const found = lookup(doc, name);
  if (!found) throw new Error(`${name} is not in the kubeconfig`);
  const unsupported = unsupportedOf(found);
  if (unsupported) throw new Error(unsupported);
  const cluster = found.cluster!;
  const user = found.user ?? {};
  const credential = credentials?.(doc, name) ?? null;
  if (!credential && user.exec) throw new Error("it signs in with a command, which needs the front's credentials");
  let authorization: string | null = null;
  if (!credential) {
    const tokenFile = string(user.tokenFile);
    const token = string(user.token) ?? (tokenFile ? readFile(tokenFile).trim() : null);
    if (token === "") throw new Error("its token file is empty");
    if (token) authorization = `Bearer ${token}`;
    else if (string(user.username)) authorization = `Basic ${Buffer.from(`${user.username}:${string(user.password) ?? ""}`).toString("base64")}`;
  }
  return {
    context: name,
    url: new URL(cluster.server as string),
    ca: base64(cluster["certificate-authority-data"]),
    servername: string(cluster["tls-server-name"]),
    insecure: cluster["insecure-skip-tls-verify"] === true,
    cert: credential ? null : base64(user["client-certificate-data"]),
    key: credential ? null : base64(user["client-key-data"]),
    authorization,
    credential,
  };
}

/** The kubeconfig contexts come from: the setting, else the daemon's `KUBECONFIG`, else `~/.kube/config`. */
export function hostKubeconfigPath(setting: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const file = setting.trim();
  if (file === "~" || file.startsWith("~/")) return join(home, file.slice(1));
  return file || env.KUBECONFIG || join(home, ".kube", "config");
}

/**
 * Just the selected entries and the static credential actually read (including a token file).
 * For exec, bind its definition, never a credential it returned. Do not store or send this string.
 */
export function contextDefinition(doc: KubeDoc, name: string, upstream: Upstream): string {
  const { context, cluster, user } = lookup(doc, name)!;
  return JSON.stringify([context, cluster, user ?? null, upstream.authorization], (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

/**
 * The host kubeconfig, merged and flattened by this host's kubectl (certificate files inline), read
 * as JSON. Without kubectl, Kubernetes stays off with why.
 */
export function readHostKubeconfig(file: string, env: NodeJS.ProcessEnv = process.env, kubectl = "kubectl"): Promise<KubeDoc> {
  return new Promise((resolve, reject) => {
    execFile(
      kubectl,
      ["config", "view", "--raw", "--flatten", "-o", "json"],
      { env: { ...env, KUBECONFIG: file }, timeout: 15_000, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
          reject(
            new Error(
              missing
                ? "kubectl is not on the PATH of Paseo's daemon: the plugin reads the kubeconfig with it"
                : `kubectl could not read ${file}: ${(stderr || error.message).trim()}`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout) as KubeDoc);
        } catch (parseError) {
          reject(new Error(`kubectl printed no JSON for ${file}: ${parseError instanceof Error ? parseError.message : parseError}`));
        }
      },
    );
  });
}

/** A context's id in the front's routes: opaque, stable while the host keeps its token. */
export function routeId(token: string, context: string): string {
  return createHmac("sha256", token).update(context).digest("hex").slice(0, 16);
}

export interface GuestKubeconfig {
  config: Fields;
  /** The contexts it has, each with the id the front routes it by. */
  contexts: { name: string; id: string; namespace: string | null }[];
  /** Chosen contexts left out, with why. */
  skipped: { name: string; reason: string }[];
}

/**
 * The kubeconfig a VM gets: each chosen usable context at `http://host.docker.internal:<port>/c/<id>`,
 * one user whose `as:` is the placeholder sbx's proxy swaps for the front's token (kubectl sends it
 * as `Impersonate-User`, the front takes it off), the repository's namespaces, and a current context
 * (the repository's, else the host's, else the first, or none when the repository wants none).
 */
export function guestKubeconfig(
  doc: KubeDoc,
  input: {
    names: readonly string[];
    port: number;
    token: string;
    placeholder: string;
    namespaces?: Record<string, string>;
    current?: string | null;
    noDefault?: boolean;
  },
): GuestKubeconfig {
  const infos = new Map(hostContexts(doc).map((info) => [info.name, info]));
  const contexts: GuestKubeconfig["contexts"] = [];
  const skipped: GuestKubeconfig["skipped"] = [];
  for (const name of input.names) {
    const info = infos.get(name);
    if (!info) skipped.push({ name, reason: "not in this host's kubeconfig" });
    else if (info.unsupported) skipped.push({ name, reason: info.unsupported });
    else contexts.push({ name, id: routeId(input.token, name), namespace: input.namespaces?.[name]?.trim() || info.namespace });
  }
  const included = contexts.map((entry) => entry.name);
  const current = input.noDefault
    ? undefined
    : ([input.current ?? null, string(doc["current-context"])].find((name): name is string => name !== null && included.includes(name)) ?? included[0]);
  return {
    config: {
      apiVersion: "v1",
      kind: "Config",
      preferences: {},
      ...(current ? { "current-context": current } : {}),
      clusters: contexts.map(({ name, id }) => ({ name, cluster: { server: `http://host.docker.internal:${input.port}/c/${id}` } })),
      users: [{ name: "paseo-sbx", user: { as: input.placeholder } }],
      contexts: contexts.map(({ name, namespace }) => ({ name, context: { cluster: name, user: "paseo-sbx", ...(namespace ? { namespace } : {}) } })),
    },
    contexts,
    skipped,
  };
}
