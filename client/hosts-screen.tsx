import {
  Alert,
  Badge,
  Button,
  Card,
  Dialog,
  Disclosure,
  Empty,
  Field,
  Input,
  Section,
  Stat,
  Tabs,
  useKitTokens,
  type Tone,
} from "@drungrin/paseo-ui-kit";
import { openExternalUrl, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, View } from "react-native";
import { CANCELLING, CAPTURING_COMMITS, type HostDetails, type HostRecord, type ListedHost } from "../shared/hosts";
import { GUEST_WORKSPACES, hostTitle, mountLine } from "../shared/workspace";
import { lostSignIns } from "./agent-credentials";
import { DockerSignInSection } from "./docker-signin";
import { errorMessage, formatMiB, formatSize, frontRoutesLine, hostAgentsLine, newerVersions, sandboxStatus } from "./format";
import { Actions, Divider, Frame, HelperText, ItemRow, MonoText, ResponsiveRow, StatusChip } from "./frame";
import { HostAgentsSection } from "./host-agents";
import { HostFoldersSection } from "./host-folders";
import { HostKubernetesSection } from "./host-kubernetes";
import { HostMcpSection, McpServersSection } from "./host-mcp";
import { HostNetworkSection } from "./host-network";
import {
  useAgentCredentials,
  useCancelHost,
  useHostDetails,
  useHostNetwork,
  useHostRecords,
  usePublishHostPort,
  useRemoveHost,
  useStartHost,
  useStopHost,
  useTemplates,
  useUnpublishHostPort,
  useWorkProjects,
} from "./host-queries";
import { HostSecretsSection } from "./host-secrets";
import { HostRulesSection } from "./host-rules";
import { rulesUnion } from "../shared/profiles";
import { HostSkillsSection } from "./host-skills";
import { WorkRepositories } from "./host-work";
import { hostRowLine } from "./library";
import { RulesLibrarySection, SkillsLibrarySection, TemplatesSection } from "./library-screens";
import { ProjectsSection } from "./projects-section";
import { TurnIntoTemplateDialog } from "./template-dialogs";
import { MODE_TEXT } from "./workspace-folders";

type HostRow = ListedHost;
type Busy = { isPending: boolean; variables?: unknown };
const busyFor = (mutation: Busy, name: string) => mutation.isPending && mutation.variables === name;

const STATE_META: Record<HostRecord["state"], { label: string; tone: Tone; moving?: boolean }> = {
  provisioning: { label: "Creating", tone: "primary", moving: true },
  active: { label: "Running", tone: "success", moving: true },
  stopped: { label: "Stopped", tone: "neutral" },
  archived: { label: "Archived", tone: "neutral" },
  failed: { label: "Failed", tone: "destructive" },
};

/**
 * Creations under way and failed/interrupted hosts, with Cancel for active ones and a clear
 * removal confirmation dialog for leftover ones. Shared with NewSandboxScreen.
 */
export function InProgressSection({
  hosts,
  onDetails,
}: {
  hosts: readonly HostRow[];
  onDetails?(name: string): void;
}) {
  const cancel = useCancelHost();
  const remove = useRemoveHost();
  const [removing, setRemoving] = useState<HostRow | null>(null);
  const rows = hosts.filter((record) => record.state === "provisioning" || record.state === "failed");
  if (rows.length === 0) return null;

  return (
    <Section title={`In progress (${rows.length})`}>
      <Card>
        <View role="list" accessibilityLabel="Sandboxes in progress" style={{ gap: 12 }}>
          {rows.map((record, index) => (
            <ItemRow
              key={record.name}
              first={index === 0}
              title={hostTitle(record.source, record.branch)}
              badge={
                <StatusChip
                  label={record.state === "failed" ? "Failed" : record.creating ? "Creating" : "Interrupted"}
                  tone={record.state === "failed" ? "destructive" : record.creating ? "primary" : "warning"}
                  moving={record.state === "provisioning" && record.creating}
                />
              }
              detail={
                <HelperText tone={record.state === "failed" ? "destructive" : undefined}>
                  {record.state === "failed"
                    ? `${record.error ?? "Unknown error"}${record.recreating && !onDetails ? " Open Sandbox hosts → Manage to retry Recreate." : ""}`
                    : record.creating
                      ? `${record.step ?? "Working"}…`
                      : "Stopped before finishing. Remove leftover files to clean up."}
                </HelperText>
              }
              aside={
                record.creating ? (
                  <Button
                    label={record.step === CANCELLING ? "Cancelling…" : "Cancel"}
                    size="sm"
                    variant="secondary"
                    busy={busyFor(cancel, record.name) || record.step === CANCELLING}
                    onPress={() => cancel.mutate(record.name)}
                  />
                ) : (
                  <>
                    {onDetails && record.recreating ? (
                      <Button label="Manage" size="sm" variant="secondary" onPress={() => onDetails(record.name)} />
                    ) : null}
                    <Button
                      label="Remove"
                      size="sm"
                      variant="danger"
                      busy={busyFor(remove, record.name)}
                      onPress={() => setRemoving(record)}
                    />
                  </>
                )
              }
            />
          ))}
        </View>
        {cancel.error ? <Alert tone="destructive" title="Cancel failed" description={errorMessage(cancel.error)} /> : null}
        {remove.error ? <Alert tone="destructive" title="Remove failed" description={errorMessage(remove.error)} /> : null}
      </Card>

      <Dialog
        visible={removing !== null}
        title={removing ? `Remove ${hostTitle(removing.source, removing.branch)}?` : "Remove sandbox?"}
        onClose={() => setRemoving(null)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setRemoving(null)} />
            <Button
              label="Remove"
              variant="danger"
              busy={removing ? busyFor(remove, removing.name) : false}
              onPress={() => {
                if (!removing) return;
                const name = removing.name;
                setRemoving(null);
                remove.mutate(name);
              }}
            />
          </>
        }
      >
        <HelperText>
          {removing?.mode === "direct"
            ? "This deletes the VM and its agents. Your folder and the additional folders stay on this host, untouched."
            : removing?.mode === "work"
              ? "This deletes the VM, its agents, its work folder and the plugin's copies of its repositories: commits not fetched into your repositories are lost. Your repositories and the additional folders stay on this host, untouched."
              : removing?.recreating
              ? removing.step === CAPTURING_COMMITS
                ? "This deletes the VM and its captured commits in the staging clone."
                : "This deletes the VM, its agents, and its commits in the staging clone."
              : "This cleans up the incomplete VM and leftover staging files."}
        </HelperText>
      </Dialog>
    </Section>
  );
}

type DetailTab = "ports" | "agents" | "folders" | "network" | "kubernetes" | "skills" | "rules" | "mcp" | "secrets";

/** Sandbox hosts' top-level tabs: the sandboxes, and what new ones start from and choose. */
type ScreenTab = "sandboxes" | "templates" | "projects" | "skills" | "rules" | "mcp";

const LOOPBACK = new Set(["", "127.0.0.1"]);

function parsePort(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : null;
}

function PortsSection({ record, compact }: { record: ListedHost; compact: boolean }) {
  const details = useHostDetails(record.name);
  const publish = usePublishHostPort();
  const unpublish = useUnpublishHostPort();
  const [sandboxPort, setSandboxPort] = useState("");
  const [hostPort, setHostPort] = useState("");
  const [removing, setRemoving] = useState<{ sandboxPort: number; hostPort: number } | null>(null);

  const vmPort = parsePort(sandboxPort);
  const loopbackPort = parsePort(hostPort);
  const running = record.state === "active";
  const ready = running && vmPort !== null && loopbackPort !== null && !publish.isPending;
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
    <Card>
      <HelperText>
        Publish a web server running in the VM to this host on 127.0.0.1 only. Inside the VM, listen on 0.0.0.0 (not 127.0.0.1).
      </HelperText>

      {!running ? (
        <Alert
          tone="neutral"
          title="VM is not running"
          description={
            record.ports.length === 0
              ? "No ports are currently published."
              : `Reserved ports will restore when the VM starts: ${record.ports
                  .map((port) => `127.0.0.1:${port.hostPort} → ${port.sandboxPort}`)
                  .join(", ")}.`
          }
        />
      ) : ports.length === 0 && details.data?.exists === true ? (
        <Empty title="No published ports" description="Forward a port below to open a web app running in this sandbox." />
      ) : (
        <View role="list" accessibilityLabel="Published ports" style={{ gap: 12 }}>
          {ports.map((port, index) => {
            const address = `http://127.0.0.1:${port.hostPort}`;
            const busy =
              unpublish.isPending &&
              unpublish.variables?.hostPort === port.hostPort &&
              unpublish.variables.sandboxPort === port.sandboxPort;
            return (
              <ItemRow
                key={`${port.hostIp}:${port.hostPort}:${port.sandboxPort}`}
                first={index === 0}
                title={`${port.hostIp || "127.0.0.1"}:${port.hostPort} → ${port.sandboxPort}`}
                monospace
                badge={port.paseo ? <Badge label="Paseo daemon" tone="primary" /> : <Badge label={port.protocol} tone="neutral" />}
                detail={port.paseo ? "Internal connection between this daemon and the sandbox" : undefined}
                aside={
                  port.paseo || !LOOPBACK.has(port.hostIp) ? null : (
                    <>
                      <Button label="Open" size="sm" variant="primary" onPress={() => void openExternalUrl(address)} />
                      <Button
                        label="Unpublish"
                        size="sm"
                        variant="quiet"
                        busy={busy}
                        onPress={() => setRemoving({ sandboxPort: port.sandboxPort, hostPort: port.hostPort })}
                      />
                    </>
                  )
                }
              />
            );
          })}
        </View>
      )}

      {running ? (
        <>
          <Divider />
          <View style={{ gap: 10 }}>
            <ResponsiveRow compact={compact}>
              <View style={{ flex: 1 }}>
                <Field
                  label="Port in VM"
                  error={sandboxPort.trim() !== "" && vmPort === null ? "Enter 1–65535." : null}
                >
                  <Input
                    value={sandboxPort}
                    onChangeText={setSandboxPort}
                    accessibilityLabel="Port in VM"
                    placeholder="3000"
                    monospace
                    invalid={sandboxPort.trim() !== "" && vmPort === null}
                  />
                </Field>
              </View>
              <View style={{ flex: 1 }}>
                <Field
                  label="Port on host (127.0.0.1)"
                  error={hostPort.trim() !== "" && loopbackPort === null ? "Enter 1–65535." : null}
                >
                  <Input
                    value={hostPort}
                    onChangeText={setHostPort}
                    accessibilityLabel="Port on host"
                    placeholder="3000"
                    monospace
                    invalid={hostPort.trim() !== "" && loopbackPort === null}
                    onSubmitEditing={submit}
                  />
                </Field>
              </View>
            </ResponsiveRow>
            <Actions>
              <Button
                label="Publish port"
                busyLabel="Publishing…"
                size="sm"
                variant="primary"
                busy={publish.isPending}
                disabled={!ready}
                onPress={submit}
              />
            </Actions>
          </View>
        </>
      ) : null}

      {publish.error ? <Alert tone="destructive" title="Publish failed" description={errorMessage(publish.error)} /> : null}
      {unpublish.error ? <Alert tone="destructive" title="Unpublish failed" description={errorMessage(unpublish.error)} /> : null}

      <Dialog
        visible={removing !== null}
        title={removing ? `Unpublish port ${removing.hostPort}?` : "Unpublish port?"}
        onClose={() => setRemoving(null)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setRemoving(null)} />
            <Button
              label="Unpublish"
              variant="danger"
              busy={unpublish.isPending}
              onPress={() => {
                if (!removing) return;
                const target = removing;
                setRemoving(null);
                unpublish.mutate({ name: record.name, ...target });
              }}
            />
          </>
        }
      >
        <HelperText>
          This stops forwarding 127.0.0.1:{removing?.hostPort} to VM port {removing?.sandboxPort}.
        </HelperText>
      </Dialog>
    </Card>
  );
}

function KubernetesSummary({ record, view }: { record: ListedHost; view: HostDetails["kubernetes"] }) {
  if (!view) {
    return (
      <Alert
        tone="neutral"
        title="Kubernetes front"
        description={`Front on 127.0.0.1:${record.front?.port ?? "?"} runs while the sandbox is active.`}
      />
    );
  }
  const lines = [
    view.state === "starting"
      ? "The Kubernetes front is starting."
      : view.contexts.length + view.skipped.length === 0
        ? `Front on 127.0.0.1:${view.port} serves no context.`
        : `Front on 127.0.0.1:${view.port}:`,
    ...view.contexts.map((context) => `• ${context.name}${context.namespace ? ` (${context.namespace})` : ""}`),
    ...view.skipped.map((context) => `• ${context.name} skipped: ${context.reason}`),
  ];
  return (
    <View style={{ gap: 8 }}>
      <Alert tone="neutral" title="Kubernetes" description={lines.join("\n")} />
      {view.error ? (
        <Alert
          tone={view.state === "failed" ? "destructive" : "warning"}
          title="Kubernetes front issue"
          description={view.error}
        />
      ) : null}
    </View>
  );
}

function HostDetailView({
  record,
  compact,
  onBack,
  onOpen,
  onStart,
  onStop,
  onRequestRemove,
  startBusy,
  stopBusy,
  lifecycleBusy,
  onManage,
}: {
  record: ListedHost;
  compact: boolean;
  /** Opens a top-level tab (the skills library, the MCP servers). */
  onManage(tab: ScreenTab): void;
  onBack(): void;
  onOpen(): void;
  onStart(): void;
  onStop(): void;
  onRequestRemove(): void;
  startBusy: boolean;
  stopBusy: boolean;
  lifecycleBusy: boolean;
}) {
  const tokens = useKitTokens();
  const details = useHostDetails(record.name);
  const network = useHostNetwork(record.name);
  const credentials = useAgentCredentials();
  const lost = lostSignIns(record.access, credentials.isError ? "failed" : credentials.data);
  const [tab, setTab] = useState<DetailTab>("ports");
  const [templating, setTemplating] = useState(false);
  // Only a working sandbox becomes a template (the server checks it again).
  const usable = (record.state === "active" || record.state === "stopped" || record.state === "archived") && record.serverId !== null;

  const data = details.data;
  const status = data?.exists === false ? null : (data?.status ?? null);
  const chip = data && data.exists !== null ? sandboxStatus(status) : STATE_META[record.state];
  const disk = data?.disk ?? null;
  const diskTotal = disk ? (disk.filesystemBytes ?? 0) + (disk.dockerBytes ?? 0) : null;
  const rulesCount = rulesUnion(record.profiles ?? []).length;
  const publishedCount = record.state === "active" ? (data?.ports ?? []).filter((p) => !p.paseo).length : record.ports.length;
  const blockedCount = network.data?.blocked.length ?? 0;

  return (
    <View style={{ gap: 16 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <Button label="← All sandbox hosts" size="sm" variant="quiet" onPress={onBack} />
        <Actions>
          {record.state === "active" && record.serverId && record.workspaceId ? (
            <Button label="Open workspace" size="sm" variant="primary" onPress={onOpen} />
          ) : null}
          {record.state === "active" ? (
            <Button
              label="Stop"
              busyLabel="Stopping…"
              size="sm"
              variant="secondary"
              busy={stopBusy}
              disabled={lifecycleBusy && !stopBusy}
              onPress={onStop}
            />
          ) : record.state === "stopped" || record.state === "archived" ? (
            <Button
              label={record.state === "archived" ? "Restore" : "Start"}
              busyLabel={record.state === "archived" ? "Restoring…" : "Starting…"}
              size="sm"
              variant="primary"
              busy={startBusy}
              disabled={lifecycleBusy && !startBusy}
              onPress={onStart}
            />
          ) : null}
          {usable ? <Button label="Turn into a template" size="sm" variant="secondary" onPress={() => setTemplating(true)} /> : null}
          <Button label="Remove…" size="sm" variant="danger" onPress={onRequestRemove} />
        </Actions>
      </View>
      {usable ? <TurnIntoTemplateDialog record={record} visible={templating} onClose={() => setTemplating(false)} /> : null}

      <Card>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <View style={{ gap: 2, flex: 1, minWidth: 180 }}>
            <Text style={{ color: tokens.foreground, fontSize: 18, fontWeight: "700" }}>
              {hostTitle(record.source, record.branch)}
            </Text>
            <MonoText muted>{record.name}</MonoText>
          </View>
          <StatusChip label={chip.label} tone={chip.tone} moving={chip.moving} />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <View style={{ flex: 1, minWidth: 130 }}>
            <Stat
              label="State"
              value={STATE_META[record.state].label}
              tone={STATE_META[record.state].tone}
              hint={data?.exists === false ? "Missing in sbx" : undefined}
            />
          </View>
          <View style={{ flex: 1, minWidth: 130 }}>
            <Stat
              label="Resources"
              value={data?.memoryMiB != null ? formatMiB(data.memoryMiB) : "—"}
              hint={data?.cpus != null ? `${data.cpus} ${data.cpus === 1 ? "CPU" : "CPUs"}` : undefined}
            />
          </View>
          <View style={{ flex: 1, minWidth: 150 }}>
            <Stat
              label="Disk"
              value={diskTotal !== null ? formatSize(diskTotal) : "—"}
              hint={
                disk
                  ? `files ${disk.filesystemBytes !== null ? formatSize(disk.filesystemBytes) : "—"} · Docker ${disk.dockerBytes !== null ? formatSize(disk.dockerBytes) : "—"}`
                  : undefined
              }
            />
          </View>
        </View>

        <View style={{ gap: 4 }}>
          <Text style={{ color: tokens.mutedForeground, fontSize: 11, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.6 }}>
            Workspace
          </Text>
          <Text selectable style={{ color: tokens.foreground, fontSize: 13, lineHeight: 19 }}>
            {record.mode === "direct"
              ? `${MODE_TEXT.direct.short} · ${record.source}`
              : record.mode === "work"
                ? `${MODE_TEXT.work.short}${record.project ? ` · ${record.project.name}` : ""} · opens ${GUEST_WORKSPACES}/${record.openRepo ?? "—"}`
                : `${MODE_TEXT.clone.short} · staging clone at ${record.staging ?? "—"}`}
          </Text>
          {record.mounts.length > 0 ? (
            <View accessibilityLabel="Additional folders" style={{ gap: 2 }}>
              {record.mounts.map((mount) => (
                <MonoText key={mount.path} muted>
                  {`+ ${mountLine(mount)}`}
                </MonoText>
              ))}
            </View>
          ) : (
            <HelperText>No additional folders.</HelperText>
          )}
          {record.gitDir ? <MonoText muted>{`+ ${record.gitDir} · its git folder, read-write`}</MonoText> : null}
          {record.extraGitDirs.map((dir) => (
            <MonoText key={dir.path} muted>{`+ ${dir.path} · an extra worktree's git folder, ${dir.readOnly ? "read-only" : "read-write"}`}</MonoText>
          ))}
          <HelperText>
            {record.template ? `From the template ${record.template.name} (a copy: changes to the template do not change this sandbox).` : "Not from a template."}
          </HelperText>
        </View>

        <View style={{ gap: 4 }}>
          <Text style={{ color: tokens.mutedForeground, fontSize: 11, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.6 }}>
            Agents
          </Text>
          <Text selectable style={{ color: tokens.foreground, fontSize: 13, lineHeight: 19 }}>
            {hostAgentsLine(record)}
          </Text>
        </View>

        {!record.workload ? (
          <Alert
            tone="neutral"
            title="Legacy base image"
            description="Created before the agent catalog (Claude only). Use Recreate under the Agents tab to upgrade."
          />
        ) : record.agents.some((agent) => !agent.enabled) ? (
          <Alert
            tone="warning"
            title="Some agents are off"
            description="Agents without a key at creation stay off. Use Recreate under the Agents tab to enable them with a key."
          />
        ) : null}

        {lost.map(({ name, label }) => (
          <Alert
            key={name}
            tone="warning"
            title={`${name} has no ${label} sign-in`}
            description={`${name} was given the instance's ${label} sign-in, and the instance has none now: sign in again under the Secrets tab, or choose another access with Recreate under the Agents tab.`}
            action={<Button label="Open Secrets" size="sm" variant="secondary" onPress={() => setTab("secrets")} />}
          />
        ))}

        {newerVersions(record) ? (
          <Alert
            tone="primary"
            title="Newer versions available"
            description="Use Recreate under the Agents tab to update this sandbox."
            action={<Button label="Open Agents" size="sm" variant="secondary" onPress={() => setTab("agents")} />}
          />
        ) : null}

        {record.gatewayPlaceholder && record.gatewayBaseUrl?.startsWith("http://") ? (
          <Alert
            tone="warning"
            title="Host gateway needs Recreate"
            description="This sandbox was made before the host front: sbx 0.55 and later no longer give its Claude agents the gateway's token over plain HTTP. Use Recreate under the Agents tab."
            action={<Button label="Open Agents" size="sm" variant="secondary" onPress={() => setTab("agents")} />}
          />
        ) : null}

        {record.kube && record.kubeAccess ? <KubernetesSummary record={record} view={data?.kubernetes ?? null} /> : null}
        {record.front && !(record.kube && record.kubeAccess) && data?.kubernetes?.state === "failed" ? (
          <Alert tone="warning" title="Host front issue" description={`${frontRoutesLine(record)} cannot reach this sandbox: ${data.kubernetes.error ?? "the host front failed"}`} />
        ) : null}
        {record.error ? <Alert tone="destructive" title="Host error" description={record.error} /> : null}
        {(data?.launchNotices ?? []).length > 0 ? (
          <Alert
            tone="warning"
            title="Reported from inside the sandbox"
            description={`B's launch in the VM said (it still started):\n${(data?.launchNotices ?? []).map((notice) => `• ${notice}`).join("\n")}`}
          />
        ) : null}
        {(data?.problems ?? []).map((problem) => (
          <Alert key={problem} tone="warning" title="Sandbox notice" description={problem} />
        ))}
        {details.error ? <Alert tone="destructive" title="Could not load details" description={errorMessage(details.error)} /> : null}

        <Disclosure title="Technical details" summary={`Paseo on 127.0.0.1:${record.port}`}>
          <View style={{ gap: 4 }}>
            <MonoText muted>{`Sandbox: ${record.name}`}</MonoText>
            <MonoText muted>{`Image: ${data?.image ?? "—"}`}</MonoText>
            <MonoText muted>{`Paseo daemon: 127.0.0.1:${record.port}`}</MonoText>
            <MonoText muted>{`${record.mode === "direct" ? "Folder" : record.mode === "work" ? "Repository opened" : "Repository"}: ${record.source}`}</MonoText>
            {record.workFolder ? <MonoText muted>{`Work folder: ${record.workFolder}`}</MonoText> : null}
            {record.staging ? <MonoText muted>{`Staging clone: ${record.staging}`}</MonoText> : null}
            {record.gitDir ? <MonoText muted>{`Git folder (mounted): ${record.gitDir}`}</MonoText> : null}
          </View>
        </Disclosure>
      </Card>

      <Tabs<DetailTab>
        value={tab}
        onChange={setTab}
        accessibilityLabel="Sandbox host sections"
        tabs={[
          { value: "ports", label: "Ports", badge: publishedCount > 0 ? String(publishedCount) : undefined },
          { value: "agents", label: "Agents", badge: newerVersions(record) ? "Update" : undefined },
          { value: "folders", label: "Folders", badge: String(record.mounts.length + (record.project?.repos.length ?? 0)) },
          { value: "network", label: "Network", badge: blockedCount > 0 ? `${blockedCount} blocked` : undefined },
          { value: "kubernetes", label: "Kubernetes", badge: record.kubeAccess ? "On" : undefined },
          { value: "skills", label: "Skills", badge: record.skills === null ? "All" : String(record.skills.length) },
          { value: "rules", label: "Rules", badge: rulesCount > 0 ? String(rulesCount) : undefined },
          { value: "mcp", label: "MCP", badge: String(record.mcp.length) },
          { value: "secrets", label: "Secrets" },
        ]}
      />

      {tab === "ports" ? <PortsSection record={record} compact={compact} /> : null}
      {tab === "agents" ? <HostAgentsSection key={record.name} record={record} onFolders={() => setTab("folders")} /> : null}
      {tab === "folders" ? <HostFoldersSection key={record.name} record={record} compact={compact} /> : null}
      {tab === "network" ? <HostNetworkSection record={record} /> : null}
      {tab === "kubernetes" ? <HostKubernetesSection record={record} onRecreate={() => setTab("agents")} /> : null}
      {tab === "skills" ? (
        <HostSkillsSection key={record.name} record={record} onManage={() => onManage("skills")} onRecreate={() => setTab("agents")} />
      ) : null}
      {tab === "rules" ? (
        <HostRulesSection key={record.name} record={record} onManage={() => onManage("rules")} onRecreate={() => setTab("agents")} />
      ) : null}
      {tab === "mcp" ? <HostMcpSection record={record} onManage={() => onManage("mcp")} /> : null}
      {tab === "secrets" ? <HostSecretsSection record={record} /> : null}
    </View>
  );
}

/**
 * "Sandbox hosts": overview stats, scannable host list with lifecycle actions, removal confirmation
 * dialog, and a focused tabbed management view for a selected host.
 */
export function SandboxHostsScreen({ theme, layout, navigation }: PluginScreenProps) {
  const records = useHostRecords();
  const start = useStartHost();
  const stop = useStopHost();
  const remove = useRemoveHost();
  const templates = useTemplates();
  const [selected, setSelected] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ListedHost | null>(null);
  const [section, setSection] = useState<ScreenTab>("sandboxes");
  const templateCount = templates.data?.templates.length;
  const projectCount = useWorkProjects().data?.projects.length;

  const hosts = records.data?.hosts ?? [];
  const listed = hosts
    .filter((record) => record.state === "active" || record.state === "stopped" || record.state === "archived")
    .sort((a, b) => Number(a.state === "archived") - Number(b.state === "archived") || b.createdAt - a.createdAt);
  const selectedRecord = hosts.find((record) => record.name === selected) ?? null;
  const lifecycleBusy = start.isPending || stop.isPending;

  const runningCount = listed.filter((h) => h.state === "active").length;
  const stoppedCount = listed.filter((h) => h.state === "stopped").length;
  const archivedCount = listed.filter((h) => h.state === "archived").length;

  function open(record: { serverId: string | null; workspaceId: string | null }) {
    if (record.serverId && record.workspaceId) {
      navigation?.openWorkspace({ workspaceId: record.workspaceId, serverId: record.serverId, focusHost: false });
    }
  }
  const startAndOpen = (name: string) => start.mutate(name, { onSuccess: (started) => open(started) });

  return (
    <Frame
      title="Sandbox hosts"
      description="Manage isolated Docker Sandboxes VMs (ports, agents, network rules, skills, rules, MCP servers, secrets), the templates new ones start from, the skills and rules libraries and the MCP servers."
      notes={[
        "Stop preserves everything and frees the VM's memory; an idle host without agents stops automatically after the keep-alive timeout in plugin settings.",
        "Remove deletes the VM, its agents and history; in clone mode also the staging clone (fetch its commits first with `git fetch sandbox-<sandbox>` there), in work-folder mode its work folder and repository copies (Fetch commits first, under its Folders tab). A direct host's folder, a project's repositories and every host's additional folders stay untouched.",
        "Published ports expose VM web apps on 127.0.0.1 only and are remembered across restarts.",
        "Recreate (under a host's Agents tab) rebuilds the VM with updated agents, keeping its name, port, workspace mode and folders; in clone mode also its branch and the commits in the staging clone. A host's Folders tab changes its additional folders the same way (Apply recreates the VM, keeping everything else).",
        "Templates, the skills and rules libraries and the MCP servers belong to every sandbox host; each sandbox chooses, live in its Details, its MCP servers and each agent's skills, rules and MCP on or off.",
      ]}
      compact={layout.compact}
      theme={theme}
    >
      <DockerSignInSection />

      <Tabs<ScreenTab>
        value={section}
        onChange={setSection}
        accessibilityLabel="Sandbox hosts areas"
        tabs={[
          { value: "sandboxes", label: "Sandboxes", badge: listed.length > 0 ? String(listed.length) : undefined },
          { value: "templates", label: "Templates", badge: templateCount ? String(templateCount) : undefined },
          { value: "projects", label: "Projects", badge: projectCount ? String(projectCount) : undefined },
          { value: "skills", label: "Skills" },
          { value: "rules", label: "Rules" },
          { value: "mcp", label: "MCP servers" },
        ]}
      />

      {section === "templates" ? (
        <TemplatesSection hosts={listed} />
      ) : section === "projects" ? (
        <ProjectsSection hosts={listed} />
      ) : section === "skills" ? (
        <SkillsLibrarySection />
      ) : section === "rules" ? (
        <RulesLibrarySection />
      ) : section === "mcp" ? (
        <McpServersSection hosts={records.data && !records.error ? hosts : null} templates={templates.data && !templates.error ? templates.data.templates : null} />
      ) : selectedRecord ? (
        <HostDetailView
          key={selectedRecord.name}
          record={selectedRecord}
          compact={layout.compact}
          onManage={setSection}
          onBack={() => setSelected(null)}
          onOpen={() => open(selectedRecord)}
          onStart={() => startAndOpen(selectedRecord.name)}
          onStop={() => stop.mutate(selectedRecord.name)}
          onRequestRemove={() => setRemoving(selectedRecord)}
          startBusy={busyFor(start, selectedRecord.name)}
          stopBusy={busyFor(stop, selectedRecord.name)}
          lifecycleBusy={lifecycleBusy}
        />
      ) : (
        <View style={{ gap: 20 }}>
          {listed.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
              <View style={{ flex: 1, minWidth: 120 }}>
                <Stat label="Running" value={String(runningCount)} tone={runningCount > 0 ? "success" : "neutral"} />
              </View>
              <View style={{ flex: 1, minWidth: 120 }}>
                <Stat label="Stopped" value={String(stoppedCount)} tone="neutral" />
              </View>
              <View style={{ flex: 1, minWidth: 120 }}>
                <Stat label="Archived" value={String(archivedCount)} tone="neutral" />
              </View>
            </View>
          ) : null}

          <InProgressSection hosts={hosts} onDetails={setSelected} />

          <Section title={`Sandboxes${listed.length > 0 ? ` (${listed.length})` : ""}`}>
            <Card>
              {records.data && listed.length === 0 ? (
                <Empty
                  title="No sandbox hosts yet"
                  description="Open New sandbox workspace in the sidebar to spin up your first isolated microVM."
                />
              ) : (
                <View role="list" accessibilityLabel="Sandbox hosts" style={{ gap: 12 }}>
                  {listed.map((record, index) => {
                    const meta = STATE_META[record.state];
                    return (
                      <ItemRow
                        key={record.name}
                        first={index === 0}
                        title={hostTitle(record.source, record.branch)}
                        stacked={layout.compact}
                        badge={
                          <>
                            <StatusChip label={meta.label} tone={meta.tone} moving={meta.moving} />
                            {newerVersions(record) ? <Badge label="Update" tone="primary" /> : null}
                            {record.kubeAccess ? <Badge label="K8s" tone="neutral" /> : null}
                          </>
                        }
                        detail={record.error ? <HelperText tone="destructive">{record.error}</HelperText> : hostRowLine(record)}
                        aside={
                          <>
                            {record.state === "active" && record.serverId && record.workspaceId ? (
                              <Button label="Open" size="sm" variant="primary" onPress={() => open(record)} />
                            ) : null}
                            {record.state === "active" ? (
                              <Button
                                label="Stop"
                                busyLabel="Stopping…"
                                size="sm"
                                variant="secondary"
                                busy={busyFor(stop, record.name)}
                                disabled={lifecycleBusy && !busyFor(stop, record.name)}
                                onPress={() => stop.mutate(record.name)}
                              />
                            ) : (
                              <Button
                                label={record.state === "archived" ? "Restore" : "Start"}
                                busyLabel={record.state === "archived" ? "Restoring…" : "Starting…"}
                                size="sm"
                                variant="primary"
                                busy={busyFor(start, record.name)}
                                disabled={lifecycleBusy && !busyFor(start, record.name)}
                                onPress={() => startAndOpen(record.name)}
                              />
                            )}
                            <Button label="Manage" size="sm" variant="secondary" onPress={() => setSelected(record.name)} />
                            <Button
                              label="Remove"
                              size="sm"
                              variant="quiet"
                              busy={busyFor(remove, record.name)}
                              onPress={() => setRemoving(record)}
                            />
                          </>
                        }
                      />
                    );
                  })}
                </View>
              )}

              {start.error ? (
                <Alert
                  tone="destructive"
                  title={`Could not start ${String(start.variables)}`}
                  description={errorMessage(start.error)}
                />
              ) : null}
              {stop.error ? (
                <Alert
                  tone="destructive"
                  title={`Could not stop ${String(stop.variables)}`}
                  description={errorMessage(stop.error)}
                />
              ) : null}
              {remove.error ? (
                <Alert tone="destructive" title="Remove failed" description={errorMessage(remove.error)} />
              ) : null}
              {records.error ? (
                <Alert tone="destructive" title="Could not load hosts" description={errorMessage(records.error)} />
              ) : null}
            </Card>
          </Section>
        </View>
      )}

      <Dialog
        visible={removing !== null}
        title={removing ? `Remove ${hostTitle(removing.source, removing.branch)}?` : "Remove sandbox host?"}
        onClose={() => setRemoving(null)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setRemoving(null)} />
            <Button
              label="Remove VM"
              variant="danger"
              busy={removing ? busyFor(remove, removing.name) : false}
              onPress={() => {
                if (!removing) return;
                const name = removing.name;
                setRemoving(null);
                remove.mutate(name, { onSuccess: () => selected === name && setSelected(null) });
              }}
            />
          </>
        }
      >
        <HelperText>
          {removing?.mode === "direct"
            ? "This permanently deletes the VM, its agents and chat history. Your folder and the additional folders stay on this host, untouched."
            : removing?.mode === "work"
              ? "This permanently deletes the VM, its agents and chat history, its work folder and the plugin's copies of its repositories: commits not pushed or fetched into your repositories are lost. Fetch commits first and run each command in its repository. Your repositories and the additional folders stay on this host, untouched."
              : "This permanently deletes the VM, its agents and chat history, and its staging clone. Make sure you have fetched any commits you want to keep first. The additional folders stay on this host, untouched."}
        </HelperText>
        {/* The live record (a Start in the dialog shows), the one clicked once it has left the list. */}
        {removing?.mode === "work" ? <WorkRepositories record={hosts.find((host) => host.name === removing.name) ?? removing} compact /> : null}
      </Dialog>
    </Frame>
  );
}
