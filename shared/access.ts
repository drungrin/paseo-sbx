import { z } from "zod";

/**
 * How each agent of a sandbox host reaches its model, chosen per sandbox:
 *
 * - `key`: a service secret (global, or this sandbox's own), sbx's proxy signing requests to the
 *   service's own hosts, as before endpoints existed. No URL.
 * - `signin`: the instance's ChatGPT sign-in (Codex), which sbx gives in place of any key.
 * - `gateway`: Claude's gateway from the Claude settings on this host, through the host front.
 * - `endpoint`: a URL and a token for this sandbox only. An HTTPS URL on a DNS name gets the token
 *   from sbx (a custom secret: the VM sees a placeholder); a plain HTTP, IP or loopback URL goes
 *   through the host front, which keeps the token on this host and adds it there.
 */
export const ACCESS_MODES = ["key", "signin", "gateway", "endpoint"] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];
export const accessModeSchema = z.enum(ACCESS_MODES);

/** The APIs Pi's `models.json` speaks, for an endpoint's `apiType`. */
export const PI_API_TYPES = ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"] as const;
export type PiApiType = (typeof PI_API_TYPES)[number];

/** Claude's endpoint header: `ANTHROPIC_AUTH_TOKEN` (Authorization: Bearer) or `ANTHROPIC_API_KEY` (x-api-key). */
export const ENDPOINT_AUTHS = ["bearer", "api-key"] as const;
export type EndpointAuth = (typeof ENDPOINT_AUTHS)[number];

/** sbx 0.55 refuses a custom secret shorter than this. */
export const SBX_TOKEN_MIN = 8;

/** One agent's access as Create and Recreate take it. The token travels only here, never back. */
export const accessInputSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("key") }),
  z.object({ mode: z.literal("signin") }),
  z.object({ mode: z.literal("gateway") }),
  z.object({
    mode: z.literal("endpoint"),
    url: z.string().min(1).max(2048),
    /**
     * Required for an HTTPS URL on a DNS name (one line, at least 8 characters); optional through
     * the host front (a local server without auth). Recreate keeps the front's stored token when
     * omitted and the URL is the same.
     */
    token: z.string().min(1).max(8192).optional(),
    /** Claude only: which header carries the token (default `bearer`). */
    auth: z.enum(ENDPOINT_AUTHS).optional(),
    /** Pi only, required: the API the endpoint speaks. */
    apiType: z.enum(PI_API_TYPES).optional(),
    /** The model B offers by default; required for Pi. */
    model: z.string().min(1).max(200).optional(),
  }),
]);
export type AccessInput = z.infer<typeof accessInputSchema>;

/** Per agent (catalog id). An agent left out gets the default described in `hosts.create`. */
export const accessMapSchema = z.record(z.string(), accessInputSchema);

/**
 * One agent's access as the host record keeps it: never the token, only where it lives (`sbx`: a
 * custom secret scoped to the sandbox; `host`: this host, for the front; `none`: no token).
 */
export const accessEntrySchema = z.object({
  id: z.string(),
  mode: accessModeSchema,
  url: z.string().nullable().default(null),
  auth: z.enum(ENDPOINT_AUTHS).nullable().default(null),
  apiType: z.enum(PI_API_TYPES).nullable().default(null),
  model: z.string().nullable().default(null),
  token: z.enum(["sbx", "host", "none"]).nullable().default(null),
  /** The sbx custom secret's placeholder (what the VM sees; sbx shows it too): how undo and Remove find it. */
  placeholder: z.string().nullable().default(null),
  /** The network rule the endpoint needs (`host:port`), sbx path only: the front's own rule covers the other. */
  rule: z.string().nullable().default(null),
  /**
   * False: what B was given, written from this release on (`accessEntries`). True: worked out for a
   * record from before per-agent access (`derivedAccess`). Missing: written by an earlier release,
   * which may have kept a worked-out entry as it was, or by this one before B is up (`buildSandbox`).
   */
  derived: z.boolean().optional(),
});
export type AccessEntry = z.infer<typeof accessEntrySchema>;

/** How an agent is wired to an endpoint in B. */
export interface EndpointWiring {
  /**
   * - `env`: B's provider env (`baseUrlEnv` and the token's variable);
   * - `codex-derived`: a Paseo provider `extends: "codex"` with `OPENAI_BASE_URL` and `OPENAI_API_KEY`,
   *   the built-in Codex off;
   * - `pi-models`: `~/.pi/agent/models.json` and Pi's default provider and model in its settings;
   * - `agy-settings`: B's provider env, and `modelProvider: "gemini"` set by B's launch script.
   */
  kind: "env" | "codex-derived" | "pi-models" | "agy-settings";
  /** What the endpoint must speak, for the card. */
  speaks: string;
  modelRequired: boolean;
}

/** Each catalog agent's modes, in the card's order, and its endpoint wiring. */
export const AGENT_ACCESS: Readonly<Record<string, { modes: readonly AccessMode[]; endpoint: EndpointWiring }>> = {
  claude: { modes: ["gateway", "endpoint", "key"], endpoint: { kind: "env", speaks: "Anthropic Messages API", modelRequired: false } },
  codex: { modes: ["signin", "key", "endpoint"], endpoint: { kind: "codex-derived", speaks: "OpenAI Responses API", modelRequired: false } },
  pi: { modes: ["key", "endpoint"], endpoint: { kind: "pi-models", speaks: "the API type chosen", modelRequired: true } },
  antigravity: { modes: ["key", "endpoint"], endpoint: { kind: "agy-settings", speaks: "Gemini API", modelRequired: false } },
};

/** The header an endpoint reads its token from, by agent and access. */
export type TokenHeader = "authorization" | "x-api-key" | "x-goog-api-key";
export function tokenHeader(id: string, entry: Pick<AccessEntry, "auth" | "apiType">): TokenHeader {
  if (id === "claude") return entry.auth === "api-key" ? "x-api-key" : "authorization";
  if (id === "antigravity") return "x-goog-api-key";
  if (id === "pi") return entry.apiType === "anthropic-messages" ? "x-api-key" : entry.apiType === "google-generative-ai" ? "x-goog-api-key" : "authorization";
  return "authorization";
}

/** Whether an endpoint URL takes its token from sbx (HTTPS on a DNS name) or through the host front. */
export function endpointPath(url: URL): "sbx" | "host" {
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const ip = /^[0-9.]+$/.test(host) || host.includes(":");
  const local = host === "localhost" || host.endsWith(".localhost") || host === "host.docker.internal";
  return url.protocol === "https:" && !ip && !local ? "sbx" : "host";
}

/**
 * An old record's access, worked out from what it kept: Claude with the gateway (its front route,
 * or the base URL of a host made before the front) is `gateway`; every other agent `key` (a record
 * did not keep whether sbx gave Codex the ChatGPT sign-in).
 */
export function derivedAccess(record: { mix?: readonly { id: string }[]; routes?: readonly { kind: string }[]; gatewayBaseUrl?: string | null; workload?: string | null }): AccessEntry[] {
  const gateway = (record.routes ?? []).some((route) => route.kind === "claude-gateway") || Boolean(record.gatewayBaseUrl);
  // A host from before the catalog runs Claude only.
  const ids = record.workload ? (record.mix ?? []).map((entry) => entry.id) : ["claude"];
  return ids.map((id) => accessEntrySchema.parse({ id, mode: id === "claude" && gateway ? "gateway" : "key", derived: true }));
}

const MODE_LABEL: Record<AccessMode, string> = { key: "API key", signin: "ChatGPT sign-in", gateway: "Host gateway", endpoint: "Endpoint" };

/** One line for Details: the mode, the endpoint's host and where its token lives. */
export function accessSummary(entry: AccessEntry): string {
  if (entry.mode !== "endpoint") return MODE_LABEL[entry.mode];
  let host = entry.url ?? "";
  try {
    host = new URL(entry.url ?? "").host;
  } catch {
    // shown as recorded
  }
  const token = entry.token === "sbx" ? "token hidden by sbx" : entry.token === "host" ? "token kept on this host" : "no token";
  return [MODE_LABEL.endpoint, host, token, ...(entry.model ? [`model ${entry.model}`] : [])].join(" · ");
}
