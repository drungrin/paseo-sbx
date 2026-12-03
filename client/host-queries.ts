import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { cancelHostRpc, createHostRpc, hostBranchesRpc, listHostsRpc, removeHostRpc, startHostRpc, stopHostRpc } from "../shared/hosts";
import { useAwaitOperation } from "./queries";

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
    onSettled: () => client.invalidateQueries({ queryKey: ["hosts"] }),
  });
}

export function useStopHost() {
  const stop = useRpc(stopHostRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => awaitOperation(await stop({ name })),
    onSettled: () => client.invalidateQueries({ queryKey: ["hosts"] }),
  });
}

export function useRemoveHost() {
  const remove = useRpc(removeHostRpc);
  const awaitOperation = useAwaitOperation();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => awaitOperation(await remove({ name })),
    onSettled: () => client.invalidateQueries({ queryKey: ["hosts"] }),
  });
}
