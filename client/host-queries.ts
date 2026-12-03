import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  addHostMcpRpc,
  cancelHostRpc,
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
  listHostsRpc,
  publishHostPortRpc,
  removeHostMcpRpc,
  removeHostRpc,
  removeHostSecretRpc,
  setHostSecretRpc,
  startHostRpc,
  stopHostRpc,
  unpublishHostPortRpc,
} from "../shared/hosts";
import { listOldSandboxesRpc, migrateOldSandboxRpc, migrationSchema, removeOldSandboxRpc } from "../shared/legacy";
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

/** Branches of a repository on this host; null source while none is chosen. */
export function useHostBranches(source: string | null) {
  const get = useRpc(hostBranchesRpc);
  return useQuery({
    queryKey: ["host-branches", source],
    queryFn: () => get({ source: source! }),
    enabled: source !== null,
    retry: false,
  });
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
 * The network rules of the repository a sandbox host was created from (plugin settings,
 * `hostNetwork`), and a save that replaces them; the server applies them to every sandbox host of
 * that repository.
 */
export function useRepositoryRules(source: string | null) {
  const settings = useSettings(sandboxSettings);
  const client = useQueryClient();
  const rules = settings.status === "ready" && source ? (settings.values.hostNetwork[source] ?? []) : [];
  const save = useMutation({
    mutationFn: async (next: string[]) => {
      if (settings.status !== "ready" || !source) throw new Error("settings are not loaded");
      const hostNetwork = { ...settings.values.hostNetwork, [source]: [...new Set(next)] };
      if (hostNetwork[source].length === 0) delete hostNetwork[source];
      await saveSettings(settings, { ...settings.values, hostNetwork });
    },
    // The server applies the change right after the save; the section's next poll shows it.
    onSettled: () => client.invalidateQueries({ queryKey: ["host-network"] }),
  });
  return { ready: settings.status === "ready", rules, save };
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
 * The MCP servers of the repository a sandbox host was created from (plugin settings, `hostMcp`),
 * and a save that replaces them; the server applies them to every sandbox host of that repository.
 */
export function useRepositoryMcp(source: string | null) {
  const settings = useSettings(sandboxSettings);
  const client = useQueryClient();
  const servers = settings.status === "ready" && source ? (settings.values.hostMcp[source] ?? []) : [];
  const save = useMutation({
    // Applied to the settings of the latest render, not the ones of the click: a change saved
    // meanwhile (another server turned off while one is being registered) stays.
    mutationFn: async (change: (current: string[]) => string[]) => {
      if (settings.status !== "ready" || !source) throw new Error("settings are not loaded");
      const next = change(settings.values.hostMcp[source] ?? []);
      const hostMcp = { ...settings.values.hostMcp, [source]: [...new Set(next)].sort() };
      if (hostMcp[source].length === 0) delete hostMcp[source];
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

/** The old model's sandboxes left on this host; polled while a Migrate or Remove runs. */
export function useOldSandboxes() {
  const list = useRpc(listOldSandboxesRpc);
  return useQuery({
    queryKey: ["old-sandboxes"],
    queryFn: () => list({}),
    refetchInterval: (query) => (query.state.data?.sandboxes.some((sandbox) => sandbox.busy) ? 3000 : 30_000),
  });
}

/** Migrates an old sandbox into a new sandbox host; can take minutes (creation, then the imports). */
export function useMigrateOldSandbox() {
  const migrate = useRpc(migrateOldSandboxRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => migrationSchema.parse(await awaitOperation(await migrate({ name }))),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["old-sandboxes"] });
      invalidateHost(client);
    },
  });
}

export function useRemoveOldSandbox() {
  const remove = useRpc(removeOldSandboxRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => awaitOperation(await remove({ name })),
    onSettled: () => void client.invalidateQueries({ queryKey: ["old-sandboxes"] }),
  });
}
