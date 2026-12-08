import { Alert, Button, Field, IconButton, Input, Switch, useKitTokens } from "@drungrin/paseo-ui-kit";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { WorkspaceMode } from "../shared/workspace";
import { HelperText, ResponsiveRow } from "./frame";
import { useHostBranches } from "./host-queries";
import { blankMount, mountProblems, worktreeNotice, type MountDraft, type NoticeWorkspace } from "./mount-drafts";

/** What each mode means, in the words New sandbox, Recreate and Details use. */
export const MODE_TEXT: Record<WorkspaceMode, { title: string; short: string; description: string }> = {
  clone: {
    title: "Clone (isolated copy)",
    short: "Clone · isolated copy",
    description:
      "The VM gets a clone of the branch's committed files. Untracked files such as .env and uncommitted changes stay on this host; the VM's commits come back through the staging clone.",
  },
  direct: {
    title: "Direct (your folder, read-write)",
    short: "Direct · your folder, read-write",
    description: "The VM mounts this folder itself: the agents see every file in it and change it in place, on this host, at once.",
  },
  work: {
    title: "Work folder (projects)",
    short: "Work folder · a project's repositories",
    description:
      "Each repository of a project is cloned in the VM at /workspaces/<name> from a clean copy on this host. Your repositories are not mounted; the work folder keeps everything across Recreate, and Fetch commits brings the VM's branches back.",
  },
};

/** Direct mode's risks, under its choice in New sandbox and on the Folders tab. */
export const DIRECT_RISK =
  "Agents can read everything in the folder (.env, keys), change or delete any file, and write .git/hooks or .git/config, which git on this host then runs. Writable extra folders carry the same risk.";

/** `value` once it has stopped changing for `ms`. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/**
 * Tells when an extra folder is in a worktree (or submodule) whose git folder lives elsewhere, and
 * what the VM then gets of that git folder beside `workspace` (`worktreeNotice`).
 */
function WorktreeNotice({ path, workspace }: { path: string; workspace: NoticeWorkspace | null }) {
  const settled = useSettled(path.trim(), 600);
  const info = useHostBranches(settled.startsWith("/") ? settled : null, true);
  // Hidden until the path has settled: a row that moved up after a removal, or one being typed in,
  // never shows another path's answer.
  if (settled !== path.trim() || !info.data?.gitDirOutside) return null;
  const notice = worktreeNotice(info.data, workspace);
  return <HelperText tone={notice.tone === "warning" ? "warning" : undefined}>{notice.text}</HelperText>;
}

/**
 * The extra folders of a sandbox: host path, optional path in the sandbox, read-only. sbx mounts them
 * directly in both modes; the server checks them before anything is made.
 */
export function ExtraFolders({
  drafts,
  onDrafts,
  compact,
  disabled = false,
  workspace,
}: {
  drafts: readonly MountDraft[];
  onDrafts(next: MountDraft[]): void;
  compact: boolean;
  disabled?: boolean;
  /** The workspace beside which the folders are mounted, for the worktree notice; null while not known. */
  workspace: NoticeWorkspace | null;
}) {
  const tokens = useKitTokens();
  const problems = mountProblems(drafts);
  const update = (index: number, patch: Partial<MountDraft>) => onDrafts(drafts.map((draft, i) => (i === index ? { ...draft, ...patch } : draft)));

  return (
    <View style={{ gap: 10 }}>
      <View style={{ gap: 2 }}>
        <Text style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>Additional folders</Text>
        <HelperText>
          Other folders the agents can use, such as the other repositories of a project. Each is mounted directly (never cloned), at its real path on this host (symlinks followed) unless you choose another; writable unless read-only.
        </HelperText>
      </View>
      {drafts.map((draft, index) => (
        <View
          key={index}
          accessibilityLabel={`Additional folder ${index + 1}`}
          style={{ gap: 8, padding: 10, borderWidth: 1, borderColor: tokens.border, borderRadius: tokens.radius.md }}
        >
          <ResponsiveRow compact={compact}>
            <View style={{ flex: 2 }}>
              <Field label="Folder on this host" error={problems[index]?.path ?? null}>
                <Input
                  value={draft.path}
                  onChangeText={(path) => update(index, { path })}
                  accessibilityLabel={`Additional folder ${index + 1} path`}
                  placeholder="/home/you/projects/other-repo"
                  monospace
                  invalid={Boolean(problems[index]?.path)}
                  disabled={disabled}
                />
              </Field>
            </View>
            <View style={{ flex: 2 }}>
              <Field label="Path in the sandbox (optional)" hint="Empty: its real path on this host." error={problems[index]?.target ?? null}>
                <Input
                  value={draft.target}
                  onChangeText={(target) => update(index, { target })}
                  accessibilityLabel={`Additional folder ${index + 1} path in the sandbox`}
                  placeholder="Same as on this host"
                  monospace
                  invalid={Boolean(problems[index]?.target)}
                  disabled={disabled}
                />
              </Field>
            </View>
          </ResponsiveRow>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Switch
                value={draft.readOnly}
                onValueChange={(readOnly) => update(index, { readOnly })}
                accessibilityLabel={`Additional folder ${index + 1} read-only`}
                disabled={disabled}
              />
              <Text style={{ color: tokens.foreground, fontSize: 12 }}>{draft.readOnly ? "Read-only" : "Read-write"}</Text>
            </View>
            <IconButton
              icon={<Icon name="Trash2" size={15} color={tokens.mutedForeground} />}
              accessibilityLabel={`Remove additional folder ${index + 1}`}
              onPress={() => onDrafts(drafts.filter((_, i) => i !== index))}
              disabled={disabled}
              size="sm"
            />
          </View>
          <WorktreeNotice path={draft.path} workspace={workspace} />
        </View>
      ))}
      {drafts.some((draft) => !draft.readOnly && draft.path.trim() !== "") ? (
        <Alert tone="warning" title="Writable folders" description="Agents can change or delete anything in a read-write folder, on this host, at once." />
      ) : null}
      <View style={{ flexDirection: "row" }}>
        <Button label="Add folder" size="sm" variant="secondary" disabled={disabled} onPress={() => onDrafts([...drafts, blankMount()])} />
      </View>
    </View>
  );
}
