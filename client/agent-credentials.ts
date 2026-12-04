import { CATALOG, type CatalogAgent } from "../shared/catalog";

/**
 * What the agent cards know about the credentials: Claude's gateway (or why the Claude settings
 * cannot be read), and the global secrets by service (null: not listed). `failed`: none of it could
 * be checked. Apart from the cards, with no React Native, so the rules below are tested.
 */
export type AgentCredentials = { gateway: boolean; gatewayError: string | null; global: readonly string[] | null } | "failed";

/** Claude gets its credential from the gateway: no key is asked for or sent for it. */
export function hasGateway(agent: CatalogAgent, credentials: AgentCredentials | undefined): boolean {
  return agent.provider === "claude" && typeof credentials === "object" && credentials.gateway;
}

/** Claude is chosen but its settings cannot be read: the creation would be refused, and no key helps. */
export function claudeBlocked(mix: readonly string[], credentials: AgentCredentials | undefined): boolean {
  return typeof credentials === "object" && credentials.gatewayError !== null && CATALOG.some((agent) => agent.provider === "claude" && mix.includes(agent.id));
}

function keyChoices(mix: readonly string[], credentials: AgentCredentials | undefined) {
  return CATALOG.flatMap((agent) =>
    mix.includes(agent.id) && agent.credential && !hasGateway(agent, credentials)
      ? [{ id: agent.id, service: agent.credential.service }]
      : [],
  );
}

/** Distinct services eligible for typed keys; excludes Claude when it uses a gateway. */
export function keyServices(mix: readonly string[], credentials: AgentCredentials | undefined): string[] {
  return [...new Set(keyChoices(mix, credentials).map(({ service }) => service))];
}

/** The keys typed on the cards that go with a creation or Recreate: the chosen agents' only, trimmed. */
export function typedSecrets(mix: readonly string[], credentials: AgentCredentials | undefined, keys: Record<string, string>) {
  return keyChoices(mix, credentials)
    .map(({ id, service }) => ({ service, value: (keys[id] ?? "").trim() }))
    .filter((secret) => secret.value !== "");
}

/** A typed key with a line break: Create (or Recreate) waits, and its card says why. */
export function badKey(mix: readonly string[], credentials: AgentCredentials | undefined, keys: Record<string, string>): boolean {
  return keyChoices(mix, credentials).some(({ id }) => /[\r\n]/.test((keys[id] ?? "").trim()));
}

/**
 * A host's own secrets through Recreate: those a chosen agent's card asks for can be typed there
 * again; the others are stored again in Secrets once it is recreated.
 */
export function ownSecretsAdvice(own: readonly string[], mix: readonly string[], credentials: AgentCredentials | undefined) {
  const cards = new Set(keyServices(mix, credentials));
  return { onCards: own.filter((service) => cards.has(service)), others: own.filter((service) => !cards.has(service)) };
}
