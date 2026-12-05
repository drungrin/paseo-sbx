import { catalogAgent, DEFAULT_MIX, mixCredentialConflict, serviceDomains, signInOf, type CatalogAgent } from "../../shared/catalog";
import type { AccessEntry } from "../../shared/access";
import { SECRET_SERVICES, type HostRecord } from "../../shared/hosts";
import type { AccessModes } from "./access";
import type { CredentialApproval } from "./bindings";
import { sbxOk, type SbxRunner } from "./sbx";

/** Returns a non-empty, deduplicated list of known, compatible agents for Create or Recreate. */
export function mixOf(ids: readonly string[] | undefined): CatalogAgent[] {
  const wanted = ids ?? DEFAULT_MIX;
  if (wanted.length === 0) throw new Error("Choose at least one agent: B would have none to run");
  const mix: CatalogAgent[] = [];
  for (const id of wanted) {
    const agent = catalogAgent(id);
    if (!agent) throw new Error(`${id} is not an agent this plugin offers`);
    if (!mix.includes(agent)) mix.push(agent);
  }
  const conflict = mixCredentialConflict(wanted);
  if (conflict) throw new Error(conflict);
  return mix;
}

/**
 * An agent whose access is not its service's credential (the Host gateway, an endpoint): no binding,
 * key or sign-in of its service is used or asked for. An agent missing from `modes` uses its key.
 */
function ownAccess(agent: CatalogAgent, modes: AccessModes): boolean {
  const mode = modes[agent.id] ?? "key";
  return mode === "gateway" || mode === "endpoint";
}

/** The services a mix needs a credential for, each once: those of its agents that use a key or sign-in. */
export function servicesOf(mix: readonly CatalogAgent[], modes: AccessModes): string[] {
  return [...new Set(mix.flatMap((agent) => (agent.credential && !ownAccess(agent, modes) ? [agent.credential.service] : [])))];
}

/**
 * The bindings a mix needs from sbx (`approveCredentials`): one per service it uses, with the domains
 * of every catalog agent of that service, not just the mix's. A binding holds for the whole
 * instance and each creation rewrites it, so a sandbox with Pi alone must not take
 * `mcp-proxy.anthropic.com` away from an existing one with Claude. An agent only reaches what its
 * kit's network policy allows, so this widens no sandbox's reach. A service whose sign-in the plugin
 * offers (`SIGN_INS`) also gets its sign-in's domains: choosing the agent approves either way in.
 */
export function approvalsOf(mix: readonly CatalogAgent[], modes: AccessModes): CredentialApproval[] {
  return servicesOf(mix, modes).map((service) => {
    const signIn = mix.map(signInOf).find((entry) => entry?.service === service);
    return { service, domains: serviceDomains(service), oauthDomains: signIn ? signIn.domains : null };
  });
}

/**
 * Checks per-sandbox secrets: each of a service sbx knows (`SECRET_SERVICES`, as the Secrets tab
 * takes them), one line, given once. A service no agent of the mix uses is fine (a `github` token
 * for git, kept since the Secrets tab set it, or one a template brings): the agents' own access
 * is checked apart (`resolveAccess`).
 */
export function checkSecrets(secrets: readonly { service: string; value: string }[]): void {
  const seen = new Set<string>();
  for (const { service, value } of secrets) {
    if (!(SECRET_SERVICES as readonly string[]).includes(service)) throw new Error(`${service} is not a service sbx keeps secrets for`);
    if (seen.has(service)) throw new Error(`Two ${service} secrets were given`);
    if (!value.trim() || /[\r\n]/.test(value.trim())) throw new Error(`The ${service} secret must be one line, not empty`);
    seen.add(service);
  }
}

/**
 * How sbx gave each service's credential to the VM at creation (`SBX_CRED_<SERVICE>_MODE`, as
 * read: `apikey`, `oauth`, `none`): the mixins' install hooks read it once then, and set up their
 * agent for it or for a sign-in inside the VM. A service sbx sets no mode for reads as "".
 */
export async function credentialModes(run: SbxRunner, sandbox: string, services: readonly string[]): Promise<Record<string, string>> {
  const modes: Record<string, string> = {};
  if (services.length === 0) return modes;
  const stdout = await sbxOk(run, ["exec", sandbox, "sh", "-c", "env | grep '^SBX_CRED_' || true"], "read the credentials' modes");
  const found = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const match = /^SBX_CRED_([A-Z0-9_]+)_MODE=(.*)$/.exec(line.trim());
    if (match) found.set(match[1], match[2]);
  }
  // sbx 0.54 sets `none` itself: a variable it did not set at all is not read as "no key".
  for (const service of services) modes[service] = found.get(service.toUpperCase().replace(/[^A-Z0-9]/g, "_")) ?? "";
  return modes;
}

/**
 * Which agents B offers: one whose API key sbx gave at creation (or one with the gateway or an
 * endpoint, or one that needs none) is on, and so is one given a sign-in the plugin offers (Codex
 * with ChatGPT; a `signin` access needs it to be one). One
 * without is off, so that no agent offers a sign-in inside the VM; so is one whose stored
 * credential is a sign-in the plugin does not offer, or one given in a mode this version does not
 * know.
 */
export function agentStates(mix: readonly CatalogAgent[], modes: Record<string, string>, access: AccessModes): HostRecord["agents"] {
  return mix.map((agent) => {
    if (!agent.credential || ownAccess(agent, access)) return { id: agent.id, enabled: true, reason: null };
    const { label } = agent.credential;
    const signIn = signInOf(agent);
    const mode = modes[agent.credential.service] ?? "";
    if (access[agent.id] === "signin" && mode !== "oauth") return { id: agent.id, enabled: false, reason: `sbx did not give the ${signIn?.label ?? ""} sign-in when it was created` };
    if (mode === "apikey" || (mode === "oauth" && signIn)) return { id: agent.id, enabled: true, reason: null };
    const reason =
      mode === "none"
        ? `no ${label}${signIn ? ` or ${signIn.label} sign-in` : ""} when it was created`
        : mode === "oauth"
          ? "its stored credential is a sign-in, which the plugin does not offer for this agent"
          : mode === ""
            ? "sbx did not say how it gave its credential"
            : `sbx gave its credential as "${mode}", which this version does not know`;
    return { id: agent.id, enabled: false, reason };
  });
}

/**
 * The providers Paseo 0.19 offers out of the box: its own, and those of its built-in provider
 * plugins, which load even with plugins off. A provider a later Paseo adds stays on in B, and finds
 * no CLI in the VM unless something there installs one.
 */
const BUILT_IN_PROVIDERS = [
  "claude",
  "codex",
  "copilot",
  "cursor",
  "opencode",
  "pi",
  "omp",
  "antigravity",
  "fx",
  "goose",
  "hermes",
  "hoplite",
  "muse",
];

/** A provider entry of B's config (`agents.providers.<id>`, Paseo's `ProviderOverrideSchema`), as the plugin writes it. */
export interface GuestProvider {
  enabled: boolean;
  extends?: string;
  label?: string;
  env?: Record<string, string>;
  models?: Array<{ id: string; label: string; isDefault: boolean }>;
}

/** Where B reaches an agent's endpoint, and the value it sends as the token there. */
export interface GuestEndpoint {
  baseUrl: string;
  /** sbx path: the custom secret's placeholder; front path: the sandbox's front key. */
  token: string;
}

/** Codex's endpoint in B: a Paseo provider derived from Codex (`buildCodexCustomProviderConfig`). */
export const CODEX_ENDPOINT_PROVIDER = "codex-endpoint";
/** Pi's endpoint in its `models.json`. */
export const PI_ENDPOINT_PROVIDER = "paseo-sbx";

/** An endpoint URL as B is given it: without the trailing slash `URL` adds to a bare origin. */
export function baseUrlOf(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * B's providers, as its config takes them: the mix's on or off as decided, every other built-in one
 * off, and each endpoint wired in (`endpoints`, by agent id): Claude's and Antigravity's through
 * their provider env, Codex's as a derived provider (the built-in one off: one Codex per sandbox),
 * Pi's default model (its `models.json` is `piFiles`).
 */
export function guestProviders(
  mix: readonly CatalogAgent[],
  states: HostRecord["agents"],
  access: readonly AccessEntry[] = [],
  endpoints: Readonly<Record<string, GuestEndpoint>> = {},
): Record<string, GuestProvider> {
  const providers: Record<string, GuestProvider> = {};
  for (const id of BUILT_IN_PROVIDERS) providers[id] = { enabled: false };
  for (const agent of mix) {
    const enabled = states.some((state) => state.id === agent.id && state.enabled);
    const entry = access.find((item) => item.id === agent.id && item.mode === "endpoint");
    const endpoint = endpoints[agent.id];
    if (!entry || !endpoint) {
      providers[agent.provider] = { enabled };
      continue;
    }
    const models = entry.model
      ? [{ id: agent.id === "pi" ? `${PI_ENDPOINT_PROVIDER}/${entry.model}` : entry.model, label: entry.model, isDefault: true }]
      : undefined;
    const provider: GuestProvider = { enabled, ...(models ? { models } : {}) };
    if (agent.id === "claude") {
      const tokenEnv = entry.auth === "api-key" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
      provider.env = { ANTHROPIC_BASE_URL: endpoint.baseUrl, [tokenEnv]: endpoint.token };
    } else if (agent.id === "antigravity") {
      provider.env = { GOOGLE_GEMINI_BASE_URL: endpoint.baseUrl, GEMINI_API_KEY: endpoint.token };
    } else if (agent.id === "codex") {
      providers[agent.provider] = { enabled: false };
      providers[CODEX_ENDPOINT_PROVIDER] = {
        ...provider,
        extends: "codex",
        label: `${agent.displayName} (endpoint)`,
        env: { OPENAI_BASE_URL: endpoint.baseUrl, OPENAI_API_KEY: endpoint.token },
      };
      continue;
    }
    providers[agent.provider] = provider;
  }
  return providers;
}

/**
 * Pi's endpoint files: its `models.json` provider (the endpoint, its API type, the token B sends as
 * a literal, and its one model) and the settings keys that make it Pi's default. Null without one.
 */
export function piFiles(access: readonly AccessEntry[], endpoints: Readonly<Record<string, GuestEndpoint>>): { models: unknown; settings: Record<string, string> } | null {
  const entry = access.find((item) => item.id === "pi" && item.mode === "endpoint");
  const endpoint = endpoints.pi;
  if (!entry || !endpoint || !entry.apiType || !entry.model) return null;
  return {
    models: {
      providers: {
        [PI_ENDPOINT_PROVIDER]: {
          name: "Endpoint",
          baseUrl: endpoint.baseUrl,
          api: entry.apiType,
          apiKey: endpoint.token,
          models: [
            {
              id: entry.model,
              name: entry.model,
              reasoning: false,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 16384,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    },
    settings: { defaultProvider: PI_ENDPOINT_PROVIDER, defaultModel: entry.model },
  };
}
