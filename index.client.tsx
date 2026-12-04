import { parchmentThemes } from "@drungrin/paseo-ui-kit";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { DOCKER_ICON } from "./client/docker-icon";
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect } from "react";
import { reconcileHostsRpc } from "./shared/hosts";
import { SandboxHostsScreen } from "./client/hosts-screen";
import { NewSandboxScreen } from "./client/new-sandbox-screen";
import { SettingsScreen } from "./client/settings-screen";

/**
 * Beside New workspace: a workspace in its own VM, served by a Paseo inside it. Mounted whenever
 * the sidebar is, it also hands this daemon's API to the plugin (`hosts.reconcile`), which needs
 * it to stop idle sandbox hosts and archive emptied ones.
 */
function NewSandboxItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const reconcile = useRpc(reconcileHostsRpc);
  useEffect(() => {
    // Idempotent; repeated so a plugin process that restarted under a mounted sidebar gets it too.
    const send = () => {
      reconcile({}).catch((error: unknown) => console.warn(`[paseo-sbx] handing the API to the sandbox host observer: ${error}`));
    };
    send();
    const timer = setInterval(send, 60_000);
    return () => clearInterval(timer);
  }, [reconcile]);
  return (
    <SidebarRow
      icon="Container"
      label="New sandbox workspace"
      active={currentScreen?.screenId === "new-sandbox"}
      onPress={() => openScreen({ screenId: "new-sandbox" })}
    />
  );
}

/** The sandbox hosts of this daemon: their status, disk and ports, network, MCP servers and secrets. */
function SandboxHostsItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Server"
      label="Sandbox hosts"
      active={currentScreen?.screenId === "sandbox-hosts"}
      onPress={() => openScreen({ screenId: "sandbox-hosts" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addTheme(parchmentThemes.light);
  client.addTheme(parchmentThemes.dark);
  client.addScreen({ id: "new-sandbox", title: "New sandbox workspace", Component: NewSandboxScreen });
  client.addSidebarHeaderItem({ id: "new-sandbox", title: "New sandbox workspace", Component: NewSandboxItem });
  client.addScreen({ id: "sandbox-hosts", title: "Sandbox hosts", Component: SandboxHostsScreen });
  client.addSidebarHeaderItem({ id: "sandbox-hosts", title: "Sandbox hosts", Component: SandboxHostsItem });
  client.addSettingsScreen({ id: "defaults", title: "Docker Sandboxes", icon: DOCKER_ICON, Component: SettingsScreen });
  return () => {};
}
