import { catalogAgent, DEFAULT_MIX, mixCredentialConflict, serviceDomains, signInOf, type CatalogAgent } from "../../shared/catalog";
import type { HostRecord } from "../../shared/hosts";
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

/** Claude's credential is the gateway when there is one: then no Anthropic key is bound or asked for. */
function usesGateway(agent: CatalogAgent, gateway: boolean): boolean {
  return agent.provider === "claude" && gateway;
}

/** The services a mix needs a credential for, each once: its agents', except Claude's with a gateway. */
export function servicesOf(mix: readonly CatalogAgent[], gateway: boolean): string[] {
  return [...new Set(mix.flatMap((agent) => (agent.credential && !usesGateway(agent, gateway) ? [agent.credential.service] : [])))];
}

/**
 * The bindings a mix needs from sbx (`approveCredentials`): one per service it uses, with the domains
 * of every catalog agent of that service, not just the mix's. A binding holds for the whole
 * instance and each creation rewrites it, so a sandbox with Pi alone must not take
 * `mcp-proxy.anthropic.com` away from an existing one with Claude. An agent only reaches what its
 * kit's network policy allows, so this widens no sandbox's reach. A service whose sign-in the plugin
 * offers (`SIGN_INS`) also gets its sign-in's domains: choosing the agent approves either way in.
 */
export function approvalsOf(mix: readonly CatalogAgent[], gateway: boolean): CredentialApproval[] {
  return servicesOf(mix, gateway).map((service) => {
    const signIn = mix.map(signInOf).find((entry) => entry?.service === service);
    return { service, domains: serviceDomains(service), oauthDomains: signIn ? signIn.domains : null };
  });
}

/** Refuses a per-sandbox secret for a service none of the mix's credentials uses, or two for one. */
export function checkSecrets(mix: readonly CatalogAgent[], gateway: boolean, secrets: readonly { service: string; value: string }[]): void {
  const services = new Set(servicesOf(mix, gateway));
  const seen = new Set<string>();
  for (const { service, value } of secrets) {
    if (!services.has(service)) throw new Error(`No agent of this sandbox uses a ${service} secret`);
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
 * Which agents B offers: one whose API key sbx gave at creation (or Claude with the gateway, or one
 * that needs none) is on, and so is one given a sign-in the plugin offers (Codex with ChatGPT). One
 * without is off, so that no agent offers a sign-in inside the VM; so is one whose stored
 * credential is a sign-in the plugin does not offer, or one given in a mode this version does not
 * know.
 */
export function agentStates(mix: readonly CatalogAgent[], modes: Record<string, string>, gateway: boolean): HostRecord["agents"] {
  return mix.map((agent) => {
    if (!agent.credential || usesGateway(agent, gateway)) return { id: agent.id, enabled: true, reason: null };
    const { label } = agent.credential;
    const signIn = signInOf(agent);
    const mode = modes[agent.credential.service] ?? "";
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

/** B's providers, as its config takes them: the mix's on or off as decided, every other built-in one off. */

export function guestProviders(mix: readonly CatalogAgent[], states: HostRecord["agents"]): Record<string, { enabled: boolean }> {
  const providers: Record<string, { enabled: boolean }> = {};
  for (const id of BUILT_IN_PROVIDERS) providers[id] = { enabled: false };
  for (const agent of mix) {
    providers[agent.provider] = { enabled: states.some((state) => state.id === agent.id && state.enabled) };
  }
  return providers;
}
