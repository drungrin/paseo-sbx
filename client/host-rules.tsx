import { Alert, Button, Card, Empty, Section, Skeleton } from "@drungrin/paseo-ui-kit";
import { View } from "react-native";
import type { ListedHost } from "../shared/hosts";
import type { AgentProfile } from "../shared/profiles";
import { errorMessage } from "./format";
import { HelperText } from "./frame";
import { useHostProfiles, useRulesLibrary, useSetHostRules } from "./host-queries";
import { ProfileMatrix } from "./profile-matrix";
import { agentLabel, cellToggled, changingCell, columnSet, NEXT_SESSION_NOTE } from "./profiles";

/**
 * A sandbox host's rules: the rules library in rows, its agents in columns. Only a per-agent VM has
 * somewhere to put them (a profiles mount); a shared one (made before per-agent profiles) needs a
 * Recreate first, which the server says when asked, and this tab says before. Each agent reads its
 * rules where it alone reads instructions: Claude Code's rules folder, Antigravity's GEMINI.md, Pi's
 * APPEND_SYSTEM.md, a block of Codex's own ~/.codex/AGENTS.md.
 */
export function HostRulesSection({ record, onManage, onRecreate }: { record: ListedHost; onManage?(): void; onRecreate?(): void }) {
  const library = useRulesLibrary();
  const own = useHostProfiles(record.name);
  const set = useSetHostRules(record.name);

  const names = library.data ? library.data.rules.map((rule) => rule.name) : [];
  const details = Object.fromEntries(
    (library.data?.rules ?? []).filter((rule) => rule.conditional).map((rule) => [rule.name, "Conditional (paths:): only Claude Code reads that; the other agents get it for every file."]),
  );
  const perAgent = own.data?.skillsMount === "per-agent" && own.data.profiles !== null;
  const pending = set.isPending ? set.variables : undefined;
  const profiles: AgentProfile[] = (own.data?.profiles ?? []).map((profile) => {
    const changed = pending?.find((entry) => entry.id === profile.id);
    return changed ? { ...profile, rules: changed.rules } : profile;
  });
  const chosen = [...new Set(profiles.flatMap((profile) => profile.rules))];
  const gone = library.data ? chosen.filter((name) => !names.includes(name)) : [];
  // The record's, refetched after each change and after a Start that writes them again.
  const rulesError = own.data?.rulesError ?? null;

  const apply = (next: AgentProfile[], agent: string) => {
    const changed = next.find((profile) => profile.id === agent);
    if (changed) set.mutate([{ id: agent, rules: changed.rules }]);
  };

  return (
    <View style={{ gap: 16 }}>
      {own.data && !perAgent ? (
        <Alert
          tone="primary"
          title="Recreate to give its agents rules"
          description={`${record.name}'s VM was made before per-agent profiles and has nowhere to put rules: Recreate it (Agents tab) to give its agents rules.`}
          action={onRecreate ? <Button label="Open Agents" size="sm" variant="secondary" onPress={onRecreate} /> : undefined}
        />
      ) : null}
      {rulesError ? (
        <Alert tone="destructive" title="This sandbox's rules could not be written" description={`${rulesError}. They are written again with the next change and at Start.`} />
      ) : null}
      {set.error ? <Alert tone="destructive" title="Could not change this sandbox's rules" description={errorMessage(set.error)} /> : null}
      {own.error ? <Alert tone="destructive" title="Could not load this sandbox's rules" description={errorMessage(own.error)} /> : null}
      {library.error ? <Alert tone="destructive" title="Could not read the rules library" description={errorMessage(library.error)} /> : null}

      <Section
        title={`Rules${perAgent && library.data ? ` (${chosen.length} of ${names.length})` : perAgent && library.error ? ` (${chosen.length} chosen)` : ""}`}
        action={onManage ? <Button label="Manage rules" size="sm" variant="secondary" onPress={onManage} /> : undefined}
      >
        <Card>
          <HelperText>
            {`Instructions for the agents, from the rules library: each agent gets its own, where it alone reads instructions (Claude Code's rules folder, a block of Codex's ~/.codex/AGENTS.md, Antigravity's GEMINI.md, Pi's APPEND_SYSTEM.md). ${NEXT_SESSION_NOTE}`}
          </HelperText>
          {library.isLoading || own.isLoading ? <Skeleton lines={3} height={16} /> : null}
          {perAgent && library.error ? (
            <View style={{ gap: 4 }}>
              <HelperText>The rules library could not be read, so the rules cannot be changed here until it can. Chosen now:</HelperText>
              {profiles.map((profile) => (
                <HelperText key={profile.id}>{`${agentLabel(profile.id)}: ${profile.rules.join(", ") || "none"}`}</HelperText>
              ))}
            </View>
          ) : perAgent && library.data && names.length === 0 && gone.length === 0 ? (
            <Empty
              title="The rules library is empty"
              description="Import this host's ~/.claude/rules or add rules in the Rules tab."
              action={onManage ? <Button label="Manage rules" size="sm" variant="primary" onPress={onManage} /> : undefined}
            />
          ) : perAgent && library.data ? (
            <ProfileMatrix
              label="Rules of this sandbox"
              names={names}
              columns={profiles.map((profile) => ({ id: profile.id, label: agentLabel(profile.id) }))}
              isOn={(column, name) => (profiles.find((profile) => profile.id === column)?.rules ?? []).includes(name)}
              onCell={(column, name, on) => apply(cellToggled(profiles, column, "rules", name, on, names), column)}
              onColumn={(column, on) => apply(columnSet(profiles, column, "rules", names, on), column)}
              disabled={set.isPending}
              busy={pending ? changingCell(own.data?.profiles ?? [], pending, "rules") : null}
              gone={gone}
              goneDetail="Chosen for this sandbox, but no longer in the rules library: turn it off."
              details={details}
            />
          ) : null}
        </Card>
      </Section>
    </View>
  );
}
