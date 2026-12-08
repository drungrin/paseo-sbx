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
import type { HostRecord, TemplateView } from "../shared/hosts";
import { sandboxSettings } from "../shared/settings";
import { mountLine, type WorkspaceMode } from "../shared/workspace";
import {
  accessPayload,
  accessProblem,
  chosenMode,
  chosenModes,
  preloadDrafts,
  withoutTokens,
  type AccessDraft,
  type AccessDrafts,
  type RecordedAccess,
} from "./agent-access";
import { badKey, templateHasKey, typedSecrets, type AgentCredentials } from "./agent-credentials";
import { AgentConfigDrawer, AgentLogo, AgentPicker, agentCredentialStatus } from "./agent-picker";
import { DockerSignInSection } from "./docker-signin";
import { baseName, errorMessage } from "./format";
import { Actions, Divider, Frame, HelperText, ResponsiveRow } from "./frame";
import { KubernetesPicker, useSandboxKubernetes } from "./host-kubernetes";
import {
  saveSettings,
  useAgentCredentials,
  useCreateHost,
  useDockerStatus,
  useHostBranches,
  useHostRecords,
  useMcpRegistry,
  useRulesLibrary,
  useSkillsLibrary,
  useTemplates,
  useWorkProjects,
} from "./host-queries";
import { WorkModeFields } from "./work-mode-fields";
import { projectLine, workBranches, workCreateFields, workIssue } from "./work-projects";
import { AgentMcpList, ProfileMatrix, ProfileSummaries } from "./profile-matrix";
import {
  agentLabel,
  cellToggled,
  columnSet,
  goneItems,
  mcpSet,
  NEXT_SESSION_NOTE,
  profilesForMix,
  profileSummary,
  templateFallback,
  templateProfiles,
  unions,
  type ProfileFields,
} from "./profiles";
import type { AgentProfile } from "../shared/profiles";
import { InProgressSection } from "./hosts-screen";
import {
  checkOnlyTokens,
  credentialLabel,
  gibText,
  kubeLabel,
  listLine,
  missingSecrets,
  resourceValue,
  storedSecrets,
  templateCredentialsLine,
  templateLine,
  templateRecorded,
  templateKubeAccess,
  templateSecrets,
  uncoveredSecrets,
} from "./library";
import { PickList } from "./library-screens";
import { SaveAsTemplateDialog } from "./template-dialogs";
import { mountDrafts, mountPayload, mountsInvalid, type MountDraft } from "./mount-drafts";
import { DIRECT_RISK, ExtraFolders, MODE_TEXT } from "./workspace-folders";
import { useDownloadConfirmation } from "./download-confirmation";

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
  /**
   * Work mode (a project's repositories, `shared/projects.ts`) or a folder (clone or direct, `mode`).
   * Kept apart from `mode`: a template, or a repository's remembered choices, set only clone or
   * direct, so picking one keeps the work mode.
   */
  const [working, setWorking] = useState(false);
  const [workProjectId, setWorkProjectId] = useState<string | null>(null);
  /** Work mode: each repository's base branch chosen, by its name; one left out is the project's. */
  const [workChosen, setWorkChosen] = useState<Record<string, string>>({});
  /** Work mode: the repository B opens; null is the project's first. */
  const [workOpen, setWorkOpen] = useState<string | null>(null);
  const [extras, setExtras] = useState<MountDraft[]>([]);
  const [memory, setMemory] = useState("");
  const [cpus, setCpus] = useState("");
  const [mix, setMix] = useState<string[] | null>(null);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<AccessDrafts>({});
  const [configuringAgentId, setConfiguringAgentId] = useState<string | null>(null);
  const [remembered, setRemembered] = useState<string | null>(null);
  // The template the form started from (null: none), and what it filled in.
  const [templateId, setTemplateId] = useState<string | null>(null);
  /**
   * Each agent's skills, rules and MCP (the agents of the mix; one missing gets the fallback), and the
   * MCP servers chosen. Null: the defaults (every agent with every library skill, no rules, MCP on;
   * the repository's pre-selection of servers).
   */
  const [profiles, setProfiles] = useState<AgentProfile[] | null>(null);
  const [mcp, setMcp] = useState<string[] | null>(null);
  /** Values typed for the template's missing secrets, by service. */
  const [missingValues, setMissingValues] = useState<Record<string, string>>({});
  const [saveOpen, setSaveOpen] = useState(false);
  const [savedTemplate, setSavedTemplate] = useState<string | null>(null);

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
  const create = useCreateHost();
  const downloads = useDownloadConfirmation();
  const kubernetes = useSandboxKubernetes();
  const records = useHostRecords(create.isPending);
  const branches = useHostBranches(source, true);
  // A repository with commits can be cloned; anything else only mounted directly.
  const cloneable = branches.data ? branches.data.git && branches.data.branches.length > 0 : true;
  const effectiveMode: WorkspaceMode = working ? "work" : cloneable ? mode : "direct";
  const workProjects = useWorkProjects();
  const workProject = working ? (workProjects.data?.projects.find((entry) => entry.id === workProjectId) ?? null) : null;
  const workProblem = working ? workIssue(workProject, workChosen, newBranch, workOpen) : null;
  // The uncommitted count needs `git status`, which the folders answer skips: asked only for a clone.
  const counted = useHostBranches(branches.data && cloneable && effectiveMode === "clone" ? branches.data.root : null);
  const uncommitted = effectiveMode === "clone" ? (counted.data?.uncommitted ?? 0) : 0;
  // A clone waits for the count, so the uncommitted alert is seen before Create.
  const countPending = effectiveMode === "clone" && cloneable && !counted.data && !counted.error;
  const docker = useDockerStatus();
  const templates = useTemplates();
  const library = useSkillsLibrary();
  const rulesLibrary = useRulesLibrary();
  const registry = useMcpRegistry();
  const template = templates.data?.templates.find((entry) => entry.id === templateId) ?? null;
  // Read by the repository effects below: a template's choices are not replaced by the repository's.
  const fromTemplate = useRef(false);
  fromTemplate.current = templateId !== null;

  useEffect(() => setBase(branches.data?.current ?? null), [branches.data?.root]);

  const repository = branches.data?.repository ?? null;
  const settingsReady = settings.status === "ready";
  // In work mode the folder picked before (hidden) is not the sandbox's: its choices are not used.
  const ownRepository = working ? null : repository;
  function repositoryMix(repository: string | null = ownRepository) {
    if (settings.status !== "ready") return;
    const own = repository ? knownMix(settings.values.hostAgents[repository] ?? []) : [];
    const last = own.length > 0 ? own : knownMix(settings.values.hostAgentsDefault);
    setMix(last.length > 0 ? last : [...DEFAULT_MIX]);
  }
  // Each repository starts from the mode and extra folders last chosen for it.
  function repositoryWorkspace(repository: string | null = ownRepository) {
    if (settings.status !== "ready") return;
    setMode(repository ? (settings.values.hostWorkspaceMode[repository] ?? "clone") : "clone");
    // A sibling worktree remembered as an extra is this folder itself here: left out.
    const root = branches.data?.root;
    setExtras(repository ? mountDrafts((settings.values.hostMounts[repository] ?? []).filter((mount) => mount.path !== root)) : []);
  }
  useEffect(() => {
    if (!fromTemplate.current) repositoryMix();
  }, [repository, settingsReady]);
  // Out of the work mode, back to the folder's own choices (the work mode left them out); the mode clicked stays.
  function toFolder(next: WorkspaceMode) {
    if (working && !fromTemplate.current) {
      repositoryMix(repository);
      repositoryWorkspace(repository);
    }
    setWorking(false);
    setMode(next);
  }
  useEffect(() => {
    if (!fromTemplate.current) repositoryWorkspace();
  }, [repository, branches.data?.root, settingsReady]);

  // The template picked was deleted meanwhile: back to this repository's own choices, saying why.
  const [templateGone, setTemplateGone] = useState<string | null>(null);
  useEffect(() => {
    if (templateId === null || !templates.data || template) return;
    pickTemplate(null);
    setTemplateGone(working ? "The template picked was deleted: the form is back to the general defaults." : "The template picked was deleted: the form is back to this repository's own choices.");
  }, [templateId, templates.data, template]);

  // A template's context is only pre-selected: the switch goes on (once Kubernetes is available, even
  // if the settings arrive after the pick), and the context is chosen again (a fresh ticket).
  useEffect(() => {
    if (template?.kubeAccess && kubernetes.available) kubernetes.setEnabled(true);
  }, [templateId, kubernetes.available]);

  /** Fills the form from a template (null: back to this repository's own choices). */
  function pickTemplate(next: TemplateView | null) {
    setTemplateId(next?.id ?? null);
    setTemplateGone(null);
    fromTemplate.current = next !== null;
    setKeys({});
    setMissingValues({});
    setConfiguringAgentId(null);
    setSavedTemplate(null);
    kubernetes.reset();
    if (!next) {
      setDrafts({});
      setProfiles(null);
      setMcp(null);
      setMemory("");
      setCpus("");
      repositoryMix();
      repositoryWorkspace();
      return;
    }
    const agents = knownMix(next.agents);
    setMix(agents.length > 0 ? agents : [...DEFAULT_MIX]);
    setDrafts(preloadDrafts(next.access));
    setProfiles(templateProfiles(next, agents.length > 0 ? agents : [...DEFAULT_MIX]));
    setMcp([...next.mcp]);
    setMemory(gibText(next.memoryMiB));
    setCpus(next.cpus === null ? "" : String(next.cpus));
    setMode(next.mode);
    setExtras(mountDrafts(next.mounts));
  }

  const projectList = projects
    .map((project) => projectMap[`${project.hostId}:${project.id}`])
    .filter((entry): entry is ProjectInfo => Boolean(entry));
  const projectOptions: SelectOption<string>[] = projectList.map((entry) => ({
    value: entry.rootPath,
    label: entry.displayName,
    description: entry.git ? entry.rootPath : `${entry.rootPath} · folder, direct only`,
  }));
  const showCustomInput = customMode || projects.length === 0;

  // Unchanged, a template's memory and CPUs stay its own (1.5 GiB too); empty is sbx's default.
  const memoryMiB = resourceValue(memory, { min: 1, scale: 1024, inherited: template ? { text: gibText(template.memoryMiB), value: template.memoryMiB } : null });
  const cpuCount = resourceValue(cpus, { min: 1, inherited: template ? { text: template.cpus === null ? "" : String(template.cpus), value: template.cpus } : null });
  const sameAsBase = effectiveMode === "clone" && newBranch.trim() !== "" && newBranch.trim() === base;
  const extrasInvalid = mountsInvalid(extras);
  const cloneReason = branches.data?.git ? "Not available: this repository has no commit yet." : "Not available: this folder is not a git repository.";
  const pendingPath = showCustomInput && otherPath.trim() !== "" && otherPath.trim() !== source;
  const modes = chosenModes(mix ?? [], known, drafts);
  const recorded: RecordedAccess[] = template ? templateRecorded(template) : [];
  const accessIssue = mix === null ? null : accessProblem(mix, known, drafts, recorded);
  const typed = typedSecrets(mix ?? [], keys, modes);
  const lacking = template ? missingSecrets(template) : [];
  const uncovered = uncoveredSecrets(typed, missingValues, lacking);
  const badMissing = lacking.some((service) => /[\r\n]/.test((missingValues[service] ?? "").trim()));

  // Skills and MCP servers: what is chosen, else the defaults a creation without them gets.
  const libraryNames = library.data && !library.data.error ? library.data.skills.map((skill) => skill.name) : null;
  const registryNames = registry.data?.listed ? registry.data.servers.map((server) => server.name) : null;
  // A work-folder sandbox has no one repository's pre-selection: none, and the form sends what it shows.
  const preselection = !working && settings.status === "ready" && repository ? (settings.values.hostMcp[repository] ?? []) : [];
  const ruleNames = rulesLibrary.data ? rulesLibrary.data.rules.map((rule) => rule.name) : null;
  // An agent without a profile in the form (none chosen yet, or just added): the template's fallback,
  // else every library skill, no rules, MCP on (what a creation without profiles gives it).
  const fallback = (): ProfileFields => (template ? templateFallback(template) : { skills: [...(libraryNames ?? [])], rules: [], mcp: true });
  // Without a template, an agent's default skills are the library's: until it is read, the other
  // controls stay off, so a change there cannot freeze an empty skills list into the profiles.
  const awaitingLibrary = !template && libraryNames === null;
  const shownProfiles = profilesForMix(mix ?? [], profiles ?? [], fallback);
  const { skills: shownSkills, rules: shownRules } = unions(shownProfiles);
  const shownMcp = mcp ?? (registryNames ? preselection.filter((name) => registryNames.includes(name)) : preselection);
  const goneSkills = libraryNames ? goneItems(shownProfiles, "skills", libraryNames) : [];
  const goneRules = ruleNames ? goneItems(shownProfiles, "rules", ruleNames) : [];
  const goneMcp = registryNames ? shownMcp.filter((name) => !registryNames.includes(name)) : [];
  // A listing that cannot be read refuses the creation on the server when it must check a list: the
  // skills chosen (from a template, its own) or, none chosen, the library's defaults; the MCP servers
  // chosen (the repository's pre-selection alone is tolerated). Create waits.
  const skillsNeedLibrary = profiles === null || shownSkills.length > 0;
  const mcpNeedsRegistry = mcp !== null && mcp.length > 0;
  const readIssue =
    !libraryNames && !library.isLoading && skillsNeedLibrary
      ? "The skills library cannot be read: Create waits until it can (Retry under Skills)."
      : !ruleNames && !rulesLibrary.isLoading && shownRules.length > 0
        ? "The rules library cannot be read: Create waits until it can (Retry under Rules)."
        : !registryNames && !registry.isLoading && mcpNeedsRegistry
          ? "The MCP servers cannot be listed: Create waits until they can (Retry under MCP servers)."
          : null;
  // A skill or MCP server chosen (from a template or here) and gone since: the server refuses it by
  // name, so Create waits with the same words, template or not.
  const goneIssue =
    goneSkills.length > 0
      ? `Remove the skills no longer in the library: ${goneSkills.join(", ")}.`
      : goneRules.length > 0
        ? `Remove the rules no longer in the rules library: ${goneRules.join(", ")}.`
        : goneMcp.length > 0
          ? `Remove the MCP servers no longer registered: ${goneMcp.join(", ")}.`
          : null;
  const templateIssue = template
    ? uncovered.length > 0
      ? `Enter the values the template lacks: ${listLine(uncovered.map((service) => `the ${service} secret`))}.`
      : template.kubeAccess && kubernetes.available && kubernetes.enabled && !kubernetes.grant
        ? `Choose the Kubernetes context again (the template pre-selects ${template.kubeAccess.context}), or turn Kubernetes off.`
        : null
    : null;
  const ready =
    docker.data?.signedIn !== false &&
    (working ? workProblem === null : source !== null && !pendingPath && Boolean(branches.data) && (effectiveMode === "direct" || base !== null)) &&
    !countPending &&
    !sameAsBase &&
    !extrasInvalid &&
    mix !== null &&
    mix.length > 0 &&
    !mixCredentialConflict(mix) &&
    accessIssue === null &&
    !badKey(mix, keys, modes) &&
    !badMissing &&
    goneIssue === null &&
    templateIssue === null &&
    readIssue === null &&
    kubernetes.ready &&
    memoryMiB !== "invalid" &&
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

  /** Every agent's profile as `hosts.create` and `templates.save` take it: explicit, so nothing comes from elsewhere. */
  const profilesPayload = () => shownProfiles.map((profile) => ({ id: profile.id, skills: profile.skills, rules: profile.rules, mcp: profile.mcp }));

  async function submit() {
    if (!ready || mix === null || downloads.busy) return;
    if (working ? workProject === null : source === null || (effectiveMode === "clone" && base === null)) return;
    create.reset();
    // Before anything runs: what sbx would download for it, asked first. Declined, nothing happens.
    const confirmedDownloads = await downloads.confirm({ agents: mix, kubernetes: Boolean(kubernetes.grant) }, "create");
    if (confirmedDownloads === null) return;
    const secrets = template ? templateSecrets(typed, missingValues, lacking) : typed;
    const access = accessPayload(mix, known, drafts, recorded);
    const mounts = mountPayload(extras);
    // Saved as the creation starts, as the agents always were: a creation takes minutes and the
    // screen may be left (or reloaded) meanwhile. A sibling worktree saved as an extra is left out when
    // preloaded (see the preload above). The mode kept is the choice (`mode`), not `effectiveMode`: a
    // folder forced to Direct opens in Clone again once it can be cloned. A template's choices are
    // not this repository's: nothing is remembered from them.
    // A work-mode creation remembers nothing: its repositories' choices are the project's.
    if (!working && repository && templateId === null) void remember(repository, mix, mode, mounts);
    create.mutate(
      {
        ...(working && workProject
          ? workCreateFields(workProject, workChosen, newBranch, workOpen)
          : {
              source: source ?? undefined,
              mode: effectiveMode,
              ...(effectiveMode === "clone" && base !== null ? { branch: base } : {}),
              ...(effectiveMode === "clone" && newBranch.trim() ? { newBranch: newBranch.trim() } : {}),
            }),
        agents: mix,
        ...(secrets.length > 0 ? { secrets } : {}),
        ...(Object.keys(access).length > 0 ? { access } : {}),
        ...(confirmedDownloads.length > 0 ? { confirmedDownloads } : {}),
        ...(template
          ? {
              // From a template, a field left out is the template's: the form says each one. Its
              // profiles and MCP servers are always the form's (a non-empty list waits for its listing).
              template: template.id,
              mounts,
              kubeAccess: kubernetes.grant ?? null,
              memoryMiB,
              cpus: cpuCount,
              skills: shownSkills,
              profiles: profilesPayload(),
              mcp: shownMcp,
            }
          : {
              ...(mounts.length > 0 ? { mounts } : {}),
              ...(kubernetes.grant ? { kubeAccess: kubernetes.grant } : {}),
              ...(typeof memoryMiB === "number" ? { memoryMiB } : {}),
              ...(typeof cpuCount === "number" ? { cpus: cpuCount } : {}),
              // No profile chosen: the server's default (every library skill for every agent, no rules, MCP on).
              ...(profiles !== null ? { skills: shownSkills, profiles: profilesPayload() } : {}),
              ...(mcp !== null ? { mcp } : working ? { mcp: shownMcp } : {}),
            }),
      },
      {
        onSuccess: (created) => {
          setKeys({});
          setMissingValues({});
          setDrafts((current) => withoutTokens(current));
          setConfiguringAgentId(null);
          kubernetes.reset();
          // The form stays for the next creation: a template's context is pre-selected again.
          if (template?.kubeAccess && kubernetes.available) kubernetes.setEnabled(true);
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

  const memorySummary = typeof memoryMiB === "number" ? `${gibText(memoryMiB)} GiB` : "Default";
  const cpuSummary = typeof cpuCount === "number" ? `${cpuCount} ${cpuCount === 1 ? "CPU" : "CPUs"}` : "Default";
  const kube = kubeLabel(kubernetes);
  const kubeSummary = kube?.label ?? null;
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

  const templateKeys = template ? storedSecrets(template) : [];
  const blocker = (working && workProblem !== "Choose a project." ? workProblem : null) ?? accessIssue ?? goneIssue ?? templateIssue ?? readIssue ?? (countPending ? "Counting uncommitted changes…" : null);
  const skillsSummary = libraryNames || profiles !== null ? shownProfiles.map(profileSummary).join(" · ") || "No agent yet" : "Every library skill for every agent";
  const mcpSummary = registryNames || mcp !== null || working ? String(shownMcp.length) : "Repository's pre-selection";
  const templateOptions: SelectOption<string>[] = [
    { value: "", label: "No template", description: working ? "Start from the general defaults" : "Start from this repository's own choices" },
    ...(templates.data?.templates ?? []).map((entry) => ({ value: entry.id, label: entry.name, description: templateLine(entry) })),
  ];
  // Why Save as template cannot go: a missing token is saved as missing, so only the rest is checked.
  const saveProblem =
    mix === null || mix.length === 0
      ? "Choose at least one agent."
      : mixCredentialConflict(mix)
        ? mixCredentialConflict(mix)
        : (accessProblem(mix, known, checkOnlyTokens(drafts), recorded) ??
          (extrasInvalid ? "Fix the extra folders." : null) ??
          (memoryMiB === "invalid" || cpuCount === "invalid" ? "Fix the memory or CPUs." : null) ??
          (profiles === null && !libraryNames ? "The skills library is not loaded yet." : null) ??
          (!libraryNames && shownSkills.length > 0 ? "The skills library cannot be read yet: its skills cannot be checked." : null) ??
          (!ruleNames && shownRules.length > 0 ? "The rules library cannot be read yet: its rules cannot be checked." : null) ??
          (!registryNames && shownMcp.length > 0 ? "The MCP servers cannot be listed yet: they cannot be checked." : null));
  function saveInput() {
    const services = template ? template.secrets : [];
    const given = template ? templateSecrets(typed, missingValues, lacking) : typed;
    const secrets = [...given, ...services.filter((service) => !given.some((secret) => secret.service === service)).map((service) => ({ service }))];
    const grant = kubernetes.grant;
    return {
      agents: mix ?? [],
      access: accessPayload(mix ?? [], known, drafts, recorded),
      ...(secrets.length > 0 ? { secrets } : {}),
      skills: shownSkills,
      profiles: profilesPayload(),
      mcp: shownMcp,
      memoryMiB: memoryMiB === "invalid" ? null : memoryMiB,
      cpus: cpuCount === "invalid" ? null : cpuCount,
      kubeAccess: templateKubeAccess(kubernetes, grant, template?.kubeAccess ?? null),
      // A template never stores the work mode.
      mode: mode === "work" ? ("clone" as const) : mode,
      mounts: mountPayload(extras),
    };
  }

  const asidePanel = configuringAgent && !layout.compact ? (
    <AgentConfigDrawer
      agent={configuringAgent}
      credentials={known}
      keyValue={keys[configuringAgent.id] ?? ""}
      onKey={(value) => setKeys({ ...keys, [configuringAgent.id]: value })}
      draft={drafts[configuringAgent.id]}
      onDraft={(draft: AccessDraft) => setDrafts({ ...drafts, [configuringAgent.id]: draft })}
      recorded={recorded.find((entry) => entry.id === configuringAgent.id)}
      templateKeys={templateKeys}
      onClose={() => setConfiguringAgentId(null)}
      mode="inline"
      compact={layout.compact}
    />
  ) : (
    <WorkspaceSummaryCard
      repoName={working ? (workProject?.name ?? null) : repoDisplayName}
      repoPath={working ? (workProject ? projectLine(workProject) : null) : (branches.data?.root ?? source)}
      mode={working ? "work" : branches.data ? effectiveMode : null}
      workRepos={
        workProject
          ? workProject.repos.map((repo) => ({ name: repo.name, branch: workBranches(workProject, workChosen)[repo.name]!, opened: repo.name === (workOpen ?? workProject.repos[0]!.name) }))
          : null
      }
      git={branches.data?.git ?? true}
      baseBranch={effectiveMode === "clone" ? base : (branches.data?.current ?? null)}
      newBranch={effectiveMode === "clone" || effectiveMode === "work" ? newBranch.trim() || null : null}
      extras={mountPayload(extras)}
      agents={selectedAgents}
      credentials={known}
      keys={keys}
      drafts={drafts}
      recorded={recorded}
      templateKeys={templateKeys}
      memorySummary={memorySummary}
      cpuSummary={cpuSummary}
      kube={kube}
      templateName={template?.name ?? null}
      skillsSummary={skillsSummary}
      mcpSummary={mcpSummary}
      ready={ready}
      reason={blocker}
      pending={create.isPending || downloads.checking}
      onConfigureAgent={setConfiguringAgentId}
      onSubmit={() => void submit()}
    />
  );

  return (
    <Frame
      title="New sandbox workspace"
      description="Spin up an isolated Docker Sandboxes microVM with its own Paseo, working on a clone of committed files, directly in your folder, or on a project's repositories in a work folder, plus any extra folders you add."
      notes={[
        "Clone mode: the VM clones the selected branch's latest commit; untracked files (such as .env) and uncommitted changes stay out, and your working copy stays untouched.",
        "Commits made inside a clone can be fetched back via `git fetch sandbox-<sandbox>` in the staging clone (see Sandbox hosts → Manage → Technical details).",
        "Work folder mode: each repository of a project (Sandbox hosts → Projects) is cloned at /workspaces/<name>; Fetch commits, under the sandbox's Folders tab, brings the VM's branches back, with the command that takes them into your repository.",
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
        <Section title="Template">
          <Card>
            <Field label="Start from" hint="A template fills in the agents with their access and credentials, each agent's skills, rules and MCP, the MCP servers, resources, workspace mode (clone or direct: a work folder stays one) and extra folders. Pick it here each time; everything stays editable.">
              <Combobox<string>
                value={templateId ?? ""}
                options={templateOptions}
                onChange={(id) => pickTemplate(templates.data?.templates.find((entry) => entry.id === id) ?? null)}
                accessibilityLabel="Template"
                placeholder="No template"
                searchPlaceholder="Search templates…"
                showDescriptionInTrigger
              />
            </Field>
            {templates.error ? <Alert tone="warning" title="Templates could not be listed" description={errorMessage(templates.error)} /> : null}
            {templateGone ? <Alert tone="warning" title="Template deleted" description={templateGone} /> : null}
            {template ? <TemplateNotes template={template} kubeAgain={Boolean(template.kubeAccess) && kubernetes.enabled && !kubernetes.grant} kubeOff={settingsReady && !kubernetes.available} /> : null}
            {template && lacking.length > 0 ? (
              <View style={{ gap: 10 }}>
                <HelperText>The template lacks these sandbox-only secrets: enter them (an agent card's key counts for its service).</HelperText>
                {lacking.map((service) => {
                  const covered = typed.some((secret) => secret.service === service);
                  const bad = /[\r\n]/.test((missingValues[service] ?? "").trim());
                  return (
                    <Field
                      key={service}
                      label={`The ${service} secret`}
                      hint={covered ? "Given by an agent card's key." : "Stored with sbx for this sandbox only, before the VM is created."}
                      error={bad ? "One line." : null}
                    >
                      <Input
                        value={missingValues[service] ?? ""}
                        onChangeText={(value) => setMissingValues({ ...missingValues, [service]: value })}
                        accessibilityLabel={`The ${service} secret`}
                        placeholder={covered ? "Given by an agent card" : `Paste the ${service} secret`}
                        secureTextEntry
                        revealable
                        monospace
                        invalid={bad}
                      />
                    </Field>
                  );
                })}
              </View>
            ) : null}
          </Card>
        </Section>

        <Section title="1 · Workspace">
          <Card>
            <View role="radiogroup" accessibilityLabel="Workspace mode" style={{ gap: 8 }}>
              <ChoiceCard
                mode="radio"
                title={MODE_TEXT.clone.title}
                description={cloneable ? MODE_TEXT.clone.description : cloneReason}
                accessibilityLabel={cloneable ? MODE_TEXT.clone.title : `${MODE_TEXT.clone.title}. ${cloneReason}`}
                selected={effectiveMode === "clone"}
                disabled={!cloneable}
                onPress={() => toFolder("clone")}
              />
              <ChoiceCard
                mode="radio"
                title={MODE_TEXT.direct.title}
                description={MODE_TEXT.direct.description}
                selected={effectiveMode === "direct"}
                onPress={() => toFolder("direct")}
              />
              <ChoiceCard
                mode="radio"
                title={MODE_TEXT.work.title}
                description={MODE_TEXT.work.description}
                selected={working}
                onPress={() => {
                  if (working) return;
                  setWorking(true);
                  // The folder's remembered agents and extra folders are not the work folder's: the
                  // general defaults, as No template gives (a template's choices stay).
                  if (!fromTemplate.current) {
                    repositoryMix(null);
                    setExtras([]);
                  }
                }}
              />
            </View>
            <Divider />

            {working ? (
              <>
                <WorkModeFields
                  projectId={workProjectId}
                  onProject={(id) => {
                    setWorkProjectId(id);
                    setWorkChosen({});
                    setWorkOpen(null);
                  }}
                  chosen={workChosen}
                  onChosen={setWorkChosen}
                  newBranch={newBranch}
                  onNewBranch={setNewBranch}
                  openRepo={workOpen}
                  onOpenRepo={setWorkOpen}
                  issue={workProblem}
                  compact={layout.compact}
                />
                <Divider />
                <ExtraFolders drafts={extras} onDrafts={setExtras} compact={layout.compact} workspace={null} />
              </>
            ) : (
              <>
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
                    <ExtraFolders
                      drafts={extras}
                      onDrafts={setExtras}
                      compact={layout.compact}
                      workspace={branches.data ? { mode: effectiveMode, root: branches.data.root, repository: branches.data.repository } : null}
                    />
                  </>
                ) : null}
              </>
            )}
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
                recorded={recorded}
                templateKeys={templateKeys}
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

            <HelperText>
              {working
                ? "Use the settings button on an agent to configure credentials or inspect network hosts. A work-folder sandbox remembers nothing as a repository's next choice."
                : "Your agents, workspace mode and extra folders are remembered as the starting choice for this repository or folder. Use the settings button on an agent to configure credentials or inspect network hosts."}
            </HelperText>
          </Card>
        </Section>

        <Section title="3 · Skills, rules & MCP">
          <Card>
            <HelperText>{`Each agent gets its own skills, rules and MCP (its profile): copied from the libraries, read-only where that agent alone reads them. Change them later in Sandbox hosts → Details. ${NEXT_SESSION_NOTE}`}</HelperText>
            <Field label="Skills per agent">
              {libraryNames ? (
                libraryNames.length + goneSkills.length > 0 ? (
                  shownProfiles.length > 0 ? (
                    <ProfileMatrix
                      maxHeight={260}
                      label="Skills for this sandbox"
                      names={libraryNames}
                      columns={shownProfiles.map((profile) => ({ id: profile.id, label: agentLabel(profile.id) }))}
                      isOn={(column, name) => (shownProfiles.find((profile) => profile.id === column)?.skills ?? []).includes(name)}
                      onCell={(column, name, on) => setProfiles(cellToggled(shownProfiles, column, "skills", name, on, libraryNames))}
                      onColumn={(column, on) => setProfiles(columnSet(shownProfiles, column, "skills", libraryNames, on))}
                      gone={goneSkills}
                      goneDetail="No longer in the library: turn it off to create."
                    />
                  ) : (
                    <HelperText>Choose the agents first.</HelperText>
                  )
                ) : (
                  <HelperText>The skills library is empty: add skills in Sandbox hosts → Skills.</HelperText>
                )
              ) : library.isLoading ? (
                <Skeleton lines={2} height={14} />
              ) : (
                <View style={{ gap: 6 }}>
                  <HelperText tone="warning">
                    {`The skills library cannot be read${library.data?.error ? ` (${library.data.error})` : library.error ? ` (${errorMessage(library.error)})` : ""}${
                      skillsNeedLibrary ? ": Create waits until it can be read." : "."
                    }`}
                  </HelperText>
                  <Actions>
                    <Button label="Retry" size="sm" variant="secondary" busy={library.isFetching} onPress={() => void library.refetch()} />
                  </Actions>
                </View>
              )}
            </Field>
            <Divider />
            <Field label="Rules per agent" hint="Instructions from the rules library (Sandbox hosts → Rules).">
              {ruleNames ? (
                ruleNames.length + goneRules.length > 0 ? (
                  shownProfiles.length > 0 ? (
                    <ProfileMatrix
                      maxHeight={220}
                      label="Rules for this sandbox"
                      names={ruleNames}
                      columns={shownProfiles.map((profile) => ({ id: profile.id, label: agentLabel(profile.id) }))}
                      isOn={(column, name) => (shownProfiles.find((profile) => profile.id === column)?.rules ?? []).includes(name)}
                      onCell={(column, name, on) => setProfiles(cellToggled(shownProfiles, column, "rules", name, on, ruleNames))}
                      onColumn={(column, on) => setProfiles(columnSet(shownProfiles, column, "rules", ruleNames, on))}
                      disabled={awaitingLibrary}
                      gone={goneRules}
                      goneDetail="No longer in the rules library: turn it off to create."
                    />
                  ) : (
                    <HelperText>Choose the agents first.</HelperText>
                  )
                ) : (
                  <HelperText>The rules library is empty: add or import rules in Sandbox hosts → Rules.</HelperText>
                )
              ) : rulesLibrary.isLoading ? (
                <Skeleton lines={2} height={14} />
              ) : (
                <View style={{ gap: 6 }}>
                  <HelperText tone="warning">
                    {`The rules library cannot be read${rulesLibrary.error ? ` (${errorMessage(rulesLibrary.error)})` : ""}${shownRules.length > 0 ? ": Create waits until it can be read." : "."}`}
                  </HelperText>
                  <Actions>
                    <Button label="Retry" size="sm" variant="secondary" busy={rulesLibrary.isFetching} onPress={() => void rulesLibrary.refetch()} />
                  </Actions>
                </View>
              )}
            </Field>
            <Divider />
            <Field
              label={`MCP servers (${mcpSummary})`}
              hint={template || working ? "Reached through sbx's gateway. Change them later in Details → MCP." : "Starts from this repository's last choice. Reached through sbx's gateway; change them later in Details → MCP."}
            >
              {registryNames ? (
                registryNames.length + shownMcp.length > 0 ? (
                  <PickList
                    maxHeight={220}
                    label="MCP servers for this sandbox"
                    names={registryNames}
                    chosen={shownMcp}
                    onChange={setMcp}
                    goneDetail="No longer registered: remove it to create."
                  />
                ) : (
                  <HelperText>No MCP servers are registered: register them in Sandbox hosts → MCP servers.</HelperText>
                )
              ) : registry.isLoading ? (
                <Skeleton lines={2} height={14} />
              ) : (
                <View style={{ gap: 6 }}>
                  <HelperText tone="warning">
                    {mcpNeedsRegistry
                      ? "The MCP servers cannot be listed now: Create waits until they can."
                      : template || mcp !== null
                        ? "The MCP servers cannot be listed now."
                        : "The MCP servers cannot be listed now: this repository's pre-selection will be used."}
                  </HelperText>
                  <Actions>
                    <Button label="Retry" size="sm" variant="secondary" busy={registry.isFetching} onPress={() => void registry.refetch()} />
                  </Actions>
                </View>
              )}
            </Field>
            {shownProfiles.length > 0 ? (
              <Field label="MCP per agent" hint="An agent gets every MCP server of the sandbox, or none: they all come through one gateway.">
                <AgentMcpList profiles={shownProfiles} disabled={awaitingLibrary} onChange={(agent, on) => setProfiles(mcpSet(shownProfiles, agent, on))} />
              </Field>
            ) : null}
            {awaitingLibrary && shownProfiles.length > 0 ? (
              <HelperText tone="warning">Rules and MCP per agent can be changed once the skills library is read.</HelperText>
            ) : null}
            <Divider />
            <ProfileSummaries profiles={shownProfiles} />
          </Card>
        </Section>

        <Section title="4 · Resources & access">
          <Disclosure variant="card" title="Advanced VM options" summary={advancedSummary}>
            <View style={{ gap: 14 }}>
              <ResponsiveRow compact={layout.compact}>
                <View style={{ flex: 1 }}>
                  <Field
                    label="Memory (GiB)"
                    hint={template ? `Template: ${template.memoryMiB !== null ? `${gibText(template.memoryMiB)} GiB` : "sbx default"}. Empty: sbx default.` : "Leave empty for sbx default."}
                    error={memoryMiB === "invalid" ? "Whole number, 1 or more." : null}
                  >
                    <Input
                      value={memory}
                      onChangeText={setMemory}
                      accessibilityLabel="Memory in GiB"
                      placeholder="Default"
                      keyboardType="number-pad"
                      monospace
                      invalid={memoryMiB === "invalid"}
                    />
                  </Field>
                </View>
                <View style={{ flex: 1 }}>
                  <Field
                    label="CPUs"
                    hint={template ? `Template: ${template.cpus ?? "sbx default"}. Empty: sbx default.` : "Leave empty for sbx default."}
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
                  {template?.kubeAccess && kubernetes.enabled && !kubernetes.grant ? (
                    <Alert
                      tone="primary"
                      title={`The template pre-selects ${template.kubeAccess.context}`}
                      description="Choose it again below (each sandbox's access is chosen when it is created), choose another, or turn Kubernetes off."
                    />
                  ) : null}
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
        {downloads.error ? <Alert tone="destructive" title="Nothing was created" description={downloads.error} /> : null}
        {downloads.dialog}
        {remembered ? <Alert tone="warning" title="Choices not saved" description={remembered} /> : null}
        {create.data && create.data.uncommitted > 0 ? (
          <Alert
            tone="neutral"
            title="Created from latest commit"
            description="Uncommitted changes stayed on this host."
          />
        ) : null}

        <SaveTemplateCard template={template} saved={savedTemplate} onSave={() => setSaveOpen(true)} />
        {saveOpen ? (
          <SaveAsTemplateDialog
            visible
            from={template}
            input={saveInput}
            problem={saveProblem}
            onClose={() => setSaveOpen(false)}
            onSaved={(saved) => {
              setSaveOpen(false);
              setSavedTemplate(saved.name);
            }}
          />
        ) : null}

        <InProgressSection hosts={hosts} />
      </SplitLayout>

      {layout.compact ? (
        <>
          <CompactStickyFooter
            repoName={working ? (workProject?.name ?? null) : repoDisplayName}
            waiting={working ? "Select a project to continue" : "Select a repository to continue"}
            branch={
              working
                ? newBranch.trim() || (workProject ? "each repository's base" : null)
                : effectiveMode === "direct"
                ? `${branches.data?.current ?? "folder"} · direct`
                : newBranch.trim()
                  ? `${newBranch.trim()} (from ${base ?? "—"})`
                  : base
            }
            agents={selectedAgents}
            advancedSummary={advancedSummary}
            ready={ready}
            reason={blocker}
            pending={create.isPending || downloads.checking}
            onSubmit={() => void submit()}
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
            recorded={configuringAgent ? recorded.find((entry) => entry.id === configuringAgent.id) : undefined}
            templateKeys={templateKeys}
            onClose={() => setConfiguringAgentId(null)}
            mode="modal"
            compact
          />
        </>
      ) : null}
    </Frame>
  );
}

/** The form's last card: Save as template, and the name it was last saved as. */
function SaveTemplateCard({ template, saved, onSave }: { template: TemplateView | null; saved: string | null; onSave(): void }) {
  const tokens = useKitTokens();
  return (
    <Card>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <View style={{ flex: 1, minWidth: 200, gap: 2 }}>
          <Text style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>Save as template</Text>
          <HelperText>
            {template
              ? `Keep these choices as a template (a new one, or ${template.name} replaced). Secrets and tokens not typed come from ${template.name}.`
              : "Keep these choices, with the keys and tokens typed here, as a template for the next sandboxes."}
          </HelperText>
        </View>
        <Button label="Save as template…" size="sm" variant="secondary" onPress={onSave} />
      </View>
      {saved ? <Alert tone="success" title={`Saved as ${saved}`} description="Pick it at the top of this screen, or manage it in Sandbox hosts → Templates." /> : null}
    </Card>
  );
}

/** Under the template picker: what the template holds, what it stores and lacks, and what is gone or must be chosen again. */
function TemplateNotes({ template, kubeAgain, kubeOff }: { template: TemplateView; kubeAgain: boolean; kubeOff: boolean }) {
  const credentials = templateCredentialsLine(template);
  const tokensLacking = template.credentials.filter((entry) => entry.kind === "token" && !entry.stored);
  return (
    <View style={{ gap: 6 }}>
      <HelperText>{templateLine(template)}</HelperText>
      {credentials.stored.length > 0 ? <HelperText>{`Stores ${listLine(credentials.stored)}: they go with the sandbox unless you type others.`}</HelperText> : null}
      {tokensLacking.length > 0 ? (
        <HelperText tone="warning">{`It lacks ${listLine(tokensLacking.map(credentialLabel))}: enter ${tokensLacking.length === 1 ? "it" : "them"} in the agent's configuration.`}</HelperText>
      ) : null}
      {template.missingSkills && template.missingSkills.length > 0 ? (
        <HelperText tone="warning">{`Skills no longer in the library: ${template.missingSkills.join(", ")}. Remove them below, or edit the template.`}</HelperText>
      ) : null}
      {template.missingMcp && template.missingMcp.length > 0 ? (
        <HelperText tone="warning">{`MCP servers no longer registered: ${template.missingMcp.join(", ")}. Remove them below, or edit the template.`}</HelperText>
      ) : null}
      {template.missingRules.length > 0 ? (
        <HelperText tone="warning">{`Rules no longer in the rules library: ${template.missingRules.join(", ")}. Turn them off below, or edit the template.`}</HelperText>
      ) : null}
      {template.kubeAccess && kubeOff ? (
        <HelperText>{`It pre-selects the Kubernetes context ${template.kubeAccess.context}, but Kubernetes is off in the plugin's settings: the sandbox is created without it.`}</HelperText>
      ) : kubeAgain && template.kubeAccess ? (
        <HelperText tone="warning">{`Kubernetes: choose ${template.kubeAccess.context} again under Resources & access, or turn it off.`}</HelperText>
      ) : null}
    </View>
  );
}

function WorkspaceSummaryCard({
  repoName,
  repoPath,
  mode,
  workRepos,
  git,
  baseBranch,
  newBranch,
  extras,
  agents,
  credentials,
  keys,
  drafts,
  recorded,
  templateKeys,
  memorySummary,
  cpuSummary,
  kube,
  templateName,
  skillsSummary,
  mcpSummary,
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
  /** Work mode: the project's repositories, each with its base branch and whether the sandbox opens it. */
  workRepos: readonly { name: string; branch: string; opened: boolean }[] | null;
  git: boolean;
  baseBranch: string | null;
  newBranch: string | null;
  extras: readonly { path: string; target?: string; readOnly?: boolean }[];
  agents: readonly CatalogAgent[];
  credentials: AgentCredentials | undefined;
  keys: Record<string, string>;
  drafts: AccessDrafts;
  recorded: readonly RecordedAccess[];
  templateKeys: readonly string[];
  memorySummary: string;
  cpuSummary: string;
  /** Kubernetes in words (`kubeLabel`); null when it is off in the settings. */
  kube: { label: string; tone: "success" | "warning" | "neutral" } | null;
  templateName: string | null;
  skillsSummary: string;
  mcpSummary: string;
  ready: boolean;
  /** Why Create waits (the agents' access, the template, a listing that cannot be read), shown under it. */
  reason: string | null;
  pending: boolean;
  onConfigureAgent(id: string): void;
  onSubmit(): void;
}) {
  const tokens = useKitTokens();

  const items: SummaryItem[] = [
    {
      label: "Template",
      leading: <Icon name="Copy" size={15} color={tokens.mutedForeground} />,
      value: templateName ?? "None",
      tone: templateName ? undefined : "neutral",
    },
    {
      label: "Workspace",
      leading: <Icon name="FolderGit2" size={15} color={tokens.mutedForeground} />,
      value: repoName ?? "Not selected",
      description: repoPath ?? (mode === "work" ? "Choose a project" : "Choose a workspace or custom path"),
      tone: repoName ? undefined : "neutral",
    },
    {
      label: "Mode",
      leading: <Icon name="Layers" size={15} color={tokens.mutedForeground} />,
      value: mode ? MODE_TEXT[mode].short : "—",
    },
    ...(mode === "work"
      ? [
          {
            label: `Repositories (${workRepos?.length ?? 0})`,
            leading: <Icon name="GitBranch" size={15} color={tokens.mutedForeground} />,
            value: workRepos ? (
              <View style={{ gap: 2, marginTop: 2 }}>
                {workRepos.map((repo) => (
                  <Text key={repo.name} selectable style={{ color: tokens.foreground, fontSize: 11, fontFamily: "monospace" }}>
                    {`/workspaces/${repo.name} · ${repo.branch}${repo.opened ? " · opens" : ""}`}
                  </Text>
                ))}
              </View>
            ) : (
              "—"
            ),
          },
          {
            label: "New branch",
            leading: <Icon name="GitBranchPlus" size={15} color={tokens.mutedForeground} />,
            value: newBranch ?? "—",
          },
        ]
      : mode === "direct"
      ? [
          {
            label: "Branch",
            leading: <Icon name="GitBranch" size={15} color={tokens.mutedForeground} />,
            value: git ? (baseBranch ?? "None checked out") : "Not a git repository",
          },
        ]
      : [
          {
            label: "Base branch",
            leading: <Icon name="GitBranch" size={15} color={tokens.mutedForeground} />,
            value: baseBranch ?? "—",
          },
          {
            label: "New branch",
            leading: <Icon name="GitBranchPlus" size={15} color={tokens.mutedForeground} />,
            value: newBranch ?? "—",
          },
        ]),
    {
      label: `Additional folders (${extras.length})`,
      leading: <Icon name="FolderGit2" size={15} color={tokens.mutedForeground} />,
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
      leading: <Icon name="Layers" size={15} color={tokens.mutedForeground} />,
      value:
        agents.length > 0 ? (
          <View style={{ gap: 6, marginTop: 2 }}>
            {agents.map((agent) => {
              const draft = drafts[agent.id];
              const status = agentCredentialStatus(
                agent,
                credentials,
                (keys[agent.id] ?? "").trim() !== "",
                chosenMode(agent, credentials, draft),
                draft,
                recorded.find((entry) => entry.id === agent.id),
                templateHasKey(agent, templateKeys),
              );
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
      leading: <Icon name="Cpu" size={15} color={tokens.mutedForeground} />,
      value: "Isolated microVM",
      description: "Docker Hardened Images (SBX)",
      badge: kube ? (
        <Badge label={kube.label} tone={kube.tone} />
      ) : undefined,
    },
    {
      label: "Profiles",
      leading: <Icon name="Puzzle" size={15} color={tokens.mutedForeground} />,
      value: skillsSummary,
      description: `MCP servers: ${mcpSummary}`,
    },
    {
      label: "Resources",
      leading: <Icon name="SlidersHorizontal" size={15} color={tokens.mutedForeground} />,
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
            {mode === "direct" ? "The VM works in your folder itself." : mode === "work" ? "Your repositories stay untouched: the VM gets copies." : "Your local working copy stays untouched."}
          </Text>
        )}
      </View>
    </Card>
  );
}

function CompactStickyFooter({
  repoName,
  waiting,
  branch,
  agents,
  advancedSummary,
  ready,
  reason,
  pending,
  onSubmit,
}: {
  repoName: string | null;
  /** Shown while nothing is chosen. */
  waiting: string;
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
          {repoName ? `${repoName}${branch ? ` / ${branch}` : ""}` : waiting}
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
