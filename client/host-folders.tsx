import { Alert, Button, Card, Dialog, useKitTokens } from "@drungrin/paseo-ui-kit";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { HostRecord } from "../shared/hosts";
import { errorMessage, newerVersions } from "./format";
import { foldersBlocker, foldersRecreateInput, NO_CHANGE } from "./folders-apply";
import { Actions, Divider, HelperText, MonoText } from "./frame";
import { useSandboxKubernetes } from "./host-kubernetes";
import { WorkRepositories } from "./host-work";
import { useDownloadConfirmation } from "./download-confirmation";
import { useAgentCredentials, useRecreateHost } from "./host-queries";
import { mountDrafts, type MountDraft } from "./mount-drafts";
import { DIRECT_RISK, ExtraFolders, MODE_TEXT } from "./workspace-folders";

function Heading({ children }: { children: string }) {
  const tokens = useKitTokens();
  return (
    <Text style={{ color: tokens.mutedForeground, fontSize: 11, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.6 }}>{children}</Text>
  );
}

/**
 * A sandbox host's folders: its workspace (mode, folder, branch, the git folders mounted with it; a
 * work-folder host's repositories, with Fetch commits) and its additional folders, editable. sbx fixes a VM's mounts when it is made, so Apply recreates the
 * VM with the same agents and access, skills, MCP servers, credentials and Kubernetes context, and only
 * the additional folders changed; like any Recreate it also takes this release's agent versions (the
 * confirmation says so for the host). The Agents tab's Recreate keeps the folders as they are.
 */
export function HostFoldersSection({ record, compact = false }: { record: HostRecord; compact?: boolean }) {
  const tokens = useKitTokens();
  const credentials = useAgentCredentials();
  const known = credentials.isError ? "failed" : credentials.data;
  const kubernetes = useSandboxKubernetes(record.name, record.kubeAccess);
  const recreate = useRecreateHost();
  const downloads = useDownloadConfirmation();
  const [extras, setExtras] = useState<MountDraft[]>(() => mountDrafts(record.mounts));
  const [confirmOpen, setConfirmOpen] = useState(false);
  const direct = record.mode === "direct";
  const work = record.mode === "work";

  // The rows follow the record (an Apply here, or a Recreate elsewhere) until they are edited, and
  // again once an Apply has gone through: then they show the folders as the server recorded them.
  const [edited, setEdited] = useState(false);
  const recorded = JSON.stringify(record.mounts);
  useEffect(() => {
    if (!edited) setExtras(mountDrafts(record.mounts));
  }, [recorded, edited]);
  // Rows put back by hand exactly as recorded follow the record again (not by payload: a blank row
  // just added must stay).
  const edit = (next: MountDraft[]) => {
    setEdited(JSON.stringify(next) !== JSON.stringify(mountDrafts(record.mounts)));
    setExtras(next);
  };

  const { contexts } = kubernetes;
  const stuck = !!contexts.error || !!contexts.data?.error || (!!contexts.data && !contexts.isFetching && !contexts.isPlaceholderData && !kubernetes.selected);
  const blocker = foldersBlocker(record, extras, { credentials: known, kubernetes: { ...kubernetes, stuck } });
  // What any Recreate changes besides the folders, for this host.
  const changes = [
    newerVersions(record) ? "• The agents move to the versions this release pins." : null,
    record.workload ? null : "• This old-base host moves to the current base, with Claude.",
    record.skills === null ? "• Skills: the VM gets the library's skills as they are now, as its own (it mounted the whole store)." : null,
  ].filter((line) => line !== null);
  const ready = blocker === null && !recreate.isPending && !downloads.busy;

  async function apply() {
    setConfirmOpen(false);
    if (!ready) return;
    const input = foldersRecreateInput(record, extras, known, kubernetes.grant);
    if (!input) return;
    recreate.reset();
    // A Recreate takes this release's kits: what sbx would download for them, asked first.
    const confirmedDownloads = await downloads.confirm({ agents: input.agents, kubernetes: kubernetes.grant !== null }, "recreate");
    if (confirmedDownloads === null) return;
    recreate.mutate({ ...input, ...(confirmedDownloads.length > 0 ? { confirmedDownloads } : {}) }, {
      onSuccess: () => setEdited(false),
    });
  }

  function discard() {
    setEdited(false);
    setExtras(mountDrafts(record.mounts));
  }

  return (
    <Card>
      <View style={{ gap: 4 }}>
        <Heading>Workspace</Heading>
        <Text selectable style={{ color: tokens.foreground, fontSize: 13, lineHeight: 19 }}>
          {MODE_TEXT[record.mode].short}
        </Text>
        {work ? (
          <WorkRepositories record={record} />
        ) : (
          <MonoText muted>{`${direct ? "Folder" : "Repository"}: ${record.source}`}</MonoText>
        )}
        {record.branch && !work ? <MonoText muted>{`Branch: ${record.branch}${direct ? " (when created; the plugin never switches it)" : ""}`}</MonoText> : null}
        {record.staging ? <MonoText muted>{`Staging clone: ${record.staging}`}</MonoText> : null}
        {record.gitDir ? <MonoText muted>{`Git folder: ${record.gitDir} · read-write, with the workspace folder`}</MonoText> : null}
        {record.extraGitDirs.map((dir) => (
          <MonoText key={dir.path} muted>{`Git folder: ${dir.path} · an additional worktree's, ${dir.readOnly ? "read-only" : "read-write"}`}</MonoText>
        ))}
        <HelperText>
          {work
            ? "The workspace mode and the repositories are fixed for this sandbox; create a new one to change them."
            : "The workspace mode and folder are fixed for this sandbox; create a new one to change them."}
        </HelperText>
      </View>

      <Divider />
      <ExtraFolders
        drafts={extras}
        onDrafts={edit}
        compact={compact}
        disabled={recreate.isPending || record.state === "provisioning"}
        workspace={{ mode: record.mode, root: record.source, repository: record.repository }}
      />
      {direct ? <HelperText tone="warning">{DIRECT_RISK}</HelperText> : null}

      {recreate.error ? <Alert tone="destructive" title="Applying the folders failed" description={errorMessage(recreate.error)} /> : null}
      {downloads.error ? <Alert tone="destructive" title="Nothing was changed" description={downloads.error} /> : null}
      {downloads.dialog}

      <Divider />
      <HelperText>
        sbx mounts folders only when it makes a VM: Apply recreates it with the same agents, skills, MCP servers, credentials and Kubernetes context, at this release's agent versions.
      </HelperText>
      {blocker && blocker !== NO_CHANGE && !recreate.isPending ? <HelperText tone="warning">{blocker}</HelperText> : null}
      <Actions>
        <Button label="Discard changes" variant="secondary" disabled={recreate.isPending || blocker === NO_CHANGE} onPress={discard} />
        <Button label="Apply…" busyLabel="Applying…" variant="primary" disabled={!ready} busy={recreate.isPending || downloads.checking} onPress={() => setConfirmOpen(true)} />
      </Actions>

      <Dialog
        visible={confirmOpen}
        title="Recreate the VM with these folders?"
        onClose={() => setConfirmOpen(false)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setConfirmOpen(false)} />
            <Button label="Recreate VM" variant="danger" disabled={!ready} onPress={() => void apply()} />
          </>
        }
      >
        <View style={{ gap: 10 }}>
          {blocker ? <Alert tone="warning" title="Cannot apply yet" description={blocker} /> : null}
          <View style={{ gap: 4 }}>
            <Text style={{ color: tokens.tones.destructive.text, fontSize: 13, fontWeight: "600" }}>What will be lost</Text>
            <HelperText>
              {[
                direct
                  ? "• Anything inside the VM outside your folder and the additional folders (installed packages, files in the VM's home)."
                  : work
                    ? "• Anything inside the VM outside /workspaces and the additional folders (installed packages, files in the VM's home)."
                    : "• Uncommitted changes inside the VM (its commits are brought into the staging clone first).",
                "• Agents and chat history inside this sandbox.",
              ].join("\n")}
            </HelperText>
          </View>
          {changes.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>What else changes</Text>
              <HelperText>{changes.join("\n")}</HelperText>
            </View>
          ) : null}
          <View style={{ gap: 4 }}>
            <Text style={{ color: tokens.tones.success.text, fontSize: 13, fontWeight: "600" }}>What is kept</Text>
            <HelperText>
              {`${direct ? "Your folder, untouched" : work ? "The repositories in the work folder, with their commits and uncommitted changes" : "The committed work, in the staging clone"}; the folders on this host (removing one here only stops mounting it); the same agents and their access, the skills chosen, MCP servers, sandbox-only secrets and endpoint tokens (from the plugin's copy), Kubernetes context, network rules, published ports, name and port.`}
            </HelperText>
          </View>
        </View>
      </Dialog>
    </Card>
  );
}
