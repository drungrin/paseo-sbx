import { randomBytes } from "node:crypto";
import {
  AGENT_ACCESS,
  SBX_TOKEN_MIN,
  accessEntrySchema,
  endpointPath,
  tokenHeader,
  type AccessEntry,
  type AccessInput,
  type AccessMode,
  type EndpointAuth,
  type PiApiType,
  type TokenHeader,
} from "../../shared/access";
import { signInOf, type CatalogAgent } from "../../shared/catalog";
import { NETWORK_RULE } from "../../shared/settings";
import type { Gateway } from "./gateway";

/** An agent's endpoint as a creation sets it up. `token` is the real token: never recorded or logged. */
export interface EndpointPlan {
  url: URL;
  path: "sbx" | "host";
  token: string | null;
  auth: EndpointAuth | null;
  apiType: PiApiType | null;
  model: string | null;
  header: TokenHeader;
  /** sbx path: the custom secret's placeholder, chosen here, and the network rule `host:port`. */
  placeholder: string | null;
  rule: string | null;
}

export interface AgentAccess {
  agent: CatalogAgent;
  mode: AccessMode;
  endpoint: EndpointPlan | null;
}

/** Each agent's mode, by catalog id (an agent missing reads as `key`). */
export type AccessModes = Readonly<Record<string, AccessMode>>;

export function modesOf(plan: readonly AgentAccess[]): Record<string, AccessMode> {
  return Object.fromEntries(plan.map((entry) => [entry.agent.id, entry.mode]));
}

export interface AccessContext {
  readGateway: () => Gateway | null;
  /** The instance's global sign-ins by service (`listHostSecrets`); asked only when a mode needs it. */
  signIns: () => Promise<readonly string[]>;
  /**
   * Recreate: the host's recorded access, and the token kept on this host for an agent's endpoint
   * at that URL (`credentials.ts`), whichever path the token takes.
   */
  recorded?: readonly AccessEntry[];
  storedToken?: (id: string, url: string) => string | null;
}

function oneLine(value: string): string | null {
  const trimmed = value.trim();
  return trimmed && !/[\r\n]/.test(trimmed) ? trimmed : null;
}

/** The modes an agent offers: its catalog wiring's, or only a key for an agent without one. */
export function agentModes(agent: CatalogAgent): readonly AccessMode[] {
  return AGENT_ACCESS[agent.id]?.modes ?? (agent.credential ? ["key"] : []);
}

/** Checks an endpoint and plans how its token reaches it. */
export function planEndpoint(agent: CatalogAgent, input: Extract<AccessInput, { mode: "endpoint" }>, kept: string | null = null): EndpointPlan {
  const name = agent.displayName;
  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new Error(`${name}'s endpoint is not a URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${name}'s endpoint must be an http(s) URL`);
  if (url.username || url.password) throw new Error(`${name}'s endpoint URL carries a credential: give it as the token`);
  if (url.search || url.hash) throw new Error(`${name}'s endpoint URL must have no query or fragment`);
  if (agent.id !== "claude" && input.auth) throw new Error(`Only Claude Code's endpoint takes a header choice`);
  if (agent.id === "pi" && !input.apiType) throw new Error(`Pi's endpoint needs its API type`);
  if (agent.id !== "pi" && input.apiType) throw new Error(`Only Pi's endpoint takes an API type`);
  const model = input.model === undefined ? null : oneLine(input.model);
  if (input.model !== undefined && (!model || /[\s"\\]/.test(model))) throw new Error(`${name}'s model id must be one word`);
  if (AGENT_ACCESS[agent.id]?.endpoint.modelRequired && !model) throw new Error(`${name}'s endpoint needs a model id`);
  const path = endpointPath(url);
  let token: string | null = null;
  if (input.token !== undefined) {
    token = oneLine(input.token);
    // The front puts it in a header: Node refuses anything else there.
    if (!token || !/^[\x21-\x7e]+$/.test(token)) throw new Error(`${name}'s endpoint token must be one line of visible ASCII characters, not empty`);
  } else token = kept;
  if (path === "sbx" && !token) throw new Error(`${name}'s endpoint needs its token: an HTTPS endpoint gets it from sbx, which keeps it only with the sandbox`);
  if (path === "sbx" && token!.length < SBX_TOKEN_MIN) throw new Error(`${name}'s endpoint token must have at least ${SBX_TOKEN_MIN} characters (sbx's minimum)`);
  const auth = agent.id === "claude" ? (input.auth ?? "bearer") : null;
  const apiType = input.apiType ?? null;
  const rule = path === "sbx" ? `${url.hostname.toLowerCase()}:${url.port || "443"}` : null;
  if (rule && !NETWORK_RULE.test(rule)) throw new Error(`${name}'s endpoint host cannot be a network rule: ${url.hostname}`);
  return {
    url,
    path,
    token,
    auth,
    apiType,
    model,
    header: tokenHeader(agent.id, { auth, apiType }),
    placeholder: path === "sbx" ? `sbx-cs-${randomBytes(16).toString("hex")}` : null,
    rule,
  };
}

/**
 * Each agent's access for Create or Recreate, checked against the catalog and this instance: the
 * Host gateway only when the Claude settings have one (read only then, or for Claude's default), the
 * ChatGPT sign-in only when the instance has it, a Codex key not while it does (sbx gives the
 * sign-in in place of any key). An agent left out gets its recorded endpoint on Recreate (an HTTPS
 * one needs its token again), else the default: Claude the gateway when there is one, else its key;
 * any other agent its key (sbx then gives Codex the sign-in if there is one). Returns the gateway
 * read, for Claude's front route.
 */
export async function resolveAccess(
  mix: readonly CatalogAgent[],
  input: Readonly<Record<string, AccessInput>> | undefined,
  context: AccessContext,
): Promise<{ plan: AgentAccess[]; gateway: Gateway | null }> {
  for (const id of Object.keys(input ?? {})) {
    if (!mix.some((agent) => agent.id === id)) throw new Error(`${id} is not one of this sandbox's agents`);
  }
  let gateway: Gateway | null = null;
  let signIns: readonly string[] | null = null;
  const signedIn = async (service: string) => (signIns ??= await context.signIns()).includes(service);
  const plan: AgentAccess[] = [];
  for (const agent of mix) {
    const name = agent.displayName;
    const recorded = context.recorded?.find((entry) => entry.id === agent.id && entry.mode === "endpoint" && entry.url);
    let chosen = input?.[agent.id];
    if (!chosen && recorded) {
      chosen = {
        mode: "endpoint",
        url: recorded.url!,
        ...(recorded.auth ? { auth: recorded.auth } : {}),
        ...(recorded.apiType ? { apiType: recorded.apiType } : {}),
        ...(recorded.model ? { model: recorded.model } : {}),
      };
    }
    if (!chosen) {
      // As before endpoints existed: an unreadable Claude settings file stops a host with Claude.
      if (agent.provider === "claude") gateway = context.readGateway();
      const mode: AccessMode = agent.provider === "claude" && gateway ? "gateway" : "key";
      plan.push({ agent, mode, endpoint: null });
      continue;
    }
    if (!agentModes(agent).includes(chosen.mode)) throw new Error(`${name} cannot use ${chosen.mode} access`);
    if (chosen.mode === "gateway") {
      gateway = context.readGateway();
      if (!gateway) throw new Error("There is no gateway in the Claude settings on this host: choose another access for Claude Code");
    }
    const signIn = signInOf(agent);
    if (chosen.mode === "signin" && !(signIn && (await signedIn(signIn.service)))) {
      throw new Error(`The sandbox instance has no ${signIn?.label ?? "such"} sign-in: sign in first, or choose another access for ${name}`);
    }
    if (chosen.mode === "key" && signIn && (await signedIn(signIn.service))) {
      throw new Error(`The instance's ${signIn.label} sign-in takes precedence over any key: choose the sign-in for ${name}, or sign out first`);
    }
    let endpoint: EndpointPlan | null = null;
    if (chosen.mode === "endpoint") {
      let sameUrl = false;
      try {
        sameUrl = recorded?.url === new URL(chosen.url.trim()).toString();
      } catch {
        // planEndpoint says why it is not a URL
      }
      const tokened = recorded?.token === "host" || recorded?.token === "sbx";
      const kept = sameUrl && tokened ? (context.storedToken?.(agent.id, recorded!.url!) ?? null) : null;
      if (sameUrl && tokened && chosen.token === undefined && kept === null) {
        throw new Error(
          recorded?.token === "sbx"
            ? `${name}'s endpoint token is not kept on this host (sbx keeps it only with the sandbox, and this host was made before the plugin kept a copy): give it again`
            : `${name}'s endpoint token is no longer stored on this host: give it again`,
        );
      }
      endpoint = planEndpoint(agent, chosen, kept);
    }
    plan.push({ agent, mode: chosen.mode, endpoint });
  }
  return { plan, gateway };
}

/** What the record keeps of a plan: the mode B got (`signin` when sbx gave Codex the sign-in), never a token. */
export function accessEntries(plan: readonly AgentAccess[], modes: Readonly<Record<string, string>>): AccessEntry[] {
  return plan.map(({ agent, mode, endpoint }) => {
    const service = agent.credential?.service;
    const given = mode === "key" && service && modes[service] === "oauth" && signInOf(agent) ? "signin" : mode;
    return accessEntrySchema.parse({
      id: agent.id,
      mode: given,
      derived: false,
      ...(endpoint
        ? {
            url: endpoint.url.toString(),
            auth: endpoint.auth,
            apiType: endpoint.apiType,
            model: endpoint.model,
            token: endpoint.path === "sbx" ? "sbx" : endpoint.token ? "host" : "none",
            placeholder: endpoint.placeholder,
            rule: endpoint.rule,
          }
        : {}),
    });
  });
}

/**
 * The access modes the cards may offer on this instance now, each with why it cannot be chosen, and
 * the default of an agent left out of `access`. `gateway` is what reading the Claude settings gave
 * (an error when they cannot be read); `signIns` null when the instance's secrets could not be listed.
 */
export function accessAvailability(
  mix: readonly CatalogAgent[],
  gateway: { present: boolean; error: string | null },
  signIns: readonly string[] | null,
): Array<{ id: string; modes: Array<{ mode: AccessMode; available: boolean; reason: string | null }>; defaultMode: AccessMode | null }> {
  return mix.map((agent) => {
    const signIn = signInOf(agent);
    const signed = signIn !== null && signIns !== null && signIns.includes(signIn.service);
    const modes = agentModes(agent).map((mode) => {
      let reason: string | null = null;
      if (mode === "gateway") reason = gateway.error ? `the Claude settings cannot be read: ${gateway.error}` : gateway.present ? null : "there is no gateway in the Claude settings on this host";
      if (mode === "signin") reason = signIns === null ? "the instance's secrets could not be listed" : signed ? null : `the instance has no ${signIn?.label ?? "such"} sign-in`;
      if (mode === "key" && signed) reason = `the instance's ${signIn!.label} sign-in takes precedence over any key`;
      return { mode, available: reason === null, reason };
    });
    const available = (mode: AccessMode) => modes.some((entry) => entry.mode === mode && entry.available);
    const defaultMode: AccessMode | null =
      agent.provider === "claude"
        ? gateway.error
          ? null
          : gateway.present
            ? "gateway"
            : "key"
        : signed && available("signin")
          ? "signin"
          : agent.credential
            ? "key"
            : null;
    return { id: agent.id, modes, defaultMode };
  });
}
