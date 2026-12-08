import { Alert, Button, Card, Combobox, Dialog, Empty, Field, IconButton, Input, Section, Skeleton, useKitTokens, type SelectOption } from "@drungrin/paseo-ui-kit";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { View } from "react-native";
import type { ListedHost } from "../shared/hosts";
import { MAX_PROJECT_REPOS, type Project } from "../shared/projects";
import { GUEST_WORKSPACES } from "../shared/workspace";
import { errorMessage } from "./format";
import { HelperText, ItemRow, MonoText, ResponsiveRow } from "./frame";
import { useHostBranches, useRemoveWorkProject, useSaveWorkProject, useWorkProjects } from "./host-queries";
import {
  blankProjectRepo,
  hasProblems,
  projectDraftProblems,
  projectLine,
  projectRepoDrafts,
  projectSaveInput,
  suggestedRepoName,
  type ProjectRepoDraft,
} from "./work-projects";

/**
 * The Projects tab of Sandbox hosts: each project (a name and its repositories on this host, each with
 * its default branch and its name in the sandbox), with New, Edit and Delete. A sandbox in the Work
 * folder mode gets a project's repositories cloned side by side at /workspaces; a project is a copy
 * taken at creation, so changing or deleting it changes no sandbox.
 */
export function ProjectsSection({ hosts }: { hosts: readonly ListedHost[] }) {
  const projects = useWorkProjects();
  const remove = useRemoveWorkProject();
  const [editing, setEditing] = useState<Project | "new" | null>(null);
  const [removing, setRemoving] = useState<Project | null>(null);
  const list = projects.data?.projects ?? [];
  const unreadable = projects.data?.unreadable ?? [];
  const usersOf = (project: Project) => hosts.filter((host) => host.project?.id === project.id).length;

  return (
    <View style={{ gap: 16 }}>
      {projects.error ? <Alert tone="destructive" title="Could not load projects" description={errorMessage(projects.error)} /> : null}
      {unreadable.length > 0 ? (
        <Alert
          tone="warning"
          title={`${unreadable.length === 1 ? "A project file" : `${unreadable.length} project files`} could not be read`}
          description={unreadable.map((entry) => entry.error).join("\n")}
        />
      ) : null}
      {remove.error ? <Alert tone="destructive" title="Could not delete the project" description={errorMessage(remove.error)} /> : null}

      <Section title={`Projects${projects.data ? ` (${list.length})` : ""}`}>
        <Card>
          <HelperText>
            {`A project is the repositories of a task. A sandbox in the Work folder mode clones each of them side by side at ${GUEST_WORKSPACES}/<name> in its VM, from a clean copy the plugin makes on this host: your repositories are never mounted. Pick a project in New sandbox workspace; any template goes with any project. A sandbox keeps the copy it was made from: changing or deleting a project changes no sandbox.`}
          </HelperText>
          {projects.isLoading ? <Skeleton lines={3} height={16} /> : null}
          {projects.data && list.length === 0 ? (
            <Empty title="No projects yet" description="Create one with the repositories a task needs." />
          ) : (
            <View role="list" accessibilityLabel="Projects" style={{ gap: 12 }}>
              {list.map((project, index) => {
                const users = usersOf(project);
                return (
                  <ItemRow
                    key={project.id}
                    first={index === 0}
                    title={project.name}
                    detail={
                      <View style={{ gap: 2 }}>
                        <HelperText>{projectLine(project)}</HelperText>
                        {project.repos.map((repo) => (
                          <MonoText key={repo.name} muted>{`${GUEST_WORKSPACES}/${repo.name} ← ${repo.path} · ${repo.branch}`}</MonoText>
                        ))}
                        {users > 0 ? <HelperText>{`Used by ${users === 1 ? "1 sandbox" : `${users} sandboxes`} (each keeps its own copy)`}</HelperText> : null}
                      </View>
                    }
                    aside={
                      <>
                        <Button label="Edit" size="sm" variant="secondary" onPress={() => setEditing(project)} />
                        <Button
                          label="Delete"
                          size="sm"
                          variant="quiet"
                          busy={remove.isPending && remove.variables === project.id}
                          onPress={() => {
                            remove.reset();
                            setRemoving(project);
                          }}
                        />
                      </>
                    }
                  />
                );
              })}
            </View>
          )}
          <View style={{ flexDirection: "row" }}>
            <Button label="New project" size="sm" variant="primary" onPress={() => setEditing("new")} />
          </View>
        </Card>
      </Section>

      {editing ? (
        <EditProjectDialog key={editing === "new" ? "new" : editing.id} project={editing === "new" ? null : editing} projects={list} onClose={() => setEditing(null)} />
      ) : null}

      <Dialog
        visible={removing !== null}
        title={removing ? `Delete the project ${removing.name}?` : "Delete project?"}
        onClose={() => setRemoving(null)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setRemoving(null)} />
            <Button
              label="Delete project"
              variant="danger"
              busy={remove.isPending}
              onPress={() => {
                if (!removing) return;
                const id = removing.id;
                setRemoving(null);
                remove.mutate(id);
              }}
            />
          </>
        }
      >
        <HelperText>This deletes the project only. Your repositories and the sandboxes made from it are not touched.</HelperText>
      </Dialog>
    </View>
  );
}

/** `value` once it has stopped changing for `ms`. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** One repository row: its path, its name in the sandbox (suggested from the path until typed) and its default branch, from its branches once the path reads. */
function ProjectRepoRow({
  index,
  row,
  problem,
  compact,
  onChange,
  onRemove,
}: {
  index: number;
  row: ProjectRepoDraft;
  problem: string | null;
  compact: boolean;
  onChange(patch: Partial<ProjectRepoDraft>): void;
  onRemove(): void;
}) {
  const tokens = useKitTokens();
  const settled = useSettled(row.path.trim(), 600);
  const info = useHostBranches(settled.startsWith("/") ? settled : null);
  // Only the branches of the path shown: a row that took another's place waits for its own.
  const own = settled === row.path.trim() && info.data ? info.data.branches : null;
  // A branch kept (a saved project's, or the previous path's) that this repository does not have.
  const missing = own !== null && row.branch !== "" && !own.includes(row.branch);
  const options: SelectOption<string>[] = [
    { value: "", label: "Checked out there", description: info.data?.current ? `Now ${info.data.current}` : undefined },
    ...(missing ? [{ value: row.branch, label: row.branch, description: "Not found in this repository" }] : []),
    ...(own ?? []).map((branch) => ({ value: branch, label: branch })),
  ];
  const label = `Repository ${index + 1}`;
  return (
    <View accessibilityLabel={label} style={{ gap: 8, padding: 10, borderWidth: 1, borderColor: tokens.border, borderRadius: tokens.radius.md }}>
      <ResponsiveRow compact={compact}>
        <View style={{ flex: 3 }}>
          <Field label="Repository or worktree on this host">
            <Input
              value={row.path}
              // The name follows the path until it is typed by hand.
              onChangeText={(path) => onChange(row.name === suggestedRepoName(row.path) ? { path, name: suggestedRepoName(path) } : { path })}
              accessibilityLabel={`${label} path`}
              placeholder="/home/you/projects/api"
              monospace
            />
          </Field>
        </View>
        <View style={{ flex: 2 }}>
          <Field label="Name in the sandbox" hint={row.name.trim() ? `${GUEST_WORKSPACES}/${row.name.trim()}` : undefined}>
            <Input value={row.name} onChangeText={(name) => onChange({ name })} accessibilityLabel={`${label} name in the sandbox`} placeholder="api" monospace />
          </Field>
        </View>
      </ResponsiveRow>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
        <View style={{ flex: 1 }}>
          <Field label="Default branch" hint="A new sandbox starts from it unless another is chosen there.">
            {info.data ? (
              <Combobox<string> value={row.branch} options={options} onChange={(branch) => onChange({ branch })} accessibilityLabel={`${label} default branch`} searchPlaceholder="Search branches…" />
            ) : (
              <Input value={row.branch} onChangeText={(branch) => onChange({ branch })} accessibilityLabel={`${label} default branch`} placeholder="Checked out there" monospace />
            )}
          </Field>
        </View>
        <IconButton icon={<Icon name="Trash2" size={15} color={tokens.mutedForeground} />} accessibilityLabel={`Remove ${label.toLowerCase()}`} onPress={onRemove} size="sm" />
      </View>
      {missing ? <HelperText tone="warning">{`This repository has no branch ${row.branch}: choose another.`}</HelperText> : null}
      {info.error && settled === row.path.trim() ? <HelperText tone="warning">{errorMessage(info.error)}</HelperText> : null}
      {problem ? <HelperText tone="destructive">{problem}</HelperText> : null}
    </View>
  );
}

/** New or Edit project: its name and its repositories. The server checks each path and branch, and says why it refuses. */
function EditProjectDialog({ project, projects, onClose }: { project: Project | null; projects: readonly Project[]; onClose(): void }) {
  const save = useSaveWorkProject();
  const [name, setName] = useState(project?.name ?? "");
  const [rows, setRows] = useState<ProjectRepoDraft[]>(() => projectRepoDrafts(project));
  const [touched, setTouched] = useState(false);
  const problems = projectDraftProblems(
    name,
    rows,
    projects.filter((entry) => entry.id !== project?.id),
  );
  const invalid = hasProblems(problems);
  const update = (index: number, patch: Partial<ProjectRepoDraft>) => {
    setTouched(true);
    setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  function submit() {
    setTouched(true);
    if (invalid || save.isPending) return;
    save.mutate(projectSaveInput(project?.id ?? null, name, rows), { onSuccess: onClose });
  }

  return (
    <Dialog
      visible
      title={project ? `Edit ${project.name}` : "New project"}
      onClose={onClose}
      actions={
        <>
          <Button label="Cancel" variant="secondary" onPress={onClose} />
          <Button label="Save project" busyLabel="Saving…" variant="primary" busy={save.isPending} onPress={submit} />
        </>
      }
    >
      <View style={{ gap: 14 }}>
        <Field label="Name" error={touched || name ? problems.name : null}>
          <Input value={name} onChangeText={setName} accessibilityLabel="Project name" placeholder="Shop" invalid={(touched || name !== "") && problems.name !== null} />
        </Field>
        <HelperText>{`Each repository is cloned in the sandbox at ${GUEST_WORKSPACES}/<name in the sandbox>, from a copy of its committed branches. The first one is the one a sandbox opens unless another is chosen.`}</HelperText>
        {rows.map((row, index) => (
          <ProjectRepoRow
            key={index}
            index={index}
            row={row}
            problem={touched ? (problems.rows[index] ?? null) : null}
            compact={false}
            onChange={(patch) => update(index, patch)}
            onRemove={() => {
              setTouched(true);
              setRows(rows.filter((_, i) => i !== index));
            }}
          />
        ))}
        {touched && problems.list ? <HelperText tone="destructive">{problems.list}</HelperText> : null}
        <View style={{ flexDirection: "row" }}>
          <Button label="Add repository" size="sm" variant="secondary" disabled={rows.length >= MAX_PROJECT_REPOS} onPress={() => setRows([...rows, blankProjectRepo()])} />
        </View>
        {save.error ? <Alert tone="destructive" title="Could not save the project" description={errorMessage(save.error)} /> : null}
      </View>
    </Dialog>
  );
}
