import type { PluginServerContext } from "@getpaseo/plugin/server";
import { cliWanted } from "./shared/cli-tools";
import { mcpChoicesKey } from "./shared/mcp";
import { sandboxSettings, type SandboxSettings } from "./shared/settings";
import { gsdSessionsKey, reconcileGsdSessionDirs } from "./server/gsd-sessions";
import { registerHandlers } from "./server/handlers";
import { registerHolds } from "./server/holds";
import { registerHooks } from "./server/hooks";
import { registerCliHandlers } from "./server/cli-handlers";
import { syncCliTools } from "./server/cli-tools";
import { applyMcpChoices } from "./server/mcp";
import { cancelAllSignIns } from "./server/mcp-signin";
import { installBinFiles, pluginPaths } from "./server/paths";
import { migrateSettings } from "./server/settings-migration";
import { syncStarship } from "./server/starship";
import { reconcileRecreatingMarkers } from "./server/state";
import { HostDaemons, sbxSpawner, waitHealthy } from "./server/hosts/daemon";
import { readGateway } from "./server/hosts/gateway";
import { cancelDockerSignIn, sbxLoginSpawner } from "./server/hosts/docker-signin";
import { reconcileNetwork, registerHostHandlers, startHostRuntime } from "./server/hosts/handlers";
import { instanceReady, instanceSecured } from "./server/hosts/instance";
import { changedKeys } from "./server/hosts/network";
import { reconcileMcp } from "./server/hosts/mcp";
import { HostObserver } from "./server/hosts/observer";
import { findPaseoInstall } from "./server/hosts/paseo-install";
import { hostPaths } from "./server/hosts/paths";
import { freeLoopbackPort, type HostDeps } from "./server/hosts/provision";
import { sbxRunner } from "./server/hosts/sbx";

export default function contribute(server: PluginServerContext) {
  const paths = pluginPaths();
  installBinFiles(paths);
  for (const name of reconcileRecreatingMarkers(paths)) {
    console.warn(`[paseo-sbx] ${name}: a recreation was interrupted; its next launch creates it again`);
  }
  const settings = server.registerSettings({ ...sandboxSettings, migrate: migrateSettings });

  // Invalid stored settings never fall back to defaults: that could silently turn routing off
  // or reopen the network policy. Keep the last valid values for this process, else fail.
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
      `paseo-sbx settings are invalid (${state.error}). Fix or reset them in Settings > Plugins > Sandboxes.`,
    );
  }

  // GSD Path's config gets the sandboxes' session folders: at start, for each new sandbox and when
  // the integration's settings change. Updates run one after another.
  let gsdUpdates = Promise.resolve();
  function updateGsdSessions(values?: SandboxSettings): Promise<void> {
    gsdUpdates = gsdUpdates
      .then(async () => {
        const result = reconcileGsdSessionDirs(paths, values ?? (await readSettings()));
        if (result.status === "invalid-config") {
          console.warn(`[paseo-sbx] GSD Path config ${result.configPath} is unreadable (${result.error}); session folders not listed`);
        }
      })
      .catch((error) => console.warn(`[paseo-sbx] listing session folders for GSD Path: ${error instanceof Error ? error.message : error}`));
    return gsdUpdates;
  }

  const deps = { paths, readSettings, updateGsdSessions: () => updateGsdSessions() };
  registerHooks(server, deps);
  registerHandlers(server, deps);
  registerCliHandlers(server, deps);
  const releaseHolds = registerHolds(server, deps);

  // Sandbox hosts: each VM runs its own Paseo daemon, registered here as a connected host.
  const hosts = hostPaths();
  const hostDeps: HostDeps = {
    paths: hosts,
    run: sbxRunner(hosts),
    // Every launch of B goes through the instance check, whoever asks for it.
    daemons: new HostDaemons(sbxSpawner(hosts), hosts.paseoRuntime, undefined, instanceSecured),
    paseoInstall: () => findPaseoInstall(),
    readGateway: () => readGateway(),
    freePort: freeLoopbackPort,
    waitHealthy: (port) => waitHealthy(port),
    networkRules: async (source) => (await readSettings()).hostNetwork[source] ?? [],
    mcpServers: async (source) => (await readSettings()).hostMcp[source] ?? [],
  };
  const hostObserver = new HostObserver(hostDeps, async () => (await readSettings()).hostKeepAliveMinutes);
  registerHostHandlers(server, hostDeps, hostObserver, sbxLoginSpawner(hosts), async () => (await readSettings()).hostMcp);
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
    networking = networking.then(() => reconcileNetwork(hostDeps, (source) => next[source] ?? [], changed));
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
    mcpLoading = mcpLoading.then(() => reconcileMcp(hostDeps, (source) => next[source] ?? [], changed));
  }

  // A changed MCP choice reaches the existing sandboxes at once, one change after another. The
  // choices at startup are only recorded: launches bring each sandbox to them (the wrapper).
  let mcpKey: string | null = null;
  let gsdKey: string | null = null;
  let applying = Promise.resolve();
  void settings.read().then((state) => {
    if (state.status !== "ready") return;
    mcpKey ??= mcpChoicesKey(state.values);
    gsdKey ??= gsdSessionsKey(state.values);
    void updateGsdSessions(state.values);
    void syncStarship(paths, state.values.starship);
    syncCliTools(paths, cliWanted(state.values));
    if (hostNetwork === null) applyHostNetwork(state.values.hostNetwork);
    if (hostMcp === null) applyHostMcp(state.values.hostMcp);
  });
  const unsubscribe = settings.subscribe((state) => {
    if (state.status !== "ready") return;
    applyHostNetwork(state.values.hostNetwork);
    applyHostMcp(state.values.hostMcp);
    void syncStarship(paths, state.values.starship);
    // Turning an additional CLI on, for every repository or one, is the consent to download it.
    syncCliTools(paths, cliWanted(state.values));
    const gsd = gsdSessionsKey(state.values);
    if (gsd !== gsdKey) {
      gsdKey = gsd;
      void updateGsdSessions(state.values);
    }
    const key = mcpChoicesKey(state.values);
    if (key === mcpKey) return;
    mcpKey = key;
    applying = applying
      .then(() => applyMcpChoices(paths, state.values))
      .catch((error) => console.warn(`[paseo-sbx] applying MCP choices: ${error instanceof Error ? error.message : error}`));
  });
  return () => {
    unsubscribe();
    releaseHolds();
    cancelAllSignIns();
    cancelDockerSignIn(false);
    hostObserver.stop();
    hostDeps.daemons.stopAll();
  };
}
