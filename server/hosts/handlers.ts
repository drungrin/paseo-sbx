import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  CAPTURING_COMMITS,
  addHostMcpRpc,
  addSkillsRpc,
  agentCredentialsRpc,
  cancelHostRpc,
  checkHostAccessRpc,
  hostNetworkRpc,
  createHostRpc,
  fetchWorkCommitsRpc,
  chatGptSignInCancelRpc,
  chatGptSignInFinishRpc,
  chatGptSignInRpc,
  chatGptSignInStatusRpc,
  chatGptSignOutRpc,
  dockerSignInCancelRpc,
  dockerSignInRpc,
  dockerStatusRpc,
  hostBranchesRpc,
  hostDetailsRpc,
  hostMcpRpc,
  mcpRegistryRpc,
  hostSecretsRpc,
  hostSkillsRpc,
  importSkillsRpc,
  kubeContextsRpc,
  listHostsRpc,
  publishHostPortRpc,
  reconcileHostsRpc,
  recreateHostRpc,
  removeHostMcpRpc,
  removeHostRpc,
  removeHostSecretRpc,
  removeSkillRpc,
  setHostMcpRpc,
  setHostSecretRpc,
  setHostSkillsRpc,
  skillsLibraryRpc,
  hostProfilesRpc,
  importRulesRpc,
  readRuleRpc,
  removeRuleRpc,
  rulesLibraryRpc,
  saveRuleRpc,
  setAgentMcpRpc,
  setHostRulesRpc,
  startHostRpc,
  stopHostRpc,
  unpublishHostPortRpc,
  updateSkillsRpc,
  listTemplatesRpc,
  saveTemplateFromHostRpc,
  saveTemplateRpc,
  editTemplateRpc,
  removeTemplateRpc,
  type DockerSignInView,
  startingMix,
} from "../../shared/hosts";
import { getOperationRpc } from "../../shared/operations";
import { profilesOf } from "../../shared/profiles";
import { agentMcpError, setAgentMcp } from "./agent-mcp";
import { importRules, readRule, removeRule, rulesLibraryView, rulesSyncError, saveRule, setHostRules } from "./rules";
import { CATALOG, catalogAgent } from "../../shared/catalog";
import { hostDownloadsRpc } from "../../shared/downloads";
import { pendingDownloads } from "./downloads";
import { accessAvailability } from "./access";
import { getOperation, runOperation } from "../operations";
import { listProjectsRpc, removeProjectRpc, saveProjectRpc } from "../../shared/projects";
import { listProjects, removeProject, saveProject } from "./projects";
import { hostDetails, publishHostPort, reservedPorts, unpublishHostPort, withPort } from "./dashboard";
import { pluginRulesOf } from "./gateway";
import { applyRepositoryRules, blockedDestinations, hostRules, checkAccess, listSandboxRules, rulesApplyError } from "./network";
import { addHostMcp, instanceEnv, listHostMcp, mcpApplyError, removeHostMcp, setHostMcp } from "./mcp";
import { addSkills, importSkills, libraryView, removeSkill, setHostSkills, skillsSyncError, updateSkills } from "./skills";
import type { HostObserver } from "./observer";
import {
  cancelChatGptSignIn,
  chatGptSignInView,
  finishChatGptSignIn,
  sbxChatGptSpawner,
  signOutChatGpt,
  startChatGptSignIn,
  type SignInSpawner,
} from "./chatgpt-signin";
import { cancelDockerSignIn, dockerSignInView, startDockerSignIn, type LoginSpawner } from "./docker-signin";
import { applyInstanceSettings, dockerSignedIn, requireDockerSignIn, setInstanceReady } from "./instance";
import { listHostSecrets, removeHostSecret, setHostSecret } from "./secrets";
import { keepHostSecret, readHostCredentials } from "./credentials";
import { applyTemplate, deleteTemplate, editTemplate, listTemplateViews, saveTemplate, saveTemplateFromHost } from "./templates";
import { sbxVersionMessage } from "../../shared/sbx-version";
import { readSbxVersion } from "./sbx-version";
import { syncPaseoRuntime } from "./paseo-install";
import {
  cancelCreation,
  createHost,
  isCreating,
  prepareHost,
  recreateHost,
  refreshHostSkills,
  fetchHostCommits,
  removeHost,
  resumeHosts,
  startHost,
  stopHost,
  type HostDeps,
} from "./provision";
import { isHostName, listRecords, readRecord, updateRecord } from "./records";
import { repositoriesOf, repositoryKey, repositoryOf } from "./repository";
import { inspectSource, listBranches } from "./staging";
import { checkOutsideState, inspectFolder, missingFolders, missingMessage } from "./workspace";

function checkedName(name: string): string {
  if (!isHostName(name)) throw new Error(`not a sandbox host: ${name}`);
  return name;
}

/**
 * Sandbox-host RPCs. Creation can outlast a plugin RPC (first image download), so it runs as an
 * operation the client polls with `operation.get`; the operation's target is the sandbox's name,
 * and its record shows the current step. Every handler that gets `paseo` hands this daemon's API to
 * the observer.
 */
export function registerHostHandlers(
  server: PluginServerContext,
  deps: HostDeps,
  observer: HostObserver,
  spawnLogin: LoginSpawner,
  spawnChatGpt: SignInSpawner = sbxChatGptSpawner(deps.paths),
): void {
  server.handle(getOperationRpc, ({ id }) => getOperation(id));
  server.handle(dockerStatusRpc, async () => {
    const signIn = dockerSignInView();
    // Read alongside the sign-in check (it never rejects), not before it.
    const sbxRead = readSbxVersion(deps.run);
    try {
      const signedIn = await dockerSignedIn(deps.run);
      return { signedIn, problem: null, signIn, sbx: await sbxRead };
    } catch (error) {
      return { signedIn: null, problem: error instanceof Error ? error.message : String(error), signIn, sbx: await sbxRead };
    }
  });
  // Signed in, the instance is secured again and the hosts it held back start. A sign-in confirmed
  // on Docker's page and then cancelled here may have gone through too: sbx tells.
  const afterSignIn = async (state: DockerSignInView["state"]) => {
    if (state === "done" || (await dockerSignedIn(deps.run))) await bringUpHosts(deps, true);
  };
  server.handle(dockerSignInRpc, async () =>
    startDockerSignIn(spawnLogin, (state) => {
      void afterSignIn(state).catch((error) =>
        console.warn(`[paseo-sbx] after the Docker sign-in: ${error instanceof Error ? error.message : error}`),
      );
    }),
  );
  server.handle(dockerSignInCancelRpc, async () => ({ cancelled: cancelDockerSignIn() }));
  server.handle(chatGptSignInStatusRpc, async () => ({ signIn: chatGptSignInView() }));
  server.handle(chatGptSignInRpc, async () => startChatGptSignIn(spawnChatGpt));
  server.handle(chatGptSignInFinishRpc, async ({ address }) => finishChatGptSignIn(address));
  server.handle(chatGptSignInCancelRpc, async () => ({ cancelled: cancelChatGptSignIn() }));
  server.handle(chatGptSignOutRpc, async () => {
    await signOutChatGpt(deps.run);
    return {};
  });
  server.handle(createHostRpc, async ({ template, ...given }, { paseo }) => {
    observer.attach(paseo.hosts);
    // A template fills in what is not given, before anything is checked or made.
    const input = template ? await applyTemplate(deps, { ...given, template }) : given;
    const prepared = await prepareHost(input, deps);
    return runOperation("create-host", prepared.name, async () => {
      const created = await createHost(deps, paseo.hosts, input, prepared);
      return {
        name: created.record.name,
        serverId: created.record.serverId,
        workspaceId: created.record.workspaceId,
        uncommitted: created.uncommitted,
      };
    });
  });
  server.handle(cancelHostRpc, async ({ name }) => ({ cancelled: cancelCreation(checkedName(name)) }));
  server.handle(hostBranchesRpc, async ({ source, folders }) => {
    // Without `folders` (the UI before direct mode), a folder outside git or with no commit is an error, as before.
    // `inspectSource` runs `git status`: never in a folder of the plugin's state, which a VM may write.
    if (!folders) checkOutsideState(source, deps.paths);
    const info = folders ? await inspectFolder(source) : { ...(await inspectSource(source)), git: true };
    const branches = info.git ? await listBranches(info.root) : [];
    if (!folders && branches.length === 0) throw new Error(`${info.root} has no commit yet: a sandbox starts from one`);
    return {
      root: info.root,
      git: info.git,
      gitDirOutside: "gitDir" in info ? info.gitDir !== null : false,
      top: Boolean(folders) && info.root === realpathSync(source),
      repository: await repositoryKey(info.root),
      current: info.branch,
      branches,
      uncommitted: info.uncommitted,
    };
  });
  server.handle(agentCredentialsRpc, async () => {
    let gateway = false;
    let gatewayError: string | null = null;
    try {
      gateway = deps.readGateway() !== null;
    } catch (error) {
      gatewayError = error instanceof Error ? error.message : String(error);
    }
    // Apart: a failed list must not hide the gateway, or Claude's card would ask for a key the creation refuses.
    let global: string[] | null = null;
    let signIns: string[] | null = null;
    let globalError: string | null = null;
    try {
      ({ global, signIns } = await listHostSecrets(deps.run, ""));
    } catch (error) {
      globalError = error instanceof Error ? error.message : String(error);
    }
    return { gateway, gatewayError, global, signIns, globalError, agents: accessAvailability(CATALOG, { present: gateway, error: gatewayError }, signIns) };
  });
  // What a creation or Recreate with these agents would download, for its confirmation.
  server.handle(hostDownloadsRpc, async ({ agents, kubernetes }) =>
    pendingDownloads(deps.run, deps.node, agents.flatMap((id) => catalogAgent(id) ?? []), kubernetes),
  );
  server.handle(listHostsRpc, async (_input, { paseo }) => {
    observer.attach(paseo.hosts);
    const records = listRecords(deps.paths);
    return {
      hosts: await Promise.all(
        records.map(async ({ kubeBinding, ...record }) => ({
          ...record,
          creating: isCreating(record.name),
          kubeReselectionRequired: record.state !== "provisioning" && record.kubeAccess !== null && !kubeBinding,
          // Null while git cannot tell (a host from before the key was recorded): asked again next poll.
          repository: await repositoryOf(deps.paths, record).catch(() => null),
        })),
      ),
    };
  });
  server.handle(reconcileHostsRpc, async (_input, { paseo }) => {
    observer.attach(paseo.hosts);
    return { watching: observer.watching };
  });
  server.handle(startHostRpc, async ({ name }, { paseo }) => {
    observer.attach(paseo.hosts);
    return runOperation("start-host", checkedName(name), async () => {
      const record = await startHost(deps, paseo.hosts, name);
      return { name: record.name, serverId: record.serverId, workspaceId: record.workspaceId };
    });
  });
  server.handle(stopHostRpc, async ({ name }, { paseo }) => {
    observer.attach(paseo.hosts);
    return runOperation("stop-host", checkedName(name), async () => {
      const record = await stopHost(deps, paseo.hosts, name);
      return { name: record.name };
    });
  });
  // An operation on the host like Start and Stop: never alongside one of them, or the observer's.
  server.handle(recreateHostRpc, async ({ name, agents, secrets, kubeAccess, access, mounts, mcp, skills, profiles, confirmedDownloads }, { paseo }) => {
    observer.attach(paseo.hosts);
    return runOperation("recreate-host", checkedName(name), async () => {
      const record = await recreateHost(deps, paseo.hosts, name, { agents, secrets, kubeAccess, access, mounts, mcp, skills, profiles, confirmedDownloads });
      return { name: record.name, serverId: record.serverId, workspaceId: record.workspaceId };
    });
  });
  server.handle(hostNetworkRpc, async ({ name }) => {
    const record = existingRecord(deps, name);
    const [rules, blocked] = await Promise.all([
      listSandboxRules(deps.run, name, pluginRulesOf(record)),
      blockedDestinations(deps.run, name),
    ]);
    return { source: record.source, rules, blocked, applyError: rulesApplyError(name) };
  });
  server.handle(kubeContextsRpc, async ({ kubeconfig, admin, sandbox, ticket }) => deps.fronts.listContexts(
    kubeconfig, admin, sandbox === undefined ? undefined : sandbox ? existingRecord(deps, sandbox) : null, ticket,
  ));
  server.handle(hostDetailsRpc, async ({ name }) => {
    const details = await hostDetails(deps.run, existingRecord(deps, name));
    // B's launch may report a step that failed while B still started (`HostDaemons.notices`).
    return { ...details, launchNotices: deps.daemons.notices(name), kubernetes: deps.fronts.view(name) };
  });
  // As operations on the host: never alongside its Start or Stop (sbx starts a VM to publish).
  // The record keeps what is published, so the port stays the host's while it is stopped.
  server.handle(publishHostPortRpc, async ({ name, sandboxPort, hostPort }) =>
    runOperation("publish-port", checkedName(name), async () => {
      const record = existingRecord(deps, name);
      const published = await publishHostPort(deps.run, record, sandboxPort, hostPort, reservedPorts(listRecords(deps.paths), name));
      const kept = { hostPort: published.hostPort, sandboxPort: published.sandboxPort };
      updateRecord(deps.paths, name, { ports: withPort(existingRecord(deps, name).ports, kept, true) });
      return published;
    }),
  );
  server.handle(unpublishHostPortRpc, async ({ name, sandboxPort, hostPort }) =>
    runOperation("unpublish-port", checkedName(name), async () => {
      await unpublishHostPort(deps.run, existingRecord(deps, name), sandboxPort, hostPort);
      updateRecord(deps.paths, name, { ports: withPort(existingRecord(deps, name).ports, { hostPort, sandboxPort }, false) });
      return { name };
    }),
  );
  server.handle(checkHostAccessRpc, async ({ name, target }) => {
    existingRecord(deps, name);
    return checkAccess(deps.run, name, target.trim());
  });
  server.handle(hostMcpRpc, async ({ name }) => {
    const record = existingRecord(deps, name);
    const registry = await listHostMcp(deps.run);
    return {
      source: record.source,
      ...registry,
      wanted: record.mcp,
      loaded: record.mcpLoaded,
      applyError: mcpApplyError(name),
      instanceEnv: instanceEnv(deps.paths),
    };
  });
  server.handle(mcpRegistryRpc, async () => ({ ...(await listHostMcp(deps.run)), instanceEnv: instanceEnv(deps.paths) }));
  server.handle(addHostMcpRpc, async (input) => addHostMcp(deps.run, input));
  server.handle(removeHostMcpRpc, async ({ name }) => {
    await removeHostMcp(deps, name);
    return { removed: true };
  });
  server.handle(setHostMcpRpc, async ({ name, servers }) => {
    existingRecord(deps, name);
    return setHostMcp(deps, name, servers);
  });
  server.handle(skillsLibraryRpc, async () => ({ ...(await libraryView(deps)), instanceEnv: instanceEnv(deps.paths) }));
  // The library's changes run as operations: a clone of a skills repository can outlast an RPC.
  server.handle(addSkillsRpc, async (input) => runOperation("skills-add", SKILLS_LIBRARY, () => addSkills(deps, input)));
  server.handle(importSkillsRpc, async ({ replace }) => runOperation("skills-import", SKILLS_LIBRARY, () => importSkills(deps, replace)));
  server.handle(updateSkillsRpc, async ({ skills }) => runOperation("skills-update", SKILLS_LIBRARY, () => updateSkills(deps, skills)));
  server.handle(removeSkillRpc, async ({ skill }) => {
    await removeSkill(deps, skill);
    return { removed: true };
  });
  server.handle(hostSkillsRpc, async ({ name }) => {
    const record = existingRecord(deps, name);
    return { skills: record.skills, profiles: profilesOf(record, startingMix(record)), skillsMount: record.skillsMount, syncError: skillsSyncError(name) };
  });
  server.handle(setHostSkillsRpc, async ({ name, skills, profiles }) => {
    existingRecord(deps, name);
    const record = await setHostSkills(deps, name, { skills, profiles });
    return { skills: record.skills ?? [], profiles: profilesOf(record, startingMix(record)), syncError: skillsSyncError(name) };
  });
  server.handle(rulesLibraryRpc, async () => rulesLibraryView(deps.paths));
  server.handle(readRuleRpc, async ({ name }) => ({ name, text: readRule(deps.paths, name) }));
  server.handle(saveRuleRpc, async ({ name, text, replace }) => ({ name, syncErrors: await saveRule(deps, name, text, replace) }));
  server.handle(importRulesRpc, async ({ replace }) => importRules(deps, replace));
  server.handle(removeRuleRpc, async ({ name }) => {
    removeRule(deps.paths, name);
    return { removed: true };
  });
  server.handle(hostProfilesRpc, async ({ name }) => {
    const record = existingRecord(deps, name);
    return { profiles: profilesOf(record, startingMix(record)), skillsMount: record.skillsMount, rulesError: rulesSyncError(name), mcpError: agentMcpError(name) };
  });
  server.handle(setHostRulesRpc, async ({ name, profiles }) => {
    existingRecord(deps, name);
    const record = await setHostRules(deps, name, profiles);
    return { profiles: profilesOf(record, startingMix(record)) ?? [], rulesError: rulesSyncError(name) };
  });
  server.handle(setAgentMcpRpc, async ({ name, agents }) => {
    existingRecord(deps, name);
    const record = await setAgentMcp(deps, name, agents);
    // A restart of B applies this choice, not the one it was started with.
    deps.daemons.update(readRecord(deps.paths, name) ?? record);
    return { profiles: profilesOf(record, startingMix(record)) ?? [], mcpError: agentMcpError(name) };
  });
  server.handle(hostSecretsRpc, async ({ name }) => {
    existingRecord(deps, name);
    return { ...(await listHostSecrets(deps.run, name)), instanceEnv: instanceEnv(deps.paths) };
  });
  server.handle(setHostSecretRpc, async ({ name, service, value }) => {
    notBeingMade(deps, name);
    // Its copy is read first: one that cannot be read refuses this before sbx changes.
    readHostCredentials(deps.paths, name);
    await setHostSecret(deps.run, name, service, value);
    // Its copy follows, so that Recreate and "turn into a template" have it.
    keepHostSecret(deps.paths, name, service, value.trim());
    return { stored: true };
  });
  server.handle(removeHostSecretRpc, async ({ name, service }) => {
    notBeingMade(deps, name);
    readHostCredentials(deps.paths, name);
    await removeHostSecret(deps.run, name, service);
    keepHostSecret(deps.paths, name, service, null);
    return { removed: true };
  });
  server.handle(listTemplatesRpc, async () => listTemplateViews(deps));
  server.handle(saveTemplateFromHostRpc, async (input) => ({ template: await saveTemplateFromHost(deps, { ...input, host: checkedName(input.host) }) }));
  server.handle(saveTemplateRpc, async (input) => ({ template: await saveTemplate(deps, input) }));
  server.handle(editTemplateRpc, async (input) => ({ template: await editTemplate(deps, input) }));
  server.handle(removeTemplateRpc, async ({ id }) => ({ removed: deleteTemplate(deps.paths, id) }));
  server.handle(listProjectsRpc, async () => ({ projects: listProjects(deps.paths) }));
  server.handle(saveProjectRpc, async (input) => ({ project: await saveProject(deps.paths, input) }));
  server.handle(removeProjectRpc, async ({ id }) => ({ removed: removeProject(deps.paths, id) }));
  // In the host's operation queue: never alongside its Start, Stop, Recreate or Remove.
  server.handle(fetchWorkCommitsRpc, async ({ name }) =>
    runOperation("fetch-commits", checkedName(name), async () => ({ repos: await fetchHostCommits(deps, name) })),
  );
  server.handle(removeHostRpc, async ({ name }, { paseo }) => {
    observer.attach(paseo.hosts);
    return runOperation("remove-host", checkedName(name), async () => {
      await removeHost(deps, paseo.hosts, name);
      return { name };
    });
  });
}

/** The operations' target for the skills library's changes (no host name looks like it). */
const SKILLS_LIBRARY = "skills library";

/** A host whose own secrets may change: not while a creation or Recreate reads and rewrites them. */
function notBeingMade(deps: HostDeps, name: string) {
  const record = existingRecord(deps, name);
  if (isCreating(name) || record.state === "provisioning") throw new Error(`sandbox host ${name} is being made: its secrets change once it is up`);
  return record;
}

function existingRecord(deps: HostDeps, name: string) {
  const record = readRecord(deps.paths, checkedName(name));
  if (!record) throw new Error(`no sandbox host ${name}`);
  return record;
}

/** States whose sandbox exists in sbx and keeps its rules (a stopped VM keeps its policy too). */
const WITH_SANDBOX = new Set(["active", "stopped", "archived"]);

/**
 * Brings the sandbox hosts of the given repositories (repository keys; all when `repositories` is
 * omitted), and every host whose last attempt failed, to their repository's rules
 * (`rules(repository)`; a work-folder host's are every one of its project's, `hostRules`, and a
 * change to any of them selects it). One host's failure is logged and kept for the next round; the
 * others go on. A creation still running is left to `createHost`, which catches up once its record
 * is active.
 */
export async function reconcileNetwork(
  deps: Pick<HostDeps, "paths" | "run">,
  rules: (repository: string) => readonly string[],
  repositories?: ReadonlySet<string>,
): Promise<void> {
  for (const record of listRecords(deps.paths)) {
    if (!WITH_SANDBOX.has(record.state)) continue;
    try {
      const own = await repositoriesOf(deps.paths, record);
      if (repositories && !own.some((repository) => repositories.has(repository)) && !rulesApplyError(record.name)) continue;
      const changed = await applyRepositoryRules(deps.run, record.name, await hostRules(own, rules), pluginRulesOf(record));
      if (changed.added.length + changed.removed.length > 0) {
        console.warn(`[paseo-sbx] ${record.name}: network rules +[${changed.added.join(", ")}] -[${changed.removed.join(", ")}]`);
      }
    } catch (error) {
      console.warn(`[paseo-sbx] ${record.name}: applying its repository's network rules: ${error instanceof Error ? error.message : error}`);
    }
  }
}

/**
 * Plugin start: a creation the previous process left half done is marked failed (its pieces stay
 * for Remove to clean), then the sandbox hosts are brought up (`bringUpHosts`).
 */
export async function startHostRuntime(deps: HostDeps): Promise<void> {
  // Before anything awaits: once RPCs can run, a provisioning record may be a live creation.
  for (const record of listRecords(deps.paths)) {
    if (record.state !== "provisioning" || isCreating(record.name)) continue;
    try {
      updateRecord(deps.paths, record.name, {
        state: "failed",
        error: !record.recreating
          ? "the plugin stopped while creating it"
          : record.step === CAPTURING_COMMITS
            ? "the plugin stopped while recreating it, before the VM went: the VM was not removed and still has its commits and uncommitted work; Recreate again"
            : record.mode === "direct"
              ? "the plugin stopped while recreating it: the work is in the folder, Recreate again or Remove"
              : record.mode === "work"
                ? "the plugin stopped while recreating it: the work is in the work folder, Recreate again or Remove"
              : "the plugin stopped while recreating it: the VM's commits are in the staging clone, Recreate again or Remove",
      });
    } catch (error) {
      console.warn(`[paseo-sbx] ${record.name}: at plugin start: ${error instanceof Error ? error.message : error}`);
    }
  }
  await bringUpHosts(deps);
}

const NOT_STARTED = "the sandbox instance could not be secured, so this host was not started: ";
const OLD_SBX = "this host was not started: ";
const MISSING = "this host was not started, a folder its VM mounts is unavailable: ";

/** Shown with each active host whose B a bring-up held back; its next Start (or bring-up) tries again. */
function holdBack(deps: HostDeps, why: string): void {
  for (const record of listRecords(deps.paths)) {
    if (record.state === "active") {
      try {
        updateRecord(deps.paths, record.name, { error: why });
      } catch {
        // the warning the caller logs still says it
      }
    }
  }
}

let securing: Promise<boolean> | null = null;

/**
 * Applies the instance's settings and checks its Docker sign-in; whether it restarted sandboxd. One
 * at a time: a call while one runs (a Start's retry during plugin start) shares it, so no two of
 * them stop the VMs and restart sandboxd together. A `fresh` call (the end of a sign-in) waits for
 * the one under way and then runs again: the one under way may have checked before the sign-in.
 */
function secureInstance(deps: HostDeps, fresh = false): Promise<boolean> {
  if (securing && !fresh) return securing;
  const before = securing?.catch(() => undefined) ?? Promise.resolve();
  const mine: Promise<boolean> = before
    .then(async () => {
      const restarted = await applyInstanceSettings(
        deps.run,
        join(deps.paths.root, "instance-restart-pending"),
        join(deps.paths.root, "instance-environment"),
      );
      await requireDockerSignIn(deps.run);
      return restarted;
    })
    .finally(() => {
      if (securing === mine) securing = null;
    });
  securing = mine;
  return mine;
}

/**
 * The instance is secured (its settings keep the user's SSH agent and browser out of the VMs, and it
 * is signed in to Docker with its own sign-in; creations and Starts wait for this, and no B starts
 * if it fails); the Paseo copy the VMs mount follows this daemon's `@getpaseo/cli` (an upgrade reaches
 * every B as it starts again), never downloading the pinned Node.js here; and B daemons of active sandbox hosts start. Runs at
 * plugin start and again once the instance is signed in. A failure stays with its host.
 */
export async function bringUpHosts(deps: HostDeps, afterSignIn = false): Promise<void> {
  // The instance first: no B may run on a sandboxd that forwards the user's SSH agent.
  const secured = secureInstance(deps, afterSignIn);
  setInstanceReady(secured, () => secureInstance(deps));
  try {
    if (await secured) console.warn("[paseo-sbx] the sandbox instance's settings were applied and sandboxd restarted");
  } catch (error) {
    // Shown with each host: its VM may be stopped and its B is not started; Start tries again.
    holdBack(deps, NOT_STARTED + (error instanceof Error ? error.message : String(error)));
    console.warn(`[paseo-sbx] securing the sandbox instance, sandbox hosts not started: ${error instanceof Error ? error.message : error}`);
    return;
  }
  // Nor on an sbx older than the plugin's minimum, as Start refuses.
  const sbx = await readSbxVersion(deps.run);
  if (sbx.state === "unsupported") {
    holdBack(deps, OLD_SBX + sbxVersionMessage(sbx.version));
    console.warn(`[paseo-sbx] ${sbxVersionMessage(sbx.version)} Sandbox hosts not started.`);
    return;
  }
  try {
    // Never a download here: without the pinned Node.js yet, the copy keeps the node it has.
    const node = deps.node.cached();
    const synced = await syncPaseoRuntime(deps.paths, deps.paseoInstall(), node ? { path: node, version: deps.node.build().version } : null);
    if (synced.changed) console.warn(`[paseo-sbx] the sandbox hosts' Paseo copy was updated from this daemon's @getpaseo/cli`);
  } catch (error) {
    console.warn(`[paseo-sbx] updating the sandbox hosts' Paseo copy: ${error instanceof Error ? error.message : error}`);
  }
  // One host's trouble stays with it: the rest of the plugin starts anyway.
  for (const record of listRecords(deps.paths)) {
    try {
      // The reason an earlier bring-up gave no longer holds.
      const current = record.error?.startsWith(NOT_STARTED) || record.error?.startsWith(OLD_SBX) || record.error?.startsWith(MISSING) ? updateRecord(deps.paths, record.name, { error: null }) : record;
      // As Start refuses: no B on a VM without a folder it mounts.
      const missing = current.state === "active" ? missingFolders(current) : [];
      if (missing.length > 0) {
        updateRecord(deps.paths, record.name, { error: `${MISSING}${missingMessage(missing, "put it back and Start it")}` });
        console.warn(`[paseo-sbx] ${record.name}: not started, ${missing.map((folder) => folder.problem).join("; ")}`);
        continue;
      }
      // Its skills, as Start does (`resumeHosts` does not go through it), without waiting for the library.
      if (current.state === "active") void refreshHostSkills(deps, current);
      resumeHosts(deps, [current]);
    } catch (error) {
      console.warn(`[paseo-sbx] ${record.name}: bringing the host up: ${error instanceof Error ? error.message : error}`);
    }
  }
}
