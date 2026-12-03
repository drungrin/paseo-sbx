import { Text } from "react-native";
import type { HostRecord } from "../shared/hosts";
import type { OldSandbox } from "../shared/legacy";
import { baseName, errorMessage, plural, sandboxStatus } from "./format";
import { StatusChip } from "./frame";
import { useMigrateOldSandbox, useOldSandboxes, useRemoveOldSandbox } from "./host-queries";
import { Button, ConfirmButton, ListRow, Note, Section, text, type Theme } from "./kit";

type Busy = { isPending: boolean; variables?: unknown };
const busyFor = (mutation: Busy, name: string) => mutation.isPending && mutation.variables === name;

function conversations(sandbox: OldSandbox): string {
  const parts = [plural(sandbox.claudeSessions, "Claude conversation")];
  if (sandbox.codexThreads > 0) parts.push(plural(sandbox.codexThreads, "Codex thread"));
  return parts.join(", ");
}

function migrationLine(sandbox: OldSandbox): string | null {
  const migration = sandbox.migration;
  if (!migration) return null;
  const parts = [`Migrated: ${plural(migration.imported, "conversation")} imported`];
  if (migration.failed.length > 0) {
    parts.push(`${migration.failed.length} not (${migration.failed.map((failure) => `${failure.provider} ${failure.id.slice(0, 8)}: ${failure.error}`).join("; ")})`);
  }
  if (migration.uncommitted > 0) parts.push(`${plural(migration.uncommitted, "uncommitted change")} stayed in the workspace, out of the new sandbox`);
  return parts.join(" · ");
}

/**
 * The old model's sandboxes, from before sandbox hosts: Migrate creates a sandbox host for the same
 * workspace and brings its conversations there; Remove deletes the old sandbox with them. Shown
 * only while there are any.
 */
export function OldSandboxesSection({
  hosts,
  open,
  theme,
}: {
  hosts: readonly HostRecord[];
  open(record: { serverId: string | null; workspaceId: string | null }): void;
  theme: Theme;
}) {
  const old = useOldSandboxes();
  const migrate = useMigrateOldSandbox();
  const remove = useRemoveOldSandbox();
  const sandboxes = old.data?.sandboxes ?? [];
  if (old.isError && !old.data) {
    return (
      <Section title="Sandboxes of the old model" theme={theme}>
        <Note tone="danger" theme={theme}>{`The old model's sandboxes could not be listed: ${errorMessage(old.error)}`}</Note>
      </Section>
    );
  }
  if (sandboxes.length === 0) return null;
  const archived = old.data?.archivedAgents ?? 0;
  const last = sandboxes.length === 1;

  return (
    <Section title="Sandboxes of the old model" theme={theme}>
      <Note theme={theme}>
        {`This version runs agents only in sandbox hosts: the Claude (sandbox) and Codex (sandbox) providers are turned off${
          archived > 0 ? `, and their ${plural(archived, "open agent")} on this daemon ${archived === 1 ? "was" : "were"} archived` : ""
        }. Migrate creates a sandbox host for an old sandbox's workspace, from the branch checked out there, and imports its conversations; the old sandbox stays until you remove it. Remove deletes the old sandbox's VM and its conversations.`}
      </Note>
      {old.data?.error ? <Note tone="warning" theme={theme}>{old.data.error}</Note> : null}
      {sandboxes.map((sandbox, index) => {
        const status = sandboxStatus(sandbox.status);
        const host = sandbox.migration ? hosts.find((record) => record.name === sandbox.migration?.host) : undefined;
        const line = migrationLine(sandbox);
        const working = sandbox.busy || busyFor(migrate, sandbox.name) || busyFor(remove, sandbox.name);
        return (
          <ListRow
            key={sandbox.name}
            first={index === 0}
            title={sandbox.workspace ? baseName(sandbox.workspace) : sandbox.name}
            detail={
              <>
                <Text style={text(theme, 12, "400", true)}>
                  {`${sandbox.workspace ?? sandbox.name} · ${conversations(sandbox)}`}
                </Text>
                {line ? <Text style={text(theme, 12, "400", true)}>{line}</Text> : null}
              </>
            }
            aside={
              <>
                <StatusChip label={status.label} tone={status.tone} theme={theme} />
                {host?.state === "active" && host.serverId && host.workspaceId ? (
                  <Button label="Open" small onPress={() => open(host)} theme={theme} />
                ) : null}
                {(!sandbox.migration || sandbox.migration.failed.length > 0) && sandbox.workspace ? (
                  <Button
                    label={sandbox.migration ? "Retry failed" : "Migrate"}
                    small
                    kind="primary"
                    busy={busyFor(migrate, sandbox.name)}
                    disabled={working && !busyFor(migrate, sandbox.name)}
                    onPress={() => migrate.mutate(sandbox.name)}
                    theme={theme}
                  />
                ) : null}
                <ConfirmButton
                  label="Remove"
                  confirmLabel={last ? "Remove it and the old model's leftovers" : "Remove it and its conversations"}
                  small
                  busy={busyFor(remove, sandbox.name)}
                  disabled={working && !busyFor(remove, sandbox.name)}
                  onConfirm={() => remove.mutate(sandbox.name)}
                  theme={theme}
                />
              </>
            }
            theme={theme}
          />
        );
      })}
      {migrate.error ? <Note tone="danger" theme={theme}>{errorMessage(migrate.error)}</Note> : null}
      {remove.error ? <Note tone="danger" theme={theme}>{errorMessage(remove.error)}</Note> : null}
    </Section>
  );
}
