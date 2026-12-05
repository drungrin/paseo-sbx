/**
 * Maintainer script: builds `shared/catalog-data.ts`, the agent catalog the plugin ships, from
 * Docker Hub (each kit's descriptor, its tag pinned to a digest) and the Docker Hardened Images
 * catalog (display name, description, home page and logo). Run before a release, review the diff,
 * commit it like code. Nothing is fetched at run time.
 *
 *   node scripts/build-catalog.ts <checkout of github.com/docker-hardened-images/catalog>
 *
 * It fails closed: a descriptor with a capability outside the allowlist, a credential whose value
 * could enter the VM, or network access during install stops it, and nothing is written.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The DHI catalog commit the display data comes from. */
const DHI_COMMIT = "2d3f12273b90e5bc6894c5010aba2d71246d4cb0";

/** The workload every new host runs. */
const WORKLOAD = { repo: "sbx/shell", tag: "1.1.0" };

/**
 * The agents offered, each with its Paseo provider. `service` is the credential the plugin offers
 * for it, of those its mixin declares, and `credentialLabel` names what the user stores. Left out,
 * for now: Cursor (its key is not proxy-managed, so the real value would enter the VM), Kiro (it
 * signs in inside the VM), OpenCode (one of seven providers to choose, and a ChatGPT sign-in file)
 * and Copilot (its CLI checks its token on api.github.com, which only the `github` credential is
 * injected into: it needs two services bound with one token).
 */
const AGENTS = [
  { id: "claude", repo: "sbx/claude-mixin", tag: "2.1.335", dhi: "claude", provider: "claude", service: "anthropic", credentialLabel: "Anthropic API key" },
  { id: "codex", repo: "sbx/codex-mixin", tag: "0.173.0", dhi: "codex", provider: "codex", service: "openai", credentialLabel: "OpenAI API key" },
  { id: "pi", repo: "sbx/pi-mixin", tag: "1.8.0", dhi: "pi", provider: "pi", service: "anthropic", credentialLabel: "Anthropic API key" },
  { id: "antigravity", repo: "sbx/antigravity-mixin", tag: "1.5.23", dhi: "antigravity", provider: "antigravity", service: "google", credentialLabel: "Gemini API key" },
] as const;

const PREFIX = "com.docker.sandbox/";

/** Capabilities a catalog kit may declare. Anything else (ports, volumes, host access...) is refused. */
const ALLOWED = {
  workload: ["sbx@1", "agent-context@1", "agent-context@2"],
  mixin: [
    "network-policy@1",
    "network-policy@2",
    "credential@1",
    "lifecycle@1",
    "agent-context@1",
    "agent-context@2",
    "agent-skills@1",
    "open-url@1",
    "acp@1",
  ],
} as const;

interface Capability {
  type: string;
  optional?: boolean;
  config?: unknown;
}

export interface Descriptor {
  kind?: string;
  version?: string;
  capabilities?: Capability[];
}

export interface CheckedKit {
  version: string;
  /** The runtime network allow list. */
  hosts: string[];
  /**
   * Each credential's service, the domains its API key is injected into, and, when it declares a
   * sign-in, its token endpoint's host and resource hosts (empty without one).
   */
  credentials: { service: string; apiKeyDomains: string[]; oauthDomains: string[] }[];
  /** sha256 of the capabilities, so a version that changes any of them shows in the diff. */
  capabilitiesDigest: string;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function strings(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) throw new Error(`${what} is not a list of strings`);
  return value as string[];
}

/** JSON with sorted keys, so the digest does not depend on the registry's key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Checks a kit's descriptor against what the plugin accepts and extracts what the catalog keeps.
 * Throws on the first thing it refuses.
 */
export function checkDescriptor(name: string, kind: "workload" | "mixin", descriptor: Descriptor): CheckedKit {
  const fail = (why: string): never => {
    throw new Error(`${name}: ${why}`);
  };
  if (descriptor.kind !== kind) fail(`kind is ${String(descriptor.kind)}, not ${kind}`);
  if (typeof descriptor.version !== "string" || descriptor.version === "") fail("no version");
  const capabilities = descriptor.capabilities ?? [];
  if (!Array.isArray(capabilities)) fail("capabilities is not a list");
  const allowed: readonly string[] = ALLOWED[kind];
  let hosts: string[] = [];
  const credentials: CheckedKit["credentials"] = [];
  for (const capability of capabilities) {
    const type = typeof capability.type === "string" && capability.type.startsWith(PREFIX) ? capability.type.slice(PREFIX.length) : null;
    if (!type || !allowed.includes(type)) fail(`capability ${String(capability.type)} is not allowed`);
    const config = record(capability.config);
    if (type === "network-policy@1" || type === "network-policy@2") {
      for (const key of Object.keys(config)) if (key !== "runtime") fail(`network policy ${key} is not allowed (runtime only)`);
      hosts = [...hosts, ...strings(record(config.runtime).allow ?? [], "network policy runtime.allow")];
    }
    if (type === "credential@1") {
      if (typeof config.service !== "string" || config.service === "") fail("credential without a service");
      const service = config.service as string;
      if (credentials.some((credential) => credential.service === service)) fail(`two ${service} credentials`);
      // Every catalog agent can run on an API key; a sign-in is offered only for some (`SIGN_INS`).
      if (config.apiKey === undefined) fail(`${service} credential without an API key`);
      const apiKey = record(config.apiKey);
      // A named variable without proxyManaged would carry the real key into the VM.
      if (apiKey.name !== undefined && apiKey.proxyManaged !== true) fail(`${service} API key credential is not proxy-managed`);
      const oauth = config.oauth === undefined ? null : record(config.oauth);
      if (oauth && oauth.passthrough === true) fail(`${service} OAuth credential passes the real token through`);
      const inject = Array.isArray(apiKey.inject) && apiKey.inject.length > 0 ? apiKey.inject : fail(`${service} API key credential injects nowhere`);
      const domains = inject.map((entry) => {
        const domain = record(entry).domain;
        return typeof domain === "string" && domain !== "" ? domain : fail(`${service} API key inject entry without a domain`);
      });
      const oauthDomains = oauth ? oauthHosts(service, oauth, fail) : [];
      credentials.push({ service, apiKeyDomains: [...new Set(domains)], oauthDomains });
    }
    if (type === "agent-skills@1" && config.mode !== undefined && config.mode !== "off" && config.mode !== "readonly") {
      fail(`agent skills mode ${String(config.mode)} is not allowed (readonly at most)`);
    }
  }
  const allowedHosts = new Set(hosts.map((host) => host.replace(/:\d+$/, "")));
  for (const domain of credentials.flatMap((credential) => [...credential.apiKeyDomains, ...credential.oauthDomains])) {
    if (!allowedHosts.has(domain)) fail(`credential domain ${domain} is not in its network policy`);
  }
  return {
    version: descriptor.version as string,
    hosts: [...new Set(hosts)],
    credentials,
    capabilitiesDigest: `sha256:${createHash("sha256").update(canonical(capabilities)).digest("hex")}`,
  };
}

/** A sign-in's domains, as sbx's approval lists them: its token endpoint's host, then its resource hosts. */
function oauthHosts(service: string, oauth: Record<string, unknown>, fail: (why: string) => never): string[] {
  const host = record(oauth.tokenEndpoint).host;
  if (typeof host !== "string" || host === "") fail(`${service} OAuth credential without a token endpoint host`);
  const resources = oauth.resourceHosts === undefined ? [] : strings(oauth.resourceHosts, `${service} OAuth resourceHosts`);
  if (resources.some((entry) => entry === "")) fail(`${service} OAuth resource host is empty`);
  return [...new Set([host as string, ...resources])];
}

/** Reads `metadata.<key>` from a DHI `info.yaml` (flat `key: value` lines under `metadata:`). */
export function infoField(yaml: string, key: string): string {
  let inMetadata = false;
  for (const line of yaml.split("\n")) {
    if (/^\S/.test(line)) inMetadata = line.trim() === "metadata:";
    const match = inMetadata ? new RegExp(`^  ${key}:\\s*(.+?)\\s*$`).exec(line) : null;
    if (match) return match[1].replace(/^(["'])(.*)\1$/, "$2");
  }
  throw new Error(`info.yaml has no metadata.${key}`);
}

/** Refuses a logo that could run script or load something when shown. */
export function checkLogo(name: string, svg: string): string {
  if (!svg.trimStart().startsWith("<svg")) throw new Error(`${name}: logo is not an SVG`);
  if (/<script|<foreignObject|\son[a-z]+\s*=|javascript:|(?:href|src)\s*=\s*["'](?!#)/i.test(svg)) {
    throw new Error(`${name}: logo has script, event handlers or external references`);
  }
  return svg;
}

const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** The tag's digest and descriptor, anonymously from Docker Hub. */
async function fetchKit(repo: string, tag: string): Promise<{ digest: string; descriptor: Descriptor }> {
  const auth = await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`);
  if (!auth.ok) throw new Error(`${repo}: token: HTTP ${auth.status}`);
  const { token } = (await auth.json()) as { token: string };
  const response = await fetch(`https://registry-1.docker.io/v2/${repo}/manifests/${tag}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: ACCEPT },
  });
  if (!response.ok) throw new Error(`${repo}:${tag}: manifest: HTTP ${response.status}`);
  const digest = response.headers.get("docker-content-digest");
  if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${repo}:${tag}: no digest`);
  const manifest = (await response.json()) as { annotations?: Record<string, string> };
  const raw = manifest.annotations?.["vnd.docker.sandbox.kit.descriptor"];
  if (!raw) throw new Error(`${repo}:${tag}: no kit descriptor`);
  return { digest, descriptor: JSON.parse(raw) as Descriptor };
}

async function main(dhi: string): Promise<void> {
  const head = execFileSync("git", ["-C", dhi, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (head !== DHI_COMMIT) throw new Error(`${dhi} is at ${head}, not ${DHI_COMMIT}: check out that commit, or update DHI_COMMIT`);

  const shell = await fetchKit(WORKLOAD.repo, WORKLOAD.tag);
  const workload = checkDescriptor(WORKLOAD.repo, "workload", shell.descriptor);
  const agents = [];
  for (const agent of AGENTS) {
    const kit = await fetchKit(agent.repo, agent.tag);
    const checked = checkDescriptor(agent.repo, "mixin", kit.descriptor);
    if (checked.version !== agent.tag) throw new Error(`${agent.repo}:${agent.tag} says it is version ${checked.version}`);
    const credential = checked.credentials.find((entry) => entry.service === agent.service);
    if (!credential) throw new Error(`${agent.repo}:${agent.tag} declares no ${agent.service} credential`);
    const info = readFileSync(join(dhi, "image", agent.dhi, "info.yaml"), "utf8");
    agents.push({
      id: agent.id,
      displayName: infoField(info, "display-name"),
      shortDescription: infoField(info, "short-description"),
      homeUrl: infoField(info, "home-url"),
      ref: `docker.io/${agent.repo}:${agent.tag}@${kit.digest}`,
      version: checked.version,
      provider: agent.provider,
      hosts: checked.hosts,
      credential: { ...credential, label: agent.credentialLabel },
      credentialServices: checked.credentials.map((entry) => entry.service),
      capabilitiesDigest: checked.capabilitiesDigest,
      logoSvg: checkLogo(agent.repo, readFileSync(join(dhi, "image", agent.dhi, "logo.svg"), "utf8").trim()),
    });
  }
  const catalog = {
    dhiCommit: DHI_COMMIT,
    workload: {
      ref: `docker.io/${WORKLOAD.repo}:${WORKLOAD.tag}@${shell.digest}`,
      version: workload.version,
      capabilitiesDigest: workload.capabilitiesDigest,
    },
    agents,
  };
  const out = join(dirname(fileURLToPath(import.meta.url)), "..", "shared", "catalog-data.ts");
  writeFileSync(
    out,
    [
      "// Generated by scripts/build-catalog.ts; do not edit. Display data and logos from the Docker",
      "// Hardened Images catalog (definitions under Apache-2.0; the logos are their owners' trademarks).",
      `export const CATALOG_DATA = ${JSON.stringify(catalog, null, 2)} as const;`,
      "",
    ].join("\n"),
  );
  console.log(`wrote ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dhi = process.argv[2];
  if (!dhi) {
    console.error("usage: node scripts/build-catalog.ts <checkout of docker-hardened-images/catalog>");
    process.exit(2);
  }
  main(dhi).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
