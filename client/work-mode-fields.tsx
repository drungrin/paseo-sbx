import { Alert, Combobox, Field, Input, Skeleton, type SelectOption } from "@drungrin/paseo-ui-kit";
import { View } from "react-native";
import type { ProjectRepo } from "../shared/projects";
import { GUEST_WORKSPACES } from "../shared/workspace";
import { errorMessage } from "./format";
import { HelperText, ResponsiveRow } from "./frame";
import { useHostBranches, useWorkProjects } from "./host-queries";
import { projectLine, workBranches } from "./work-projects";

/**
 * New sandbox's work mode: the project (from Sandbox hosts → Projects), each repository's base branch
 * (the project's prefilled, from its repository's branches), an optional new branch cut in every
 * repository, and the repository the sandbox opens (the first by default). The choices live in the
 * screen; a template never changes them.
 */
export function WorkModeFields({
  projectId,
  onProject,
  chosen,
  onChosen,
  newBranch,
  onNewBranch,
  openRepo,
  onOpenRepo,
  issue,
  compact,
}: {
  projectId: string | null;
  onProject(id: string): void;
  chosen: Record<string, string>;
  onChosen(next: Record<string, string>): void;
  newBranch: string;
  onNewBranch(value: string): void;
  openRepo: string | null;
  onOpenRepo(name: string): void;
  /** Why Create waits on these choices (`workIssue`), shown under the new branch when it is about it. */
  issue: string | null;
  compact: boolean;
}) {
  const projects = useWorkProjects();
  const list = projects.data?.projects ?? [];
  const project = list.find((entry) => entry.id === projectId) ?? null;
  const options: SelectOption<string>[] = list.map((entry) => ({ value: entry.id, label: entry.name, description: projectLine(entry) }));
  const bases = project ? workBranches(project, chosen) : {};
  const branchIssue = issue && issue.startsWith("The new branch") ? issue : null;

  return (
    <View style={{ gap: 10 }}>
      {projects.isLoading ? <Skeleton lines={1} height={16} /> : null}
      {projects.error ? <Alert tone="destructive" title="Projects could not be listed" description={errorMessage(projects.error)} /> : null}
      {projects.data && list.length === 0 ? (
        <HelperText>No projects yet: add one in Sandbox hosts → Projects (its repositories, each with a default branch and a name in the sandbox).</HelperText>
      ) : null}
      {list.length > 0 ? (
        <Field label="Project" hint="Each of its repositories is cloned in the VM at /workspaces/<name>.">
          <Combobox<string>
            value={projectId}
            options={options}
            onChange={onProject}
            accessibilityLabel="Project"
            placeholder="Select a project…"
            searchPlaceholder="Search projects…"
            showDescriptionInTrigger
          />
        </Field>
      ) : null}
      {projectId !== null && projects.data && !project ? (
        <Alert tone="warning" title="Project deleted" description="The project picked was deleted meanwhile: choose another." />
      ) : null}

      {project ? (
        <>
          <View accessibilityLabel="Base branch of each repository" style={{ gap: 8 }}>
            {project.repos.map((repo) => (
              <RepoBranchRow key={repo.name} repo={repo} value={bases[repo.name] ?? repo.branch} onChange={(branch) => onChosen({ ...chosen, [repo.name]: branch })} />
            ))}
          </View>
          <ResponsiveRow compact={compact}>
            <View style={{ flex: 1 }}>
              <Field label="New branch for all (optional)" hint="Created inside the VM in every repository, from its base branch." error={branchIssue}>
                <Input
                  value={newBranch}
                  onChangeText={onNewBranch}
                  accessibilityLabel="New branch name for every repository"
                  placeholder="feat/my-change"
                  monospace
                  invalid={branchIssue !== null}
                />
              </Field>
            </View>
            <View style={{ flex: 1 }}>
              <Field label="Opens" hint="The repository the sandbox's workspace opens; the others are beside it.">
                <Combobox<string>
                  value={openRepo ?? project.repos[0]!.name}
                  options={project.repos.map((repo) => ({ value: repo.name, label: repo.name, description: `${GUEST_WORKSPACES}/${repo.name}` }))}
                  onChange={onOpenRepo}
                  accessibilityLabel="Repository the sandbox opens"
                  searchPlaceholder="Search repositories…"
                  showDescriptionInTrigger
                />
              </Field>
            </View>
          </ResponsiveRow>
        </>
      ) : null}
    </View>
  );
}

/** One repository's base branch, from its repository's branches; the project's default until changed. */
function RepoBranchRow({ repo, value, onChange }: { repo: ProjectRepo; value: string; onChange(branch: string): void }) {
  const branches = useHostBranches(repo.path);
  const names = branches.data?.branches ?? [];
  const missing = Boolean(branches.data) && !names.includes(value);
  const options: SelectOption<string>[] = (names.includes(value) ? names : [value, ...names]).map((branch) => ({
    value: branch,
    label: branch,
    description:
      missing && branch === value
        ? "Not found in this repository"
        : branch === repo.branch
          ? "The project's default"
          : branch === branches.data?.current
            ? "Checked out on this host"
            : undefined,
  }));
  return (
    <View style={{ gap: 2 }}>
      <Field label={`${GUEST_WORKSPACES}/${repo.name}`} hint={`From ${repo.path}`}>
        <Combobox<string> value={value} options={options} onChange={onChange} accessibilityLabel={`${repo.name} base branch`} searchPlaceholder="Search branches…" />
      </Field>
      {missing ? <HelperText tone="warning">{`${repo.path} has no branch ${value} now: choose another.`}</HelperText> : null}
      {branches.error ? <HelperText tone="warning">{`Its branches could not be read: ${errorMessage(branches.error)}`}</HelperText> : null}
    </View>
  );
}
