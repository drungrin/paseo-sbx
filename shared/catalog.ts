import { CATALOG_DATA } from "./catalog-data";

/**
 * The agents a sandbox host can run, from the catalog this release ships (`catalog-data.ts`, built
 * by `scripts/build-catalog.ts`): each one a Docker Sandboxes mixin pinned by tag and digest, layered
 * on the `shell` workload, with its Paseo provider and the credential sbx's proxy signs its requests
 * with.
 */
export interface CatalogAgent {
  id: string;
  displayName: string;
  shortDescription: string;
  homeUrl: string;
  /** `docker.io/sbx/<agent>-mixin:<tag>@sha256:…`, as `sbx create --kit` takes it. */
  ref: string;
  version: string;
  /** B's provider id for it. */
  provider: string;
  /** The network rules the mixin adds (`host:port`). */
  hosts: readonly string[];
  /**
   * Its credential: the sbx secret service, the domains its API key is injected into, the domains
   * of the sign-in its kit declares (empty without one; the plugin offers only `SIGN_INS`), and
   * what to call the key.
   */
  credential: { service: string; apiKeyDomains: readonly string[]; oauthDomains: readonly string[]; label: string } | null;
  /** Every credential service declared by the kit, even if it is not offered on the card. */
  credentialServices: readonly string[];
  capabilitiesDigest: string;
  logoSvg: string;
}

export const WORKLOAD: { ref: string; version: string } = CATALOG_DATA.workload;
export const CATALOG: readonly CatalogAgent[] = CATALOG_DATA.agents;

/** Agent ids as settings keep them; an id this release no longer ships is ignored, not an error. */
export const AGENT_ID = /^[a-z][a-z0-9-]*$/;

/** What a new host gets when its repository has no mix of its own yet, and nothing was chosen before. */
export const DEFAULT_MIX: readonly string[] = ["claude"];

export function catalogAgent(id: string): CatalogAgent | undefined {
  return CATALOG.find((agent) => agent.id === id);
}

/**
 * The domains a service's key is approved for: those of every catalog agent of that service (Claude
 * and Pi share `anthropic`). The binding holds for the whole sbx instance, so it is the same whichever
 * of them a sandbox has.
 */
export function serviceDomains(service: string): string[] {
  return [...new Set(CATALOG.flatMap((agent) => (agent.credential?.service === service ? agent.credential.apiKeyDomains : [])))];
}

/**
 * The sign-ins the plugin offers, by credential service. sbx 0.55 runs only OpenAI's from the host
 * (`sbx secret set openai --oauth`), and only for the whole instance; a stored sign-in takes
 * precedence over an API key, even one stored for a single sandbox.
 */
export const SIGN_INS: Readonly<Record<string, { label: string }>> = { openai: { label: "ChatGPT" } };

/** The sign-in offered for an agent's credential, with the domains to approve for it, if any. */
export function signInOf(agent: Pick<CatalogAgent, "credential">): { service: string; label: string; domains: string[] } | null {
  const service = agent.credential?.service;
  const offered = service ? SIGN_INS[service] : undefined;
  if (!service || !offered) return null;
  const domains = [...new Set(CATALOG.flatMap((entry) => (entry.credential?.service === service ? entry.credential.oauthDomains : [])))];
  return domains.length > 0 ? { service, label: offered.label, domains } : null;
}

/** The catalog's agents among `ids`, in catalog order, each once. */
export function knownMix(ids: readonly string[]): string[] {
  return CATALOG.filter((agent) => ids.includes(agent.id)).map((agent) => agent.id);
}

/** sbx permits one kit to declare each credential service in a composition. */
export function mixCredentialConflict(ids: readonly string[]): string | null {
  const owner = new Map<string, CatalogAgent>();
  for (const agent of CATALOG) {
    if (!ids.includes(agent.id)) continue;
    for (const service of agent.credentialServices) {
      const other = owner.get(service);
      if (other) return `${other.displayName} and ${agent.displayName} cannot run in the same sandbox: both kits declare the ${service} credential. Choose one of them.`;
      owner.set(service, agent);
    }
  }
  return null;
}

/** A logo as an image source: shown with `<Image>`, never inline, so an SVG cannot run anything. */
export function logoUri(agent: Pick<CatalogAgent, "logoSvg">): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(agent.logoSvg)}`;
}
