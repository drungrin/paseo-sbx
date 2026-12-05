import type { PluginServerContext } from "@getpaseo/plugin/server";
import { sandboxSettings, type SandboxSettings } from "./shared/settings";
import { migrateSettings } from "./server/settings-migration";
import { HostDaemons, sbxSpawner, waitHealthy } from "./server/hosts/daemon";
import { readGateway } from "./server/hosts/gateway";
import { cancelChatGptSignIn } from "./server/hosts/chatgpt-signin";
import { cancelDockerSignIn, sbxLoginSpawner } from "./server/hosts/docker-signin";
import { reconcileNetwork, registerHostHandlers, startHostRuntime } from "./server/hosts/handlers";
import { instanceReady, instanceSecured } from "./server/hosts/instance";
import { changedKeys } from "./server/hosts/network";
import { reconcileMcp } from "./server/hosts/mcp";
import { HostObserver } from "./server/hosts/observer";
import { HostFronts } from "./server/hosts/kubernetes";
import { findPaseoInstall } from "./server/hosts/paseo-install";
import { hostPaths } from "./server/hosts/paths";
import { freeLoopbackPort, type HostDeps } from "./server/hosts/provision";
import { sbxRunner } from "./server/hosts/sbx";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings({ ...sandboxSettings, migrate: migrateSettings });

  // Invalid stored settings never fall back to defaults: that could silently reopen the network.
  // Keep the last valid values for this process, else fail.
  let lastValid: SandboxSettings | null = null;
  async function readSettings(): Promise<SandboxSettings> {
    const state = await settings.read();
    if (state.status === "ready") {
      lastValid = state.values;
      return state.values;
    }
    if (lastValid) {
      console.warn(`[paseo-sbx] invalid settings, keeping the last valid ones: ${state.error}`);
      return lastValid;
    }
    throw new Error(
      `paseo-sbx settings are invalid (${state.error}). Fix or reset them in Settings > Plugins > Docker Sandboxes.`,
    );
  }

  // Sandbox hosts: each VM runs its own Paseo daemon, registered here as a connected host.
  const hosts = hostPaths();
  const run = sbxRunner(hosts);
  const kubeSettings = async () => (await readSettings()).kubernetes;
  // Each host's front (Claude gateway, Kubernetes) runs while its B does.
  const fronts = new HostFronts({ paths: hosts, run, readGateway: () => readGateway(), kubeSettings });
  const hostDeps: HostDeps = {
    paths: hosts,
    run,
    // Every launch of B goes through the instance check, whoever asks for it.
    daemons: new HostDaemons(sbxSpawner(hosts), hosts.paseoRuntime, undefined, instanceSecured, fronts),
    paseoInstall: () => findPaseoInstall(),
    readGateway: () => readGateway(),
    fronts,
    freePort: freeLoopbackPort,
    waitHealthy: (port) => waitHealthy(port),
    networkRules: async (repository) => (await readSettings()).hostNetwork[repository] ?? [],
    mcpServers: async (repository) => (await readSettings()).hostMcp[repository] ?? [],
  };
  const hostObserver = new HostObserver(hostDeps, async () => (await readSettings()).hostKeepAliveMinutes);
  registerHostHandlers(
    server,
    hostDeps,
    hostObserver,
    sbxLoginSpawner(hosts),
    async () => (await readSettings()).hostMcp,
  );
  void startHostRuntime(hostDeps);

  // A repository's network rules reach its sandbox hosts as soon as they change (and once at start,
  // for changes made while the plugin was not running), one round after another.
  let hostNetwork: Record<string, string[]> | null = null;
  let networking = Promise.resolve();
  function applyHostNetwork(next: Record<string, string[]>) {
    const before = hostNetwork;
    hostNetwork = next;
    const changed = before === null ? undefined : changedKeys(before, next);
    if (changed && changed.size === 0) return;
    // The round at start waits for the instance's settings (they may restart sandboxd); if they
    // could not be applied, it runs anyway and each host keeps its own error.
    if (!changed) networking = networking.then(() => instanceReady().catch(() => undefined));
    networking = networking.then(() => reconcileNetwork(hostDeps, (repository) => next[repository] ?? [], changed));
  }

  // The same for each repository's MCP servers, through sbx's gateway (stopped sandboxes included).
  let hostMcp: Record<string, string[]> | null = null;
  let mcpLoading = Promise.resolve();
  function applyHostMcp(next: Record<string, string[]>) {
    const before = hostMcp;
    hostMcp = next;
    const changed = before === null ? undefined : changedKeys(before, next);
    if (changed && changed.size === 0) return;
    if (!changed) mcpLoading = mcpLoading.then(() => instanceReady().catch(() => undefined));
    mcpLoading = mcpLoading.then(() => reconcileMcp(hostDeps, (repository) => next[repository] ?? [], changed));
  }

  // Changed Kubernetes settings reach the running fronts (and their VMs' kubeconfigs) at once.
  let kubernetes: SandboxSettings["kubernetes"] | null = null;
  function applyKubernetes(values: SandboxSettings) {
    const next = values.kubernetes;
    if (kubernetes && (kubernetes.enabled !== next.enabled || kubernetes.kubeconfig !== next.kubeconfig)) {
      fronts.refreshAll(!next.enabled || kubernetes.kubeconfig !== next.kubeconfig);
    }
    kubernetes = next;
  }

  void settings.read().then((state) => {
    if (state.status !== "ready") return;
    if (hostNetwork === null) applyHostNetwork(state.values.hostNetwork);
    if (hostMcp === null) applyHostMcp(state.values.hostMcp);
    if (kubernetes === null) applyKubernetes(state.values);
  });
  const unsubscribe = settings.subscribe((state) => {
    if (state.status !== "ready") return;
    applyHostNetwork(state.values.hostNetwork);
    applyHostMcp(state.values.hostMcp);
    applyKubernetes(state.values);
  });
  return () => {
    unsubscribe();
    cancelDockerSignIn(false);
    cancelChatGptSignIn();
    hostObserver.stop();
    hostDeps.daemons.stopAll();
    fronts.stopAll();
  };
}
