import { z } from "zod";

/**
 * How a sandbox host gets its workspace folder, fixed for its life:
 * - `clone`: the plugin's staging clone (tracked files and history), which sbx clones again into the
 *   VM (`sbx create --clone`). Untracked files such as `.env` stay on this host.
 * - `direct`: the folder itself, mounted read-write at its own path. The agents see everything in
 *   it and change it in place.
 * - `work`: a project's repositories (`shared/projects.ts`), each cloned in the VM at
 *   `/workspaces/<name>` from a clean copy the plugin keeps (its mirror), in a work folder of the
 *   plugin's that the VM writes and Recreate keeps.
 */
export const WORKSPACE_MODES = ["clone", "direct", "work"] as const;
export const workspaceModeSchema = z.enum(WORKSPACE_MODES);
export type WorkspaceMode = z.infer<typeof workspaceModeSchema>;

/** The modes of one source folder, the ones a template keeps: it never stores the work mode or a project. */
export const SOURCE_MODES = ["clone", "direct"] as const;
export const sourceModeSchema = z.enum(SOURCE_MODES);
export type SourceMode = z.infer<typeof sourceModeSchema>;

/** Where a work-folder sandbox's clones are, in the VM: its work folder, mounted again here. */
export const GUEST_WORKSPACES = "/workspaces";
/** Where a work-folder sandbox's mirrors are mounted read-only in the VM (`<name>.git` each). */
export const GUEST_SOURCES = "/run/paseo-sbx/sources";

/**
 * An extra folder as asked for: a host path, the path in the sandbox (the host path when omitted)
 * and whether the VM may only read it (omitted: false, the VM may write and delete in it, as sbx
 * mounts a folder without `:ro`). sbx always mounts extras directly, in both modes.
 */
export const mountInputSchema = z.object({
  path: z.string().min(1),
  target: z.string().min(1).optional(),
  readOnly: z.boolean().optional(),
});
export type MountInput = z.infer<typeof mountInputSchema>;

/** An extra folder as a host record keeps it: the canonical host path and the normalised target (null: the host path). */
export const hostMountSchema = z.object({
  path: z.string(),
  target: z.string().nullable().default(null),
  readOnly: z.boolean().default(false),
});
export type HostMount = z.infer<typeof hostMountSchema>;

/** The git folder of an extra folder that is a worktree (or submodule), mounted with it at its own path. */
export const gitDirMountSchema = z.object({
  path: z.string(),
  readOnly: z.boolean().default(false),
});
export type GitDirMount = z.infer<typeof gitDirMountSchema>;

/** The VM user's home: kits install the agents there. */
export const GUEST_HOME = "/home/agent";
/** B's home in the VM, which its setup empties on every create and Recreate (`prepareGuest`). */
export const GUEST_PASEO_HOME = `${GUEST_HOME}/.paseo`;
/** Where sbx mounts the source of a clone-mode sandbox, read-only. */
export const CLONE_SOURCE = "/run/sandbox/source";
/**
 * The agents' shared skills folders, where the plugin mounted a sandbox's chosen skills read-only
 * before per-agent profiles (`skillsMount: "shared"`, `server/hosts/skills.ts`): Claude Code reads
 * `.claude/skills`; Codex, Pi and Antigravity all read `.agents/skills`, so whatever is there reaches
 * the three of them. A per-agent VM mounts nothing at either.
 */
export const GUEST_SKILL_DIRS = [`${GUEST_HOME}/.claude/skills`, `${GUEST_HOME}/.agents/skills`] as const;

/**
 * Where a per-agent VM (`skillsMount: "per-agent"`) gets its profiles folder, read-only: one
 * subfolder per agent (`<agent>/skills`), which B's launch links where that agent reads skills.
 */
export const GUEST_PROFILES = `${GUEST_HOME}/.paseo-sbx/profiles`;

/**
 * Where each agent reads its own skills, measured with sbx 0.55 (spike S8): B's launch makes each a
 * symlink to `GUEST_PROFILES/<agent>/skills`. Codex keeps `.system` in `~/.codex/skills`, which it
 * scans recursively, so it gets a folder inside it; Antigravity ignores a nested link, so its whole
 * folder is the link. An agent missing here gets no skills in a per-agent VM.
 */
export const AGENT_SKILL_LINKS: Readonly<Record<string, string>> = {
  claude: `${GUEST_HOME}/.claude/skills`,
  codex: `${GUEST_HOME}/.codex/skills/paseo-sbx`,
  antigravity: `${GUEST_HOME}/.gemini/config/skills`,
  pi: `${GUEST_HOME}/.pi/agent/skills`,
};

/**
 * Where each agent reads the user's rules, measured with sbx 0.55 (spike S8). B's launch links each
 * to the agent's rules in the profiles mount (`GUEST_PROFILES/<agent>/<from>`): Claude Code reads a
 * folder of rule files; Antigravity and Pi one instructions file (sbx makes neither), which the
 * plugin writes as the agent's rules one after another (`RULES_FILE`). Codex has neither: its rules go
 * in a block of `CODEX_AGENTS_FILE` (`CODEX_RULES_START`).
 */
export const AGENT_RULE_LINKS: Readonly<Record<string, { path: string; kind: "folder" | "file" }>> = {
  claude: { path: `${GUEST_HOME}/.claude/rules`, kind: "folder" },
  antigravity: { path: `${GUEST_HOME}/.gemini/GEMINI.md`, kind: "file" },
  pi: { path: `${GUEST_HOME}/.pi/agent/APPEND_SYSTEM.md`, kind: "file" },
};
/** An agent's rules, one after another, in its folder of the profiles mount. */
export const RULES_FILE = "RULES.md";
/** Claude Code's rules: a folder of files, in its folder of the profiles mount. */
export const RULES_FOLDER = "rules";
/** Codex's own instructions, where sbx writes its guidance and the plugin a block with Codex's rules. */
export const CODEX_AGENTS_FILE = `${GUEST_HOME}/.codex/AGENTS.md`;
export const CODEX_RULES_START = "<!-- paseo-sbx:rules start -->";
export const CODEX_RULES_END = "<!-- paseo-sbx:rules end -->";

/** Paths in the VM the plugin keeps for skills and rules: an extra folder there would hide them. */
export const GUEST_SKILL_PATHS: readonly string[] = [
  ...new Set([...GUEST_SKILL_DIRS, GUEST_PROFILES, ...Object.values(AGENT_SKILL_LINKS), ...Object.values(AGENT_RULE_LINKS).map((link) => link.path)]),
];

/** `path` is `parent` or inside it (both normalised absolute POSIX paths). */
export function isInside(path: string, parent: string): boolean {
  return path === parent || path.startsWith(parent === "/" ? "/" : `${parent}/`);
}

/** One path is the other, or inside it. */
export function overlaps(a: string, b: string): boolean {
  return isInside(a, b) || isInside(b, a);
}

/**
 * A path in the sandbox as sbx takes it, normalised (`.` and repeated or trailing slashes dropped,
 * so it matches what `sbx inspect` reports), or why it cannot be one. Pure, so the UI can show the
 * reason as the user types; the server checks it again, and so does sbx.
 */
export function checkTarget(raw: string): { target: string } | { error: string } {
  if (raw.includes("\0")) return { error: "has a NUL byte" };
  if (!raw.startsWith("/")) return { error: "must be an absolute path (starting with /)" };
  // sbx reads `PATH:TARGET[:ro]`: a colon would split it.
  if (raw.includes(":")) return { error: "cannot have a colon" };
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) return { error: "cannot have .." };
  const target = `/${parts.join("/")}`;
  if (target === "/") return { error: "cannot be /" };
  if (isInside(GUEST_HOME, target)) return { error: `cannot be ${GUEST_HOME} or a folder above it: the agents are installed there` };
  if (isInside(target, GUEST_PASEO_HOME)) return { error: `cannot be inside ${GUEST_PASEO_HOME}: Paseo's setup in the VM empties it` };
  if (overlaps(target, CLONE_SOURCE)) return { error: `cannot overlap ${CLONE_SOURCE}, where sbx mounts a clone's source` };
  const skills = GUEST_SKILL_PATHS.find((dir) => overlaps(target, dir));
  if (skills) return { error: `cannot overlap ${skills}, where the sandbox's skills or rules are mounted or linked` };
  return { target };
}

/** The last segment of a path (trailing slashes ignored). */
function lastSegment(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

/**
 * A host's title, wherever it is shown (B's workspace, the host lists, dialogs): `<folder>/<branch>`,
 * or the folder alone when there is no branch (direct mode outside git or on a detached HEAD).
 */
export function hostTitle(source: string, branch: string | null): string {
  return branch ? `${lastSegment(source)}/${branch}` : lastSegment(source);
}

/** An extra folder in one line: host path, its path in the sandbox when another, and its mode. */
export function mountLine(mount: { path: string; target?: string | null; readOnly?: boolean }): string {
  const target = mount.target && mount.target !== mount.path ? ` → ${mount.target}` : "";
  return `${mount.path}${target} · ${mount.readOnly ? "read-only" : "read-write"}`;
}
