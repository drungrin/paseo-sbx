import { useProject, useProjects, type PluginScreenProps, type ProjectRef } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { CANCELLING } from "../shared/hosts";
import type { HostRecord } from "../shared/hosts";
import { baseName, errorMessage } from "./format";
import { Frame } from "./frame";
import { Actions, Button, Choice, ConfirmButton, Field, ListRow, Note, Section, text, type Theme } from "./kit";
import { DockerSignInSection } from "./docker-signin";
import { HostMcpSection } from "./host-mcp";
import { HostNetworkSection } from "./host-network";
import { HostSecretsSection } from "./host-secrets";
import { useCancelHost, useCreateHost, useDockerStatus, useHostBranches, useHostRecords, useRemoveHost, useStartHost, useStopHost } from "./host-queries";

/** A whole number of at least `min`, or null for an empty field (sbx's default). */
function parseCount(value: string, min: number): number | null | "invalid" {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const parsed = Number(trimmed);
  return parsed >= min ? parsed : "invalid";
}

function ProjectChoice({ project, selected, onPick, theme }: { project: ProjectRef; selected: string | null; onPick(path: string): void; theme: Theme }) {
  const snapshot = useProject(project);
  if (!snapshot) return null;
  return (
    <Choice
      title={snapshot.displayName}
      detail={snapshot.rootPath}
      selected={selected === snapshot.rootPath}
      onPress={() => onPick(snapshot.rootPath)}
      theme={theme}
    />
  );
}

/**
 * "New sandbox workspace": picks a repository on this host and a branch, creates a sandbox host
 * for it (a VM with its own Paseo), and opens the new workspace there. Creations run on the
 * server, so their steps survive leaving this screen; the new workspace opens by itself only while
 * the screen stays open (otherwise Open in the list below), so a creation never pulls the user
 * away from what they went on to do.
 */
export function NewSandboxScreen({ theme, host, layout, navigation }: PluginScreenProps) {
  const projects = useProjects({ hosts: [host.id], where: (project) => project.kind === "git", orderBy: "displayName" });
  const [source, setSource] = useState<string | null>(null);
  const [otherPath, setOtherPath] = useState("");
  const [base, setBase] = useState<string | null>(null);
  const [newBranch, setNewBranch] = useState("");
  const [memory, setMemory] = useState("");
  const [cpus, setCpus] = useState("");
  // The sandbox host whose section (Network, MCP or Secrets) is open, and which one.
  const [panel, setPanel] = useState<{ name: string; kind: "network" | "mcp" | "secrets" } | null>(null);
  const togglePanel = (name: string, kind: "network" | "mcp" | "secrets") =>
    setPanel(panel?.name === name && panel.kind === kind ? null : { name, kind });
  const create = useCreateHost();
  const records = useHostRecords(create.isPending);
  const branches = useHostBranches(source);
  const cancel = useCancelHost();
  const remove = useRemoveHost();
  const start = useStartHost();
  const stop = useStopHost();
  // Without its own Docker sign-in, the sandbox instance refuses to create anything.
  const docker = useDockerStatus();

  // A newly chosen repository starts from its current branch; a refetch never undoes the user's pick.
  useEffect(() => setBase(branches.data?.current ?? null), [branches.data?.root]);

  const memoryGiB = parseCount(memory, 1);
  const cpuCount = parseCount(cpus, 1);
  const sameAsBase = newBranch.trim() !== "" && newBranch.trim() === base;
  // A typed path that is not the chosen repository yet: Create would use the old one.
  const pendingPath = otherPath.trim() !== "" && otherPath.trim() !== source;
  const ready =
    docker.data?.signedIn !== false &&
    source !== null &&
    !pendingPath &&
    branches.data &&
    base !== null &&
    !sameAsBase &&
    memoryGiB !== "invalid" &&
    cpuCount !== "invalid";

  function open(record: Pick<HostRecord, "serverId" | "workspaceId">) {
    if (record.serverId && record.workspaceId) {
      navigation?.openWorkspace({ workspaceId: record.workspaceId, serverId: record.serverId, focusHost: false });
    }
  }

  function submit() {
    if (!ready || source === null || base === null) return;
    create.mutate(
      {
        source,
        branch: base,
        ...(newBranch.trim() ? { newBranch: newBranch.trim() } : {}),
        ...(typeof memoryGiB === "number" ? { memoryMiB: memoryGiB * 1024 } : {}),
        ...(typeof cpuCount === "number" ? { cpus: cpuCount } : {}),
      },
      { onSuccess: (created) => open(created) },
    );
  }

  const hosts = records.data?.hosts ?? [];
  const inFlight = hosts.filter((record) => record.state === "provisioning" || record.state === "failed");
  const existing = hosts
    .filter((record) => record.state === "active" || record.state === "stopped")
    .sort((a, b) => b.createdAt - a.createdAt);
  const archived = hosts.filter((record) => record.state === "archived").sort((a, b) => b.createdAt - a.createdAt);
  // An archived host keeps its VM, its rules, its MCP set and its secrets: each section opens on it too.
  const panelRecord = [...existing, ...archived].find((record) => record.name === panel?.name) ?? null;
  // Start opens the workspace it brings back, like a creation, while the screen is open.
  const startAndOpen = (name: string) => start.mutate(name, { onSuccess: (started) => open(started) });
  const busy = (mutation: { isPending: boolean; variables?: string }, name: string) => mutation.isPending && mutation.variables === name;
  // One Start or Stop at a time: the screen follows (and opens) the result of the last one only.
  const lifecycleBusy = start.isPending || stop.isPending;

  return (
    <Frame
      title="New sandbox workspace"
      description="A workspace in its own Docker Sandboxes VM, served by a Paseo inside it. The VM gets a clone of the repository's committed files; your working copy is not touched."
      notes={[
        "The VM clones the branch you pick from this host's repository: untracked files (such as .env) and uncommitted changes stay out.",
        "A new branch is created in the VM's clone only. Commits made in the VM stay there until you fetch them: run `git fetch sandbox-<sandbox>` in the staging clone shown under the sandbox, then fetch from that clone in your repository. Remove deletes the VM and the staging clone.",
        "Network is closed except for the Claude gateway of your host Claude settings. Each sandbox shows up as its own host in the sidebar.",
      ]}
      compact={layout.compact}
      theme={theme}
    >
      <DockerSignInSection theme={theme} />
      <Section title="Repository" theme={theme}>
        {projects.length === 0 ? <Note theme={theme}>No git project on this host yet: type a path below.</Note> : null}
        <View role="radiogroup" accessibilityLabel="Repository" style={{ gap: 6 }}>
          {projects.map((project) => (
            <ProjectChoice
              key={`${project.hostId}:${project.id}`}
              project={project}
              selected={source}
              onPick={(path) => {
                setSource(path);
                setOtherPath("");
              }}
              theme={theme}
            />
          ))}
        </View>
        <Field
          label="Other repository or worktree"
          hint="An absolute path on this host."
          value={otherPath}
          onChangeText={setOtherPath}
          onSubmit={() => otherPath.trim() && setSource(otherPath.trim())}
          placeholder="/home/you/projects/app"
          monospace
          theme={theme}
        />
        {otherPath.trim() && otherPath.trim() !== source ? (
          <Actions>
            <Button label="Use this path" onPress={() => setSource(otherPath.trim())} theme={theme} small />
          </Actions>
        ) : null}
        {branches.error ? <Note tone="danger" theme={theme}>{errorMessage(branches.error)}</Note> : null}
      </Section>

      {branches.data ? (
        <Section title="Branch" overline={baseName(branches.data.root)} theme={theme}>
          <View role="radiogroup" accessibilityLabel="Base branch" style={{ gap: 6 }}>
            {branches.data.branches.map((branch) => (
              <Choice
                key={branch}
                title={branch}
                detail={branch === branches.data?.current ? "Checked out on this host" : null}
                selected={base === branch}
                onPress={() => setBase(branch)}
                theme={theme}
              />
            ))}
          </View>
          <Field
            label="New branch (optional)"
            hint={`Cut from ${base ?? "the base branch"} in the sandbox's clone.`}
            error={sameAsBase ? "That is the base branch: pick another name, or leave it empty." : null}
            value={newBranch}
            onChangeText={setNewBranch}
            placeholder="feat/my-change"
            monospace
            theme={theme}
          />
          {branches.data.uncommitted > 0 ? (
            <Note tone="warning" theme={theme}>
              {branches.data.uncommitted === 1 ? "1 tracked file has" : `${branches.data.uncommitted} tracked files have`} uncommitted
              changes here: the sandbox starts from the last commit.
            </Note>
          ) : null}
        </Section>
      ) : null}

      <Section title="Resources" theme={theme}>
        <Field
          label="Memory (GiB)"
          hint="Empty: sbx's default."
          error={memoryGiB === "invalid" ? "A whole number, 1 or more." : null}
          value={memory}
          onChangeText={setMemory}
          width={120}
          theme={theme}
        />
        <Field
          label="CPUs"
          hint="Empty: sbx's default."
          error={cpuCount === "invalid" ? "A whole number, 1 or more." : null}
          value={cpus}
          onChangeText={setCpus}
          width={120}
          theme={theme}
        />
      </Section>

      <Actions>
        <Button
          label={create.isPending ? "Creating" : "Create sandbox workspace"}
          kind="primary"
          busy={create.isPending}
          disabled={!ready}
          onPress={submit}
          theme={theme}
        />
      </Actions>
      {create.error ? (
        // A clean Cancel is not a failure.
        <Note tone={errorMessage(create.error).startsWith("Cancelled: everything") ? undefined : "danger"} theme={theme}>
          {errorMessage(create.error)}
        </Note>
      ) : null}
      {create.data && create.data.uncommitted > 0 ? (
        <Note theme={theme}>Created from the last commit: uncommitted changes stayed on this host.</Note>
      ) : null}

      {inFlight.length > 0 ? (
        <Section title="In progress" theme={theme}>
          {inFlight.map((record, index) => (
            <ListRow
              key={record.name}
              first={index === 0}
              title={`${baseName(record.source)}/${record.branch}`}
              detail={
                <Text style={text(theme, 12, "400", record.state !== "failed")}>
                  {record.state === "failed"
                    ? `Failed: ${record.error ?? "unknown error"}`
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
                    busy={busy(cancel, record.name) || record.step === CANCELLING}
                    onPress={() => cancel.mutate(record.name)}
                    theme={theme}
                  />
                ) : (
                  <ConfirmButton
                    label="Remove"
                    confirmLabel="Remove what is left"
                    small
                    busy={busy(remove, record.name)}
                    onConfirm={() => remove.mutate(record.name)}
                    theme={theme}
                  />
                )
              }
              theme={theme}
            />
          ))}
          {cancel.error ? <Note tone="danger" theme={theme}>{errorMessage(cancel.error)}</Note> : null}
        </Section>
      ) : null}

      {existing.length > 0 ? (
        <Section title="Sandbox hosts" theme={theme}>
          {existing.map((record, index) => (
            <ListRow
              key={record.name}
              first={index === 0}
              title={`${baseName(record.source)}/${record.branch}`}
              detail={`${record.state === "stopped" ? "Stopped · " : ""}staging clone: ${record.staging}${record.error ? ` · ${record.error}` : ""}`}
              aside={
                <>
                  {record.state === "stopped" ? (
                    <Button
                      label="Start"
                      small
                      busy={busy(start, record.name)}
                      disabled={lifecycleBusy && !busy(start, record.name)}
                      onPress={() => startAndOpen(record.name)}
                      theme={theme}
                    />
                  ) : (
                    <>
                      {record.serverId && record.workspaceId ? (
                        <Button label="Open" small onPress={() => open(record)} theme={theme} />
                      ) : null}
                      <Button
                        label="Stop"
                        small
                        busy={busy(stop, record.name)}
                        disabled={lifecycleBusy && !busy(stop, record.name)}
                        onPress={() => stop.mutate(record.name)}
                        theme={theme}
                      />
                    </>
                  )}
                  <Button
                    label="Network"
                    small
                    kind={panel?.name === record.name && panel.kind === "network" ? "primary" : "secondary"}
                    onPress={() => togglePanel(record.name, "network")}
                    theme={theme}
                  />
                  <Button
                    label="MCP"
                    small
                    kind={panel?.name === record.name && panel.kind === "mcp" ? "primary" : "secondary"}
                    onPress={() => togglePanel(record.name, "mcp")}
                    theme={theme}
                  />
                  <Button
                    label="Secrets"
                    small
                    kind={panel?.name === record.name && panel.kind === "secrets" ? "primary" : "secondary"}
                    onPress={() => togglePanel(record.name, "secrets")}
                    theme={theme}
                  />
                  <ConfirmButton
                    label="Remove"
                    confirmLabel="Remove the VM and its work"
                    small
                    busy={busy(remove, record.name)}
                    onConfirm={() => remove.mutate(record.name)}
                    theme={theme}
                  />
                </>
              }
              theme={theme}
            />
          ))}
          <Note theme={theme}>
            Stop keeps everything and frees the VM's memory; one without agents stops by itself after the keep-alive (plugin
            settings). Remove deletes the VM with its clone, agents and history, and the staging clone: fetch the commits you
            want to keep first (How this works, at the bottom of this screen).
          </Note>
        </Section>
      ) : null}

      {panelRecord && panel?.kind === "network" ? (
        <HostNetworkSection key={panelRecord.name} record={panelRecord} theme={theme} onClose={() => setPanel(null)} />
      ) : null}
      {panelRecord && panel?.kind === "mcp" ? (
        <HostMcpSection key={panelRecord.name} record={panelRecord} theme={theme} onClose={() => setPanel(null)} />
      ) : null}
      {panelRecord && panel?.kind === "secrets" ? (
        <HostSecretsSection key={panelRecord.name} record={panelRecord} theme={theme} onClose={() => setPanel(null)} />
      ) : null}

      {archived.length > 0 ? (
        <Section title="Archived sandboxes" theme={theme}>
          {archived.map((record, index) => (
            <ListRow
              key={record.name}
              first={index === 0}
              title={`${baseName(record.source)}/${record.branch}`}
              detail={`All its workspaces were archived · staging clone: ${record.staging}${record.error ? ` · ${record.error}` : ""}`}
              aside={
                <>
                  <Button
                    label="Restore"
                    small
                    busy={busy(start, record.name)}
                    disabled={lifecycleBusy && !busy(start, record.name)}
                    onPress={() => startAndOpen(record.name)}
                    theme={theme}
                  />
                  <Button
                    label="Network"
                    small
                    kind={panel?.name === record.name && panel.kind === "network" ? "primary" : "secondary"}
                    onPress={() => togglePanel(record.name, "network")}
                    theme={theme}
                  />
                  <Button
                    label="MCP"
                    small
                    kind={panel?.name === record.name && panel.kind === "mcp" ? "primary" : "secondary"}
                    onPress={() => togglePanel(record.name, "mcp")}
                    theme={theme}
                  />
                  <Button
                    label="Secrets"
                    small
                    kind={panel?.name === record.name && panel.kind === "secrets" ? "primary" : "secondary"}
                    onPress={() => togglePanel(record.name, "secrets")}
                    theme={theme}
                  />
                  <ConfirmButton
                    label="Remove"
                    confirmLabel="Remove the VM and its work"
                    small
                    busy={busy(remove, record.name)}
                    onConfirm={() => remove.mutate(record.name)}
                    theme={theme}
                  />
                </>
              }
              theme={theme}
            />
          ))}
          <Note theme={theme}>Restore starts the VM and opens the workspace on its clone again, with its agents' history.</Note>
        </Section>
      ) : null}
      {start.error ? (
        <Note tone="danger" theme={theme}>
          Starting {start.variables}: {errorMessage(start.error)}
        </Note>
      ) : null}
      {stop.error ? (
        <Note tone="danger" theme={theme}>
          Stopping {stop.variables}: {errorMessage(stop.error)}
        </Note>
      ) : null}
      {remove.error ? <Note tone="danger" theme={theme}>{errorMessage(remove.error)}</Note> : null}
    </Frame>
  );
}
