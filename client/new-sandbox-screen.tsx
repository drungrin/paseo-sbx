import { useProject, useProjects, useSettings, type PluginScreenProps, type ProjectRef } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { DEFAULT_MIX, knownMix } from "../shared/catalog";
import type { HostRecord } from "../shared/hosts";
import { sandboxSettings } from "../shared/settings";
import { badKey, claudeBlocked, typedSecrets } from "./agent-credentials";
import { AgentPicker } from "./agent-picker";
import { baseName, errorMessage } from "./format";
import { Frame } from "./frame";
import { KubernetesPicker, useSandboxKubernetes } from "./host-kubernetes";
import { Actions, Button, Choice, Field, Note, Section, type Theme } from "./kit";
import { DockerSignInSection } from "./docker-signin";
import { InProgressSection } from "./hosts-screen";
import { saveSettings, useAgentCredentials, useCreateHost, useDockerStatus, useHostBranches, useHostRecords } from "./host-queries";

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
 * the screen stays open (otherwise Open on the Sandbox hosts screen), so a creation never pulls the user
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
  /** The agents chosen; null until the repository's last choice is known. */
  const [mix, setMix] = useState<string[] | null>(null);
  /** Keys typed for this sandbox only, by service; cleared once the creation succeeds. */
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [remembered, setRemembered] = useState<string | null>(null);
  const settings = useSettings(sandboxSettings);
  const credentials = useAgentCredentials();
  const known = credentials.isError ? "failed" : credentials.data;
  const create = useCreateHost();
  const kubernetes = useSandboxKubernetes();
  const records = useHostRecords(create.isPending);
  const branches = useHostBranches(source);
  // Without its own Docker sign-in, the sandbox instance refuses to create anything.
  const docker = useDockerStatus();

  // A newly chosen repository starts from its current branch; a refetch never undoes the user's pick.
  useEffect(() => setBase(branches.data?.current ?? null), [branches.data?.root]);
  // ... and from the agents last chosen for it (else for any repository); a settings change never
  // undoes the user's pick either.
  const repository = branches.data?.repository ?? null;
  const settingsReady = settings.status === "ready";
  useEffect(() => {
    if (!repository || settings.status !== "ready") return;
    const own = knownMix(settings.values.hostAgents[repository] ?? []);
    const last = own.length > 0 ? own : knownMix(settings.values.hostAgentsDefault);
    setMix(last.length > 0 ? last : [...DEFAULT_MIX]);
  }, [repository, settingsReady]);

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
    mix !== null &&
    mix.length > 0 &&
    !claudeBlocked(mix, known) &&
    !badKey(mix, known, keys) &&
    kubernetes.ready &&
    memoryGiB !== "invalid" &&
    cpuCount !== "invalid";

  function open(record: Pick<HostRecord, "serverId" | "workspaceId">) {
    if (record.serverId && record.workspaceId) {
      navigation?.openWorkspace({ workspaceId: record.workspaceId, serverId: record.serverId, focusHost: false });
    }
  }

  /** The agents chosen become the repository's (and any new repository's) starting choice. */
  async function remember(agents: string[]) {
    if (!repository || settings.status !== "ready") return;
    const values = settings.values;
    if (values.hostAgents[repository]?.join() === agents.join() && values.hostAgentsDefault.join() === agents.join()) return;
    try {
      await saveSettings(settings, { ...values, hostAgents: { ...values.hostAgents, [repository]: agents }, hostAgentsDefault: agents });
      setRemembered(null);
    } catch (error) {
      setRemembered(`The agents were not kept as this repository's choice: ${errorMessage(error)}`);
    }
  }

  function submit() {
    if (!ready || source === null || base === null || mix === null) return;
    const secrets = typedSecrets(mix, known, keys);
    create.mutate(
      {
        source,
        branch: base,
        agents: mix,
        ...(kubernetes.grant ? { kubeAccess: kubernetes.grant } : {}),
        ...(secrets.length > 0 ? { secrets } : {}),
        ...(newBranch.trim() ? { newBranch: newBranch.trim() } : {}),
        ...(typeof memoryGiB === "number" ? { memoryMiB: memoryGiB * 1024 } : {}),
        ...(typeof cpuCount === "number" ? { cpus: cpuCount } : {}),
      },
      {
        // Kept on a failure, so they need not be typed again.
        onSuccess: (created) => {
          setKeys({});
          kubernetes.reset();
          open(created);
        },
      },
    );
    void remember(mix);
  }

  const hosts = records.data?.hosts ?? [];

  return (
    <Frame
      title="New sandbox workspace"
      description="A workspace in its own Docker Sandboxes VM, served by a Paseo inside it. The VM gets a clone of the repository's committed files; your working copy is not touched."
      notes={[
        "The VM clones the branch you pick from this host's repository: untracked files (such as .env) and uncommitted changes stay out.",
        "A new branch is created in the VM's clone only. Commits made in the VM stay there until you fetch them: run `git fetch sandbox-<sandbox>` in the staging clone (shown in the host's Details on the Sandbox hosts screen), then fetch from that clone in your repository. Remove deletes the VM and the staging clone.",
        "Network is closed except for the hosts each chosen agent's kit reaches (Reaches, on its card) and, with Claude, the Claude gateway of your host Claude settings. Each sandbox shows up as its own host in the sidebar.",
        "An agent's credential is decided when the VM is created: one without a key then stays off in that sandbox. Agent logos are their owners' trademarks.",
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

      {branches.data ? (
        <Section title="Agents" overline={baseName(branches.data.root)} theme={theme}>
          {mix === null ? (
            settings.status === "loading" || settings.status === "ready" ? null : (
              <Note tone="danger" theme={theme}>{`The plugin settings cannot be read: ${settings.error}`}</Note>
            )
          ) : (
            <AgentPicker
              mix={mix}
              onMix={setMix}
              keys={keys}
              onKeys={setKeys}
              credentials={known}
              theme={theme}
            />
          )}
          {mix !== null && mix.length === 0 ? <Note tone="warning" theme={theme}>Choose at least one agent.</Note> : null}
          {credentials.error || credentials.data?.globalError ? (
            <Note tone="warning" theme={theme}>
              {`Stored secrets could not be listed: ${credentials.error ? errorMessage(credentials.error) : credentials.data?.globalError}`}
            </Note>
          ) : null}
          <Note theme={theme}>Each sandbox host keeps the agents it was created with; this choice is kept for this repository's next one.</Note>
        </Section>
      ) : null}

      {kubernetes.available ? (
        <Section title="Kubernetes" theme={theme}>
          <KubernetesPicker selection={kubernetes} theme={theme} />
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
      {remembered ? <Note tone="warning" theme={theme}>{remembered}</Note> : null}
      {create.data && create.data.uncommitted > 0 ? (
        <Note theme={theme}>Created from the last commit: uncommitted changes stayed on this host.</Note>
      ) : null}

      <InProgressSection hosts={hosts} theme={theme} />
      <Note theme={theme}>
        Your sandbox hosts, with Start, Stop, Remove, their ports, network, MCP servers, secrets and disk, are on the Sandbox
        hosts screen (sidebar).
      </Note>
    </Frame>
  );
}
