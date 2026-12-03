import type { PluginServerContext } from "@getpaseo/plugin/server";
import { cancelHostRpc, createHostRpc, hostBranchesRpc, listHostsRpc, removeHostRpc, startHostRpc } from "../../shared/hosts";
import { runOperation } from "../operations";
import { cancelCreation, createHost, isCreating, prepareHost, removeHost, resumeHosts, startHost, type HostDeps } from "./provision";
import { isHostName, listRecords, updateRecord } from "./records";
import { inspectSource, listBranches } from "./staging";

function checkedName(name: string): string {
  if (!isHostName(name)) throw new Error(`not a sandbox host: ${name}`);
  return name;
}

/**
 * Sandbox-host RPCs. Creation can outlast a plugin RPC (first image download), so it runs as an
 * operation the client polls with `operation.get`; the operation's target is the sandbox's name,
 * and its record shows the current step.
 */
export function registerHostHandlers(server: PluginServerContext, deps: HostDeps): void {
  server.handle(createHostRpc, async (input, { paseo }) => {
    const prepared = await prepareHost(input);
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
  server.handle(hostBranchesRpc, async ({ source }) => {
    const info = await inspectSource(source);
    const branches = await listBranches(info.root);
    if (branches.length === 0) throw new Error(`${info.root} has no commit yet: a sandbox starts from one`);
    return { root: info.root, current: info.branch, branches, uncommitted: info.uncommitted };
  });
  server.handle(listHostsRpc, async () => ({
    hosts: listRecords(deps.paths).map((record) => ({ ...record, creating: isCreating(record.name) })),
  }));
  server.handle(startHostRpc, async ({ name }, { paseo }) =>
    runOperation("start-host", checkedName(name), async () => {
      const record = await startHost(deps, paseo.hosts, name);
      return { name: record.name };
    }),
  );
  server.handle(removeHostRpc, async ({ name }, { paseo }) =>
    runOperation("remove-host", checkedName(name), async () => {
      await removeHost(deps, paseo.hosts, name);
      return { name };
    }),
  );
}

/**
 * Plugin start: a creation the previous process left half done is marked failed (its pieces stay
 * for Remove to clean), and B daemons of active sandbox hosts start again.
 */
export function startHostRuntime(deps: HostDeps): void {
  // One host's trouble stays with it: the rest of the plugin starts anyway.
  for (const record of listRecords(deps.paths)) {
    try {
      if (record.state === "provisioning") {
        updateRecord(deps.paths, record.name, { state: "failed", error: "the plugin stopped while creating it" });
      } else {
        resumeHosts(deps, [record]);
      }
    } catch (error) {
      console.warn(`[paseo-sbx] ${record.name}: at plugin start: ${error instanceof Error ? error.message : error}`);
    }
  }
}
