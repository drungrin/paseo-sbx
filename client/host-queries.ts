import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  addHostMcpRpc,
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
  hostMcpRpc,
  hostNetworkRpc,
  hostSecretsRpc,
  kubeContextsRpc,
  listHostsRpc,
  publishHostPortRpc,
  recreateHostRpc,
  removeHostMcpRpc,
  setHostMcpRpc,
  removeHostRpc,
  removeHostSecretRpc,
  setHostSecretRpc,
  startHostRpc,
  stopHostRpc,
  unpublishHostPortRpc,
} from "../shared/hosts";
import { getOperationRpc, type OperationView } from "../shared/operations";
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
    onSettled: () => client.invalidateQueries({ queryKey: ["hosts"] }),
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
  return Promise.all([client.invalidateQueries({ queryKey: ["hosts"] }), client.invalidateQueries({ queryKey: ["host-details"] })]);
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

export function useAddHostMcp() {
  const add = useRpc(addHostMcpRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof add>[0]) => add(input),
    onSettled: () => client.invalidateQueries({ queryKey: ["host-mcp"] }),
  });
}

export function useRemoveHostMcp() {
  const remove = useRpc(removeHostMcpRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => remove({ name }),
    onSettled: () => client.invalidateQueries({ queryKey: ["host-mcp"] }),
  });
}

/**
 * Chooses a sandbox host's MCP servers (`hosts.mcp-set`): the server records them and loads or
 * unloads them in its gateway. `change` gets the servers it wants now.
 */
export function useSetHostMcp(name: string, wanted: readonly string[] | undefined) {
  const set = useRpc(setHostMcpRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (change: (current: string[]) => string[]) => {
      if (!wanted) throw new Error("its MCP servers are not known yet: try again");
      return set({ name, servers: [...new Set(change([...wanted]))] });
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["host-mcp", name] }),
  });
}

/**
 * The MCP pre-selection of a repository's next sandbox (plugin settings, `hostMcp`, by repository
 * key), and a save that replaces it. Sandboxes already made keep their own servers.
 */
export function useRepositoryMcp(repository: string | null) {
  const settings = useSettings(sandboxSettings);
  const client = useQueryClient();
  const servers = settings.status === "ready" && repository ? (settings.values.hostMcp[repository] ?? []) : [];
  const save = useMutation({
    // Applied to the settings of the latest render, not the ones of the click: a change saved
    // meanwhile (another server turned off while one is being registered) stays.
    mutationFn: async (change: (current: string[]) => string[]) => {
      if (settings.status !== "ready" || !repository) throw new Error("settings or the repository are not known yet: try again");
      const next = change(settings.values.hostMcp[repository] ?? []);
      const hostMcp = { ...settings.values.hostMcp, [repository]: [...new Set(next)].sort() };
      if (hostMcp[repository].length === 0) delete hostMcp[repository];
      await saveSettings(settings, { ...settings.values, hostMcp });
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["host-mcp"] }),
  });
  return { ready: settings.status === "ready", servers, save };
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
