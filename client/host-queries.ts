import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import {
  addHostMcpRpc,
  addSkillsRpc,
  agentCredentialsRpc,
  cancelHostRpc,
  chatGptSignInCancelRpc,
  chatGptSignInFinishRpc,
  chatGptSignInRpc,
  chatGptSignInStatusRpc,
  chatGptSignOutRpc,
  checkHostAccessRpc,
  createHostRpc,
  dockerSignInCancelRpc,
  dockerSignInRpc,
  dockerStatusRpc,
  hostBranchesRpc,
  hostDetailsRpc,
  editTemplateRpc,
  fetchWorkCommitsRpc,
  hostMcpRpc,
  hostNetworkRpc,
  hostSecretsRpc,
  hostProfilesRpc,
  hostSkillsRpc,
  importRulesRpc,
  importSkillsRpc,
  readRuleRpc,
  removeRuleRpc,
  rulesLibraryRpc,
  saveRuleRpc,
  setAgentMcpRpc,
  setHostRulesRpc,
  kubeContextsRpc,
  listHostsRpc,
  listTemplatesRpc,
  mcpRegistryRpc,
  publishHostPortRpc,
  recreateHostRpc,
  removeHostMcpRpc,
  removeSkillRpc,
  removeTemplateRpc,
  saveTemplateFromHostRpc,
  saveTemplateRpc,
  setHostMcpRpc,
  setHostSkillsRpc,
  skillsLibraryRpc,
  removeHostRpc,
  removeHostSecretRpc,
  setHostSecretRpc,
  startHostRpc,
  stopHostRpc,
  unpublishHostPortRpc,
  updateSkillsRpc,
} from "../shared/hosts";
import { getOperationRpc, type OperationView } from "../shared/operations";
import { listProjectsRpc, removeProjectRpc, saveProjectRpc } from "../shared/projects";
import { sandboxSettings, type SandboxSettings } from "../shared/settings";

/** Waits for an operation that came back as running, polling `operation.get`. */
export function useAwaitOperation() {
  const get = useRpc(getOperationRpc);
  return async (start: OperationView): Promise<OperationView["result"]> => {
    let operation: OperationView | null = start;
    while (operation?.status === "running") {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      operation = await get({ id: operation.id });
    }
    if (!operation) throw new Error("The operation was lost: the plugin restarted. Check the sandbox and try again.");
    if (operation.status === "failed") throw new Error(operation.error ?? "The operation failed.");
    return operation.result;
  };
}

/** Saves the settings against the revision the screen read. */
export async function saveSettings(
  settings: { revision: string; save(values: SandboxSettings, revision: string): Promise<boolean> },
  values: SandboxSettings,
): Promise<void> {
  if (!(await settings.save(values, settings.revision))) {
    throw new Error("The settings were not saved: they changed elsewhere or are invalid. Reload and try again.");
  }
}

/** Sandbox hosts; polled fast while one is being created (or `creating`), so its step stays current. */
export function useHostRecords(creating = false) {
  const list = useRpc(listHostsRpc);
  return useQuery({
    queryKey: ["hosts"],
    queryFn: () => list({}),
    refetchInterval: (query) =>
      creating || query.state.data?.hosts.some((host) => host.state === "provisioning") ? 1500 : 10_000,
  });
}

/**
 * The branches of a folder on this host; off while `source` is null. With `folders`, a folder outside git or a repository with
 * no commit is answered too (direct mode), and no `git status` runs there (`uncommitted` is 0): ask
 * again without it for a clone's uncommitted count.
 */
export function useHostBranches(source: string | null, folders = false) {
  const get = useRpc(hostBranchesRpc);
  return useQuery({
    queryKey: ["host-branches", source, folders],
    queryFn: () => get({ source: source!, ...(folders ? { folders: true } : {}) }),
    enabled: source !== null,
    retry: false,
  });
}

/** Whether Claude has the gateway, and the global secrets by service, for the agent cards of New sandbox workspace. */
export function useAgentCredentials() {
  const get = useRpc(agentCredentialsRpc);
  return useQuery({ queryKey: ["agent-credentials"], queryFn: () => get({}), retry: false });
}

export interface CreatedSandboxHost {
  name: string;
  serverId: string;
  workspaceId: string;
  uncommitted: number;
}

/** Creates a sandbox host and waits for it, however long the first image download takes. */
export function useCreateHost() {
  const create = useRpc(createHostRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: Parameters<typeof create>[0]) => {
      const started = create(input);
      // The record appears as soon as the creation starts; show its steps meanwhile.
      void client.invalidateQueries({ queryKey: ["hosts"] });
      return (await awaitOperation(await started)) as unknown as CreatedSandboxHost;
    },
    // The library and the registry say which hosts use each skill and server.
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["hosts"] }),
        client.invalidateQueries({ queryKey: ["skills-library"] }),
        client.invalidateQueries({ queryKey: ["rules-library"] }),
      ]),
  });
}

export function useCancelHost() {
  const cancel = useRpc(cancelHostRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => {
      const { cancelled } = await cancel({ name });
      if (!cancelled) throw new Error("It was not running any more: it had already finished or stopped.");
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["hosts"] }),
  });
}

/** After a Start, Stop or Remove: the list, and the detail (status, ports) of the host it changed. */
function invalidateHost(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["hosts"] }),
    client.invalidateQueries({ queryKey: ["host-details"] }),
    client.invalidateQueries({ queryKey: ["skills-library"] }),
    client.invalidateQueries({ queryKey: ["rules-library"] }),
    client.invalidateQueries({ queryKey: ["host-profiles"] }),
    client.invalidateQueries({ queryKey: ["host-skills"] }),
  ]);
}

export interface StartedSandboxHost {
  name: string;
  serverId: string | null;
  workspaceId: string | null;
}

/** Starts a stopped or archived sandbox host (an archived one has its workspace opened again). */
export function useStartHost() {
  const start = useRpc(startHostRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => (await awaitOperation(await start({ name }))) as unknown as StartedSandboxHost,
    onSettled: () => invalidateHost(client),
  });
}

export function useStopHost() {
  const stop = useRpc(stopHostRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => awaitOperation(await stop({ name })),
    onSettled: () => invalidateHost(client),
  });
}

/** Recreate: the host's VM built again with other agents; waits for it, as a creation. */
export function useRecreateHost() {
  const recreate = useRpc(recreateHostRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: Parameters<typeof recreate>[0]) => {
      const started = recreate(input);
      // Its record shows the steps from the first one (bringing in the VM's commits).
      void client.invalidateQueries({ queryKey: ["hosts"] });
      return (await awaitOperation(await started)) as unknown as StartedSandboxHost;
    },
    onSettled: () => Promise.all([invalidateHost(client), client.invalidateQueries({ queryKey: ["host-secrets"] })]),
  });
}

export function useRemoveHost() {
  const remove = useRpc(removeHostRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => awaitOperation(await remove({ name })),
    onSettled: () => invalidateHost(client),
  });
}

/** One repository's result of Fetch commits: the VM's branches now in its mirror, and the command that brings them into the user's repository. */
export interface FetchedWorkRepo {
  name: string;
  mirror: string;
  branches: string[];
  command: string;
}

/** Work mode: Fetch commits (every repository's VM branches into its mirror); waits for it. */
export function useFetchWorkCommits() {
  const fetchCommits = useRpc(fetchWorkCommitsRpc);
  const awaitOperation = useAwaitOperation();
  return useMutation({
    mutationFn: async (name: string) => {
      const result = (await awaitOperation(await fetchCommits({ name }))) as { repos?: FetchedWorkRepo[] } | null;
      return result?.repos ?? [];
    },
  });
}

/** The projects (`projects.list`), with the project files that cannot be read. */
export function useWorkProjects() {
  const list = useRpc(listProjectsRpc);
  return useQuery({ queryKey: ["work-projects"], queryFn: () => list({}) });
}

export function useSaveWorkProject() {
  const save = useRpc(saveProjectRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof save>[0]) => save(input),
    onSettled: () => client.invalidateQueries({ queryKey: ["work-projects"] }),
  });
}

export function useRemoveWorkProject() {
  const remove = useRpc(removeProjectRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => remove({ id }),
    onSettled: () => client.invalidateQueries({ queryKey: ["work-projects"] }),
  });
}

/** A sandbox host's rules (by source) and blocked destinations, while its Network section is open. */
export function useHostNetwork(name: string | null) {
  const get = useRpc(hostNetworkRpc);
  return useQuery({
    queryKey: ["host-network", name],
    queryFn: () => get({ name: name! }),
    enabled: name !== null,
    refetchInterval: 5000,
  });
}

export function useCheckHostAccess() {
  const check = useRpc(checkHostAccessRpc);
  return useMutation({ mutationFn: (input: { name: string; target: string }) => check(input) });
}

/**
 * The network rules of a sandbox host's repository (plugin settings, `hostNetwork`, by repository
 * key), and a save that replaces them; the server applies them to every sandbox host of that
 * repository, whichever of its worktrees it was created from.
 */
export function useRepositoryRules(repository: string | null) {
  const settings = useSettings(sandboxSettings);
  const client = useQueryClient();
  const rules = settings.status === "ready" && repository ? (settings.values.hostNetwork[repository] ?? []) : [];
  const save = useMutation({
    mutationFn: async (next: string[]) => {
      if (settings.status !== "ready" || !repository) throw new Error("settings or the repository are not known yet: try again");
      const hostNetwork = { ...settings.values.hostNetwork, [repository]: [...new Set(next)] };
      if (hostNetwork[repository].length === 0) delete hostNetwork[repository];
      await saveSettings(settings, { ...settings.values, hostNetwork });
    },
    // The server applies the change right after the save; the section's next poll shows it.
    onSettled: () => client.invalidateQueries({ queryKey: ["host-network"] }),
  });
  return { ready: settings.status === "ready", rules, save };
}

/**
 * This host's kubeconfig contexts, those in `admin` (the chosen ones) asked whether they are admins.
 * Asking runs a context's sign-in command, so it is not polled, and no other context is asked.
 */
export function useKubeContexts(kubeconfig: string | null, admin: readonly string[], { preview, sandbox, ticket }: { preview?: string; sandbox?: string; ticket?: string } = {}) {
  const get = useRpc(kubeContextsRpc);
  const ask = [...new Set(admin)].sort();
  return useQuery({
    queryKey: ["kube-contexts", kubeconfig, ask, preview, sandbox, ticket],
    queryFn: () => get({ kubeconfig: kubeconfig!, admin: ask, sandbox, ticket }),
    enabled: kubeconfig !== null,
    staleTime: sandbox === undefined ? 60_000 : 0,
    retry: false,
    // Choosing a context asks again: the list stays on screen meanwhile.
    placeholderData: (previous, query) => query?.queryKey[1] === kubeconfig ? previous : undefined,
  });
}

/** The sandbox instance's Docker sign-in; polled fast while a sign-in waits for its code. */
export function useDockerStatus() {
  const get = useRpc(dockerStatusRpc);
  return useQuery({
    queryKey: ["docker-status"],
    queryFn: () => get({}),
    refetchInterval: (query) => (query.state.data?.signIn?.state === "waiting" ? 2000 : 30_000),
  });
}

export function useDockerSignIn() {
  const start = useRpc(dockerSignInRpc);
  const cancel = useRpc(dockerSignInCancelRpc);
  const client = useQueryClient();
  const settle = () => client.invalidateQueries({ queryKey: ["docker-status"] });
  return {
    start: useMutation({ mutationFn: () => start({}), onSettled: settle }),
    cancel: useMutation({ mutationFn: () => cancel({}), onSettled: settle }),
  };
}

/** The ChatGPT sign-in under way, polled fast while it waits (a browser on this host finishes it by itself). */
export function useChatGptSignInStatus() {
  const get = useRpc(chatGptSignInStatusRpc);
  return useQuery({
    queryKey: ["chatgpt-sign-in"],
    queryFn: () => get({}),
    refetchInterval: (query) => (query.state.data?.signIn?.state === "waiting" ? 2000 : false),
  });
}

/** Start, finish and cancel the ChatGPT sign-in, and sign out; each refreshes what the cards show. */
export function useChatGptSignIn() {
  const start = useRpc(chatGptSignInRpc);
  const finish = useRpc(chatGptSignInFinishRpc);
  const cancel = useRpc(chatGptSignInCancelRpc);
  const signOut = useRpc(chatGptSignOutRpc);
  const client = useQueryClient();
  const settle = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ["chatgpt-sign-in"] }),
      client.invalidateQueries({ queryKey: ["agent-credentials"] }),
      client.invalidateQueries({ queryKey: ["host-secrets"] }),
    ]);
  return {
    start: useMutation({ mutationFn: () => start({}), onSettled: settle }),
    finish: useMutation({ mutationFn: (address: string) => finish({ address }), onSettled: settle }),
    cancel: useMutation({ mutationFn: () => cancel({}), onSettled: settle }),
    signOut: useMutation({ mutationFn: () => signOut({}), onSettled: settle }),
  };
}

/** The sandbox-host instance's MCP servers and what one host has loaded, while its MCP section is open. */
export function useHostMcp(name: string | null) {
  const get = useRpc(hostMcpRpc);
  return useQuery({
    queryKey: ["host-mcp", name],
    queryFn: () => get({ name: name! }),
    enabled: name !== null,
    // Each refresh runs `sbx mcp ls` plus one `sbx mcp inspect` per server; changes made here refresh it at once.
    refetchInterval: 15_000,
  });
}

/**
 * The MCP servers registered in the sandbox-host instance, with no host (the MCP servers tab, New
 * sandbox, the template editor). Each read runs `sbx mcp ls` and one `sbx mcp inspect` per server:
 * only the MCP servers tab polls (`poll`); changes made in the screens refresh it at once.
 */
export function useMcpRegistry(poll = false) {
  const get = useRpc(mcpRegistryRpc);
  return useQuery({ queryKey: ["mcp-registry"], queryFn: () => get({}), refetchInterval: poll ? 30_000 : false });
}

/** After the registry changed: every view of it, and the templates (which flag servers gone). */
function invalidateMcp(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["host-mcp"] }),
    client.invalidateQueries({ queryKey: ["mcp-registry"] }),
    client.invalidateQueries({ queryKey: ["templates"] }),
  ]);
}

export function useAddHostMcp() {
  const add = useRpc(addHostMcpRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof add>[0]) => add(input),
    onSettled: () => invalidateMcp(client),
  });
}

export function useRemoveHostMcp() {
  const remove = useRpc(removeHostMcpRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => remove({ name }),
    onSettled: () => invalidateMcp(client),
  });
}

/**
 * Turns one MCP server on or off for a sandbox host (`hosts.mcp-set`): the server records the choice
 * and loads or unloads it in its gateway. Then the sandbox's whole choice becomes its repository's
 * pre-selection (`hostMcp`), for its next sandbox; both run to the end even if the screen closes.
 */
export function useSetHostMcp(name: string, wanted: readonly string[] | undefined, repository: string | null) {
  const set = useRpc(setHostMcpRpc);
  const client = useQueryClient();
  const settings = useSettings(sandboxSettings);
  // The settings of the latest render, read once the sandbox's change is done.
  const latest = useRef(settings);
  latest.current = settings;
  return useMutation({
    mutationFn: async ({ server, on }: { server: string; on: boolean }) => {
      if (!wanted) throw new Error("its MCP servers are not known yet: try again");
      const result = await set({ name, servers: on ? [...new Set([...wanted, server])] : wanted.filter((entry) => entry !== server) });
      let preselectionError: string | null = null;
      if (repository) {
        try {
          const current = latest.current;
          if (current.status !== "ready") throw new Error("the settings are not loaded");
          const hostMcp = { ...current.values.hostMcp, [repository]: [...result.wanted].sort() };
          if (hostMcp[repository].length === 0) delete hostMcp[repository];
          await saveSettings(current, { ...current.values, hostMcp });
        } catch (error) {
          preselectionError = error instanceof Error ? error.message : String(error);
        }
      }
      return { ...result, preselectionError };
    },
    onSettled: () => Promise.all([client.invalidateQueries({ queryKey: ["host-mcp", name] }), client.invalidateQueries({ queryKey: ["hosts"] })]),
  });
}

/** The service secrets that apply to a sandbox host, while its Secrets section is open. */
export function useHostSecrets(name: string | null) {
  const get = useRpc(hostSecretsRpc);
  return useQuery({ queryKey: ["host-secrets", name], queryFn: () => get({ name: name! }), enabled: name !== null });
}

export function useSetHostSecret() {
  const set = useRpc(setHostSecretRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof set>[0]) => set(input),
    onSettled: () => client.invalidateQueries({ queryKey: ["host-secrets"] }),
  });
}

export function useRemoveHostSecret() {
  const remove = useRpc(removeHostSecretRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof remove>[0]) => remove(input),
    onSettled: () => client.invalidateQueries({ queryKey: ["host-secrets"] }),
  });
}

/** A sandbox host as sbx sees it (status, resources, image, disk, ports), while its detail is shown. */
export function useHostDetails(name: string | null) {
  const get = useRpc(hostDetailsRpc);
  return useQuery({
    queryKey: ["host-details", name],
    queryFn: () => get({ name: name! }),
    enabled: name !== null,
    // Three quick sbx calls (ls, inspect, df); Publish, Unpublish, Start, Stop and Remove refresh it at once.
    refetchInterval: 15_000,
  });
}

export interface PortInput {
  name: string;
  sandboxPort: number;
  hostPort: number;
}

export function usePublishHostPort() {
  const publish = useRpc(publishHostPortRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: PortInput) => awaitOperation(await publish(input)),
    onSettled: () => client.invalidateQueries({ queryKey: ["host-details"] }),
  });
}

export function useUnpublishHostPort() {
  const unpublish = useRpc(unpublishHostPortRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: PortInput) => awaitOperation(await unpublish(input)),
    onSettled: () => client.invalidateQueries({ queryKey: ["host-details"] }),
  });
}

/** The skills library (sbx's skills store of the sandbox-host instance), with who uses each skill. */
export function useSkillsLibrary() {
  const get = useRpc(skillsLibraryRpc);
  return useQuery({ queryKey: ["skills-library"], queryFn: () => get({}) });
}

/** After the library changed: the library, the hosts' own skills (their copies were refreshed) and the templates (which flag skills gone). */
function invalidateSkills(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["skills-library"] }),
    client.invalidateQueries({ queryKey: ["host-skills"] }),
    client.invalidateQueries({ queryKey: ["templates"] }),
  ]);
}

/** Adds skills from a git repository; waits for it (a clone can outlast an RPC). */
export function useAddSkills() {
  const add = useRpc(addSkillsRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: Parameters<typeof add>[0]) => awaitOperation(await add(input)),
    onSettled: () => invalidateSkills(client),
  });
}

/** Imports this host's own skills into the library. */
export function useImportSkills() {
  const start = useRpc(importSkillsRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (replace: boolean) => awaitOperation(await start(replace ? { replace: true } : {})),
    onSettled: () => invalidateSkills(client),
  });
}

/** Updates skills added from repositories: all of them, or the one named. */
export function useUpdateSkills() {
  const update = useRpc(updateSkillsRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (skill: string | null) => awaitOperation(await update(skill ? { skills: [skill] } : {})),
    onSettled: () => invalidateSkills(client),
  });
}

export function useRemoveSkill() {
  const remove = useRpc(removeSkillRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (skill: string) => remove({ skill }),
    onSettled: () => invalidateSkills(client),
  });
}

/** A host's chosen skills (null: it sees the whole library until Recreated) and why its copies last failed. */
export function useHostSkills(name: string | null) {
  const get = useRpc(hostSkillsRpc);
  return useQuery({ queryKey: ["host-skills", name], queryFn: () => get({ name: name! }), enabled: name !== null });
}

/**
 * Chooses a host's skills: `skills` for every agent (a shared VM), or `profiles` for some (a per-agent
 * VM). Its folders change at once; the agents see them from their next session.
 */
export function useSetHostSkills(name: string) {
  const set = useRpc(setHostSkillsRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { skills?: string[]; profiles?: { id: string; skills: string[] }[] }) => set({ name, ...input }),
    onSuccess: (result) => client.setQueryData(["host-skills", name], (current: object | undefined) => ({ ...current, ...result })),
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["host-skills", name] }),
        client.invalidateQueries({ queryKey: ["host-profiles", name] }),
        client.invalidateQueries({ queryKey: ["hosts"] }),
        client.invalidateQueries({ queryKey: ["skills-library"] }),
      ]),
  });
}

/** A host's profiles (each agent's skills, rules and MCP), how its VM delivers them, and its last rules or MCP error. */
export function useHostProfiles(name: string | null) {
  const get = useRpc(hostProfilesRpc);
  return useQuery({ queryKey: ["host-profiles", name], queryFn: () => get({ name: name! }), enabled: name !== null });
}

/** After a host's profiles changed: its profiles, its skills view, the list, and the libraries (who uses what). */
function invalidateProfiles(client: QueryClient, name: string) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["host-profiles", name] }),
    client.invalidateQueries({ queryKey: ["host-skills", name] }),
    client.invalidateQueries({ queryKey: ["hosts"] }),
    client.invalidateQueries({ queryKey: ["rules-library"] }),
  ]);
}

/** Chooses some agents' rules (a per-agent VM only). */
export function useSetHostRules(name: string) {
  const set = useRpc(setHostRulesRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (profiles: { id: string; rules: string[] }[]) => set({ name, profiles }),
    onSettled: () => invalidateProfiles(client, name),
  });
}

/** Turns the sandbox's MCP servers on or off for some agents (all or none per agent: one gateway serves them). */
export function useSetAgentMcp(name: string) {
  const set = useRpc(setAgentMcpRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (agents: { id: string; mcp: boolean }[]) => set({ name, agents }),
    onSettled: () => invalidateProfiles(client, name),
  });
}

/** The rules library: the plugin's own folder of agent rules, with who uses each rule. */
export function useRulesLibrary() {
  const get = useRpc(rulesLibraryRpc);
  return useQuery({ queryKey: ["rules-library"], queryFn: () => get({}) });
}

/** One rule's text, while it is being edited. */
export function useRuleText(name: string | null) {
  const get = useRpc(readRuleRpc);
  return useQuery({ queryKey: ["rule-text", name], queryFn: () => get({ name: name! }), enabled: name !== null, staleTime: 0 });
}

/** After the rules library changed: the library, the hosts' profiles (rules errors), the templates (which flag rules gone). */
function invalidateRules(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["rules-library"] }),
    client.invalidateQueries({ queryKey: ["rule-text"] }),
    client.invalidateQueries({ queryKey: ["host-profiles"] }),
    client.invalidateQueries({ queryKey: ["templates"] }),
  ]);
}

export function useSaveRule() {
  const save = useRpc(saveRuleRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof save>[0]) => save(input),
    onSettled: () => invalidateRules(client),
  });
}

export function useImportRules() {
  const run = useRpc(importRulesRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (replace: boolean) => run(replace ? { replace: true } : {}),
    onSettled: () => invalidateRules(client),
  });
}

export function useRemoveRule() {
  const remove = useRpc(removeRuleRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => remove({ name }),
    onSettled: () => invalidateRules(client),
  });
}

/** The templates, with what each stores or lacks. */
export function useTemplates() {
  const list = useRpc(listTemplatesRpc);
  return useQuery({ queryKey: ["templates"], queryFn: () => list({}) });
}

/** After a template changed: the list, and the library (which names the templates of each skill). */
function invalidateTemplates(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["templates"] }),
    client.invalidateQueries({ queryKey: ["skills-library"] }),
    client.invalidateQueries({ queryKey: ["rules-library"] }),
  ]);
}

export function useSaveTemplateFromHost() {
  const save = useRpc(saveTemplateFromHostRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof save>[0]) => save(input),
    onSettled: () => invalidateTemplates(client),
  });
}

export function useSaveTemplate() {
  const save = useRpc(saveTemplateRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof save>[0]) => save(input),
    onSettled: () => invalidateTemplates(client),
  });
}

export function useEditTemplate() {
  const edit = useRpc(editTemplateRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof edit>[0]) => edit(input),
    onSettled: () => invalidateTemplates(client),
  });
}

export function useRemoveTemplate() {
  const remove = useRpc(removeTemplateRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => remove({ id }),
    onSettled: () => invalidateTemplates(client),
  });
}
