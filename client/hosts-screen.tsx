import { openExternalUrl, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text } from "react-native";
import { CANCELLING, CAPTURING_COMMITS, type HostDetails, type HostRecord, type ListedHost } from "../shared/hosts";
import { baseName, errorMessage, formatMiB, formatSize, hostAgentsLine, newerVersions, sandboxStatus } from "./format";
import { Figures, Frame, StatusChip } from "./frame";
import { DockerSignInSection } from "./docker-signin";
import { HostAgentsSection } from "./host-agents";
import { HostKubernetesSection } from "./host-kubernetes";
import { HostMcpSection } from "./host-mcp";
import { HostNetworkSection } from "./host-network";
import { HostSecretsSection } from "./host-secrets";
import {
  useCancelHost,
  useHostDetails,
  useHostRecords,
  usePublishHostPort,
  useRemoveHost,
  useStartHost,
  useStopHost,
  useUnpublishHostPort,
} from "./host-queries";
import { Actions, Button, ConfirmButton, Field, ListRow, Note, Section, Stat, Toggle, text, type Theme } from "./kit";

type HostRow = ListedHost;
type Busy = { isPending: boolean; variables?: unknown };
const busyFor = (mutation: Busy, name: string) => mutation.isPending && mutation.variables === name;

/**
 * Creations under way, and the ones that failed or were left half done (a crash): their step, and
 * Cancel for a live one or Remove for what is left. Shown on the New sandbox workspace screen too.
 */
export function InProgressSection({
  hosts,
  theme,
  onDetails,
}: {
  hosts: readonly HostRow[];
  theme: Theme;
  /** Opens a host's detail, where a failed one can be recreated (the Sandbox hosts screen). */
  onDetails?(name: string): void;
}) {
  const cancel = useCancelHost();
  const remove = useRemoveHost();
  const rows = hosts.filter((record) => record.state === "provisioning" || record.state === "failed");
  if (rows.length === 0) return null;
  return (
    <Section title="In progress" theme={theme}>
      {rows.map((record, index) => (
        <ListRow
          key={record.name}
          first={index === 0}
          title={`${baseName(record.source)}/${record.branch}`}
          detail={
            <Text style={text(theme, 12, "400", record.state !== "failed")}>
              {record.state === "failed"
                ? `Failed: ${record.error ?? "unknown error"}${record.recreating && !onDetails ? " Recreate is in Sandbox hosts, in this host's Details." : ""}`
                : record.creating
                  ? `${record.step ?? "Working"}…`
                  : "Stopped before it finished: remove what is left."}
            </Text>
          }
          aside={
            record.creating ? (
              <Button
                label={record.step === CANCELLING ? "Cancelling" : "Cancel"}
                small
                busy={busyFor(cancel, record.name) || record.step === CANCELLING}
                onPress={() => cancel.mutate(record.name)}
                theme={theme}
              />
            ) : (
              <>
                {onDetails && record.recreating ? <Button label="Details" small onPress={() => onDetails(record.name)} theme={theme} /> : null}
                <ConfirmButton
                  label="Remove"
                  confirmLabel={
                    !record.recreating
                      ? "Remove what is left"
                      : record.step === CAPTURING_COMMITS
                        ? "Remove the VM with its commits"
                        : "Remove, with the VM's commits"
                  }
                  small
                  busy={busyFor(remove, record.name)}
                  onConfirm={() => remove.mutate(record.name)}
                  theme={theme}
                />
              </>
            )
          }
          theme={theme}
        />
      ))}
      {cancel.error ? <Note tone="danger" theme={theme}>{errorMessage(cancel.error)}</Note> : null}
      {remove.error ? <Note tone="danger" theme={theme}>{errorMessage(remove.error)}</Note> : null}
    </Section>
  );
}

const STATE_LABEL: Record<HostRecord["state"], string> = {
  provisioning: "Creating",
  active: "Running",
  stopped: "Stopped",
  archived: "Archived",
  failed: "Failed",
};

type Tab = "ports" | "agents" | "network" | "kubernetes" | "mcp" | "secrets";

const LOOPBACK = new Set(["", "127.0.0.1"]);

/** A whole number from 1 to 65535, or null. */
function parsePort(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * The ports of a sandbox host's VM published on this host's loopback: Paseo's own connection, and
 * the ones published here for web apps running in the VM (Open, Unpublish); a form to publish one.
 */
function PortsSection({ record, theme, onClose }: { record: ListedHost; theme: Theme; onClose(): void }) {
  const details = useHostDetails(record.name);
  const publish = usePublishHostPort();
  const unpublish = useUnpublishHostPort();
  const [sandboxPort, setSandboxPort] = useState("");
  const [hostPort, setHostPort] = useState("");
  const vmPort = parsePort(sandboxPort);
  const loopbackPort = parsePort(hostPort);
  const running = record.state === "active";
  const ready = running && vmPort !== null && loopbackPort !== null && !publish.isPending;
  // A stopped VM lists no ports: the last list may still be there until the next refresh.
  const ports = running ? (details.data?.ports ?? []) : [];

  function submit() {
    if (!ready || vmPort === null || loopbackPort === null) return;
    publish.mutate(
      { name: record.name, sandboxPort: vmPort, hostPort: loopbackPort },
      {
        onSuccess: () => {
          setSandboxPort("");
          setHostPort("");
        },
      },
    );
  }

  return (
    <Section
      title={`Ports · ${baseName(record.source)}/${record.branch}`}
      aside={<Button label="Close" small kind="quiet" onPress={onClose} theme={theme} />}
      theme={theme}
    >
      <Note theme={theme}>
        A web app in the VM opens in your browser through a port of this host, on 127.0.0.1 only. In the VM it must listen on
        0.0.0.0, not 127.0.0.1.
      </Note>
      {!running ? (
        <Note theme={theme}>
          {record.ports.length === 0
            ? "The VM is not running: it publishes nothing now."
            : `The VM is not running. These ports stay held for it, so no other sandbox host takes them, and come back when it starts: ${record.ports
                .map((port) => `127.0.0.1:${port.hostPort} → ${port.sandboxPort}`)
                .join(", ")}.`}
        </Note>
      ) : ports.length === 0 && details.data?.exists === true ? (
        <Note theme={theme}>None.</Note>
      ) : null}
      {ports.map((port, index) => {
        const address = `http://127.0.0.1:${port.hostPort}`;
        const input = { name: record.name, sandboxPort: port.sandboxPort, hostPort: port.hostPort };
        const busy = unpublish.isPending && unpublish.variables?.hostPort === port.hostPort && unpublish.variables.sandboxPort === port.sandboxPort;
        return (
          <ListRow
            key={`${port.hostIp}:${port.hostPort}:${port.sandboxPort}`}
            first={index === 0}
            title={`${port.hostIp || "127.0.0.1"}:${port.hostPort} → ${port.sandboxPort}`}
            detail={port.paseo ? "Paseo in the VM: this daemon's connection to the host" : port.protocol}
            monospace
            aside={
              // The screen publishes on loopback only; another address was published outside it.
              port.paseo || !LOOPBACK.has(port.hostIp) ? null : (
                <>
                  <Button label="Open" small onPress={() => void openExternalUrl(address)} theme={theme} />
                  <ConfirmButton
                    label="Unpublish"
                    confirmLabel={`Unpublish ${port.hostPort}`}
                    small
                    busy={busy}
                    onConfirm={() => unpublish.mutate(input)}
                    theme={theme}
                  />
                </>
              )
            }
            theme={theme}
          />
        );
      })}
      {running ? (
        <>
          <Text style={text(theme, 13, "600")}>Publish a port</Text>
          <Field
            label="Port in the VM"
            value={sandboxPort}
            onChangeText={setSandboxPort}
            placeholder="3000"
            error={sandboxPort.trim() !== "" && vmPort === null ? "A port from 1 to 65535." : null}
            width={140}
            theme={theme}
          />
          <Field
            label="Port on this host (127.0.0.1)"
            hint="Pick one that is free here."
            value={hostPort}
            onChangeText={setHostPort}
            onSubmit={submit}
            placeholder="3000"
            error={hostPort.trim() !== "" && loopbackPort === null ? "A port from 1 to 65535." : null}
            width={140}
            theme={theme}
          />
          <Actions>
            <Button label="Publish" small kind="primary" busy={publish.isPending} disabled={!ready} onPress={submit} theme={theme} />
          </Actions>
        </>
      ) : null}
      {publish.error ? <Note tone="danger" theme={theme}>{errorMessage(publish.error)}</Note> : null}
      {unpublish.error ? <Note tone="danger" theme={theme}>{errorMessage(unpublish.error)}</Note> : null}
    </Section>
  );
}

/** A host's Kubernetes front: the contexts its VM reaches through it, the ones it cannot serve, and why. */
function KubernetesNote({ record, view, theme }: { record: ListedHost; view: HostDetails["kubernetes"]; theme: Theme }) {
  if (!view) {
    return <Note theme={theme}>{`Kubernetes: its front (127.0.0.1:${record.kube!.port}) runs while the host does.`}</Note>;
  }
  const lines = [
    view.state === "starting"
      ? "Kubernetes: the front is starting."
      : view.contexts.length + view.skipped.length === 0
        ? `Kubernetes: its front on 127.0.0.1:${view.port} serves no context.`
        : `Kubernetes, through its front on 127.0.0.1:${view.port}:`,
    ...view.contexts.map((context) => `• ${context.name}${context.namespace ? ` (${context.namespace})` : ""}`),
    ...view.skipped.map((context) => `• ${context.name} left out: ${context.reason}`),
  ];
  return (
    <>
      <Note theme={theme}>{lines.join("\n")}</Note>
      {view.error ? <Note tone={view.state === "failed" ? "danger" : "warning"} theme={theme}>{view.error}</Note> : null}
    </>
  );
}

/** One sandbox host as sbx sees it now (status, resources, image, disk), and its sections. */
function HostDetail({ record, theme, onClose }: { record: ListedHost; theme: Theme; onClose(): void }) {
  const details = useHostDetails(record.name);
  const [tab, setTab] = useState<Tab>("ports");
  const data = details.data;
  const status = data?.exists === false ? null : (data?.status ?? null);
  // Without sbx's list, the status is unknown: the problem below says why.
  const chip = data && data.exists !== null ? sandboxStatus(status) : null;
  const disk = data?.disk ?? null;
  const diskTotal = disk ? (disk.filesystemBytes ?? 0) + (disk.dockerBytes ?? 0) : null;
  const closeTab = () => setTab("ports");
  return (
    <>
      <Section
        overline="Sandbox host"
        title={`${baseName(record.source)}/${record.branch}`}
        aside={
          <>
            {chip ? <StatusChip theme={theme} label={chip.label} tone={chip.tone} moving={chip.moving} /> : null}
            <Button label="Close" small kind="quiet" onPress={onClose} theme={theme} />
          </>
        }
        theme={theme}
      >
        <Figures>
          <Stat theme={theme} label="State" value={STATE_LABEL[record.state]} detail={data?.exists === false ? "sbx has no such sandbox" : null} size={18} />
          <Stat
            theme={theme}
            label="Resources"
            value={data?.memoryMiB != null ? formatMiB(data.memoryMiB) : "—"}
            detail={data?.cpus != null ? `${data.cpus} ${data.cpus === 1 ? "CPU" : "CPUs"}` : null}
            size={18}
          />
          <Stat
            theme={theme}
            label="Disk"
            value={diskTotal !== null ? formatSize(diskTotal) : "—"}
            detail={
              disk
                ? `files ${disk.filesystemBytes !== null ? formatSize(disk.filesystemBytes) : "—"} · Docker ${disk.dockerBytes !== null ? formatSize(disk.dockerBytes) : "—"}`
                : null
            }
            size={18}
          />
        </Figures>
        <Text style={text(theme, 12, "600", true)}>Agents</Text>
        <Text selectable style={text(theme, 13)}>
          {hostAgentsLine(record)}
        </Text>
        {!record.workload ? (
          <Note theme={theme}>
            Created before the agent catalog: it runs sbx's claude workload, with Claude only. Recreate (Agents) moves it to the
            agents you choose.
          </Note>
        ) : record.agents.some((agent) => !agent.enabled) ? (
          <Note theme={theme}>
            An agent is off when sbx had no key for it as the VM was created; a key stored later does not turn it on. Recreate
            (Agents) with the key typed on its card, or stored globally.
          </Note>
        ) : null}
        {newerVersions(record) ? <Note theme={theme}>Newer versions available: Recreate (Agents) takes them.</Note> : null}
        <Text selectable style={text(theme, 12, "400", true)}>
          {`Sandbox ${record.name} · image ${data?.image ?? "—"} · Paseo on 127.0.0.1:${record.port}\nRepository ${record.source} · staging clone ${record.staging}`}
        </Text>
        <Note theme={theme}>
          Disk is what this sandbox adds on this host: its files' changes and its Docker volume. The image is shared by every
          sandbox host.
        </Note>
        {record.kube && record.kubeAccess ? <KubernetesNote record={record} view={data?.kubernetes ?? null} theme={theme} /> : null}
        {record.error ? <Note tone="danger" theme={theme}>{record.error}</Note> : null}
        {(data?.problems ?? []).map((problem) => (
          <Note key={problem} tone="warning" theme={theme}>
            {problem}
          </Note>
        ))}
        {details.error ? <Note tone="danger" theme={theme}>{errorMessage(details.error)}</Note> : null}
        <Toggle<Tab>
          label="Show"
          options={[
            { value: "ports", label: "Ports" },
            { value: "agents", label: "Agents" },
            { value: "network", label: "Network" },
            { value: "kubernetes", label: "Kubernetes" },
            { value: "mcp", label: "MCP" },
            { value: "secrets", label: "Secrets" },
          ]}
          value={tab}
          onChange={setTab}
          theme={theme}
        />
      </Section>
      {tab === "ports" ? <PortsSection record={record} theme={theme} onClose={onClose} /> : null}
      {tab === "agents" ? <HostAgentsSection key={record.name} record={record} theme={theme} onClose={closeTab} /> : null}
      {tab === "network" ? <HostNetworkSection record={record} theme={theme} onClose={closeTab} /> : null}
      {tab === "kubernetes" ? <HostKubernetesSection record={record} theme={theme} onClose={closeTab} onRecreate={() => setTab("agents")} /> : null}
      {tab === "mcp" ? <HostMcpSection record={record} theme={theme} onClose={closeTab} /> : null}
      {tab === "secrets" ? <HostSecretsSection record={record} theme={theme} onClose={closeTab} /> : null}
    </>
  );
}

/**
 * "Sandbox hosts": every sandbox host of this daemon with Open, Start or Stop, Restore and Remove,
 * and one host's detail: its status, resources, image and disk as sbx reports them, the ports it
 * publishes on this host, and its network, MCP servers and secrets.
 */
export function SandboxHostsScreen({ theme, layout, navigation }: PluginScreenProps) {
  const records = useHostRecords();
  const start = useStartHost();
  const stop = useStopHost();
  const remove = useRemoveHost();
  const [selected, setSelected] = useState<string | null>(null);

  const hosts = records.data?.hosts ?? [];
  const listed = hosts
    .filter((record) => record.state === "active" || record.state === "stopped" || record.state === "archived")
    .sort((a, b) => Number(a.state === "archived") - Number(b.state === "archived") || b.createdAt - a.createdAt);
  // Any state: a host being recreated, or one whose Recreate failed, keeps its detail.
  const selectedRecord = hosts.find((record) => record.name === selected) ?? null;
  // One Start or Stop at a time: the screen follows (and opens) the result of the last one only.
  const lifecycleBusy = start.isPending || stop.isPending;

  function open(record: { serverId: string | null; workspaceId: string | null }) {
    if (record.serverId && record.workspaceId) {
      navigation?.openWorkspace({ workspaceId: record.workspaceId, serverId: record.serverId, focusHost: false });
    }
  }
  const startAndOpen = (name: string) => start.mutate(name, { onSuccess: (started) => open(started) });

  return (
    <Frame
      title="Sandbox hosts"
      description="Each sandbox host is a Docker Sandboxes VM serving its workspace with a Paseo of its own. Create one from New sandbox workspace."
      notes={[
        "Stop keeps everything and frees the VM's memory; a host without agents stops by itself after the keep-alive (plugin settings). A host whose workspaces were all archived is archived too: Restore brings it back with its agents' history.",
        "Remove deletes the VM with its clone, agents and history, and the staging clone: fetch the commits you want to keep first (`git fetch sandbox-<sandbox>` in the staging clone).",
        "Ports publish a web app running in the VM on this host's 127.0.0.1, at the port you pick; sbx keeps them while the VM is stopped.",
        "Recreate (a host's Agents) makes its VM again with other agents or newer versions, on the same branch: the VM's commits are kept in the staging clone; its uncommitted work, B's agents and the host's own secrets are not.",
      ]}
      compact={layout.compact}
      theme={theme}
    >
      <DockerSignInSection theme={theme} />
      <InProgressSection hosts={hosts} theme={theme} onDetails={setSelected} />
      <Section title="Hosts" theme={theme}>
        {records.data && listed.length === 0 ? <Note theme={theme}>No sandbox host yet.</Note> : null}
        {listed.map((record, index) => (
          <ListRow
            key={record.name}
            first={index === 0}
            title={`${baseName(record.source)}/${record.branch}`}
            detail={`${STATE_LABEL[record.state]}${record.error ? ` · ${record.error}` : ""}`}
            stacked={layout.compact}
            aside={
              <>
                {record.state === "active" && record.serverId && record.workspaceId ? (
                  <Button label="Open" small onPress={() => open(record)} theme={theme} />
                ) : null}
                {record.state === "active" ? (
                  <Button
                    label="Stop"
                    small
                    busy={busyFor(stop, record.name)}
                    disabled={lifecycleBusy && !busyFor(stop, record.name)}
                    onPress={() => stop.mutate(record.name)}
                    theme={theme}
                  />
                ) : (
                  <Button
                    label={record.state === "archived" ? "Restore" : "Start"}
                    small
                    busy={busyFor(start, record.name)}
                    disabled={lifecycleBusy && !busyFor(start, record.name)}
                    onPress={() => startAndOpen(record.name)}
                    theme={theme}
                  />
                )}
                <Button
                  label="Details"
                  small
                  kind={selected === record.name ? "primary" : "secondary"}
                  onPress={() => setSelected(selected === record.name ? null : record.name)}
                  theme={theme}
                />
                <ConfirmButton
                  label="Remove"
                  confirmLabel="Remove the VM and its work"
                  small
                  busy={busyFor(remove, record.name)}
                  onConfirm={() => remove.mutate(record.name, { onSuccess: () => selected === record.name && setSelected(null) })}
                  theme={theme}
                />
              </>
            }
            theme={theme}
          />
        ))}
        {start.error ? (
          <Note tone="danger" theme={theme}>
            Starting {String(start.variables)}: {errorMessage(start.error)}
          </Note>
        ) : null}
        {stop.error ? (
          <Note tone="danger" theme={theme}>
            Stopping {String(stop.variables)}: {errorMessage(stop.error)}
          </Note>
        ) : null}
        {remove.error ? <Note tone="danger" theme={theme}>{errorMessage(remove.error)}</Note> : null}
        {records.error ? <Note tone="danger" theme={theme}>{errorMessage(records.error)}</Note> : null}
      </Section>
      {selectedRecord ? (
        <HostDetail key={selectedRecord.name} record={selectedRecord} theme={theme} onClose={() => setSelected(null)} />
      ) : null}
    </Frame>
  );
}
