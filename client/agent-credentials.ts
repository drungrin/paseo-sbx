import type { AccessMode } from "../shared/access";
import { CATALOG, signInOf, type CatalogAgent } from "../shared/catalog";

/**
 * What the agent cards know about the credentials: Claude's gateway (or why the Claude settings
 * cannot be read), the global secrets by service, and those that are a sign-in (null: not listed).
 * cannot be read), the global secrets by service, those that are a sign-in (null: not listed), and
 * each agent's access modes on this instance (`client/agent-access.ts`). `failed`: none of it could
 * be checked. Apart from the cards, with no React Native, so the rules below are tested.
 */
export type AgentCredentials =
  | {
      gateway: boolean;
      gatewayError: string | null;
      global: readonly string[] | null;
      signIns?: readonly string[] | null;
      agents?: ReadonlyArray<{ id: string; modes: ReadonlyArray<{ mode: AccessMode; available: boolean; reason: string | null }>; defaultMode: AccessMode | null }>;
    }
  | "failed";

/**
 * Each chosen agent's access mode (`chosenModes`): when given, only an agent in `key` mode has a key
 * on its card; without it, the rules before endpoints (Claude's gateway, Codex's sign-in) decide.
 */
export type ChosenModes = Readonly<Record<string, AccessMode | null>>;

/** Claude gets its credential from the gateway: no key is asked for or sent for it. */
export function hasGateway(agent: CatalogAgent, credentials: AgentCredentials | undefined): boolean {
  return agent.provider === "claude" && typeof credentials === "object" && credentials.gateway;
}

/**
 * The agent's service has a global sign-in the plugin offers (Codex with ChatGPT): sbx gives it in
 * place of any API key, a sandbox's own included, so no key is asked for or sent for it.
 */
export function signedIn(agent: CatalogAgent, credentials: AgentCredentials | undefined): boolean {
  const signIn = signInOf(agent);
  return signIn !== null && typeof credentials === "object" && (credentials.signIns ?? []).includes(signIn.service);
}

/** Claude is chosen but its settings cannot be read: the creation would be refused, and no key helps. */
export function claudeBlocked(mix: readonly string[], credentials: AgentCredentials | undefined): boolean {
  return typeof credentials === "object" && credentials.gatewayError !== null && CATALOG.some((agent) => agent.provider === "claude" && mix.includes(agent.id));
}

function keyChoices(mix: readonly string[], credentials: AgentCredentials | undefined, modes?: ChosenModes) {
  return CATALOG.flatMap((agent) =>
    mix.includes(agent.id) &&
    agent.credential &&
    (modes ? modes[agent.id] === "key" : !hasGateway(agent, credentials) && !signedIn(agent, credentials))
      ? [{ id: agent.id, service: agent.credential.service }]
      : [],
  );
}

/** Distinct services eligible for typed keys; excludes Claude with a gateway and a signed-in agent. */
export function keyServices(mix: readonly string[], credentials: AgentCredentials | undefined, modes?: ChosenModes): string[] {
  return [...new Set(keyChoices(mix, credentials, modes).map(({ service }) => service))];
}

/** The keys typed on the cards that go with a creation or Recreate: the chosen agents' only, trimmed. */
export function typedSecrets(mix: readonly string[], credentials: AgentCredentials | undefined, keys: Record<string, string>, modes?: ChosenModes) {
  return keyChoices(mix, credentials, modes)
    .map(({ id, service }) => ({ service, value: (keys[id] ?? "").trim() }))
    .filter((secret) => secret.value !== "");
}

/** A typed key with a line break: Create (or Recreate) waits, and its card says why. */
export function badKey(mix: readonly string[], credentials: AgentCredentials | undefined, keys: Record<string, string>, modes?: ChosenModes): boolean {
  return keyChoices(mix, credentials, modes).some(({ id }) => /[\r\n]/.test((keys[id] ?? "").trim()));
}

/**
 * A host's own secrets through Recreate: those a chosen agent's card asks for can be typed there
 * again; the others are stored again in Secrets once it is recreated.
 */
export function ownSecretsAdvice(own: readonly string[], mix: readonly string[], credentials: AgentCredentials | undefined, modes?: ChosenModes) {
  const cards = new Set(keyServices(mix, credentials, modes));
  return { onCards: own.filter((service) => cards.has(service)), others: own.filter((service) => !cards.has(service)) };
}
