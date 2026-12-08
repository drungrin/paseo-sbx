import { spawn, type ChildProcess } from "node:child_process";
import type { HostRecord } from "../../shared/hosts";
import type { GuestProvider, piFiles } from "./agents";
import { GUEST_KUBECONFIG, GUEST_OWN_KUBECONFIG } from "../../shared/kubernetes";
import { forgetAgentMcpError } from "./agent-mcp";
import { basename } from "node:path";
import { AGENT_RULE_LINKS, AGENT_SKILL_LINKS, CODEX_AGENTS_FILE, CODEX_RULES_END, CODEX_RULES_START, GUEST_HOME, GUEST_PROFILES, RULES_FILE, RULES_FOLDER } from "../../shared/workspace";
import { CLAUDE_GATEWAY_ROUTE, frontRouteUrl, GUEST_FRONT_KEY } from "./kubernetes";
import { hostSbxEnv, sbxOk, type SbxRunner } from "./sbx";
import { ensureSbxStateLink, type HostPaths } from "./paths";

/** Port B listens on inside the VM; published on a host loopback port. */
export const GUEST_PORT = 6767;

/**
 * B's config. Plugins off, so the app has no plugin bundle of B's to load (a hostile agent can still
 * change it: B runs as the VM's user). No relay, usage queries, voice or web UI.
 */
export const GUEST_CONFIG = {
  version: 1,
  pluginsEnabled: false,
  daemon: { relay: { enabled: false }, usage: { enabled: false } },
  features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: { enabled: false } },
};

const PASSWORD_FILE = "$HOME/.paseo-sbx-password";

/**
 * Starts B's home from scratch (a template may carry one, and a copied server id would clash on A)
 * and generates its password inside the VM. The host never stores it: it is read once for A's
 * registration, which keeps it in `hosts.json`. `providers` turns B's agent providers on or off and
 * wires their endpoints (`guestProviders`); `pi`, Pi's endpoint files (`piFiles`), written after the
 * kit's install hook wrote Pi's settings, whose other keys stay.
 */
export async function prepareGuest(
  run: SbxRunner,
  sandbox: string,
  providers: Record<string, GuestProvider> = {},
  pi: ReturnType<typeof piFiles> = null,
): Promise<void> {
  const script = [
    "set -e",
    "umask 077",
    'rm -rf "$HOME/.paseo"',
    'mkdir -p "$HOME/.paseo"',
    'cat > "$HOME/.paseo/config.json"',
    `head -c 24 /dev/urandom | base64 | tr -d '/+=' > "${PASSWORD_FILE}"`,
  ].join("; ");
  await sbxOk(run, ["exec", "-i", sandbox, "sh", "-c", script], "prepare the sandbox's Paseo", {
    input: `${JSON.stringify({ ...GUEST_CONFIG, agents: { providers } })}\n`,
    timeoutMs: 120_000,
  });
  if (!pi) return;
  // Over stdin, merged with jq in the VM (the kits' hooks use it too): a model id never reaches a command line.
  const piScript = [
    "set -e",
    "umask 077",
    'd="$HOME/.pi/agent"',
    'mkdir -p "$d"',
    'cat > "$d/.paseo-sbx-endpoint.json"',
    'jq ".models" "$d/.paseo-sbx-endpoint.json" > "$d/models.json"',
    '[ -s "$d/settings.json" ] || echo "{}" > "$d/settings.json"',
    'jq -s ".[0] * .[1].settings" "$d/settings.json" "$d/.paseo-sbx-endpoint.json" > "$d/settings.json.tmp"',
    'mv "$d/settings.json.tmp" "$d/settings.json"',
    'rm -f "$d/.paseo-sbx-endpoint.json"',
  ].join("; ");
  await sbxOk(run, ["exec", "-i", sandbox, "sh", "-c", piScript], "write Pi's endpoint files", {
    input: `${JSON.stringify(pi)}\n`,
    timeoutMs: 120_000,
  });
}

/** A line B's launch writes to stderr with this prefix is a notice for Details (`HostDaemons.notices`). */
export const NOTICE_PREFIX = "paseo-sbx: ";

/**
 * Antigravity with an endpoint: its kit's startup hook drops `modelProvider` at every VM start when
 * sbx gives it no Google key, and `agy acp` takes no settings, so B's launch sets it back each time.
 */
const ANTIGRAVITY_GEMINI = [
  'f="$HOME/.gemini/antigravity-cli/settings.json"',
  'mkdir -p "$(dirname "$f")"',
  '{ [ -s "$f" ] || echo "{}" > "$f"; }',
  // B starts anyway; the line reaches Details through the supervisor (`NOTICE_PREFIX`).
  `{ jq '.modelProvider = "gemini"' "$f" > "$f.tmp" && mv "$f.tmp" "$f"; } || echo "${NOTICE_PREFIX}could not set Antigravity's modelProvider to gemini in $f (jq failed): Antigravity may not use its endpoint" >&2`,
].join("; ");

/**
 * Where B's launch moves a folder of skills found where an agent's link goes (`profileLinks`): outside
 * every folder an agent reads skills from (any agent of the VM can still read it). Not under
 * `~/.paseo-sbx`, which sbx makes root's as the profiles mount's parent.
 */
export const GUEST_DISPLACED = `${GUEST_HOME}/.paseo-sbx-displaced`;

const fail = (what: string) => `{ echo "${NOTICE_PREFIX}${what}" >&2; psbx_failed=1; }`;

/**
 * A per-agent VM's skills and rules (`skillsMount: "per-agent"`): B's launch makes each agent's skills
 * folder (`AGENT_SKILL_LINKS`) and rules (`AGENT_RULE_LINKS`) a symlink to its own in the profiles
 * mount, every time (a Recreate makes a new VM; the links survive a stop), and writes Codex's rules
 * into its `AGENTS.md` (`codexRulesLines`). An empty folder or file there is replaced; one with files
 * (skills or rules made in the VM) is moved to `GUEST_DISPLACED`, so the agent gets only its
 * profile's. A step that fails is a notice for Details (`NOTICE_PREFIX`), and B starts anyway.
 */
export function profileLinks(record: Pick<HostRecord, "skillsMount" | "mix">): string[] {
  if (record.skillsMount !== "per-agent") return [];
  const ids = record.mix.map((entry) => entry.id);
  const skills = ids.filter((id) => AGENT_SKILL_LINKS[id]);
  const rules = ids.filter((id) => AGENT_RULE_LINKS[id]);
  if (skills.length === 0 && rules.length === 0 && !ids.includes("codex")) return [];
  const aside = `${GUEST_DISPLACED}/$x`;
  // Functions defined in the line B's launch runs: an `if` keeps its own `;` (never `then;`).
  // psbx_link TARGET SOURCE AGENT WHAT ASIDE: a folder of skills or rules.
  const link =
    'psbx_link() { t="$1"; s="$2"; a="$3"; w="$4"; x="$5"; ' +
    'if [ -L "$t" ]; then [ "$(readlink "$t")" = "$s" ] || ln -sfn "$s" "$t"; ' +
    'elif [ -d "$t" ]; then ' +
    `if rmdir "$t" 2>/dev/null; then ln -s "$s" "$t"; ` +
    `elif [ ! -e "${aside}" ] && mkdir -p "${GUEST_DISPLACED}" && mv "$t" "${aside}"; then ln -s "$s" "$t" && ${fail(`$t had $w of its own: moved to ${aside}, so that $a gets only its profile's`)}; ` +
    `else ${fail("$t has $w of its own that could not be moved: $a gets them, not its profile's")}; fi; ` +
    `elif [ -e "$t" ]; then ${fail("$t is not a folder: left as it is, so $a gets none of its profile's $w")}; ` +
    'else mkdir -p "$(dirname "$t")" && ln -s "$s" "$t"; ' +
    `fi || ${fail("could not link $t to $s: $a may not get its profile's $w")}; }`;
  // psbx_flink TARGET SOURCE AGENT ASIDE: one instructions file.
  const flink =
    'psbx_flink() { t="$1"; s="$2"; a="$3"; x="$4"; ' +
    'if [ -L "$t" ]; then [ "$(readlink "$t")" = "$s" ] || ln -sfn "$s" "$t"; ' +
    'elif [ -f "$t" ]; then ' +
    `if [ ! -s "$t" ]; then rm -f "$t" && ln -s "$s" "$t"; ` +
    `elif [ ! -e "${aside}" ] && mkdir -p "${GUEST_DISPLACED}" && mv "$t" "${aside}"; then ln -s "$s" "$t" && ${fail(`$t had rules of its own: moved to ${aside}, so that $a gets only its profile's`)}; ` +
    `else ${fail("$t has rules of its own that could not be moved: $a gets them, not its profile's")}; fi; ` +
    `elif [ -e "$t" ]; then ${fail("$t is not a file: left as it is, so $a gets none of its profile's rules")}; ` +
    'else mkdir -p "$(dirname "$t")" && ln -s "$s" "$t"; ' +
    `fi || ${fail("could not link $t to $s: $a may not get its profile's rules")}; }`;
  const ruleLines = rules.map((id) => {
    const target = AGENT_RULE_LINKS[id]!;
    return target.kind === "folder"
      ? `psbx_link "${target.path}" "${GUEST_PROFILES}/${id}/${RULES_FOLDER}" "${id}" rules "${id}-rules"`
      : `psbx_flink "${target.path}" "${GUEST_PROFILES}/${id}/${RULES_FILE}" "${id}" "${id}-${basename(target.path)}"`;
  });
  return [
    ...(skills.length > 0 || rules.some((id) => AGENT_RULE_LINKS[id]!.kind === "folder") ? [link] : []),
    ...(rules.some((id) => AGENT_RULE_LINKS[id]!.kind === "file") ? [flink] : []),
    ...skills.map((id) => `psbx_link "${AGENT_SKILL_LINKS[id]}" "${GUEST_PROFILES}/${id}/skills" "${id}" skills "${id}"`),
    ...ruleLines,
    ...(ids.includes("codex") ? codexRulesLines() : []),
  ];
}

/**
 * Codex's rules: Codex reads no rules folder, and an `AGENTS.override.md` would hide sbx's guidance
 * (spike S8), so they go in a block of its `AGENTS.md`, between the plugin's markers, after sbx's
 * guidance: the block is taken out and written again from `GUEST_PROFILES/codex/RULES.md` (none when
 * that is empty or missing), the rest of the file as it was (a start marker without its end, edited
 * in the VM, is kept with what follows it rather than taken as a block). sbx keeps an appended block across
 * restarts. Run by B's launch, and by `sbx exec` when Codex's rules change in a running VM.
 */
export function codexRulesLines(): string[] {
  const from = `${GUEST_PROFILES}/codex/${RULES_FILE}`;
  const f = CODEX_AGENTS_FILE;
  return [
    'psbx_codex_rules() { ' +
      `f="${f}"; s="${from}"; ` +
      `{ mkdir -p "$(dirname "$f")" && touch "$f" && awk -v a='${CODEX_RULES_START}' -v b='${CODEX_RULES_END}' '$0==a{if(k)printf "%s",t; k=1; t=$0 ORS; next} k{t=t $0 ORS; if($0==b){k=0; t=""} next} {print} END{if(k)printf "%s",t}' "$f" > "$f.psbx" && ` +
      `{ [ ! -s "$s" ] || { { [ -z "$(tail -c1 "$f.psbx")" ] || echo >> "$f.psbx"; } && { echo '${CODEX_RULES_START}'; cat "$s"; echo '${CODEX_RULES_END}'; } >> "$f.psbx"; }; } && ` +
      'mv "$f.psbx" "$f" && ' +
      `{ [ ! -s "$s" ] || grep -qxF '${CODEX_RULES_START}' "$f"; }; } || { rm -f "$f.psbx"; ${fail("could not write Codex's rules into $f: codex may not get its profile's rules")}; }; }`,
    "psbx_codex_rules",
  ];
}

/** Where sbx registers its MCP gateway for each agent (spike S8), and the file's format. */
export const AGENT_MCP_FILES: Readonly<Record<string, { path: string; format: "json" | "toml" }>> = {
  claude: { path: `${GUEST_HOME}/.claude.json`, format: "json" },
  codex: { path: `${GUEST_HOME}/.codex/config.toml`, format: "toml" },
  antigravity: { path: `${GUEST_HOME}/.gemini/config/mcp_config.json`, format: "json" },
  pi: { path: `${GUEST_HOME}/.pi/agent/mcp.json`, format: "json" },
};
/** sbx's name for its gateway in the agents' MCP settings. */
export const MCP_GATEWAY_ENTRY = "mcp-gateway";
/** Where the VM keeps each agent's gateway entry taken out, to put it back when MCP is on again. */
export const GUEST_MCP_KEPT = `${GUEST_HOME}/.paseo-sbx-mcp`;

/**
 * Each agent's MCP on or off (`profiles[].mcp`), in the VM: sbx gives every agent one gateway entry
 * with all the sandbox's servers and puts it back at every VM start for Claude, Codex and Antigravity
 * (not Pi), so B's launch takes it out again for an agent that is off, keeping it in
 * `GUEST_MCP_KEPT`, and puts the kept one back for an agent that is on and lacks it. Each change is
 * read back; a failure is a notice. Nothing for a host without profiles (every agent on, as sbx
 * leaves it). Run also by `sbx exec` when an agent's MCP changes in a running VM.
 */
export function agentMcpLines(record: Pick<HostRecord, "mix" | "profiles">): string[] {
  if (!record.profiles) return [];
  const agents = record.mix.map((entry) => entry.id).filter((id) => AGENT_MCP_FILES[id]);
  if (agents.length === 0) return [];
  const e = MCP_GATEWAY_ENTRY;
  const kept = `${GUEST_MCP_KEPT}/$a`;
  // psbx_mcp_json FILE AGENT on|off
  const json =
    'psbx_mcp_json() { f="$1"; a="$2"; ' +
    `if [ "$3" = off ]; then ` +
    `if [ -s "$f" ] && jq -e '.mcpServers["${e}"] != null' "$f" >/dev/null 2>&1; then ` +
    `{ mkdir -p "${GUEST_MCP_KEPT}" && jq '.mcpServers["${e}"]' "$f" > "${kept}.json" && jq 'del(.mcpServers["${e}"])' "$f" > "$f.psbx" && chmod --reference="$f" "$f.psbx" && mv "$f.psbx" "$f"; } || rm -f "$f.psbx"; fi; ` +
    `{ [ ! -s "$f" ] || jq -e '.mcpServers["${e}"] == null' "$f" >/dev/null 2>&1; } || ${fail("could not take the MCP gateway out of $f: $a still gets the sandbox's MCP servers")}; ` +
    `elif [ -s "${kept}.json" ] && ! { [ -s "$f" ] && jq -e '.mcpServers["${e}"] != null' "$f" >/dev/null 2>&1; }; then ` +
    `{ { [ -s "$f" ] || { mkdir -p "$(dirname "$f")" && echo '{}' > "$f"; }; } && jq --slurpfile k "${kept}.json" '.mcpServers["${e}"] = $k[0]' "$f" > "$f.psbx" && chmod --reference="$f" "$f.psbx" && mv "$f.psbx" "$f" && rm -f "${kept}.json"; } || { rm -f "$f.psbx"; ${fail("could not put the MCP gateway back in $f: $a may not get the sandbox's MCP servers until the VM starts again")}; }; ` +
    "fi; }";
  // psbx_mcp_toml FILE AGENT on|off: the `[mcp_servers.mcp-gateway]` table and its subtables. Taking
  // it out also drops the blank lines it leaves at the end of the file: sbx appends the table after a
  // blank line at every start, and the file would grow by a line each time.
  const table = `^\\[mcp_servers\\.${e}[].]`;
  const toml =
    'psbx_mcp_toml() { f="$1"; a="$2"; ' +
    `if [ "$3" = off ]; then ` +
    `if [ -s "$f" ] && grep -q '${table}' "$f"; then ` +
    `{ mkdir -p "${GUEST_MCP_KEPT}" && awk '/^\\[/{k=($0 ~ /${table}/)} k' "$f" > "${kept}.toml" && awk '/^\\[/{k=($0 ~ /${table}/)} k{next} /^[[:space:]]*$/{b=b $0 "\\n";next} {printf "%s",b;b="";print}' "$f" > "$f.psbx" && chmod --reference="$f" "$f.psbx" && mv "$f.psbx" "$f"; } || rm -f "$f.psbx"; fi; ` +
    `{ [ ! -s "$f" ] || ! grep -q '${table}' "$f"; } || ${fail("could not take the MCP gateway out of $f: $a still gets the sandbox's MCP servers")}; ` +
    `elif [ -s "${kept}.toml" ] && ! { [ -s "$f" ] && grep -q '${table}' "$f"; }; then ` +
    `{ mkdir -p "$(dirname "$f")" && touch "$f" && { [ -z "$(tail -c1 "$f")" ] || echo >> "$f"; } && cat "${kept}.toml" >> "$f" && rm -f "${kept}.toml"; } || ${fail("could not put the MCP gateway back in $f: $a may not get the sandbox's MCP servers until the VM starts again")}; ` +
    "fi; }";
  const formats = new Set(agents.map((id) => AGENT_MCP_FILES[id]!.format));
  return [
    ...(formats.has("json") ? [json] : []),
    ...(formats.has("toml") ? [toml] : []),
    ...agents.map((id) => {
      const file = AGENT_MCP_FILES[id]!;
      const on = record.profiles!.find((profile) => profile.id === id)?.mcp ?? true;
      return `psbx_mcp_${file.format} "${file.path}" "${id}" ${on ? "on" : "off"}`;
    }),
  ];
}

/**
 * A script for `sbx exec` from launch lines: run in order, it fails (code 1, its notices on stderr)
 * when one of them failed, so the caller can say so.
 */
export function execScript(lines: readonly string[]): string {
  return ["psbx_failed=", ...lines, '[ -z "$psbx_failed" ]'].join("; ");
}

export async function readGuestPassword(run: SbxRunner, sandbox: string): Promise<string> {
  const password = (await sbxOk(run, ["exec", sandbox, "sh", "-c", `cat "${PASSWORD_FILE}"`], "read B's password")).trim();
  if (!/^[A-Za-z0-9]{16,}$/.test(password)) throw new Error("B's password is missing or malformed");
  return password;
}

/**
 * `sbx exec` arguments that run B in the foreground: the Paseo copy in `paseoRuntime` (read-only
 * mount, kept by `syncPaseoRuntime`), the VM's tools, the VM user's login shell as `SHELL` and
 * `COLORTERM=truecolor` for B's terminals, B's password from the VM, the Host gateway
 * through the host front (its route as the base URL, the VM's front key, read in the VM, as the
 * token), with Kubernetes the kubeconfigs, with Antigravity's endpoint its `modelProvider`, on a
 * per-agent VM each agent's skills and rules (`profileLinks`), and each agent's MCP on or off
 * (`agentMcpLines`). Nothing from this daemon's environment, and
 * no key in the command line.
 */
export function daemonArgs(record: HostRecord, paseoRuntime: string): string[] {
  const env: string[] = [];
  const gateway = record.front && record.routes.some((route) => route.name === CLAUDE_GATEWAY_ROUTE && route.kind === "claude-gateway");
  if (gateway && record.front) env.push("-e", `ANTHROPIC_BASE_URL=${frontRouteUrl(record.front.port, CLAUDE_GATEWAY_ROUTE)}`);
  else if (record.gatewayBaseUrl) {
    // Made before the host front: from sbx 0.55 its placeholder gets the token over HTTPS only (Recreate it).
    env.push("-e", `ANTHROPIC_BASE_URL=${record.gatewayBaseUrl}`);
    if (record.gatewayPlaceholder) env.push("-e", `ANTHROPIC_AUTH_TOKEN=${record.gatewayPlaceholder}`);
  }
  const script = [
    `export PATH="${paseoRuntime}/bin:$HOME/.local/bin:$PATH" PASEO_LISTEN=0.0.0.0:${GUEST_PORT} PASEO_RELAY_ENABLED=false`,
    // B's terminals start $SHELL (Paseo falls back to /bin/sh), and `sbx exec` sets none: the VM
    // user's login shell, an interactive bash that reads the image's bashrc (banner, prompt), as
    // `sbx exec -it <vm> bash` does. Paseo's terminal renders 24-bit colour; the image's prompt uses
    // it when COLORTERM says so.
    `SHELL="$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)"; { [ -n "$SHELL" ] && [ -x "$SHELL" ]; } || SHELL=/bin/bash; export SHELL COLORTERM=truecolor`,
    // The VM's own kubeconfig first: what the VM writes goes there, and its current context wins.
    ...(record.kube && record.kubeAccess ? [`export KUBECONFIG="${GUEST_OWN_KUBECONFIG}:${GUEST_KUBECONFIG}"`] : []),
    ...(gateway ? [`ANTHROPIC_AUTH_TOKEN="$(cat "${GUEST_FRONT_KEY}")"`, "export ANTHROPIC_AUTH_TOKEN"] : []),
    ...(record.access.some((entry) => entry.id === "antigravity" && entry.mode === "endpoint") ? [ANTIGRAVITY_GEMINI] : []),
    ...profileLinks(record),
    ...agentMcpLines(record),
    // Ending `sbx exec` on the host does not end B in the VM: a B left by the plugin's previous
    // process (or by a stop) still holds ~/.paseo, and a new one would exit at once. Stop it first.
    "paseo daemon stop >/dev/null 2>&1 || true",
    `PASEO_PASSWORD="$(cat "${PASSWORD_FILE}")"`,
    "export PASEO_PASSWORD",
    "exec paseo daemon run",
  ].join("; ");
  return ["exec", ...env, record.name, "sh", "-c", script];
}

export type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/**
 * A wait for B's health that failed, with how B's last launch ended when it did (its stderr says why,
 * as a node that cannot load a library), so the error does not stop at the timeout.
 */
export function withLastExit(error: unknown, lastExit: string | null): unknown {
  if (!lastExit || !(error instanceof Error) || !error.message.startsWith("B did not answer")) return error;
  return new Error(`${error.message}; ${lastExit}`);
}

/** Waits for B's health endpoint; each try is cut at 2 s so a silent port cannot outlast the deadline. */
export async function waitHealthy(port: number, timeoutMs = 60_000, fetchFn: FetchLike = fetch): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  while (Date.now() < deadline) {
    const abort = new AbortController();
    const cut = setTimeout(() => abort.abort(), 2000);
    try {
      const response = await fetchFn(`http://127.0.0.1:${port}/api/health`, { signal: abort.signal });
      if (response.ok) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(cut);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`B did not answer on 127.0.0.1:${port} within ${Math.round(timeoutMs / 1000)} s (${last})`);
}

export type Spawner = (args: string[]) => ChildProcess;

export function sbxSpawner(paths: HostPaths, command = "sbx"): Spawner {
  return (args) => {
    try {
      ensureSbxStateLink(paths);
    } catch (error) {
      // sbx is not run on a state path refused: a process that fails at once with why, which the
      // supervisor logs before trying again.
      const why = `the sandbox instance's state link: ${error instanceof Error ? error.message : error}\n`;
      return spawn(process.execPath, ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", why], {
        // Inside Paseo's desktop app, its binary runs as node only when told to.
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["ignore", "ignore", "pipe"],
      });
    }
    return spawn(command, args, { env: hostSbxEnv(paths), stdio: ["ignore", "ignore", "pipe"] });
  };
}

/**
 * Keeps one B daemon per sandbox running while it is wanted: `sbx exec` sessions cannot detach, so
 * the plugin process holds them and restarts one that exits, with backoff. Stopping one ends its
 * `sbx exec` session but not B inside the VM, which keeps serving until the VM stops or a new
 * launch replaces it (`daemonArgs`); the plugin's next start launches them again from the records.
 */
export class HostDaemons {
  private readonly wanted = new Map<
    string,
    { record: HostRecord; child: ChildProcess | null; failures: number; timer: NodeJS.Timeout | null; notices: string[]; lastExit: string | null }
  >();

  constructor(
    private readonly spawner: Spawner,
    private readonly paseoRuntime: string,
    private readonly log: (message: string) => void = (message) => console.warn(`[paseo-sbx] ${message}`),
    /** No B is launched while this is false: its VM would run on an instance not yet secured. */
    private readonly canLaunch: () => boolean = () => true,
    /** Runs while B is wanted: started with it, stopped with it (the host front, `HostFronts`). */
    private readonly companion: { start(record: HostRecord): void; stop(name: string): void } | null = null,
  ) {}

  start(record: HostRecord): void {
    if (!this.canLaunch()) {
      this.log(`${record.name}: B not started: the sandbox instance is not secured yet`);
      return;
    }
    this.companion?.start(record);
    const current = this.wanted.get(record.name);
    if (current?.child) return;
    const entry = current ?? { record, child: null, failures: 0, timer: null, notices: [], lastExit: null };
    entry.record = record;
    // A restart may be pending: launching now replaces it, never adds a second B.
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.wanted.set(record.name, entry);
    this.launch(record.name);
  }

  /**
   * The record B's next launch reads (a restart after B ends) for a choice changed while it runs that
   * the launch applies, as an agent's MCP. Nothing for a host whose B is not wanted.
   */
  update(record: HostRecord): void {
    const entry = this.wanted.get(record.name);
    if (entry) entry.record = record;
  }

  /** What B's latest launch reported with `NOTICE_PREFIX` (a step that failed while B still started). */
  notices(name: string): string[] {
    return [...(this.wanted.get(name)?.notices ?? [])];
  }

  /** How B's latest launch ended, with the end of its stderr (`B exited (code 127): node: …`); null while none ended. */
  lastExit(name: string): string | null {
    return this.wanted.get(name)?.lastExit ?? null;
  }

  isRunning(name: string): boolean {
    return Boolean(this.wanted.get(name)?.child);
  }

  stop(name: string): void {
    this.companion?.stop(name);
    const entry = this.wanted.get(name);
    if (!entry) return;
    this.wanted.delete(name);
    if (entry.timer) clearTimeout(entry.timer);
    entry.child?.kill();
  }

  stopAll(): void {
    for (const name of [...this.wanted.keys()]) this.stop(name);
  }

  private launch(name: string): void {
    const entry = this.wanted.get(name);
    if (!entry || entry.child) return;
    const started = Date.now();
    // The launch applies each agent's MCP choice again: an earlier live failure is no longer the news.
    forgetAgentMcpError(name);
    const child = this.spawner(daemonArgs(entry.record, this.paseoRuntime));
    entry.child = child;
    entry.notices = [];
    let stderr = "";
    let partial = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-2000);
      const lines = (partial + text).split("\n");
      partial = lines.pop()!.slice(-2000);
      for (const line of lines) {
        const notice = line.startsWith(NOTICE_PREFIX) ? line.slice(NOTICE_PREFIX.length).trim().slice(0, 300) : "";
        // B's stderr comes from the VM: a few short notices at most.
        if (!notice || entry.notices.length >= 5 || entry.notices.includes(notice) || this.wanted.get(name) !== entry || entry.child !== child) continue;
        entry.notices.push(notice);
        this.log(`${name}: ${notice}`);
      }
    });
    // A failed spawn (sbx missing from PATH) emits 'error' and maybe no 'close'; a process that ran
    // emits 'close' and maybe 'error' too. Either ends this B once, and an unheard 'error' would be
    // thrown and take the plugin's process down.
    let ended = false;
    const end = (reason: string) => {
      if (ended) return;
      ended = true;
      if (this.wanted.get(name) !== entry || entry.child !== child) return;
      entry.child = null;
      entry.failures = Date.now() - started > 60_000 ? 1 : entry.failures + 1;
      const delay = Math.min(30_000, 1000 * 2 ** (entry.failures - 1));
      const why = stderr ? `: ${stderr.trim().slice(-300)}` : "";
      entry.lastExit = `B ${reason}${why}`;
      this.log(`${name}: B ${reason}, restarting in ${delay / 1000} s${why}`);
      entry.timer = setTimeout(() => {
        entry.timer = null;
        this.launch(name);
      }, delay);
    };
    child.on("error", (error) => end(`could not run (${error.message})`));
    // `close`, not `exit`: the last of B's stderr (why it ended) may still be on its way.
    child.on("close", (code) => end(`exited (code ${code ?? "signal"})`));
  }
}
