import { catalogAgent, DEFAULT_MIX, type CatalogAgent } from "../../shared/catalog";
import type { HostRecord } from "../../shared/hosts";
import type { ApiKeyApproval } from "./bindings";
import { sbxOk, type SbxRunner } from "./sbx";

/** The catalog agents a creation asked for, checked: at least one, each known, each once. */
export function mixOf(ids: readonly string[] | undefined): CatalogAgent[] {
  const wanted = ids ?? DEFAULT_MIX;
  if (wanted.length === 0) throw new Error("Choose at least one agent: B would have none to run");
  const mix: CatalogAgent[] = [];
  for (const id of wanted) {
    const agent = catalogAgent(id);
    if (!agent) throw new Error(`${id} is not an agent this plugin offers`);
    if (!mix.includes(agent)) mix.push(agent);
  }
  return mix;
}

/** Claude's credential is the gateway when there is one: then no Anthropic key is bound or asked for. */
function usesGateway(agent: CatalogAgent, gateway: boolean): boolean {
  return agent.provider === "claude" && gateway;
}

/** The credentials a mix needs from sbx: its agents' services, except Claude's with a gateway. */
export function credentialsOf(mix: readonly CatalogAgent[], gateway: boolean): NonNullable<CatalogAgent["credential"]>[] {
  return mix.flatMap((agent) => (agent.credential && !usesGateway(agent, gateway) ? [agent.credential] : []));
}

/** The bindings a mix needs (`approveApiKeys`). */
export function approvalsOf(mix: readonly CatalogAgent[], gateway: boolean): ApiKeyApproval[] {
  return credentialsOf(mix, gateway).map((credential) => ({ service: credential.service, domains: credential.apiKeyDomains }));
}

/** Refuses a per-sandbox secret for a service none of the mix's credentials uses, or two for one. */
export function checkSecrets(mix: readonly CatalogAgent[], gateway: boolean, secrets: readonly { service: string; value: string }[]): void {
  const services = new Set(credentialsOf(mix, gateway).map((credential) => credential.service));
  const seen = new Set<string>();
  for (const { service, value } of secrets) {
    if (!services.has(service)) throw new Error(`No agent of this sandbox uses a ${service} secret`);
    if (seen.has(service)) throw new Error(`Two ${service} secrets were given`);
    if (!value.trim() || /[\r\n]/.test(value.trim())) throw new Error(`The ${service} secret must be one line, not empty`);
    seen.add(service);
  }
}

export type CredentialMode = "none" | "apikey" | "oauth";

/**
 * How sbx gave each service's credential to the VM at creation (`SBX_CRED_<SERVICE>_MODE`): the
 * mixins' install hooks read it once then, and set up their agent for it or for a sign-in inside
 * the VM. A service sbx sets no mode for reads as `none`.
 */
export async function credentialModes(run: SbxRunner, sandbox: string, services: readonly string[]): Promise<Record<string, CredentialMode>> {
  const modes: Record<string, CredentialMode> = {};
  if (services.length === 0) return modes;
  const stdout = await sbxOk(run, ["exec", sandbox, "sh", "-c", "env | grep '^SBX_CRED_' || true"], "read the credentials' modes");
  const found = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const match = /^SBX_CRED_([A-Z0-9_]+)_MODE=(.*)$/.exec(line.trim());
    if (match) found.set(match[1], match[2]);
  }
  for (const service of services) {
    const mode = found.get(service.toUpperCase().replace(/[^A-Z0-9]/g, "_"));
    modes[service] = mode === "apikey" || mode === "oauth" ? mode : "none";
  }
  return modes;
}

/**
 * Which agents B offers: one with its credential given at creation (or Claude with the gateway, or
 * one that needs none) is on; one without is off, so that no agent offers a sign-in inside the VM.
 */
export function agentStates(mix: readonly CatalogAgent[], modes: Record<string, CredentialMode>, gateway: boolean): HostRecord["agents"] {
  return mix.map((agent) => {
    if (!agent.credential || usesGateway(agent, gateway)) return { id: agent.id, enabled: true, reason: null };
    if (modes[agent.credential.service] !== "none" && modes[agent.credential.service] !== undefined) {
      return { id: agent.id, enabled: true, reason: null };
    }
    return { id: agent.id, enabled: false, reason: `no ${agent.credential.label} when it was created` };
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
