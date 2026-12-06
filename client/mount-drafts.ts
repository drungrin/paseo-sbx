import { checkTarget, isInside, type MountInput, type WorkspaceMode } from "../shared/workspace";

/** An extra folder as typed on New sandbox workspace or the Folders tab: the host path, its path in the sandbox (empty: the same), read-only. */
export interface MountDraft {
  path: string;
  target: string;
  readOnly: boolean;
}

export function blankMount(): MountDraft {
  return { path: "", target: "", readOnly: false };
}

/** Drafts from what settings or a host record keep. */
export function mountDrafts(mounts: readonly { path: string; target?: string | null; readOnly?: boolean }[]): MountDraft[] {
  return mounts.map((mount) => ({ path: mount.path, target: mount.target ?? "", readOnly: mount.readOnly === true }));
}

/** A row left fully blank: ignored, so an extra "Add folder" press never blocks Create. */
function blank(draft: MountDraft): boolean {
  return draft.path.trim() === "" && draft.target.trim() === "";
}

/**
 * What can be told about each row before asking the server, by row: the path's problem and the
 * target's. The server checks the folders themselves (that they exist, the refused places, overlaps)
 * before anything is made, and names the folder in its error.
 */
export function mountProblems(drafts: readonly MountDraft[]): { path: string | null; target: string | null }[] {
  const paths = drafts.map((draft) => draft.path.trim().replace(/(.)\/+$/, "$1"));
  const targets = drafts.map((draft, index) => {
    const raw = draft.target.trim();
    if (raw === "") return paths[index];
    const checked = checkTarget(raw);
    return "target" in checked ? checked.target : null;
  });
  return drafts.map((draft, index) => {
    if (blank(draft)) return { path: null, target: null };
    const path = paths[index];
    const pathProblem =
      path === ""
        ? "Enter the folder's path on this host."
        : !path.startsWith("/")
          ? "Must be an absolute path (starting with /)."
          : path.includes(":")
            ? "Cannot have a colon (sbx reads PATH:TARGET)."
            : paths.indexOf(path) !== index
              ? "Listed twice."
              : null;
    const raw = draft.target.trim();
    const checked = raw === "" ? null : checkTarget(raw);
    const targetProblem =
      checked && "error" in checked
        ? `Path in the sandbox ${checked.error}.`
        : targets[index] !== null && targets[index] !== "" && targets.indexOf(targets[index]) !== index
          ? "Another folder already uses this path in the sandbox."
          : null;
    return { path: pathProblem, target: targetProblem };
  });
}

/** Whether any row has a problem. */
export function mountsInvalid(drafts: readonly MountDraft[]): boolean {
  return mountProblems(drafts).some((problem) => problem.path !== null || problem.target !== null);
}

/** The rows as `hosts.create` and `hosts.recreate` take them, blank rows dropped. */
export function mountPayload(drafts: readonly MountDraft[]): MountInput[] {
  return drafts
    .filter((draft) => !blank(draft))
    .map((draft) => {
      // Normalised as the server keeps it (`/work/x/` is `/work/x`), so settings and summaries match the record.
      const raw = draft.target.trim();
      const checked = raw ? checkTarget(raw) : null;
      const target = checked && "target" in checked ? checked.target : raw;
      // Sent even when it equals the typed path: for a symlink the server keeps it (it differs from the
      // real path) and drops it otherwise.
      return { path: draft.path.trim(), ...(target ? { target } : {}), ...(draft.readOnly ? { readOnly: true } : {}) };
    });
}

/**
 * What the Folders tab's Apply (a Recreate) sends as `mounts`: undefined when the rows are the recorded folders (the server keeps
 * and checks those again), else the new list, `[]` when every folder was removed.
 */
export function recreateMounts(drafts: readonly MountDraft[], recorded: readonly { path: string; target?: string | null; readOnly?: boolean }[]): MountInput[] | undefined {
  const next = mountPayload(drafts);
  return sameMounts(next, mountPayload(mountDrafts(recorded))) ? undefined : next;
}

/** Two lists are the same extra folders (as payloads), for "changed since the record" checks. */
export function sameMounts(a: readonly MountInput[], b: readonly MountInput[]): boolean {
  // A target equal to the path is the same as none (the server keeps none for it).
  const key = (mounts: readonly MountInput[]) =>
    JSON.stringify(mounts.map((m) => [m.path, m.target && m.target !== m.path ? m.target : "", m.readOnly === true]));
  return key(a) === key(b);
}

/** The workspace an extra folder is mounted beside: its top folder, repository key and mode. */
export interface NoticeWorkspace {
  mode: WorkspaceMode;
  root: string;
  repository: string | null;
}

/**
 * What New sandbox and the Folders tab say about an extra folder that is a worktree (or submodule) whose git
 * folder lives elsewhere, following the server's rule (`plannedGitDirs`): not its top folder, its git
 * folder is not mounted; one inside the workspace folder is there read-write in direct mode, and out
 * of the VM's reach in clone mode; any other is mounted at its own path, unless another extra folder
 * holds it (the other extras are not looked at here: the text says so). `folder` is the
 * `hosts.branches` answer with `folders`; `workspace` is null while it is not known.
 */
export function worktreeNotice(
  folder: { root: string; top: boolean; repository: string },
  workspace: NoticeWorkspace | null,
): { tone: "warning" | "neutral"; text: string } {
  if (!folder.top) {
    return {
      tone: "warning",
      text: `This folder is inside a worktree (or submodule) whose git data lives elsewhere: git will not work in it inside the VM. Use its top folder, ${folder.root}, instead of this one to have its git folder mounted with it.`,
    };
  }
  const dir = folder.repository.startsWith("git:") ? folder.repository.slice(4) : null;
  const where = dir ? `its repository's git folder, ${dir},` : "its repository's git folder";
  if (workspace && dir) {
    const inWorkspace = isInside(dir, workspace.root);
    if (workspace.mode === "clone" && inWorkspace) {
      return {
        tone: "warning",
        text: `This folder is a worktree of the workspace's repository: ${where} is inside the workspace folder ${workspace.root}, which the VM only gets as a clone in clone mode. Git will not work in this folder inside the VM; choose direct mode, or a repository outside the workspace folder, to have git there.`,
      };
    }
    if (workspace.mode === "direct" && (inWorkspace || workspace.repository === folder.repository)) {
      return {
        tone: "neutral",
        text: `This folder is a worktree of the workspace's repository: ${where} is mounted read-write with the workspace folder in direct mode, so git works in it inside the VM, and can write that git folder even when this folder is read-only.`,
      };
    }
  }
  return {
    tone: "neutral",
    text: `This folder is a worktree (or submodule) whose git data lives elsewhere: ${where} is mounted with it, at its own path, read-only only when every extra folder that needs it is; unless another extra folder already holds it, which then mounts it as that folder is mounted.`,
  };
}
