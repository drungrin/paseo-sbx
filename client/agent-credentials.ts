import type { AccessMode } from "../shared/access";
import { CATALOG, signInOf, type CatalogAgent } from "../shared/catalog";

/**
 * What the agent cards know about the credentials: Claude's gateway (or why the Claude settings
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

/** Each chosen agent's access mode (`chosenModes`): only an agent in `key` mode has a key on its card. */
export type ChosenModes = Readonly<Record<string, AccessMode | null>>;

/**
 * The agent's service has a global sign-in the plugin offers (Codex with ChatGPT): sbx gives it in
 * place of any API key, a sandbox's own included, so no key is asked for or sent for it.
 */
export function signedIn(agent: CatalogAgent, credentials: AgentCredentials | undefined): boolean {
  const signIn = signInOf(agent);
  return signIn !== null && typeof credentials === "object" && (credentials.signIns ?? []).includes(signIn.service);
}

function keyChoices(mix: readonly string[], modes: ChosenModes) {
  return CATALOG.flatMap((agent) =>
    mix.includes(agent.id) && agent.credential && modes[agent.id] === "key"
      ? [{ id: agent.id, service: agent.credential.service }]
      : [],
  );
}

/** Distinct services eligible for typed keys: those of the agents in `key` mode. */
export function keyServices(mix: readonly string[], modes: ChosenModes): string[] {
  return [...new Set(keyChoices(mix, modes).map(({ service }) => service))];
}

/** The keys typed on the cards that go with a creation or Recreate: the chosen agents' only, trimmed. */
export function typedSecrets(mix: readonly string[], keys: Record<string, string>, modes: ChosenModes) {
  return keyChoices(mix, modes)
    .map(({ id, service }) => ({ service, value: (keys[id] ?? "").trim() }))
    .filter((secret) => secret.value !== "");
}

/** A typed key with a line break: Create (or Recreate) waits, and its card says why. */
export function badKey(mix: readonly string[], keys: Record<string, string>, modes: ChosenModes): boolean {
  return keyChoices(mix, modes).some(({ id }) => /[\r\n]/.test((keys[id] ?? "").trim()));
}

/**
 * A host's own secrets through Recreate: those a chosen agent's card asks for can be typed there
 * again; the others are stored again in Secrets once it is recreated.
 */
export function ownSecretsAdvice(own: readonly string[], mix: readonly string[], modes: ChosenModes) {
  const cards = new Set(keyServices(mix, modes));
  return { onCards: own.filter((service) => cards.has(service)), others: own.filter((service) => !cards.has(service)) };
}

/** New sandbox from a template: the template stores a key of this agent's service (a sandbox-only secret). */
export function templateHasKey(agent: CatalogAgent, templateKeys: readonly string[]): boolean {
  return Boolean(agent.credential) && templateKeys.includes(agent.credential!.service);
}

/**
 * The host's agents recorded with a sign-in the instance no longer has (Codex after a ChatGPT
 * sign-out): sbx has nothing to give them. Empty while the sign-ins are unknown.
 */
export function lostSignIns(access: ReadonlyArray<{ id: string; mode: AccessMode }>, credentials: AgentCredentials | undefined): { name: string; label: string }[] {
  if (typeof credentials !== "object" || credentials.signIns == null) return [];
  const signIns = credentials.signIns;
  return access.flatMap((entry) => {
    const agent = entry.mode === "signin" ? CATALOG.find((item) => item.id === entry.id) : undefined;
    const signIn = agent ? signInOf(agent) : null;
    return agent && signIn && !signIns.includes(signIn.service) ? [{ name: agent.displayName, label: signIn.label }] : [];
  });
}

/**
 * The services the Secrets tab offers, the host's agents' own first: those of agents that take a
 * key (an agent on an endpoint, the gateway or a sign-in needs none), in the host's order, then the
 * rest as `all` lists them; `preferred` is the first of the agents' own (the tab's starting choice),
 * null when no agent of the host takes a key.
 */
export function secretServiceOrder<S extends string>(
  all: readonly S[],
  mix: readonly { id: string }[],
  access: readonly { id: string; mode: AccessMode }[],
  service: (id: string) => string | undefined,
): { order: S[]; preferred: S | null } {
  const keyed = mix
    .filter((entry) => {
      const mode = access.find((item) => item.id === entry.id)?.mode;
      return mode === undefined || mode === "key";
    })
    .map((entry) => service(entry.id))
    .filter((name): name is S => name !== undefined && (all as readonly string[]).includes(name));
  const first = [...new Set(keyed)];
  return { order: [...first, ...all.filter((name) => !first.includes(name))], preferred: first[0] ?? null };
}
