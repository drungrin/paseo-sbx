import { Alert, Button, useKitTokens } from "@drungrin/paseo-ui-kit";
import { Text, View } from "react-native";
import type { HostRecord } from "../shared/hosts";
import { errorMessage } from "./format";
import { HelperText, MonoText } from "./frame";
import { useFetchWorkCommits, useStartHost } from "./host-queries";
import { workRepoRows } from "./work-projects";

type WorkRecord = Pick<HostRecord, "name" | "state" | "project" | "openRepo" | "workFolder">;

/**
 * A work-folder sandbox's repositories: where each is in the VM, where it came from and its branch;
 * **Fetch commits** (every repository's VM branches into the plugin's copy of it on this host, only
 * while the sandbox runs) and, per repository, the command that brings them into your repository.
 * `compact` (Remove's confirmation) shows only the button, the result and the commands.
 */
export function WorkRepositories({ record, compact = false }: { record: WorkRecord; compact?: boolean }) {
  const tokens = useKitTokens();
  const fetchCommits = useFetchWorkCommits();
  const start = useStartHost();
  const rows = workRepoRows(record);
  const running = record.state === "active";
  const fetched = fetchCommits.data ?? null;

  return (
    <View style={{ gap: 10 }}>
      {!compact ? (
        <View accessibilityLabel="Repositories" style={{ gap: 8 }}>
          {rows.map((row) => (
            <View key={row.name} style={{ gap: 2 }}>
              <Text selectable style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>
                {`${row.guestPath}${row.opened ? " · opened by the sandbox" : ""}`}
              </Text>
              <MonoText muted>{`From ${row.source} · ${row.branch}`}</MonoText>
              <MonoText muted>{`Copy on this host: ${row.mirror}`}</MonoText>
            </View>
          ))}
          {record.workFolder ? <MonoText muted>{`Work folder: ${record.workFolder} · kept across Recreate, deleted by Remove`}</MonoText> : null}
        </View>
      ) : null}

      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Button
            label="Fetch commits"
            busyLabel="Fetching…"
            size="sm"
            variant="secondary"
            busy={fetchCommits.isPending}
            onPress={() => fetchCommits.mutate(record.name)}
          />
          {!running && (record.state === "stopped" || record.state === "archived") ? (
            <Button
              label={record.state === "archived" ? "Restore" : "Start"}
              busyLabel={record.state === "archived" ? "Restoring…" : "Starting…"}
              size="sm"
              variant="secondary"
              busy={start.isPending}
              onPress={() => {
                // The refusal goes now, not when Start ends: a Fetch pressed once the host shows running must keep its result.
                fetchCommits.reset();
                start.mutate(record.name);
              }}
            />
          ) : null}
          <HelperText>
            {running
              ? "Brings the VM's branches of every repository into the plugin's copy of it on this host. Then run each command below in that repository."
              : record.state === "stopped" || record.state === "archived"
                ? `${record.state === "archived" ? "Restore" : "Start"} the sandbox to fetch its commits: a stopped VM is not woken for it.`
                : "Fetching its commits needs the sandbox running."}
          </HelperText>
        </View>
        {fetchCommits.error ? <Alert tone="destructive" title="Fetch commits failed" description={errorMessage(fetchCommits.error)} /> : null}
        {start.error ? <Alert tone="destructive" title="Start failed" description={errorMessage(start.error)} /> : null}
      </View>

      <View accessibilityLabel="Commands to bring the commits into your repositories" style={{ gap: 6 }}>
        {rows.map((row) => {
          const result = fetched?.find((entry) => entry.name === row.name);
          return (
            <View key={row.name} style={{ gap: 2 }}>
              <HelperText>
                {result
                  ? `${row.name}: fetched ${result.branches.length === 1 ? "1 branch" : `${result.branches.length} branches`}${result.branches.length > 0 ? ` (${result.branches.join(", ")})` : ""}. In ${row.source}:`
                  : `${row.name}, in ${row.source}:`}
              </HelperText>
              <MonoText>{result?.command ?? row.command}</MonoText>
            </View>
          );
        })}
      </View>
    </View>
  );
}
