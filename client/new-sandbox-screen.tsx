import {
  Alert,
  Badge,
  Button,
  Card,
  ChoiceCard,
  Combobox,
  Disclosure,
  Field,
  Input,
  Section,
  Skeleton,
  SplitLayout,
  StickyBar,
  SummaryList,
  useKitTokens,
  type SelectOption,
  type SummaryItem,
} from "@drungrin/paseo-ui-kit";
import { useProject, useProjects, useSettings, type PluginScreenProps, type ProjectRef } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { CATALOG, catalogAgent, DEFAULT_MIX, knownMix, mixCredentialConflict, type CatalogAgent } from "../shared/catalog";
import type { HostRecord } from "../shared/hosts";
import { sandboxSettings } from "../shared/settings";
import { mountLine, type WorkspaceMode } from "../shared/workspace";
import { accessPayload, accessProblem, chosenMode, chosenModes, withoutTokens, type AccessDraft, type AccessDrafts } from "./agent-access";
import { badKey, typedSecrets, type AgentCredentials } from "./agent-credentials";
import { AgentConfigDrawer, AgentLogo, AgentPicker, agentCredentialStatus } from "./agent-picker";
import { DockerSignInSection } from "./docker-signin";
import { baseName, errorMessage } from "./format";
import { Actions, Divider, Frame, HelperText, ResponsiveRow } from "./frame";
import { KubernetesPicker, useSandboxKubernetes } from "./host-kubernetes";
import { saveSettings, useAgentCredentials, useCreateHost, useDockerStatus, useHostBranches, useHostRecords } from "./host-queries";
import { InProgressSection } from "./hosts-screen";
import { mountDrafts, mountPayload, mountsInvalid, type MountDraft } from "./mount-drafts";
import { DIRECT_RISK, ExtraFolders, MODE_TEXT } from "./workspace-folders";

function parseCount(value: string, min: number): number | null | "invalid" {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const parsed = Number(trimmed);
  return parsed >= min ? parsed : "invalid";
}

interface ProjectInfo {
  id: string;
  displayName: string;
  rootPath: string;
  /** A project outside git (or a plain directory) can only be mounted directly. */
  git: boolean;
}

/** Subscribes to one ProjectRef snapshot and reports changes to the parent's Combobox options map. */
function ProjectObserver({ project, onSnapshot }: { project: ProjectRef; onSnapshot(info: ProjectInfo): void }) {
  const snapshot = useProject(project);
  const key = `${project.hostId}:${project.id}`;
  useEffect(() => {
    if (!snapshot) return;
    onSnapshot({ id: key, displayName: snapshot.displayName, rootPath: snapshot.rootPath, git: snapshot.kind === "git" });
  }, [key, snapshot?.displayName, snapshot?.rootPath, snapshot?.kind, onSnapshot]);
  return null;
}

/**
 * "New sandbox workspace": streamlined two-column creation flow with searchable repository/branch
 * pickers, compact agent cards with a lateral configuration drawer, and live workspace summary.
 */
export function NewSandboxScreen({ theme, host, layout, navigation }: PluginScreenProps) {
  // Folders outside git too: direct mode mounts any folder (a multi-repo parent, say).
  const projects = useProjects({ hosts: [host.id], orderBy: "displayName" });
  const [projectMap, setProjectMap] = useState<Record<string, ProjectInfo>>({});
  const [customMode, setCustomMode] = useState(false);
  const [source, setSource] = useState<string | null>(null);
  const [otherPath, setOtherPath] = useState("");
  const [base, setBase] = useState<string | null>(null);
  const [newBranch, setNewBranch] = useState("");
  const [mode, setMode] = useState<WorkspaceMode>("clone");
  const [extras, setExtras] = useState<MountDraft[]>([]);
  const [memory, setMemory] = useState("");
  const [cpus, setCpus] = useState("");
  const [mix, setMix] = useState<string[] | null>(null);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<AccessDrafts>({});
  const [configuringAgentId, setConfiguringAgentId] = useState<string | null>(null);
  const [remembered, setRemembered] = useState<string | null>(null);

  const handleProjectSnapshot = useCallback((info: ProjectInfo) => {
    setProjectMap((prev) => {
      const existing = prev[info.id];
      if (existing && existing.displayName === info.displayName && existing.rootPath === info.rootPath && existing.git === info.git) return prev;
      return { ...prev, [info.id]: info };
    });
  }, []);

  const settings = useSettings(sandboxSettings);
  const credentials = useAgentCredentials();
  const known = credentials.isError ? "failed" : credentials.data;
  // What the creation under way would make this folder's next default, saved once it is made.
  const choices = useRef<{ repository: string; agents: string[]; mode: WorkspaceMode; mounts: ReturnType<typeof mountPayload> } | null>(null);
  const create = useCreateHost(() => {
    const chosen = choices.current;
    choices.current = null;
    if (chosen) void remember(chosen.repository, chosen.agents, chosen.mode, chosen.mounts);
  });
  const kubernetes = useSandboxKubernetes();
  const records = useHostRecords(create.isPending);
  const branches = useHostBranches(source, true);
  // A repository with commits can be cloned; anything else only mounted directly.
  const cloneable = branches.data ? branches.data.git && branches.data.branches.length > 0 : true;
  const effectiveMode: WorkspaceMode = cloneable ? mode : "direct";
  // The uncommitted count needs `git status`, which the folders answer skips: asked only for a clone.
  const counted = useHostBranches(branches.data && cloneable && effectiveMode === "clone" ? branches.data.root : null);
  const uncommitted = effectiveMode === "clone" ? (counted.data?.uncommitted ?? 0) : 0;
  // A clone waits for the count, so the uncommitted alert is seen before Create.
  const countPending = effectiveMode === "clone" && cloneable && !counted.data && !counted.error;
  const docker = useDockerStatus();

  useEffect(() => setBase(branches.data?.current ?? null), [branches.data?.root]);

  const repository = branches.data?.repository ?? null;
  const settingsReady = settings.status === "ready";
  useEffect(() => {
    if (settings.status !== "ready") return;
    const own = repository ? knownMix(settings.values.hostAgents[repository] ?? []) : [];
    const last = own.length > 0 ? own : knownMix(settings.values.hostAgentsDefault);
    setMix(last.length > 0 ? last : [...DEFAULT_MIX]);
  }, [repository, settingsReady]);
  // Each repository starts from the mode and extra folders last chosen for it.
  useEffect(() => {
    if (settings.status !== "ready") return;
    setMode(repository ? (settings.values.hostWorkspaceMode[repository] ?? "clone") : "clone");
    // A sibling worktree remembered as an extra is this folder itself here: left out.
    const root = branches.data?.root;
    setExtras(repository ? mountDrafts((settings.values.hostMounts[repository] ?? []).filter((mount) => mount.path !== root)) : []);
  }, [repository, branches.data?.root, settingsReady]);

  const projectList = projects
    .map((project) => projectMap[`${project.hostId}:${project.id}`])
    .filter((entry): entry is ProjectInfo => Boolean(entry));
  const projectOptions: SelectOption<string>[] = projectList.map((entry) => ({
    value: entry.rootPath,
    label: entry.displayName,
    description: entry.git ? entry.rootPath : `${entry.rootPath} · folder, direct only`,
  }));
  const showCustomInput = customMode || projects.length === 0;

  const memoryGiB = parseCount(memory, 1);
  const cpuCount = parseCount(cpus, 1);
  const sameAsBase = effectiveMode === "clone" && newBranch.trim() !== "" && newBranch.trim() === base;
  const extrasInvalid = mountsInvalid(extras);
  const cloneReason = branches.data?.git ? "Not available: this repository has no commit yet." : "Not available: this folder is not a git repository.";
  const pendingPath = showCustomInput && otherPath.trim() !== "" && otherPath.trim() !== source;
  const modes = chosenModes(mix ?? [], known, drafts);
  const accessIssue = mix === null ? null : accessProblem(mix, known, drafts);
  const ready =
    docker.data?.signedIn !== false &&
    source !== null &&
    !pendingPath &&
    Boolean(branches.data) &&
    (effectiveMode === "direct" || base !== null) &&
    !countPending &&
    !sameAsBase &&
    !extrasInvalid &&
    mix !== null &&
    mix.length > 0 &&
    !mixCredentialConflict(mix) &&
    accessIssue === null &&
    !badKey(mix, keys, modes) &&
    kubernetes.ready &&
    memoryGiB !== "invalid" &&
    cpuCount !== "invalid";

  function open(record: Pick<HostRecord, "serverId" | "workspaceId">) {
    if (record.serverId && record.workspaceId) {
      navigation?.openWorkspace({ workspaceId: record.workspaceId, serverId: record.serverId, focusHost: false });
    }
  }

  async function remember(repository: string, agents: string[], workspaceMode: WorkspaceMode, mounts: ReturnType<typeof mountPayload>) {
    if (settings.status !== "ready") return;
    const values = settings.values;
    if (
      values.hostAgents[repository]?.join() === agents.join() &&
      values.hostAgentsDefault.join() === agents.join() &&
      (values.hostWorkspaceMode[repository] ?? "clone") === workspaceMode &&
      JSON.stringify(values.hostMounts[repository] ?? []) === JSON.stringify(mounts)
    ) {
      return;
    }
    try {
      await saveSettings(settings, {
        ...values,
        hostAgents: { ...values.hostAgents, [repository]: agents },
        hostAgentsDefault: agents,
        hostWorkspaceMode: { ...values.hostWorkspaceMode, [repository]: workspaceMode },
        hostMounts: { ...values.hostMounts, [repository]: mounts },
      });
      setRemembered(null);
    } catch (error) {
      setRemembered(`Could not save this repository's choices: ${errorMessage(error)}`);
    }
  }

  function submit() {
    if (!ready || source === null || mix === null) return;
    if (effectiveMode === "clone" && base === null) return;
    const secrets = typedSecrets(mix, keys, modes);
    const access = accessPayload(mix, known, drafts);
    const mounts = mountPayload(extras);
    // Saved only once the server made the host, by `useCreateHost`'s callback, which runs even if this
    // screen was left. The mode kept is the choice (`mode`), not `effectiveMode`: a folder forced to
    // Direct opens in Clone again once it can be cloned.
    choices.current = repository ? { repository, agents: mix, mode, mounts } : null;
    create.mutate(
      {
        source,
        mode: effectiveMode,
        ...(effectiveMode === "clone" && base !== null ? { branch: base } : {}),
        ...(mounts.length > 0 ? { mounts } : {}),
        agents: mix,
        ...(kubernetes.grant ? { kubeAccess: kubernetes.grant } : {}),
        ...(secrets.length > 0 ? { secrets } : {}),
        ...(Object.keys(access).length > 0 ? { access } : {}),
        ...(effectiveMode === "clone" && newBranch.trim() ? { newBranch: newBranch.trim() } : {}),
        ...(typeof memoryGiB === "number" ? { memoryMiB: memoryGiB * 1024 } : {}),
        ...(typeof cpuCount === "number" ? { cpus: cpuCount } : {}),
      },
      {
        onSuccess: (created) => {
          setKeys({});
          setDrafts((current) => withoutTokens(current));
          setConfiguringAgentId(null);
          kubernetes.reset();
          open(created);
        },
      },
    );
  }

  const hosts = records.data?.hosts ?? [];
  const branchOptions: SelectOption<string>[] = (branches.data?.branches ?? []).map((branch) => ({
    value: branch,
    label: branch,
    description: branch === branches.data?.current ? "Checked out on this host" : undefined,
  }));

  const memorySummary = typeof memoryGiB === "number" ? `${memoryGiB} GiB` : "Default";
  const cpuSummary = typeof cpuCount === "number" ? `${cpuCount} ${cpuCount === 1 ? "CPU" : "CPUs"}` : "Default";
  const kubeSummary = kubernetes.available ? (kubernetes.selected ? `K8s: ${kubernetes.selected}` : "K8s: Off") : null;
  const advancedSummary = [
    `Memory: ${memorySummary}`,
    `CPUs: ${cpuSummary}`,
    kubeSummary,
  ]
    .filter(Boolean)
    .join(" · ");

  const selectedAgents = (mix ?? [])
    .map((id) => catalogAgent(id))
    .filter((agent): agent is CatalogAgent => Boolean(agent));
  const configuringAgent = configuringAgentId ? (CATALOG.find((a) => a.id === configuringAgentId) ?? null) : null;
  const matchedProject = source ? projectList.find((p) => p.rootPath === source) : undefined;
  const repoDisplayName = matchedProject?.displayName ?? (branches.data ? baseName(branches.data.root) : source ? baseName(source) : null);

  const asidePanel = configuringAgent && !layout.compact ? (
    <AgentConfigDrawer
      agent={configuringAgent}
      credentials={known}
      keyValue={keys[configuringAgent.id] ?? ""}
      onKey={(value) => setKeys({ ...keys, [configuringAgent.id]: value })}
      draft={drafts[configuringAgent.id]}
      onDraft={(draft: AccessDraft) => setDrafts({ ...drafts, [configuringAgent.id]: draft })}
      onClose={() => setConfiguringAgentId(null)}
      mode="inline"
      compact={layout.compact}
    />
  ) : (
    <WorkspaceSummaryCard
      repoName={repoDisplayName}
      repoPath={branches.data?.root ?? source}
      mode={branches.data ? effectiveMode : null}
      git={branches.data?.git ?? true}
      baseBranch={effectiveMode === "clone" ? base : (branches.data?.current ?? null)}
      newBranch={effectiveMode === "clone" ? newBranch.trim() || null : null}
      extras={mountPayload(extras)}
      agents={selectedAgents}
      credentials={known}
      keys={keys}
      drafts={drafts}
      memorySummary={memorySummary}
      cpuSummary={cpuSummary}
      kubeAvailable={kubernetes.available}
      kubeContext={kubernetes.selected ?? null}
      ready={ready}
      reason={accessIssue ?? (countPending ? "Counting uncommitted changes…" : null)}
      pending={create.isPending}
      onConfigureAgent={setConfiguringAgentId}
      onSubmit={submit}
    />
  );

  return (
    <Frame
      title="New sandbox workspace"
      description="Spin up an isolated Docker Sandboxes microVM with its own Paseo, working on a clone of committed files or directly in your folder, plus any extra folders you add."
      notes={[
        "Clone mode: the VM clones the selected branch's latest commit; untracked files (such as .env) and uncommitted changes stay out, and your working copy stays untouched.",
        "Commits made inside a clone can be fetched back via `git fetch sandbox-<sandbox>` in the staging clone (see Sandbox hosts → Manage → Technical details).",
        "Direct mode and extra folders: the VM mounts your folders themselves, so changes land on this host at once. A read-only extra folder can only be read.",
        "Network access is denied by default except for the chosen agents' allowed hosts, their HTTPS endpoints, and the host front (Host gateway, endpoints over HTTP, IP or loopback).",
        "Agent credentials are decided at creation time: an API key, an endpoint (URL + token) for this sandbox, or Claude's gateway and Codex's ChatGPT sign-in; an agent in API key mode without a key starts turned off. Agent logos are their owners' trademarks.",
      ]}
      compact={layout.compact}
      maxWidth={1120}
      theme={theme}
    >
      {projects.map((project) => (
        <ProjectObserver key={`${project.hostId}:${project.id}`} project={project} onSnapshot={handleProjectSnapshot} />
      ))}

      <DockerSignInSection />

      <SplitLayout compact={layout.compact} asideWidth={340} hideAsideOnCompact aside={asidePanel}>
        <Section title="1 · Workspace">
          <Card>
            {projects.length > 0 ? (
              <Field label="Folder">
                <Combobox<string>
                  value={customMode ? null : source}
                  options={projectOptions}
                  onChange={(path) => {
                    setCustomMode(false);
                    setOtherPath("");
                    setSource(path);
                  }}
                  accessibilityLabel="Workspace folder"
                  placeholder={customMode ? "Custom folder path" : "Select a repository or folder…"}
                  searchPlaceholder="Search projects…"
                  showDescriptionInTrigger
                  footerAction={{
                    label: "Custom",
                    description: "Use another repository, worktree or folder path…",
                    onPress: () => {
                      setCustomMode(true);
                      if (source && !otherPath) setOtherPath(source);
                    },
                  }}
                />
              </Field>
            ) : (
              <HelperText>No projects registered on this host yet. Enter an absolute path below.</HelperText>
            )}

            {showCustomInput ? (
              <View style={{ gap: 8 }}>
                <Field label="Folder path" hint="Absolute path on this host: a git repository or worktree (clone or direct), or any folder (direct).">
                  <Input
                    value={otherPath}
                    onChangeText={setOtherPath}
                    accessibilityLabel="Other repository or folder path"
                    placeholder="/home/you/projects/app"
                    monospace
                    onSubmitEditing={() => otherPath.trim() && setSource(otherPath.trim())}
                  />
                </Field>
                <Actions>
                  {pendingPath ? (
                    <Button label="Load folder" size="sm" variant="secondary" onPress={() => setSource(otherPath.trim())} />
                  ) : null}
                  {projects.length > 0 ? (
                    <Button
                      label="Back to workspaces"
                      size="sm"
                      variant="quiet"
                      onPress={() => {
                        setCustomMode(false);
                        setOtherPath("");
                      }}
                    />
                  ) : null}
                </Actions>
              </View>
            ) : null}

            {branches.isFetching && !branches.data ? <Skeleton lines={2} height={16} /> : null}
            {branches.error ? (
              <Alert tone="destructive" title="Could not read folder" description={errorMessage(branches.error)} />
            ) : null}

            {branches.data ? (
              <>
                <Divider />
                <View role="radiogroup" accessibilityLabel="Workspace mode" style={{ gap: 8 }}>
                  <ChoiceCard
                    mode="radio"
                    title={MODE_TEXT.clone.title}
                    description={cloneable ? MODE_TEXT.clone.description : cloneReason}
                    accessibilityLabel={cloneable ? MODE_TEXT.clone.title : `${MODE_TEXT.clone.title}. ${cloneReason}`}
                    selected={effectiveMode === "clone"}
                    disabled={!cloneable}
                    onPress={() => setMode("clone")}
                  />
                  <ChoiceCard
                    mode="radio"
                    title={MODE_TEXT.direct.title}
                    description={MODE_TEXT.direct.description}
                    selected={effectiveMode === "direct"}
                    onPress={() => setMode("direct")}
                  />
                </View>
                {effectiveMode === "direct" ? (
                  <Alert
                    tone="warning"
                    title={
                      branches.data.git
                        ? branches.data.current
                          ? `Your folder, on ${branches.data.current}`
                          : "Your folder (no branch checked out)"
                        : "Your folder (not a git repository)"
                    }
                    description={`${DIRECT_RISK} The plugin never switches branches in it, and Remove never deletes it.`}
                  />
                ) : null}

                {effectiveMode === "clone" ? (
                  <>
                    <ResponsiveRow compact={layout.compact}>
                      <View style={{ flex: 1 }}>
                        <Field label="Base branch" hint={`From ${baseName(branches.data.root)}`}>
                          <Combobox<string>
                            value={base}
                            options={branchOptions}
                            onChange={setBase}
                            accessibilityLabel="Base branch"
                            placeholder="Select a branch"
                            searchPlaceholder="Search branches…"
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

                    {countPending ? <HelperText>Counting uncommitted changes…</HelperText> : null}
                    {counted.error ? (
                      <Alert tone="warning" title="Could not count uncommitted changes" description={errorMessage(counted.error)} />
                    ) : null}
                    {uncommitted > 0 ? (
                      <Alert
                        tone="warning"
                        title={`${uncommitted} tracked ${uncommitted === 1 ? "file has" : "files have"} uncommitted changes`}
                        description="The sandbox starts from the latest commit on the selected branch."
                      />
                    ) : null}
                  </>
                ) : null}

                <Divider />
                <ExtraFolders drafts={extras} onDrafts={setExtras} compact={layout.compact} />
              </>
            ) : null}
          </Card>
        </Section>

        <Section title="2 · Agents">
          <Card>
            {mix === null ? (
              settings.status === "loading" || settings.status === "ready" ? (
                <Skeleton lines={3} height={20} />
              ) : (
                <Alert tone="destructive" title="Could not read plugin settings" description={settings.error} />
              )
            ) : (
              <AgentPicker
                mix={mix}
                onMix={setMix}
                keys={keys}
                onKeys={setKeys}
                drafts={drafts}
                onDrafts={setDrafts}
                credentials={known}
                configuringId={configuringAgentId}
                onConfigure={setConfiguringAgentId}
              />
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

            <HelperText>Your agents, workspace mode and extra folders are remembered as the starting choice for this repository or folder. Use the settings button on an agent to configure credentials or inspect network hosts.</HelperText>
          </Card>
        </Section>

        <Section title="3 · Resources & access">
          <Disclosure variant="card" title="Advanced VM options" summary={advancedSummary}>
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
                      keyboardType="number-pad"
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
                      keyboardType="number-pad"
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
        </Section>

        {create.error ? (
          <Alert
            tone={errorMessage(create.error).startsWith("Cancelled: everything") ? "neutral" : "destructive"}
            title={errorMessage(create.error).startsWith("Cancelled: everything") ? "Creation cancelled" : "Creation failed"}
            description={errorMessage(create.error)}
          />
        ) : null}
        {remembered ? <Alert tone="warning" title="Choices not saved" description={remembered} /> : null}
        {create.data && create.data.uncommitted > 0 ? (
          <Alert
            tone="neutral"
            title="Created from latest commit"
            description="Uncommitted changes stayed on this host."
          />
        ) : null}

        <InProgressSection hosts={hosts} />
      </SplitLayout>

      {layout.compact ? (
        <>
          <CompactStickyFooter
            repoName={repoDisplayName}
            branch={
              effectiveMode === "direct"
                ? `${branches.data?.current ?? "folder"} · direct`
                : newBranch.trim()
                  ? `${newBranch.trim()} (from ${base ?? "—"})`
                  : base
            }
            agents={selectedAgents}
            advancedSummary={advancedSummary}
            ready={ready}
            reason={accessIssue ?? (countPending ? "Counting uncommitted changes…" : null)}
            pending={create.isPending}
            onSubmit={submit}
          />
          <AgentConfigDrawer
            agent={configuringAgent}
            credentials={known}
            keyValue={configuringAgent ? (keys[configuringAgent.id] ?? "") : ""}
            onKey={(value) => {
              if (configuringAgent) setKeys({ ...keys, [configuringAgent.id]: value });
            }}
            draft={configuringAgent ? drafts[configuringAgent.id] : undefined}
            onDraft={(draft) => {
              if (configuringAgent) setDrafts({ ...drafts, [configuringAgent.id]: draft });
            }}
            onClose={() => setConfiguringAgentId(null)}
            mode="modal"
            compact
          />
        </>
      ) : null}
    </Frame>
  );
}

function WorkspaceSummaryCard({
  repoName,
  repoPath,
  mode,
  git,
  baseBranch,
  newBranch,
  extras,
  agents,
  credentials,
  keys,
  drafts,
  memorySummary,
  cpuSummary,
  kubeAvailable,
  kubeContext,
  ready,
  reason,
  pending,
  onConfigureAgent,
  onSubmit,
}: {
  repoName: string | null;
  repoPath: string | null;
  /** Null until the folder is read. */
  mode: WorkspaceMode | null;
  git: boolean;
  baseBranch: string | null;
  newBranch: string | null;
  extras: readonly { path: string; target?: string; readOnly?: boolean }[];
  agents: readonly CatalogAgent[];
  credentials: AgentCredentials | undefined;
  keys: Record<string, string>;
  drafts: AccessDrafts;
  memorySummary: string;
  cpuSummary: string;
  kubeAvailable: boolean;
  kubeContext: string | null;
  ready: boolean;
  /** Why Create waits on the agents' access (an incomplete endpoint), shown under it. */
  reason: string | null;
  pending: boolean;
  onConfigureAgent(id: string): void;
  onSubmit(): void;
}) {
  const tokens = useKitTokens();

  const items: SummaryItem[] = [
    {
      label: "Workspace",
      leading: <Icon name="folder-git-2" size={15} color={tokens.mutedForeground} />,
      value: repoName ?? "Not selected",
      description: repoPath ?? "Choose a workspace or custom path",
      tone: repoName ? undefined : "neutral",
    },
    {
      label: "Mode",
      leading: <Icon name="layers" size={15} color={tokens.mutedForeground} />,
      value: mode ? MODE_TEXT[mode].short : "—",
    },
    ...(mode === "direct"
      ? [
          {
            label: "Branch",
            leading: <Icon name="git-branch" size={15} color={tokens.mutedForeground} />,
            value: git ? (baseBranch ?? "None checked out") : "Not a git repository",
          },
        ]
      : [
          {
            label: "Base branch",
            leading: <Icon name="git-branch" size={15} color={tokens.mutedForeground} />,
            value: baseBranch ?? "—",
          },
          {
            label: "New branch",
            leading: <Icon name="git-branch-plus" size={15} color={tokens.mutedForeground} />,
            value: newBranch ?? "—",
          },
        ]),
    {
      label: `Additional folders (${extras.length})`,
      leading: <Icon name="folder-git-2" size={15} color={tokens.mutedForeground} />,
      value:
        extras.length > 0 ? (
          <View style={{ gap: 2, marginTop: 2 }}>
            {extras.map((extra, index) => (
              <Text key={index} selectable style={{ color: tokens.foreground, fontSize: 11, fontFamily: "monospace" }}>
                {mountLine(extra)}
              </Text>
            ))}
          </View>
        ) : (
          "None"
        ),
    },
    {
      label: `Agents (${agents.length})`,
      leading: <Icon name="layers" size={15} color={tokens.mutedForeground} />,
      value:
        agents.length > 0 ? (
          <View style={{ gap: 6, marginTop: 2 }}>
            {agents.map((agent) => {
              const draft = drafts[agent.id];
              const status = agentCredentialStatus(agent, credentials, (keys[agent.id] ?? "").trim() !== "", chosenMode(agent, credentials, draft), draft);
              return (
                <Pressable
                  key={agent.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Configure ${agent.displayName}`}
                  onPress={() => onConfigureAgent(agent.id)}
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    borderRadius: tokens.radius.md,
                    borderWidth: 1,
                    borderColor: tokens.border,
                    backgroundColor: tokens.muted,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexGrow: 1, flexShrink: 1, minWidth: 150 }}>
                    <AgentLogo agent={agent} size={20} />
                    <Text numberOfLines={1} style={{ color: tokens.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>
                      {agent.displayName}
                    </Text>
                    <Text style={{ color: tokens.mutedForeground, fontSize: 11 }}>{agent.version}</Text>
                  </View>
                  {/* An endpoint's badge is long: it wraps under the name rather than push it out. */}
                  <View style={{ flexShrink: 1, maxWidth: "100%" }}>
                    <Badge label={status.badge} tone={status.tone} />
                  </View>
                </Pressable>
              );
            })}
          </View>
        ) : (
          <HelperText>No agents selected</HelperText>
        ),
    },
    {
      label: "Environment",
      leading: <Icon name="cpu" size={15} color={tokens.mutedForeground} />,
      value: "Isolated microVM",
      description: "Docker Hardened Images (SBX)",
      badge: kubeAvailable ? (
        <Badge label={kubeContext ? `K8s: ${kubeContext}` : "K8s: Off"} tone={kubeContext ? "success" : "neutral"} />
      ) : undefined,
    },
    {
      label: "Resources",
      leading: <Icon name="sliders-horizontal" size={15} color={tokens.mutedForeground} />,
      value: `Memory: ${memorySummary} · CPUs: ${cpuSummary}`,
    },
  ];

  return (
    <Card elevated>
      <View style={{ gap: 2 }}>
        <Text style={{ color: tokens.foreground, fontSize: 16, fontWeight: "700" }}>Workspace summary</Text>
        <HelperText>Review your configuration before creating.</HelperText>
      </View>

      <Divider />
      <SummaryList items={items} />
      <Divider />

      <View style={{ gap: 8 }}>
        <Button
          label="Create sandbox workspace"
          busyLabel="Creating…"
          variant="primary"
          fullWidth
          busy={pending}
          disabled={!ready}
          onPress={onSubmit}
        />
        {reason ? (
          <Text accessibilityRole="alert" style={{ color: tokens.tones.warning.text, fontSize: 11, textAlign: "center" }}>
            {reason}
          </Text>
        ) : (
          <Text style={{ color: tokens.mutedForeground, fontSize: 11, textAlign: "center" }}>
            {mode === "direct" ? "The VM works in your folder itself." : "Your local working copy stays untouched."}
          </Text>
        )}
      </View>
    </Card>
  );
}

function CompactStickyFooter({
  repoName,
  branch,
  agents,
  advancedSummary,
  ready,
  reason,
  pending,
  onSubmit,
}: {
  repoName: string | null;
  branch: string | null;
  agents: readonly CatalogAgent[];
  advancedSummary: string;
  ready: boolean;
  reason: string | null;
  pending: boolean;
  onSubmit(): void;
}) {
  const tokens = useKitTokens();
  return (
    <StickyBar>
      <View style={{ flex: 1, minWidth: 180, gap: 4 }}>
        <Text numberOfLines={1} style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>
          {repoName ? `${repoName}${branch ? ` / ${branch}` : ""}` : "Select a repository to continue"}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          {agents.length > 0 ? (
            agents.map((agent) => <Badge key={agent.id} label={agent.displayName} tone="primary" />)
          ) : (
            <HelperText>No agents selected</HelperText>
          )}
          <Badge label={advancedSummary} tone="neutral" />
        </View>
        {reason ? <Text style={{ color: tokens.tones.warning.text, fontSize: 11 }}>{reason}</Text> : null}
      </View>
      <Button
        label="Create sandbox workspace"
        busyLabel="Creating…"
        variant="primary"
        busy={pending}
        disabled={!ready}
        onPress={onSubmit}
      />
    </StickyBar>
  );
}
