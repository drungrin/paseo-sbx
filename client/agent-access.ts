import {
  AGENT_ACCESS,
  SBX_TOKEN_MIN,
  accessSummary,
  endpointPath,
  type AccessEntry,
  type AccessInput,
  type AccessMode,
  type EndpointAuth,
  type PiApiType,
} from "../shared/access";
import { catalogAgent, signInOf, type CatalogAgent } from "../shared/catalog";
import { NETWORK_RULE } from "../shared/settings";
import type { AgentCredentials } from "./agent-credentials";

/**
 * How an agent card reaches its model, as typed in its drawer (New sandbox workspace, Recreate). An
 * agent with no draft takes the instance's default mode. Apart from the cards, with no React Native,
 * so the rules below are tested. The server checks it all again: these only hold Create early.
 */
export interface AccessDraft {
  mode: AccessMode;
  url: string;
  token: string;
  auth: EndpointAuth;
  apiType: PiApiType | null;
  model: string;
}

export type AccessDrafts = Readonly<Record<string, AccessDraft>>;

export interface ModeChoice {
  mode: AccessMode;
  available: boolean;
  reason: string | null;
}

export function blankDraft(mode: AccessMode): AccessDraft {
  return { mode, url: "", token: "", auth: "bearer", apiType: null, model: "" };
}

/** The drawer's labels for each mode. */
export const MODE_CHOICE_LABEL: Record<AccessMode, string> = {
  key: "API key",
  signin: "ChatGPT sign-in",
  gateway: "Host gateway",
  endpoint: "Endpoint (URL + token)",
};

/**
 * The modes an agent's card offers on this instance, with why one cannot be chosen: the server's list
 * (`hosts.agentCredentials`); when that could not be read, its key and an endpoint, which need nothing
 * of the instance. Empty while it loads.
 */
export function modeChoices(agent: CatalogAgent, credentials: AgentCredentials | undefined): ModeChoice[] {
  if (credentials === undefined) return [];
  const listed = credentials === "failed" ? undefined : credentials.agents?.find((entry) => entry.id === agent.id);
  if (listed) return listed.modes.map((entry) => ({ ...entry }));
  const modes = AGENT_ACCESS[agent.id]?.modes ?? (agent.credential ? ["key"] : []);
  return modes.map((mode) =>
    mode === "key" || mode === "endpoint"
      ? { mode, available: true, reason: null }
      : { mode, available: false, reason: "the instance's credentials could not be checked" },
  );
}

/** The mode an agent goes with: its draft's when the instance offers it, else the instance's default (null: none can be chosen yet). */
export function chosenMode(agent: CatalogAgent, credentials: AgentCredentials | undefined, draft: AccessDraft | undefined): AccessMode | null {
  const choices = modeChoices(agent, credentials);
  const offered = (mode: AccessMode | null | undefined) => (mode && choices.some((entry) => entry.mode === mode && entry.available) ? mode : null);
  const listed = typeof credentials === "object" ? credentials.agents?.find((entry) => entry.id === agent.id) : undefined;
  return offered(draft?.mode) ?? offered(listed ? listed.defaultMode : "key");
}

/** Each chosen agent's mode, for the key rules of `agent-credentials.ts`. */
export function chosenModes(mix: readonly string[], credentials: AgentCredentials | undefined, drafts: AccessDrafts): Record<string, AccessMode | null> {
  return Object.fromEntries(
    mix.flatMap((id) => {
      const agent = catalogAgent(id);
      return agent ? [[id, chosenMode(agent, credentials, drafts[id])]] : [];
    }),
  );
}

/**
 * An agent's access the drawer starts from: on Recreate, the host's record; in New sandbox, the
 * template's, with `stored` saying whether the template has the endpoint's token (never its value).
 */
export type RecordedAccess = AccessEntry & { stored?: boolean };

function sameUrl(typed: string, recorded: string): boolean {
  try {
    return new URL(typed.trim()).toString() === recorded;
  } catch {
    return false;
  }
}

/**
 * A token the server reuses when none is typed, for the same agent and URL: one the plugin keeps on
 * this host for a recorded endpoint (Recreate), or one the template stores (creation from it).
 */
export function keptToken(draft: AccessDraft, recorded: RecordedAccess | undefined): boolean {
  if (!recorded || recorded.mode !== "endpoint" || !recorded.url) return false;
  if (recorded.stored !== undefined) return recorded.stored && sameUrl(draft.url, recorded.url);
  return recorded.token === "host" && sameUrl(draft.url, recorded.url);
}

/** Whether the template had this endpoint's token but lacks its value, for the same URL: the token must be typed (HTTP or HTTPS). */
export function templateLacksToken(draft: AccessDraft, recorded: RecordedAccess | undefined): boolean {
  return recorded?.stored === false && sameUrl(draft.url, recorded.url ?? "");
}

/** Where an endpoint's token lives, read from its URL: `sbx` (HTTPS on a DNS name) or `host` (HTTP, IP or loopback); null until it is a URL. */
export function draftPath(draft: AccessDraft): "sbx" | "host" | null {
  try {
    const url = new URL(draft.url.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? endpointPath(url) : null;
  } catch {
    return null;
  }
}

/**
 * Why an agent's endpoint cannot go yet (null: it can), as the server's `planEndpoint` checks it. On
 * Recreate, `recorded` is the agent's recorded access: an HTTPS endpoint's token is asked again, a
 * token kept on this host for the same URL is reused.
 */
export function endpointProblem(agent: CatalogAgent, draft: AccessDraft, recorded?: RecordedAccess): string | null {
  const name = agent.displayName;
  if (!draft.url.trim()) return `Enter ${name}'s endpoint URL.`;
  let url: URL;
  try {
    url = new URL(draft.url.trim());
  } catch {
    return `${name}'s endpoint is not a URL.`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return `${name}'s endpoint must be an http(s) URL.`;
  if (url.username || url.password) return `${name}'s endpoint URL carries a credential: give it as the token.`;
  if (url.search || url.hash) return `${name}'s endpoint URL must have no query or fragment.`;
  if (agent.id === "pi" && !draft.apiType) return `Choose ${name}'s API type.`;
  const model = draft.model.trim();
  if (model && /[\s"\\]/.test(model)) return `${name}'s model id must be one word.`;
  if (AGENT_ACCESS[agent.id]?.endpoint.modelRequired && !model) return `Enter ${name}'s model id.`;
  const path = endpointPath(url);
  const token = draft.token.trim();
  if (token && !/^[\x21-\x7e]+$/.test(token)) return `${name}'s endpoint token must be one line of visible ASCII characters.`;
  // A template that had a token (HTTP or HTTPS) but lacks its value: the same URL needs one again.
  if (!token && templateLacksToken(draft, recorded)) return `Enter ${name}'s endpoint token: the template lacks it.`;
  if (path === "sbx" && !token && !keptToken(draft, recorded)) {
    return recorded?.token === "sbx" && recorded.stored === undefined
      ? `Enter ${name}'s endpoint token again: sbx dropped it with the old VM.`
      : `Enter ${name}'s endpoint token: an HTTPS endpoint gets it from sbx.`;
  }
  if (path === "sbx" && token && token.length < SBX_TOKEN_MIN) return `${name}'s endpoint token must have at least ${SBX_TOKEN_MIN} characters (sbx's minimum).`;
  if (path === "sbx" && !NETWORK_RULE.test(`${url.hostname.toLowerCase()}:${url.port || "443"}`)) return `${name}'s endpoint host cannot be a network rule.`;
  return null;
}

/**
 * Why Create (or Recreate) waits on the agents' access (null: it does not): an agent with modes and
 * none it can use (Claude while its settings cannot be read and no other mode is chosen), or an
 * endpoint that is incomplete or invalid.
 */
export function accessProblem(
  mix: readonly string[],
  credentials: AgentCredentials | undefined,
  drafts: AccessDrafts,
  recorded: readonly RecordedAccess[] = [],
): string | null {
  for (const id of mix) {
    const agent = catalogAgent(id);
    if (!agent) continue;
    const mode = chosenMode(agent, credentials, drafts[id]);
    if (mode === null) {
      if (typeof credentials !== "object" || modeChoices(agent, credentials).length === 0) continue;
      return agent.provider === "claude" && credentials.gatewayError
        ? `Claude's gateway settings cannot be read: choose an API key or an endpoint for ${agent.displayName}.`
        : `Choose how ${agent.displayName} reaches its model.`;
    }
    if (mode === "endpoint") {
      const problem = endpointProblem(agent, drafts[id]!, recorded.find((entry) => entry.id === id));
      if (problem) return problem;
    }
  }
  return null;
}

/**
 * The `access` map sent with Create or Recreate: each chosen agent's mode and, for an endpoint, what
 * was typed (trimmed). An agent left out gets the server's default.
 */
export function accessPayload(
  mix: readonly string[],
  credentials: AgentCredentials | undefined,
  drafts: AccessDrafts,
  recorded: readonly Pick<AccessEntry, "id" | "mode">[] = [],
): Record<string, AccessInput> {
  const access: Record<string, AccessInput> = {};
  for (const id of mix) {
    const agent = catalogAgent(id);
    const mode = agent ? chosenMode(agent, credentials, drafts[id]) : null;
    if (!agent || !mode) continue;
    // The instance's modes could not be checked: a mode the draft does not ask for (a recorded gateway
    // or sign-in it cannot offer) is left to the server's default rather than sent as a key.
    if (credentials === "failed" && drafts[id]?.mode !== mode) continue;
    // Nor is a key sent for an agent with a sign-in when the instance's sign-ins are unknown: the server
    // would refuse a key the sign-in overrides (an old Codex record reads as `key` even when sbx gave it
    // the sign-in), and its default is that same key without the check. Only then: over another
    // recorded mode (a host's endpoint, a template's endpoint or sign-in), which the server's default
    // would keep, the key chosen goes, for the server to check.
    const unknown = typeof credentials !== "object" || credentials.signIns == null;
    const before = recorded.find((entry) => entry.id === id)?.mode;
    if (mode === "key" && signInOf(agent) && unknown && (before === undefined || before === "key")) continue;
    if (mode !== "endpoint") {
      access[id] = { mode };
      continue;
    }
    const draft = drafts[id]!;
    access[id] = {
      mode,
      url: draft.url.trim(),
      ...(draft.token.trim() ? { token: draft.token.trim() } : {}),
      ...(id === "claude" ? { auth: draft.auth } : {}),
      ...(id === "pi" && draft.apiType ? { apiType: draft.apiType } : {}),
      ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
    };
  }
  return access;
}

/** An endpoint draft as Details would show it once created ("Endpoint · api.example.com · token hidden by sbx"). */
export function draftSummary(agent: CatalogAgent, draft: AccessDraft, recorded?: RecordedAccess): string {
  const path = draftPath(draft);
  const token = path === "sbx" ? "sbx" : draft.token.trim() || keptToken(draft, recorded) ? "host" : "none";
  return accessSummary({
    id: agent.id,
    mode: "endpoint",
    url: draft.url.trim(),
    auth: null,
    apiType: draft.apiType,
    model: draft.model.trim() || null,
    token,
    placeholder: null,
    rule: null,
  });
}

/** Recreate starts from the host's recorded access (New sandbox, from a template's): each agent's mode, and an endpoint's URL and options without its token. */
export function preloadDrafts(access: ReadonlyArray<Pick<AccessEntry, "id" | "mode" | "url" | "auth" | "apiType" | "model">>): Record<string, AccessDraft> {
  return Object.fromEntries(
    access.map((entry) => [
      entry.id,
      entry.mode === "endpoint"
        ? { ...blankDraft("endpoint"), url: entry.url ?? "", auth: entry.auth ?? "bearer", apiType: entry.apiType, model: entry.model ?? "" }
        : blankDraft(entry.mode),
    ]),
  );
}

/** After a creation: the drafts keep their modes and URLs, never a token. */
export function withoutTokens(drafts: AccessDrafts): Record<string, AccessDraft> {
  return Object.fromEntries(Object.entries(drafts).map(([id, draft]) => [id, { ...draft, token: "" }]));
}
