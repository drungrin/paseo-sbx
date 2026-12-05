import {
  Alert,
  Badge,
  Button,
  Card,
  ChoiceCard,
  Disclosure,
  Field,
  Input,
  Section,
  Select,
  Skeleton,
  useKitTokens,
} from "@drungrin/paseo-ui-kit";
import { useProject, useProjects, useSettings, type PluginScreenProps, type ProjectRef } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { catalogAgent, DEFAULT_MIX, knownMix, mixCredentialConflict } from "../shared/catalog";
import type { HostRecord } from "../shared/hosts";
import { sbxVersionMessage } from "../shared/sbx-version";
import { sandboxSettings } from "../shared/settings";
import { badKey, claudeBlocked, typedSecrets } from "./agent-credentials";
import { AgentPicker } from "./agent-picker";
import { DockerSignInSection } from "./docker-signin";
import { baseName, errorMessage } from "./format";
import { Actions, Divider, Frame, HelperText, ResponsiveRow } from "./frame";
import { KubernetesPicker, useSandboxKubernetes } from "./host-kubernetes";
import { saveSettings, useAgentCredentials, useCreateHost, useDockerStatus, useHostBranches, useHostRecords } from "./host-queries";
import { InProgressSection } from "./hosts-screen";

function parseCount(value: string, min: number): number | null | "invalid" {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const parsed = Number(trimmed);
  return parsed >= min ? parsed : "invalid";
}

function ProjectChoice({ project, selected, onPick }: { project: ProjectRef; selected: string | null; onPick(path: string): void }) {
  const snapshot = useProject(project);
  if (!snapshot) return null;
  return (
    <ChoiceCard
      mode="radio"
      title={snapshot.displayName}
      description={snapshot.rootPath}
      selected={selected === snapshot.rootPath}
      onPress={() => onPick(snapshot.rootPath)}
    />
  );
}

/**
 * "New sandbox workspace": streamlined creation flow for an isolated Docker Sandboxes VM.
 */
export function NewSandboxScreen({ theme, host, layout, navigation }: PluginScreenProps) {
  const projects = useProjects({ hosts: [host.id], where: (project) => project.kind === "git", orderBy: "displayName" });
  const [source, setSource] = useState<string | null>(null);
  const [otherPath, setOtherPath] = useState("");
  const [base, setBase] = useState<string | null>(null);
  const [newBranch, setNewBranch] = useState("");
  const [memory, setMemory] = useState("");
  const [cpus, setCpus] = useState("");
  const [mix, setMix] = useState<string[] | null>(null);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [remembered, setRemembered] = useState<string | null>(null);

  const settings = useSettings(sandboxSettings);
  const credentials = useAgentCredentials();
  const known = credentials.isError ? "failed" : credentials.data;
  const create = useCreateHost();
  const kubernetes = useSandboxKubernetes();
  const records = useHostRecords(create.isPending);
  const branches = useHostBranches(source);
  const docker = useDockerStatus();

  useEffect(() => setBase(branches.data?.current ?? null), [branches.data?.root]);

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
  const pendingPath = otherPath.trim() !== "" && otherPath.trim() !== source;
  const sbx = docker.data?.sbx ?? null;
  const ready =
    docker.data?.signedIn !== false &&
    sbx?.state !== "unsupported" &&
    source !== null &&
    !pendingPath &&
    Boolean(branches.data) &&
    base !== null &&
    !sameAsBase &&
    mix !== null &&
    mix.length > 0 &&
    !mixCredentialConflict(mix) &&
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

  async function remember(agents: string[]) {
    if (!repository || settings.status !== "ready") return;
    const values = settings.values;
    if (values.hostAgents[repository]?.join() === agents.join() && values.hostAgentsDefault.join() === agents.join()) return;
    try {
      await saveSettings(settings, {
        ...values,
        hostAgents: { ...values.hostAgents, [repository]: agents },
        hostAgentsDefault: agents,
      });
      setRemembered(null);
    } catch (error) {
      setRemembered(`Could not save agents as this repository's default: ${errorMessage(error)}`);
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
  const branchOptions = (branches.data?.branches ?? []).map((branch) => ({
    value: branch,
    label: branch,
    description: branch === branches.data?.current ? "Checked out on this host" : undefined,
  }));

  const advancedSummary = [
    typeof memoryGiB === "number" ? `${memoryGiB} GiB RAM` : null,
    typeof cpuCount === "number" ? `${cpuCount} ${cpuCount === 1 ? "CPU" : "CPUs"}` : null,
    kubernetes.available ? (kubernetes.selected ? `K8s: ${kubernetes.selected}` : "K8s off") : null,
  ]
    .filter(Boolean)
    .join(" · ") || "Default VM resources";

  const selectedAgentNames = (mix ?? []).map((id) => catalogAgent(id)?.displayName ?? id);

  return (
    <Frame
      title="New sandbox workspace"
      description="Spin up an isolated Docker Sandboxes microVM with a clone of committed files. Your local working copy stays untouched."
      notes={[
        "The VM clones the selected branch's latest commit; untracked files (such as .env) and uncommitted changes stay out.",
        "Commits made inside the VM can be fetched back via `git fetch sandbox-<sandbox>` in the staging clone (see Sandbox hosts → Manage → Technical details).",
        "Network access is denied by default except for the chosen agents' allowed hosts and this host's front (your Claude gateway, Kubernetes).",
        "Agent credentials are decided at creation time; an agent without a key starts turned off. Agent logos are their owners' trademarks.",
      ]}
      compact={layout.compact}
      theme={theme}
    >
      {sbx && sbx.state !== "validated" ? (
        <Alert
          tone={sbx.state === "unsupported" ? "destructive" : "warning"}
          title={sbx.state === "unsupported" ? "sbx is too old for this plugin" : sbx.state === "unknown" ? "sbx version unknown" : "sbx version not validated"}
          description={sbxVersionMessage(sbx.version) ?? ""}
        />
      ) : null}
      <DockerSignInSection />

      <Section title="1 · Repository & branch">
        <Card>
          {projects.length === 0 ? (
            <HelperText>No git projects registered on this host yet. Enter an absolute repository path below.</HelperText>
          ) : (
            <View role="radiogroup" accessibilityLabel="Repository" style={{ gap: 8 }}>
              {projects.map((project) => (
                <ProjectChoice
                  key={`${project.hostId}:${project.id}`}
                  project={project}
                  selected={source}
                  onPick={(path) => {
                    setSource(path);
                    setOtherPath("");
                  }}
                />
              ))}
            </View>
          )}

          <Disclosure
            title="Use another repository or worktree path"
            summary={otherPath.trim() ? otherPath.trim() : "Custom absolute path"}
            defaultOpen={projects.length === 0}
          >
            <View style={{ gap: 8 }}>
              <Field label="Repository path" hint="Absolute path to a git repository on this host.">
                <Input
                  value={otherPath}
                  onChangeText={setOtherPath}
                  accessibilityLabel="Other repository or worktree path"
                  placeholder="/home/you/projects/app"
                  monospace
                  onSubmitEditing={() => otherPath.trim() && setSource(otherPath.trim())}
                />
              </Field>
              {pendingPath ? (
                <Actions>
                  <Button label="Load repository" size="sm" variant="secondary" onPress={() => setSource(otherPath.trim())} />
                </Actions>
              ) : null}
            </View>
          </Disclosure>

          {branches.isFetching && !branches.data ? <Skeleton lines={2} height={16} /> : null}
          {branches.error ? (
            <Alert tone="destructive" title="Could not read repository" description={errorMessage(branches.error)} />
          ) : null}

          {branches.data ? (
            <>
              <Divider />
              <ResponsiveRow compact={layout.compact}>
                <View style={{ flex: 1 }}>
                  <Field label="Base branch" hint={`From ${baseName(branches.data.root)}`}>
                    <Select<string>
                      value={base}
                      options={branchOptions}
                      onChange={setBase}
                      accessibilityLabel="Base branch"
                      placeholder="Select a branch"
                    />
                  </Field>
                </View>
                <View style={{ flex: 1 }}>
                  <Field
                    label="New branch (optional)"
                    hint={`Created inside the VM from ${base ?? "base"}.`}
                    error={sameAsBase ? "Must differ from the base branch." : null}
                  >
                    <Input
                      value={newBranch}
                      onChangeText={setNewBranch}
                      accessibilityLabel="New branch name"
                      placeholder="feat/my-change"
                      monospace
                      invalid={sameAsBase}
                    />
                  </Field>
                </View>
              </ResponsiveRow>

              {branches.data.uncommitted > 0 ? (
                <Alert
                  tone="warning"
                  title={`${branches.data.uncommitted} tracked ${branches.data.uncommitted === 1 ? "file has" : "files have"} uncommitted changes`}
                  description="The sandbox starts from the latest commit on the selected branch."
                />
              ) : null}
            </>
          ) : null}
        </Card>
      </Section>

      {branches.data ? (
        <Section title="2 · Agents">
          <Card>
            {mix === null ? (
              settings.status === "loading" || settings.status === "ready" ? (
                <Skeleton lines={3} height={20} />
              ) : (
                <Alert tone="destructive" title="Could not read plugin settings" description={settings.error} />
              )
            ) : (
              <AgentPicker mix={mix} onMix={setMix} keys={keys} onKeys={setKeys} credentials={known} />
            )}

            {mix !== null && mix.length === 0 ? (
              <Alert tone="warning" title="Select at least one agent" description="Choose one or more agents to install in this VM." />
            ) : null}

            {credentials.error || credentials.data?.globalError ? (
              <Alert
                tone="warning"
                title="Stored secrets could not be listed"
                description={credentials.error ? errorMessage(credentials.error) : (credentials.data?.globalError ?? undefined)}
              />
            ) : null}

            <HelperText>Your agent selection is remembered as the starting choice for this repository.</HelperText>
          </Card>
        </Section>
      ) : null}

      <Section title="3 · Resources & access">
        <Card>
          <Disclosure title="Advanced VM options" summary={advancedSummary}>
            <View style={{ gap: 14 }}>
              <ResponsiveRow compact={layout.compact}>
                <View style={{ flex: 1 }}>
                  <Field
                    label="Memory (GiB)"
                    hint="Leave empty for sbx default."
                    error={memoryGiB === "invalid" ? "Whole number, 1 or more." : null}
                  >
                    <Input
                      value={memory}
                      onChangeText={setMemory}
                      accessibilityLabel="Memory in GiB"
                      placeholder="Default"
                      monospace
                      invalid={memoryGiB === "invalid"}
                    />
                  </Field>
                </View>
                <View style={{ flex: 1 }}>
                  <Field
                    label="CPUs"
                    hint="Leave empty for sbx default."
                    error={cpuCount === "invalid" ? "Whole number, 1 or more." : null}
                  >
                    <Input
                      value={cpus}
                      onChangeText={setCpus}
                      accessibilityLabel="CPU count"
                      placeholder="Default"
                      monospace
                      invalid={cpuCount === "invalid"}
                    />
                  </Field>
                </View>
              </ResponsiveRow>

              {kubernetes.available ? (
                <>
                  <Divider />
                  <KubernetesPicker selection={kubernetes} />
                </>
              ) : null}
            </View>
          </Disclosure>
        </Card>
      </Section>

      <SummaryFooter
        source={branches.data ? baseName(branches.data.root) : null}
        branch={newBranch.trim() ? `${newBranch.trim()} (from ${base ?? "—"})` : base}
        agents={selectedAgentNames}
        advancedSummary={advancedSummary}
        ready={ready}
        pending={create.isPending}
        onSubmit={submit}
      />

      {create.error ? (
        <Alert
          tone={errorMessage(create.error).startsWith("Cancelled: everything") ? "neutral" : "destructive"}
          title={errorMessage(create.error).startsWith("Cancelled: everything") ? "Creation cancelled" : "Creation failed"}
          description={errorMessage(create.error)}
        />
      ) : null}
      {remembered ? <Alert tone="warning" title="Default agents not saved" description={remembered} /> : null}
      {create.data && create.data.uncommitted > 0 ? (
        <Alert
          tone="neutral"
          title="Created from latest commit"
          description="Uncommitted changes stayed on this host."
        />
      ) : null}

      <InProgressSection hosts={hosts} />
    </Frame>
  );
}

function SummaryFooter({
  source,
  branch,
  agents,
  advancedSummary,
  ready,
  pending,
  onSubmit,
}: {
  source: string | null;
  branch: string | null;
  agents: readonly string[];
  advancedSummary: string;
  ready: boolean;
  pending: boolean;
  onSubmit(): void;
}) {
  const tokens = useKitTokens();
  return (
    <Card elevated>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <View style={{ flex: 1, minWidth: 200, gap: 4 }}>
          <Text style={{ color: tokens.foreground, fontSize: 14, fontWeight: "600" }}>
            {source ? `${source}${branch ? ` / ${branch}` : ""}` : "Select a repository to continue"}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            {agents.length > 0 ? (
              agents.map((name) => <Badge key={name} label={name} tone="primary" />)
            ) : (
              <HelperText>No agents selected</HelperText>
            )}
            <Badge label={advancedSummary} tone="neutral" />
          </View>
        </View>
        <Button
          label="Create sandbox workspace"
          busyLabel="Creating…"
          variant="primary"
          busy={pending}
          disabled={!ready}
          onPress={onSubmit}
        />
      </View>
    </Card>
  );
}
