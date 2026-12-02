import { useProject, useProjects, type PluginScreenProps, type ProjectRef } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text } from "react-native";
import type { HostRecord } from "../shared/hosts";
import { baseName, errorMessage } from "./format";
import { Frame } from "./frame";
import { Actions, Button, Choice, ConfirmButton, Field, ListRow, Note, Section, text, type Theme } from "./kit";
import { useCancelHost, useCreateHost, useHostBranches, useHostRecords, useRemoveHost } from "./host-queries";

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
 * server, so their steps survive leaving this screen.
 */
export function NewSandboxScreen({ theme, host, layout, navigation }: PluginScreenProps) {
  const projects = useProjects({ hosts: [host.id], where: (project) => project.kind === "git", orderBy: "displayName" });
  const [source, setSource] = useState<string | null>(null);
  const [otherPath, setOtherPath] = useState("");
  const [base, setBase] = useState<string | null>(null);
  const [newBranch, setNewBranch] = useState("");
  const [memory, setMemory] = useState("");
  const [cpus, setCpus] = useState("");
  const create = useCreateHost();
  const records = useHostRecords(create.isPending);
  const branches = useHostBranches(source);
  const cancel = useCancelHost();
  const remove = useRemoveHost();

  // The base branch follows the chosen repository's current branch until the user picks another.
  useEffect(() => setBase(branches.data?.current ?? null), [branches.data?.root, branches.data?.current]);

  const memoryGiB = parseCount(memory, 1);
  const cpuCount = parseCount(cpus, 1);
  const ready = source !== null && branches.data && base !== null && memoryGiB !== "invalid" && cpuCount !== "invalid";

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
  const recent = hosts
    .filter((record) => record.state === "active" && record.workspaceId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5);

  return (
    <ScrollView>
      <Frame
        title="New sandbox workspace"
        description="A workspace in its own Docker Sandboxes VM, served by a Paseo inside it. The VM gets a clone of the repository's committed files; your working copy is not touched."
        notes={[
          "The VM clones the branch you pick from this host's repository: untracked files (such as .env) and uncommitted changes stay out.",
          "A new branch is created in the VM's clone only. Its commits come back with `git fetch sandbox-<name>` from the repository.",
          "Network is closed except for the Claude gateway of your host Claude settings. Each sandbox shows up as its own host in the sidebar.",
        ]}
        compact={layout.compact}
        theme={theme}
      >
        <Section title="Repository" theme={theme}>
          {projects.length === 0 ? <Note theme={theme}>No git project on this host yet: type a path below.</Note> : null}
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
            <Field
              label="New branch (optional)"
              hint={`Cut from ${base ?? "the base branch"} in the sandbox's clone.`}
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
        {create.error ? <Note tone="danger" theme={theme}>{errorMessage(create.error)}</Note> : null}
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
                    {record.state === "failed" ? `Failed: ${record.error ?? "unknown error"}` : `${record.step ?? "Working"}…`}
                  </Text>
                }
                aside={
                  record.state === "provisioning" ? (
                    <Button label="Cancel" small busy={cancel.isPending} onPress={() => cancel.mutate(record.name)} theme={theme} />
                  ) : (
                    <ConfirmButton
                      label="Remove"
                      confirmLabel="Remove what is left"
                      small
                      busy={remove.isPending}
                      onConfirm={() => remove.mutate(record.name)}
                      theme={theme}
                    />
                  )
                }
                theme={theme}
              />
            ))}
            {cancel.error ? <Note tone="danger" theme={theme}>{errorMessage(cancel.error)}</Note> : null}
            {remove.error ? <Note tone="danger" theme={theme}>{errorMessage(remove.error)}</Note> : null}
          </Section>
        ) : null}

        {recent.length > 0 ? (
          <Section title="Recently created" theme={theme}>
            {recent.map((record, index) => (
              <ListRow
                key={record.name}
                first={index === 0}
                title={`${baseName(record.source)}/${record.branch}`}
                detail={record.name}
                aside={
                  <>
                    <Button label="Open" small onPress={() => open(record)} theme={theme} />
                    <ConfirmButton
                      label="Remove"
                      confirmLabel="Remove the VM and its work"
                      small
                      busy={remove.isPending && remove.variables === record.name}
                      onConfirm={() => remove.mutate(record.name)}
                      theme={theme}
                    />
                  </>
                }
                theme={theme}
              />
            ))}
            <Note theme={theme}>Remove deletes the VM with its clone, agents and history; push or fetch what you want to keep first.</Note>
          </Section>
        ) : null}
      </Frame>
    </ScrollView>
  );
}
