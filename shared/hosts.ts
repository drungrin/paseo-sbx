import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { accessEntrySchema, accessMapSchema, accessModeSchema } from "./access";
import { AGENT_ID, DEFAULT_MIX, knownMix } from "./catalog";
import { confirmedDownloadsSchema } from "./downloads";
import { MCP_NAME_PATTERN } from "./mcp";
import { agentProfileSchema, skillsMountSchema } from "./profiles";
import { PROJECT_ID, REPO_NAME_PATTERN, workProjectSchema } from "./projects";
import { RULE_MAX_BYTES, RULE_NAME_PATTERN } from "./rules";
import { SKILL_NAME_PATTERN } from "./skills";
import { gitDirMountSchema, hostMountSchema, mountInputSchema, sourceModeSchema, workspaceModeSchema } from "./workspace";

/**
 * A sandbox host: one Docker Sandboxes microVM running its own Paseo daemon (host B), registered on
 * this daemon (host A) as a connected host. Recorded on the host side only. `serverId` is the one
 * field that comes from B, which reports it: treat it as untrusted, never as an identity.
 */
/** A template's id (`templates/<id>.json`), made by the plugin. */
export const TEMPLATE_ID = /^t-[a-z0-9]{6,32}$/;

/** Recreate's first step: until it ends, the VM, with its commits and uncommitted work, is still there. */
export const CAPTURING_COMMITS = "Bringing in the VM's commits";

/** The step a cancelled creation shows while it undoes what it did. */
export const CANCELLING = "Cancelling: removing what was created";

/** A context explicitly selected in the named kubeconfig (a path or KUBECONFIG path list). */
export const kubeAccessSchema = z.object({ context: z.string().min(1), file: z.string().min(1) });
export type KubeAccess = z.infer<typeof kubeAccessSchema>;
const kubeSelectionSchema = kubeAccessSchema.extend({ ticket: z.string().min(1) });
export type KubeSelection = z.infer<typeof kubeSelectionSchema>;

export const hostRecordSchema = z.object({
  /** sbx sandbox name. */
  name: z.string(),
  /**
   * The repository or worktree the user picked, on the host (its top folder); in direct mode, the
   * folder the VM mounts, which need not be a repository; in work mode, the source of the repository
   * B opens (`openRepo`).
   */
  source: z.string(),
  /**
   * The settings key of its repository (`repositoryKey`), shared by every worktree of it: its
   * network rules and MCP servers live under it. Null on hosts created before it was recorded,
   * worked out from `source` then. Work mode: `openRepo`'s (each repository's is in `project`).
   */
  repository: z.string().nullable().default(null),
  /**
   * Clone mode: the branch the clone is on (the new branch when one was asked for, else the base
   * branch). Direct mode: the branch checked out in the folder at creation, null outside git or
   * on a detached HEAD. Work mode: `openRepo`'s clone's.
   */
  branch: z.string().nullable(),
  /**
   * Work mode: its project's repositories as created (`shared/projects.ts`), each cloned in the VM at
   * `/workspaces/<name>` from its mirror. The set is fixed for the host's life. Null in the other modes.
   */
  project: workProjectSchema.nullable().default(null),
  /** Work mode: its work folder on this host (`hosts/work/<vm>`), mounted at its own path and at `/workspaces`. */
  workFolder: z.string().nullable().default(null),
  /** Work mode: the repository B opens, at `/workspaces/<openRepo>` (creation, Recreate, Start of an archived host). */
  openRepo: z.string().nullable().default(null),
  /** How the VM gets the workspace (`shared/workspace.ts`); fixed for the host's life. */
  mode: workspaceModeSchema.default("clone"),
  /** Clone mode: the host-side staging clone given to `sbx create --clone` (tracked files and history). Null in direct mode. */
  staging: z.string().nullable(),
  /** Extra folders mounted directly in the VM, as checked at creation or the last Recreate. */
  mounts: z.array(hostMountSchema).default([]),
  /**
   * Direct mode: the repository's git folder outside the workspace (a worktree's), found on this host
   * at creation and kept, never read again from the folder the VM writes. Mounted read-write at its
   * own path unless an extra folder already mounts it so.
   */
  gitDir: z.string().nullable().default(null),
  /**
   * The git folders of extra folders that are worktrees (or submodules), found on this host at
   * creation or the last Recreate: each mounted at its own path, read-only when every extra that
   * needs it is. Left out when the workspace, its git folder or an extra already mounts it so.
   */
  extraGitDirs: z.array(gitDirMountSchema).default([]),
  /** Host loopback port B is published on. */
  port: z.number().int(),
  /** Connected-host registration on this daemon, once added. */
  registrationId: z.string().nullable(),
  /** B's server id, once it came online, as B reports it (untrusted). */
  serverId: z.string().nullable(),
  /**
   * Hosts made before the host front: the placeholder sbx's proxy swapped for the gateway token
   * (sbx 0.54; 0.55 and later substitute only over HTTPS), the `ANTHROPIC_BASE_URL` B's agents got,
   * and the network rule to the gateway. Null on hosts made since; Recreate moves a host to the front.
   */
  gatewayPlaceholder: z.string().nullable().default(null),
  gatewayBaseUrl: z.string().nullable().default(null),
  gatewayRule: z.string().nullable().default(null),
  /**
   * The workload the VM runs (`docker.io/sbx/shell:<tag>@<digest>`). Null on hosts created before
   * the catalog: they run sbx's `claude` workload, with Claude only ("Claude (old base)").
   */
  workload: z.string().nullable().default(null),
  /** The agents' mixins its VM was made with (creation or Recreate), as the catalog pinned them then. Never changed in place. */
  mix: z.array(z.object({ id: z.string(), ref: z.string(), version: z.string() })).default([]),
  /**
   * Which agents of its mix B offers, decided when its VM was made (creation or Recreate): on with a
   * credential (or, for Claude, the gateway), else off, with why.
   */
  agents: z.array(z.object({ id: z.string(), enabled: z.boolean(), reason: z.string().nullable() })).default([]),
  /**
   * The VM's memory and CPUs as asked at creation (null: sbx's default), which Recreate keeps. A null
   * becomes what `sbx ls` reported at the host's first Recreate, whenever the host was created.
   */
  memoryMiB: z.number().int().nullable().default(null),
  cpus: z.number().int().nullable().default(null),
  /**
   * The host's front (`server/hosts/host-front.ts`), when its VM was made with the Host gateway or
   * Kubernetes: the loopback port it listens on (held like `ports`) and the network rule letting
   * only this VM reach it. Its key stays in a file of its own on this host (and in the VM). Recreate
   * keeps the port and makes a new key.
   */
  front: z.object({ port: z.number().int(), rule: z.string() }).nullable().default(null),
  /**
   * The front's injection routes (`/r/<name>`): the Host gateway, from the Claude settings on this
   * host, and each agent's endpoint reached through the front (named after the agent).
   */
  routes: z.array(z.object({ name: z.string(), kind: z.enum(["claude-gateway", "endpoint"]) })).default([]),
  /**
   * How each agent of its mix reaches its model (`shared/access.ts`), decided when its VM was made:
   * the mode, an endpoint's URL and options, and where its token lives, never the token. Records
   * from before it get it worked out on read (`derivedAccess`).
   */
  access: z.array(accessEntrySchema).default([]),
  /** Its VM was made with Kubernetes, served on the front. */
  kube: z.boolean().default(false),
  /** Explicit grant for this sandbox; old unscoped records have none, even if they have a front. */
  kubeAccess: kubeAccessSchema.nullable().default(null),
  /** Host-only proof of the grant's definition, keyed by that front's token. Never sent by RPC. */
  kubeBinding: z.string().optional(),
  /**
   * MCP servers this sandbox is to have, from the registry of the sandbox-host instance: chosen at
   * creation (or the repository's pre-selection, `hostMcp`) and changed in its MCP tab. Each sandbox
   * has its own: nothing else changes it.
   */
  mcp: z.array(z.string()).default([]),
  /**
   * MCP servers its gateway has now, as the plugin loaded them (its fixed set, then each load and
   * unload): the plugin brings it to `mcp` and retries after a failure. Records from before it copy
   * `mcp` (`upgradeRecord`).
   */
  mcpLoaded: z.array(z.string()).default([]),
  /**
   * Skills from the library (sbx's skills store of the sandbox-host instance) this sandbox has: every
   * skill of its agents' profiles (`profiles`), kept so that the library and the templates see who
   * uses a skill. Null on hosts made before per-sandbox skills: their VM mounts the whole store, until
   * a Recreate gives them their own folders.
   */
  skills: z.array(z.string()).nullable().default(null),
  /**
   * Each agent's profile (`shared/profiles.ts`): the skills that agent alone gets. Null on hosts made
   * before profiles, where every agent has `skills` (`profilesOf`); written for every agent once one
   * is edited, at creation and at Recreate.
   */
  profiles: z.array(agentProfileSchema).nullable().default(null),
  /**
   * How its VM delivers skills, fixed when the VM is made: `shared` (hosts made before profiles: one
   * folder for every agent) until a Recreate makes it `per-agent` (`shared/profiles.ts`).
   */
  skillsMount: skillsMountSchema.default("shared"),
  /**
   * The template it was created from (`hosts.create`'s `template`), as it was named then; null when
   * none. A copy: later changes to the template change nothing here.
   */
  template: z.object({ id: z.string(), name: z.string() }).nullable().default(null),
  /**
   * Ports of the VM published on this host's loopback for web apps (B's own is `port`), as of the
   * last publish, unpublish or Stop. Kept while the host is stopped so that no other host takes
   * them, and published again on Start if sbx did not bring them back.
   */
  ports: z.array(z.object({ hostPort: z.number().int(), sandboxPort: z.number().int() })).default([]),
  /**
   * active: VM and B running. stopped: VM stopped, registration disabled, B's workspaces kept
   * (Start). archived: stopped because every workspace on B was archived (Start opens the clone's
   * workspace again, which B brings back with its agents' history). failed: a creation, Recreate or
   * removal that could not finish (Remove, or Recreate while its staging clone is there).
   */
  state: z.enum(["provisioning", "active", "stopped", "archived", "failed"]),
  /** What a creation (or Recreate) is doing now; only meaningful while provisioning. */
  step: z.string().nullable().default(null),
  /**
   * A Recreate is under way or did not finish: a failed host with it is rebuilt by Recreate again
   * (its staging clone holds the VM's commits); one a creation or Remove left failed is not.
   */
  recreating: z.boolean().default(false),
  /** The workspace the creation opened on B. */
  workspaceId: z.string().nullable().default(null),
  error: z.string().nullable(),
  createdAt: z.number(),
});
export type HostRecord = z.infer<typeof hostRecordSchema>;

/** The agents Recreate, and turning a host into a template, start from: its own (Claude for an old-base host), those still offered. */
export function startingMix(record: Pick<HostRecord, "workload" | "mix">): string[] {
  const own = record.workload ? knownMix(record.mix.map((entry) => entry.id)) : ["claude"];
  return own.length > 0 ? own : [...DEFAULT_MIX];
}

/** Whether a settings key is a repository key (`git:` or `dir:`), rather than a path (settings before version 5). */
export function isRepositoryKey(key: string): boolean {
  return key.startsWith("git:") || key.startsWith("dir:");
}

/** The folder a repository key stands for, for display: the main worktree, or the path itself. */
export function repositoryRoot(key: string): string {
  const path = key.slice(4);
  if (key.startsWith("git:") && /\/\.git$/.test(path)) return path.slice(0, -"/.git".length);
  return path;
}

const operationViewSchema = z.object({
  id: z.string(),
  kind: z.string(),
  target: z.string(),
  status: z.enum(["running", "done", "failed"]),
  error: z.string().nullable(),
  result: z.json().nullable(),
  startedAt: z.number(),
});

/**
 * An agent's profile as `hosts.create`, `hosts.recreate` and the templates take it: a field left out
 * comes from elsewhere (the sandbox's skills, the template's profile, the recorded one; no rules and
 * MCP on for a new one).
 */
export const profileInputSchema = z.object({
  id: z.string().regex(AGENT_ID),
  skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).optional(),
  /** Rules from the rules library (`hosts.rules-library`). */
  rules: z.array(z.string().regex(RULE_NAME_PATTERN)).optional(),
  /** Whether it gets the sandbox's MCP servers (all or none: one gateway serves them). */
  mcp: z.boolean().optional(),
});

export const createHostRpc = defineRpc({
  name: "hosts.create",
  input: z.object({
    /** Absolute path of a git repository or worktree on the host; in direct mode, any folder. Not in work mode, which takes `project`. */
    source: z.string().min(1).optional(),
    /** Clone (the default, as before), direct or work (`shared/workspace.ts`); work when omitted with a `project`. */
    mode: workspaceModeSchema.optional(),
    /** Clone mode only: the branch to start from; the source's current branch when omitted. */
    branch: z.string().min(1).optional(),
    /**
     * Clone and work modes: a new branch cut from the base in the sandbox's clone (work mode: in every
     * repository's); the source repositories are not touched.
     */
    newBranch: z.string().min(1).optional(),
    /** Work mode: the project (`projects.list`) whose repositories the sandbox gets. */
    project: z.string().regex(PROJECT_ID).optional(),
    /** Work mode: each repository's base branch by its name; one left out starts from the project's. */
    branches: z.record(z.string().regex(REPO_NAME_PATTERN), z.string().min(1)).optional(),
    /** Work mode: the repository B opens (`/workspaces/<name>`); the project's first when omitted. */
    openRepo: z.string().regex(REPO_NAME_PATTERN).optional(),
    /** Extra folders mounted directly in the VM, in both modes; none when omitted. */
    mounts: z.array(mountInputSchema).optional(),
    /** Null: sbx's default (with a template: rather than the template's). */
    memoryMiB: z.number().int().min(512).nullable().optional(),
    /** 0, null or omitted: sbx's default (with a template, omitted is the template's). */
    cpus: z.number().int().min(0).nullable().optional(),
    /** Catalog ids of the agents it gets (`shared/catalog.ts`); at least one. Omitted: Claude. */
    agents: z.array(z.string().regex(AGENT_ID)).min(1).optional(),
    /**
     * One context selected for this sandbox, with a fresh selection ticket; omitted or null means no
     * Kubernetes. With a template that pre-selects a context, omitting it is refused: select it again
     * (the ticket proves the user chose it now) or pass null.
     */
    kubeAccess: kubeSelectionSchema.nullable().optional(),
    /**
     * Secrets for this sandbox only, stored before the VM is created so its agents start with them.
     * Any service sbx keeps secrets for (`SECRET_SERVICES`), one value each; the values go to sbx
     * through stdin. With a template: merged over its secrets by service; null drops its secrets.
     */
    secrets: z.array(z.object({ service: z.string(), value: z.string().min(1) })).nullable().optional(),
    /**
     * How each agent reaches its model, by catalog id (`shared/access.ts`). An agent left out (or
     * no map at all) gets what it got before endpoints existed: Claude the Host gateway when the
     * Claude settings have one, else its key; Codex the ChatGPT sign-in when the instance has one,
     * else its key; every other agent its key.
     */
    access: accessMapSchema.optional(),
    /**
     * MCP servers it is to have (registered names). Omitted: its repository's pre-selection
     * (`hostMcp` in the plugin settings), keeping only the registered ones. Resolved once, here.
     */
    mcp: z.array(z.string().regex(MCP_NAME_PATTERN)).optional(),
    /**
     * Skills of the library it gets (`hosts.skills-library`): every agent's, unless `profiles` says
     * otherwise for one. Omitted: every skill the library has now.
     */
    skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).optional(),
    /**
     * Some agents' profiles (`shared/profiles.ts`): their skills, rules and MCP; a field left out gets
     * `skills`, no rules and MCP on (or, from a template, the template's for that agent).
     */
    profiles: z.array(profileInputSchema).optional(),
    /**
     * A template (`templates.list`) to start from. A field left out comes from it: agents, access,
     * secrets, skills, MCP, memory and CPUs, workspace mode and extra folders. `null` or `[]` clears
     * memory, CPUs, skills, MCP, extra folders and Kubernetes; `access` and `secrets` are merged by
     * agent and by service instead, what is given winning (`secrets: null` drops the template's
     * secrets; an agent left out of `agents` drops its access). Profiles, field by field: an agent's
     * given here wins, else (skills) `skills` given here, else the template's profile for it, else
     * every skill and rule the template has. A rule of the template no longer in the library refuses
     * the creation, named. A token or secret value not given
     * comes from the template's credentials (a token only for the same URL), and one the template
     * lacks is refused, named. A skill or MCP server of the template that
     * is gone refuses the creation, named. Kubernetes: see `kubeAccess`.
     */
    template: z.string().regex(TEMPLATE_ID).optional(),
    /**
     * The images the user agreed to download (`hosts.downloads`). The creation is refused, before
     * anything is made, if it would download one that is not here.
     */
    confirmedDownloads: confirmedDownloadsSchema,
  }),
  output: operationViewSchema,
});

/**
 * What New sandbox workspace shows about the agents' credentials: whether this host's Claude
 * settings have a gateway (Claude's credential then), and the global secrets of the sandbox-host
 * instance by service. Names only.
 */
export const agentCredentialsRpc = defineRpc({
  name: "hosts.agent-credentials",
  input: z.object({}),
  output: z.object({
    gateway: z.boolean(),
    /** Why the Claude settings could not be read: a host with Claude cannot be created until fixed. */
    gatewayError: z.string().nullable(),
    /** The global secrets' services; null when they could not be listed (`globalError`). */
    global: z.array(z.string()).nullable(),
    /** Those of them that are a sign-in (ChatGPT for `openai`) rather than a key; null with `global`. */
    signIns: z.array(z.string()).nullable(),
    globalError: z.string().nullable(),
    /**
     * Each catalog agent's access modes on this instance now, in the card's order: whether each can
     * be chosen (and why not), and the mode an agent left out of `access` gets.
     */
    agents: z.array(
      z.object({
        id: z.string(),
        modes: z.array(z.object({ mode: accessModeSchema, available: z.boolean(), reason: z.string().nullable() })),
        defaultMode: accessModeSchema.nullable(),
      }),
    ),
  }),
});

/**
 * A host as `hosts.list` gives it: `creating`, a creation runs in this process now (Cancel applies;
 * otherwise Remove does); `repository`, its repository key, worked out when the record has none
 * (null while git cannot tell).
 */
const listedHostSchema = hostRecordSchema.omit({ kubeBinding: true }).extend({
  creating: z.boolean(),
  repository: z.string().nullable(),
  kubeReselectionRequired: z.boolean(),
});
export type ListedHost = z.infer<typeof listedHostSchema>;

export const listHostsRpc = defineRpc({
  name: "hosts.list",
  input: z.object({}),
  output: z.object({ hosts: z.array(listedHostSchema) }),
});

/** Starts a stopped or archived sandbox host; an archived one has its clone's workspace opened again. */
export const startHostRpc = defineRpc({
  name: "hosts.start",
  input: z.object({ name: z.string() }),
  output: operationViewSchema,
});

/** Stops a sandbox host's VM and disables its registration; its workspaces and clone stay. */
export const stopHostRpc = defineRpc({
  name: "hosts.stop",
  input: z.object({ name: z.string() }),
  output: operationViewSchema,
});

/**
 * Called by the client while the New sandbox sidebar item is mounted (at mount, then every minute,
 * so a restarted plugin gets it back): hands this daemon's API to the plugin, which needs it to watch
 * the sandbox hosts' activity (stop idle ones, archive emptied ones).
 */
export const reconcileHostsRpc = defineRpc({
  name: "hosts.reconcile",
  input: z.object({}),
  output: z.object({ watching: z.boolean() }),
});

/**
 * Builds a sandbox host's VM again with these agents (its mix, now at the catalog's versions), keeping
 * its name, port, branch and staging clone (a work-folder host: its work folder and mirrors). In clone
 * mode the VM's commits are first brought into the staging clone, and nothing changes if that fails.
 * Lost: uncommitted work in the VM (a work-folder host keeps it: its work folder is mounted again,
 * nothing fetched), and B's agents and their history. The host's own secrets in sbx go with the old
 * VM; the new VM gets them again from the plugin's credentials copy of the host, `secrets` winning.
 */
export const recreateHostRpc = defineRpc({
  name: "hosts.recreate",
  input: z.object({
    name: z.string(),
    agents: z.array(z.string().regex(AGENT_ID)).min(1),
    /** Chosen context; null explicitly removes access, omission keeps the existing choice. */
    kubeAccess: kubeSelectionSchema.extend({ keep: z.boolean().optional() }).nullable().optional(),
    /**
     * Its own secrets: merged over the ones its credentials copy keeps, these winning. A secret sbx
     * has for the host that is neither kept nor given (set before the plugin kept a copy) refuses
     * the Recreate before anything changes, named.
     */
    secrets: z.array(z.object({ service: z.string(), value: z.string().min(1) })).optional(),
    /**
     * As in `hosts.create`. An agent left out keeps its recorded endpoint, with the token kept for
     * that URL; a host made before the copy needs an HTTPS endpoint's token (or a front endpoint's
     * no longer stored) again, and Recreate is refused before anything changes. Any other mode
     * follows the defaults of `hosts.create`.
     */
    access: accessMapSchema.optional(),
    /** Its extra folders from now on; omitted keeps the recorded ones (checked again). */
    mounts: z.array(mountInputSchema).optional(),
    /** Its MCP servers from now on (registered names); omitted keeps the recorded ones. */
    mcp: z.array(z.string().regex(MCP_NAME_PATTERN)).optional(),
    /**
     * Every agent's skills from now on, unless `profiles` says otherwise for one; omitted, each agent
     * keeps its own. A host made before per-sandbox skills (`skills: null`) gets every skill the
     * library has now, which is what it sees; Recreate is refused if the library cannot be read.
     */
    skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).optional(),
    /**
     * Some agents' profiles from now on: `skills`, `rules` and `mcp` (a field left out stays as
     * recorded), or `like` another agent's profile as recorded. An agent left out keeps its own (or
     * gets `skills` when given); an agent added and left out gets every skill and rule the sandbox
     * has, MCP on. A removed agent's profile goes. Recreate always moves the VM to per-agent skills
     * (`skillsMount`).
     */
    profiles: z
      .array(
        z.object({
          id: z.string().regex(AGENT_ID),
          skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).optional(),
          rules: z.array(z.string().regex(RULE_NAME_PATTERN)).optional(),
          mcp: z.boolean().optional(),
          like: z.string().regex(AGENT_ID).optional(),
        }),
      )
      .optional(),
    /** As in `hosts.create`: refused, before anything changes, if it would download an image not here. */
    confirmedDownloads: confirmedDownloadsSchema,
  }),
  output: operationViewSchema,
});

/** Stops a creation (or Recreate) that is still running; it undoes what it did, as a failed one does. */
export const cancelHostRpc = defineRpc({
  name: "hosts.cancel",
  input: z.object({ name: z.string() }),
  output: z.object({ cancelled: z.boolean() }),
});

/**
 * The branches a sandbox host can start from in a repository on this host. With `folders`, a folder
 * outside git (`git: false`) or a repository with no commit (no branches) is answered too, for
 * direct mode, instead of an error.
 */
export const hostBranchesRpc = defineRpc({
  name: "hosts.branches",
  input: z.object({ source: z.string().min(1), folders: z.boolean().optional() }),
  output: z.object({
    root: z.string(),
    /** A git repository; false only with `folders`. */
    git: z.boolean(),
    /**
     * Its git folder is outside it (a non-main worktree, a submodule): mounted as an extra folder,
     * git does not work in it unless that folder is mounted too. Answered with `folders` only
     * (false without it, as the UI before direct mode never asks).
     */
    gitDirOutside: z.boolean(),
    /** `source` is `root` itself (symlinks followed): an extra there gets that git folder mounted with it. Answered with `folders` only. */
    top: z.boolean().default(false),
    /** Its settings key (`repositoryKey`): where the agents last chosen for it are kept. */
    repository: z.string(),
    current: z.string().nullable(),
    branches: z.array(z.string()),
    /** Tracked files with uncommitted changes: they stay out of a clone. 0 with `folders`, which does not count them. */
    uncommitted: z.number(),
  }),
});

const ruleSchema = z.object({ resource: z.string(), source: z.enum(["kit", "gateway", "front", "endpoint", "repository"]) });

/**
 * A sandbox host's network: the allow rules sbx applies to it (by source) and what it tried to
 * reach and was refused. The repository's rules themselves live in the plugin settings
 * (`hostNetwork`, keyed by the record's `repository`); changing them there reaches its sandboxes.
 */
export const hostNetworkRpc = defineRpc({
  name: "hosts.network",
  input: z.object({ name: z.string() }),
  output: z.object({
    source: z.string(),
    rules: z.array(ruleSchema),
    blocked: z.array(z.object({ host: z.string(), count: z.number(), lastSeen: z.string().nullable(), reason: z.string() })),
    /** Why the repository's rules could not be applied to this host last time, until they are. */
    applyError: z.string().nullable(),
  }),
});

/** Whether a sandbox host may reach a destination now, as sbx's policy decides. */
export const checkHostAccessRpc = defineRpc({
  name: "hosts.check-access",
  input: z.object({ name: z.string(), target: z.string().min(1) }),
  output: z.object({ target: z.string(), allowed: z.boolean(), reason: z.string() }),
});

/**
 * Work mode: brings the VM's branches of every repository into its mirror on this host, under
 * `refs/remotes/sandbox/` (forced: amend and rebase in the VM are followed; a branch deleted there
 * goes). Only on a running host, in its operation queue: a stopped one is refused (Start it first). The
 * result has, per repository, the command that brings them into the user's repository
 * (`workFetchCommand`).
 */
export const fetchWorkCommitsRpc = defineRpc({
  name: "hosts.fetch-commits",
  input: z.object({ name: z.string() }),
  output: operationViewSchema,
});

export const removeHostRpc = defineRpc({
  name: "hosts.remove",
  input: z.object({ name: z.string() }),
  output: operationViewSchema,
});

/**
 * The sandbox instance's own Docker sign-in, by Docker's device flow: open `url` on any device and
 * confirm `code` there. `state` follows it to the end.
 */
export const dockerSignInViewSchema = z.object({
  id: z.string(),
  state: z.enum(["waiting", "done", "failed", "cancelled"]),
  url: z.string().nullable(),
  code: z.string().nullable(),
  error: z.string().nullable(),
});
export type DockerSignInView = z.infer<typeof dockerSignInViewSchema>;

/** Whether the sandbox instance is signed in to Docker (null: sbx could not tell, see `problem`). */
export const dockerStatusRpc = defineRpc({
  name: "hosts.docker-status",
  input: z.object({}),
  output: z.object({
    signedIn: z.boolean().nullable(),
    problem: z.string().nullable(),
    signIn: dockerSignInViewSchema.nullable(),
    /** The sbx on this host's PATH, against the versions this release was validated with (`shared/sbx-version.ts`). */
    sbx: z.object({ version: z.string().nullable(), state: z.enum(["validated", "unvalidated", "unsupported", "unknown"]) }),
  }),
});

/** Starts the sandbox instance's Docker sign-in, or returns the one under way. */
export const dockerSignInRpc = defineRpc({
  name: "hosts.docker-sign-in",
  input: z.object({}),
  output: dockerSignInViewSchema,
});

export const dockerSignInCancelRpc = defineRpc({
  name: "hosts.docker-sign-in-cancel",
  input: z.object({}),
  output: z.object({ cancelled: z.boolean() }),
});

/**
 * The sandbox instance's ChatGPT sign-in for Codex: open `url`, sign in, then paste the address the
 * browser ends on (`hosts.chatgpt-sign-in-finish`). `state` follows it to the end.
 */
export const chatGptSignInViewSchema = z.object({
  id: z.string(),
  state: z.enum(["waiting", "done", "failed", "cancelled"]),
  url: z.string().nullable(),
  error: z.string().nullable(),
});
export type ChatGptSignInView = z.infer<typeof chatGptSignInViewSchema>;

/** The ChatGPT sign-in under way or the last one's outcome. */
export const chatGptSignInStatusRpc = defineRpc({
  name: "hosts.chatgpt-sign-in-status",
  input: z.object({}),
  output: z.object({ signIn: chatGptSignInViewSchema.nullable() }),
});

/** Starts the ChatGPT sign-in, or returns the one under way. Replaces a global OpenAI key once it completes. */
export const chatGptSignInRpc = defineRpc({
  name: "hosts.chatgpt-sign-in",
  input: z.object({}),
  output: chatGptSignInViewSchema,
});

/** Finishes the sign-in with the address the browser ended on (`http://localhost:1455/auth/callback?…`). */
export const chatGptSignInFinishRpc = defineRpc({
  name: "hosts.chatgpt-sign-in-finish",
  input: z.object({ address: z.string().max(8192) }),
  output: chatGptSignInViewSchema,
});

export const chatGptSignInCancelRpc = defineRpc({
  name: "hosts.chatgpt-sign-in-cancel",
  input: z.object({}),
  output: z.object({ cancelled: z.boolean() }),
});

/** Removes the instance's ChatGPT sign-in (its global `openai` credential), and refuses when that credential is an API key: new sandboxes then use an OpenAI API key. */
export const chatGptSignOutRpc = defineRpc({
  name: "hosts.chatgpt-sign-out",
  input: z.object({}),
  output: z.object({}),
});

const mcpServerSchema = z.object({
  name: z.string(),
  url: z.string().nullable(),
  /** sbx's status: "ready", "needs-auth", "needs-secret", or one it adds later. */
  status: z.string(),
  detail: z.string().nullable(),
  /** The command that fixes its status, as sbx names it, to run against the sandbox-host instance. */
  nextStep: z.string().nullable(),
  auth: z.enum(["none", "api-key", "oauth"]),
});
export type HostMcpServer = z.infer<typeof mcpServerSchema>;

/**
 * The MCP servers registered in the sandbox-host instance, and one host's: those it is to have
 * (`wanted`, its record's `mcp`) and those its gateway has (`loaded`). A repository's list in the
 * plugin settings (`hostMcp`) is only the pre-selection of its next sandbox.
 */
export const hostMcpRpc = defineRpc({
  name: "hosts.mcp",
  input: z.object({ name: z.string() }),
  output: z.object({
    source: z.string(),
    servers: z.array(mcpServerSchema),
    /** False when sbx's list itself could not be read: `servers` then says nothing about what is registered. */
    listed: z.boolean(),
    /** What sbx printed that the plugin could not read (its output format changed), if anything. */
    unrecognized: z.string().nullable(),
    /** The servers this host is to have. */
    wanted: z.array(z.string()),
    /** The servers its gateway has; they differ from `wanted` while a change is retried (`applyError`). */
    loaded: z.array(z.string()),
    /** Why its servers could not be applied last time, until they are. */
    applyError: z.string().nullable(),
    /** Environment that points `sbx` at the sandbox-host instance, for the commands the screen shows. */
    instanceEnv: z.string(),
  }),
});

/** Registers a remote MCP server in the sandbox-host instance (no sign-in: an OAuth one waits for it). */
export const addHostMcpRpc = defineRpc({
  name: "hosts.mcp-add",
  input: z.object({
    name: z.string(),
    url: z.string(),
    /** Sent in `header` on every request; the value goes to sbx's secret store only. */
    apiKey: z.object({ header: z.string(), value: z.string().min(1) }).nullable(),
  }),
  output: mcpServerSchema,
});

/** Removes a server from the sandbox-host instance; refused while a host is to have it or still has it, naming them. */
export const removeHostMcpRpc = defineRpc({
  name: "hosts.mcp-remove",
  input: z.object({ name: z.string() }),
  output: z.object({ removed: z.boolean() }),
});

/**
 * Chooses a host's MCP servers (registered names): recorded, then loaded and unloaded in its gateway
 * (`sbx mcp load/unload`, live, a stopped sandbox too). A step sbx refuses stays in `applyError` and
 * is retried at plugin start.
 */
export const setHostMcpRpc = defineRpc({
  name: "hosts.mcp-set",
  input: z.object({ name: z.string(), servers: z.array(z.string().regex(MCP_NAME_PATTERN)) }),
  output: z.object({ wanted: z.array(z.string()), loaded: z.array(z.string()), applyError: z.string().nullable() }),
});

/**
 * The MCP servers registered in the sandbox-host instance, with no host: the MCP servers tab of
 * Sandbox hosts and New sandbox's choice. Who uses each is in `hosts.list` and `templates.list`.
 */
export const mcpRegistryRpc = defineRpc({
  name: "hosts.mcp-registry",
  input: z.object({}),
  output: z.object({
    servers: z.array(mcpServerSchema),
    /** False when sbx's list itself could not be read: `servers` then says nothing about what is registered. */
    listed: z.boolean(),
    /** What sbx printed that the plugin could not read, if anything. */
    unrecognized: z.string().nullable(),
    /** Environment that points `sbx` at the sandbox-host instance, for the commands the screen shows. */
    instanceEnv: z.string(),
  }),
});

const hostRefSchema = z.object({ name: z.string(), title: z.string() });
const templateRefSchema = z.object({ id: z.string(), name: z.string() });

/**
 * The skills library: sbx's skills store of the sandbox-host instance (`sbx skills`), each skill with
 * the hosts that chose it. `error` says why it could not be read (sbx's output changed, say); the
 * list then says nothing.
 */
export const skillsLibraryRpc = defineRpc({
  name: "hosts.skills-library",
  input: z.object({}),
  output: z.object({
    store: z.string().nullable(),
    /** Each skill with the hosts that chose it and the templates that have it. */
    skills: z.array(z.object({ name: z.string(), hosts: z.array(hostRefSchema), templates: z.array(templateRefSchema) })),
    error: z.string().nullable(),
    /** Environment that points `sbx` at the sandbox-host instance, for the commands the screen shows. */
    instanceEnv: z.string(),
  }),
});

/**
 * Adds skills from a git repository (GitHub `owner/repository` or a remote git URL; sbx refuses
 * local paths) to the library: all it has, or the ones named. `replace` replaces skills of the same
 * name. The copies of the hosts that have them are refreshed.
 */
export const addSkillsRpc = defineRpc({
  name: "hosts.skills-add",
  input: z.object({
    repository: z.string().min(1),
    skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).optional(),
    replace: z.boolean().optional(),
  }),
  output: operationViewSchema,
});

/** Imports this host's own skills (`~/.agents/skills`, `~/.claude/skills`, …) into the library; the hosts' copies are refreshed. */
export const importSkillsRpc = defineRpc({
  name: "hosts.skills-import",
  input: z.object({ replace: z.boolean().optional() }),
  output: operationViewSchema,
});

/** Updates skills added from repositories (all when none is named); the hosts' copies are refreshed. */
export const updateSkillsRpc = defineRpc({
  name: "hosts.skills-update",
  input: z.object({ skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).optional() }),
  output: operationViewSchema,
});

/** Removes a skill from the library; refused while a host has it chosen, naming them. */
export const removeSkillRpc = defineRpc({
  name: "hosts.skills-remove",
  input: z.object({ skill: z.string().regex(SKILL_NAME_PATTERN) }),
  output: z.object({ removed: z.boolean() }),
});

/**
 * A host's skills: every skill it has (null for a host made before per-sandbox skills, which sees the
 * whole library until Recreated), each agent's (`profilesOf`; null with it), how its VM delivers
 * them, and why the last refresh of its copies failed, if it did.
 */
export const hostSkillsRpc = defineRpc({
  name: "hosts.host-skills",
  input: z.object({ name: z.string() }),
  output: z.object({
    skills: z.array(z.string()).nullable(),
    profiles: z.array(agentProfileSchema).nullable().default(null),
    skillsMount: skillsMountSchema.default("shared"),
    syncError: z.string().nullable(),
  }),
});

/**
 * Chooses a host's skills from the library: `skills` for every agent, `profiles` for some (only on a
 * per-agent VM: a shared one gives every agent the same folder, Recreate it first). Recorded, then
 * copied into or removed from its folders, which a running VM's agents see from their next session.
 * Refused for a host made before per-sandbox skills: Recreate it.
 */
export const setHostSkillsRpc = defineRpc({
  name: "hosts.skills-set",
  input: z
    .object({ name: z.string(), skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).optional(), profiles: z.array(z.object({ id: z.string().regex(AGENT_ID), skills: z.array(z.string().regex(SKILL_NAME_PATTERN)) })).optional() })
    .refine((input) => input.skills !== undefined || input.profiles !== undefined, { message: "give skills, profiles or both" }),
  output: z.object({
    skills: z.array(z.string()),
    profiles: z.array(agentProfileSchema).nullable().default(null),
    syncError: z.string().nullable(),
  }),
});

const ruleNameSchema = z.string().regex(RULE_NAME_PATTERN);

/**
 * The rules library: the plugin's own folder of agent rules (sbx has none), one Markdown file per
 * rule, named by its path without `.md`. Each rule with the hosts and templates that have it, and
 * whether it is conditional (a `paths:` frontmatter, which only Claude Code reads: the other agents
 * get it for every file).
 */
export const rulesLibraryRpc = defineRpc({
  name: "hosts.rules-library",
  input: z.object({}),
  output: z.object({
    /** The library's folder on this host. */
    folder: z.string(),
    rules: z.array(
      z.object({ name: z.string(), bytes: z.number(), conditional: z.boolean(), hosts: z.array(hostRefSchema), templates: z.array(templateRefSchema) }),
    ),
  }),
});

/** A rule's text. */
export const readRuleRpc = defineRpc({
  name: "hosts.rules-read",
  input: z.object({ name: ruleNameSchema }),
  output: z.object({ name: z.string(), text: z.string() }),
});

/**
 * Adds a rule to the library, or changes one (`replace`, else a name taken is refused). The hosts
 * that have it get the new text from their agents' next session.
 */
export const saveRuleRpc = defineRpc({
  name: "hosts.rules-save",
  input: z.object({
    name: ruleNameSchema,
    text: z.string().refine((text) => new TextEncoder().encode(text).length <= RULE_MAX_BYTES, `a rule is at most ${RULE_MAX_BYTES / 1024} KiB`),
    replace: z.boolean().optional(),
  }),
  output: z.object({ name: z.string(), syncErrors: z.array(z.object({ host: z.string(), error: z.string() })) }),
});

/**
 * Imports this host's own rules (Claude Code's `~/.claude/rules`, its folders kept) into the library.
 * A rule of the same name with another text is refused unless `replace`; the hosts that have a
 * replaced rule get it as with `hosts.rules-save`.
 */
export const importRulesRpc = defineRpc({
  name: "hosts.rules-import",
  input: z.object({ replace: z.boolean().optional() }),
  output: z.object({
    /** The folder read. */
    folder: z.string(),
    added: z.array(z.string()),
    replaced: z.array(z.string()),
    /** Already in the library with the same text. */
    unchanged: z.array(z.string()),
    /** Files not taken, each with why (not Markdown, a name the library cannot keep, too big, a link to nothing, a line of Codex's markers). */
    skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
    syncErrors: z.array(z.object({ host: z.string(), error: z.string() })),
  }),
});

/** Removes a rule from the library; refused while a host or a template has it, naming them. */
export const removeRuleRpc = defineRpc({
  name: "hosts.rules-remove",
  input: z.object({ name: ruleNameSchema }),
  output: z.object({ removed: z.boolean() }),
});

/**
 * A host's profiles (`profilesOf`: each agent's skills, rules and MCP), how its VM delivers skills
 * and rules (`skillsMount`: only a per-agent VM has rules), and why the last refresh of its rules or
 * the last change of an agent's MCP failed, if it did.
 */
export const hostProfilesRpc = defineRpc({
  name: "hosts.host-profiles",
  input: z.object({ name: z.string() }),
  output: z.object({
    profiles: z.array(agentProfileSchema).nullable(),
    skillsMount: skillsMountSchema,
    rulesError: z.string().nullable(),
    mcpError: z.string().nullable(),
  }),
});

/**
 * Chooses some agents' rules from the library. Only on a per-agent VM (a shared one has nowhere to
 * put them: Recreate it). Recorded, then its rules files follow; the agents read them from their next
 * session (Codex's, in its `AGENTS.md`, are rewritten in a running VM).
 */
export const setHostRulesRpc = defineRpc({
  name: "hosts.rules-set",
  input: z.object({ name: z.string(), profiles: z.array(z.object({ id: z.string().regex(AGENT_ID), rules: z.array(ruleNameSchema) })).min(1) }),
  output: z.object({ profiles: z.array(agentProfileSchema), rulesError: z.string().nullable() }),
});

/**
 * Turns the sandbox's MCP servers on or off for some agents: sbx gives every agent one gateway with
 * all of them, so it is all or none per agent. Recorded; a running VM changes at once (the agents
 * see it from their next session), a stopped one at its next start.
 */
export const setAgentMcpRpc = defineRpc({
  name: "hosts.agent-mcp-set",
  input: z.object({ name: z.string(), agents: z.array(z.object({ id: z.string().regex(AGENT_ID), mcp: z.boolean() })).min(1) }),
  output: z.object({ profiles: z.array(agentProfileSchema), mcpError: z.string().nullable() }),
});

/** Services `sbx secret set` takes (sbx 0.54): its proxy signs requests to their hosts in. */
export const SECRET_SERVICES = [
  "anthropic",
  "copilot",
  "cursor",
  "devin",
  "droid",
  "github",
  "google",
  "groq",
  "mistral",
  "nebius",
  "openai",
  "openrouter",
  "xai",
] as const;

const secretServiceSchema = z.enum(SECRET_SERVICES);

/**
 * The service secrets that apply to a sandbox host: the ones scoped to it, and the global ones of
 * the sandbox-host instance's secret store. Names only: sbx never shows a value.
 */
export const hostSecretsRpc = defineRpc({
  name: "hosts.secrets",
  input: z.object({ name: z.string() }),
  output: z.object({
    sandbox: z.array(z.string()),
    global: z.array(z.string()),
    /** The global ones that are a sign-in rather than a key. */
    signIns: z.array(z.string()),
    /** Environment that points `sbx` at the sandbox-host instance, for the commands the screen shows. */
    instanceEnv: z.string(),
  }),
});

/** Stores a service secret for one sandbox host only; the value goes to sbx through stdin. */
export const setHostSecretRpc = defineRpc({
  name: "hosts.secret-set",
  input: z.object({ name: z.string(), service: secretServiceSchema, value: z.string().min(1) }),
  output: z.object({ stored: z.boolean() }),
});

/** Removes a service secret scoped to one sandbox host. */
export const removeHostSecretRpc = defineRpc({
  name: "hosts.secret-remove",
  input: z.object({ name: z.string(), service: secretServiceSchema }),
  output: z.object({ removed: z.boolean() }),
});

const hostPortSchema = z.object({
  hostIp: z.string(),
  hostPort: z.number().int(),
  sandboxPort: z.number().int(),
  protocol: z.string(),
  /** B's own publication, through which this daemon reaches the host: never unpublished here. */
  paseo: z.boolean(),
});
export type HostPort = z.infer<typeof hostPortSchema>;

/**
 * A sandbox host's front as it serves now (`server/hosts/kubernetes.ts`): Claude's gateway and
 * Kubernetes. A gateway-only host's is ready with no contexts.
 */
const kubernetesViewSchema = z.object({
  state: z.enum(["starting", "ready", "failed"]),
  /** The loopback port it listens on. */
  port: z.number().int(),
  /** The contexts the VM's kubeconfig has, and where the VM reaches each. */
  contexts: z.array(z.object({ name: z.string(), namespace: z.string().nullable(), url: z.string() })),
  /** Chosen contexts it cannot serve, with why. */
  skipped: z.array(z.object({ name: z.string(), reason: z.string() })),
  error: z.string().nullable(),
});
export type KubernetesView = z.infer<typeof kubernetesViewSchema>;

const hostDetailsSchema = z.object({
  /** Whether sbx has the sandbox; null when `sbx ls` could not tell. */
  exists: z.boolean().nullable(),
  /** sbx's status ("running", "stopped", ...). */
  status: z.string().nullable(),
  cpus: z.number().nullable(),
  memoryMiB: z.number().nullable(),
  /** The image the VM runs. */
  image: z.string().nullable(),
  /** Host disk the sandbox takes beyond the shared image: its filesystem's changes and its Docker volume. */
  disk: z.object({ filesystemBytes: z.number().nullable(), dockerBytes: z.number().nullable() }).nullable(),
  /** Published ports; a stopped VM lists none (sbx keeps them and publishes them again when it starts). */
  ports: z.array(hostPortSchema),
  /** sbx calls that failed: their part of the view is empty. */
  problems: z.array(z.string()),
  /**
   * What B's latest launch inside the VM reported (`paseo-sbx: ` lines: a step that failed while B
   * still started). Written by the VM, so shown apart from the plugin's own notices, as coming from it.
   */
  launchNotices: z.array(z.string()).default([]),
  /** Its host front (the whole front, not only Kubernetes), while its B runs; null otherwise and for a host with no front. */
  kubernetes: kubernetesViewSchema.nullable().default(null),
});
export type HostDetails = z.infer<typeof hostDetailsSchema>;

/** A context of this host's kubeconfig, as the Kubernetes settings show it. */
const kubeContextSchema = z.object({
  name: z.string(),
  server: z.string().nullable(),
  namespace: z.string().nullable(),
  auth: z.enum(["client-certificate", "token", "token-file", "basic", "exec", "auth-provider", "none"]),
  /** Why a sandbox host cannot use it; null when it can. */
  unsupported: z.string().nullable(),
  /** Whether its identity may do anything in the cluster; null when not asked, or it could not be (`adminError`). */
  admin: z.boolean().nullable(),
  adminError: z.string().nullable(),
  /** Opaque, process-local selection ticket. It contains no configuration or credential digest. */
  ticket: z.string().optional(),
});
export type KubeContextView = z.infer<typeof kubeContextSchema>;

/** This host's kubeconfig contexts, for the Kubernetes settings. */
export const kubeContextsRpc = defineRpc({
  name: "hosts.kube-contexts",
  input: z.object({
    /** The `kubernetes.kubeconfig` setting, as it is being edited. */
    kubeconfig: z.string(),
    /**
     * The contexts to ask whether they are admins: asking runs a context's sign-in command, so only
     * the chosen ones are; the others come back with `admin` null.
     */
    admin: z.array(z.string()).default([]),
    /** Request selection tickets: empty for a new sandbox, its name for Recreate. Omitted in settings preview. */
    sandbox: z.string().optional(),
    /** The explicit selection whose permissions may be checked. Otherwise keep the saved selection only. */
    ticket: z.string().optional(),
  }),
  output: z.object({
    /** The kubeconfig read. */
    file: z.string(),
    /** Why it could not be read (no kubectl, a broken file); the list is then empty. */
    error: z.string().nullable(),
    current: z.string().nullable(),
    contexts: z.array(kubeContextSchema),
    /** The saved context's name, if its binding still matches. */
    retained: z.string().nullable().optional(),
    /** Why a saved binding could not be checked, distinct from a mismatch. */
    retentionError: z.string().optional(),
  }),
});

/** A sandbox host as sbx sees it now (status, resources, image, disk, ports); never starts its VM. */
export const hostDetailsRpc = defineRpc({
  name: "hosts.details",
  input: z.object({ name: z.string() }),
  output: hostDetailsSchema,
});

const portInput = z.object({
  name: z.string(),
  sandboxPort: z.number().int().min(1).max(65535),
  hostPort: z.number().int().min(1).max(65535),
});

/** Publishes a port of an active sandbox host's VM on this host's loopback, at the port chosen. */
export const publishHostPortRpc = defineRpc({
  name: "hosts.port-publish",
  input: portInput,
  output: operationViewSchema,
});

export const unpublishHostPortRpc = defineRpc({
  name: "hosts.port-unpublish",
  input: portInput,
  output: operationViewSchema,
});

/**
 * Templates: what a new sandbox starts from, kept by the plugin (`templates/<id>.json`; the server
 * cannot write plugin settings), with the values of its credentials apart, in a file only this user
 * reads, never sent back. A template is a copy: a host made from it, or the host it came from, does
 * not change when it changes.
 */
export const templateAccessSchema = accessEntrySchema.pick({ id: true, mode: true, url: true, auth: true, apiType: true, model: true, token: true });
export type TemplateAccess = z.infer<typeof templateAccessSchema>;

export const templateSchema = z.object({
  id: z.string().regex(TEMPLATE_ID),
  name: z.string().min(1).max(80),
  /** The sandbox host it was turned from, if any (its name then). */
  from: z.string().nullable().default(null),
  /** Catalog ids, as `hosts.create` takes them. */
  agents: z.array(z.string().regex(AGENT_ID)).min(1),
  /**
   * The agents' access that is not their default: endpoints (with where the token lives: `sbx`,
   * `host` or `none`, as a host's record says), the gateway, and Claude's key. An agent left out
   * gets the default at creation.
   */
  access: z.array(templateAccessSchema).default([]),
  /** The services of its sandbox-only secrets (their values are in its credentials, or missing). */
  secrets: z.array(z.string()).default([]),
  /** Every skill it has: its profiles' (an agent without a profile, in a template made before them, gets these). */
  skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).default([]),
  /** Each agent's profile (`shared/profiles.ts`); empty in a template made before profiles. */
  profiles: z.array(agentProfileSchema).default([]),
  mcp: z.array(z.string().regex(MCP_NAME_PATTERN)).default([]),
  memoryMiB: z.number().int().min(512).nullable().default(null),
  cpus: z.number().int().min(1).nullable().default(null),
  /** A context it pre-selects: creation still needs it selected again, with a fresh ticket. */
  kubeAccess: kubeAccessSchema.nullable().default(null),
  /** Editable defaults for New sandbox. Never the work mode: a template holds no project. */
  mode: sourceModeSchema.default("clone"),
  mounts: z.array(mountInputSchema).default([]),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Template = z.infer<typeof templateSchema>;

/** One credential a template has or lacks: a sandbox-only secret (by service) or an agent's endpoint token. Never its value. */
const templateCredentialSchema = z.object({
  kind: z.enum(["secret", "token"]),
  /** The service, or the agent's catalog id. */
  key: z.string(),
  /** A token's endpoint URL. */
  url: z.string().nullable(),
  stored: z.boolean(),
});

export const templateViewSchema = templateSchema.extend({
  credentials: z.array(templateCredentialSchema),
  /** Its skills no longer in the library, and its MCP servers no longer registered: creation from it is refused until it is edited. Null when sbx could not tell. */
  missingSkills: z.array(z.string()).nullable(),
  missingMcp: z.array(z.string()).nullable(),
  /** Its profiles' rules no longer in the rules library: creation from it is refused until it is edited. */
  missingRules: z.array(z.string()).default([]),
});
export type TemplateView = z.infer<typeof templateViewSchema>;

export const listTemplatesRpc = defineRpc({
  name: "templates.list",
  input: z.object({}),
  output: z.object({
    templates: z.array(templateViewSchema),
    /** Why the library or the MCP registry could not be read (the `missing…` lists are then null). */
    error: z.string().nullable(),
  }),
});

const templateNameSchema = z.string().trim().min(1).max(80);
const secretValuesSchema = z.array(z.object({ service: z.string(), value: z.string().min(1) }));

/**
 * Turns a sandbox host with a usable VM into a template: its agents (`startingMix`), their access,
 * its sandbox-only secrets, each agent's profile (all the library has now for a host from before
 * per-sandbox skills), MCP servers, memory, CPUs, Kubernetes context, workspace mode and extra folders, and the
 * values of its credentials from the copy the plugin keeps. A value the copy lacks (a host made
 * before it kept one) can be given here; one not given is saved as missing (`credentials`), and
 * creation from the template asks for it. A name already taken needs `replace`, which overwrites
 * that template.
 */
export const saveTemplateFromHostRpc = defineRpc({
  name: "templates.save-from-host",
  input: z.object({
    host: z.string(),
    name: templateNameSchema,
    secrets: secretValuesSchema.optional(),
    /** Endpoint tokens by agent, for the ones the copy lacks (or to replace one). */
    tokens: z.record(z.string(), z.string().min(1).max(8192)).optional(),
    replace: z.boolean().optional(),
  }),
  output: z.object({ template: templateViewSchema }),
});

/**
 * Saves New sandbox's choices as a template: what it says is what a creation from it gets (skills
 * or MCP servers omitted are none, not the defaults of a creation without a template). With
 * `fromTemplateId` (the template the form started from), a secret listed without a value and an
 * endpoint without a token take that template's (a token only for the same URL). A value neither
 * given nor inherited is saved as missing.
 */
export const saveTemplateRpc = defineRpc({
  name: "templates.save",
  input: z.object({
    name: templateNameSchema,
    fromTemplateId: z.string().regex(TEMPLATE_ID).optional(),
    replace: z.boolean().optional(),
    agents: z.array(z.string().regex(AGENT_ID)).min(1),
    access: accessMapSchema.optional(),
    /** Its sandbox-only secrets: a value omitted comes from `fromTemplateId`. */
    secrets: z.array(z.object({ service: z.string(), value: z.string().min(1).optional() })).optional(),
    /** Every agent's skills, unless `profiles` says otherwise for one. */
    skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).optional(),
    profiles: z.array(profileInputSchema).optional(),
    mcp: z.array(z.string().regex(MCP_NAME_PATTERN)).optional(),
    memoryMiB: z.number().int().min(512).nullable().optional(),
    cpus: z.number().int().min(0).nullable().optional(),
    kubeAccess: kubeAccessSchema.nullable().optional(),
    /** Clone or direct: a template never stores the work mode (New sandbox keeps it when one is picked). */
    mode: sourceModeSchema.optional(),
    mounts: z.array(mountInputSchema).optional(),
  }),
  output: z.object({ template: templateViewSchema }),
});

/**
 * Renames a template and changes its skills (`skills` for every agent, `profiles` for some), MCP
 * servers and resources; what is omitted stays. Agents and credentials change by saving it again.
 */
export const editTemplateRpc = defineRpc({
  name: "templates.edit",
  input: z.object({
    id: z.string().regex(TEMPLATE_ID),
    name: templateNameSchema.optional(),
    skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).optional(),
    profiles: z.array(profileInputSchema).optional(),
    mcp: z.array(z.string().regex(MCP_NAME_PATTERN)).optional(),
    memoryMiB: z.number().int().min(512).nullable().optional(),
    cpus: z.number().int().min(0).nullable().optional(),
  }),
  output: z.object({ template: templateViewSchema }),
});

/** Removes a template and its credentials; hosts made from it are not touched. */
export const removeTemplateRpc = defineRpc({
  name: "templates.remove",
  input: z.object({ id: z.string().regex(TEMPLATE_ID) }),
  output: z.object({ removed: z.boolean() }),
});
