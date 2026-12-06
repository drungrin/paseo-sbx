import { Alert, Button, Card, Empty, Section, Skeleton } from "@drungrin/paseo-ui-kit";
import { View } from "react-native";
import type { ListedHost } from "../shared/hosts";
import type { AgentProfile } from "../shared/profiles";
import { errorMessage } from "./format";
import { HelperText } from "./frame";
import { useHostSkills, useSetHostSkills, useSkillsLibrary } from "./host-queries";
import { toggled } from "./library";
import { ProfileMatrix } from "./profile-matrix";
import { agentLabel, cellToggled, changingCell, columnSet, NEXT_SESSION_NOTE } from "./profiles";

/** The column of a shared VM: one folder, every agent. */
const SHARED = "shared";

/**
 * A sandbox host's skills: the library in rows, its agents in columns, a switch per cell, applied at
 * once to the sandbox's folders (the agents see them from their next session).
 * - A per-agent VM: one column per agent, each with its own skills.
 * - A shared VM (made before per-agent profiles): one column, every agent the same skills, until a
 *   Recreate gives each agent its own.
 * - A host made before per-sandbox skills sees the whole library until Recreated.
 * The library itself is the Skills tab of Sandbox hosts.
 */
export function HostSkillsSection({ record, onManage, onRecreate }: { record: ListedHost; onManage?(): void; onRecreate?(): void }) {
  const library = useSkillsLibrary();
  const own = useHostSkills(record.name);
  const set = useSetHostSkills(record.name);

  // Unreadable library (an error from the server, or a failed read over an earlier list kept in the
  // cache): the sandbox's own choice is still known, so it is listed as it is, without switches.
  const unreadable = Boolean(library.error || library.data?.error);
  const names = unreadable ? [] : (library.data?.skills ?? []).map((skill) => skill.name);
  const legacy = own.data !== undefined && own.data.skills === null;
  const perAgent = own.data?.skillsMount === "per-agent" && Boolean(own.data.profiles);
  const pending = set.isPending ? set.variables : undefined;

  // What is shown: the recorded choice with the change being applied on top.
  const shared = pending?.skills ?? own.data?.skills ?? null;
  const profiles: AgentProfile[] = (own.data?.profiles ?? []).map((profile) => {
    const changed = pending?.profiles?.find((entry) => entry.id === profile.id);
    return changed ? { ...profile, skills: changed.skills } : profile;
  });
  const chosen = perAgent ? [...new Set(profiles.flatMap((profile) => profile.skills))] : (shared ?? []);
  const gone = unreadable || !library.data ? [] : chosen.filter((name) => !names.includes(name));
  const syncError = set.data?.syncError ?? own.data?.syncError ?? null;

  const columns = perAgent
    ? profiles.map((profile) => ({ id: profile.id, label: agentLabel(profile.id) }))
    : [{ id: SHARED, label: legacy ? "Every agent (whole library)" : "Every agent" }];
  const isOn = (column: string, name: string) =>
    legacy ? true : column === SHARED ? (shared ?? []).includes(name) : (profiles.find((profile) => profile.id === column)?.skills ?? []).includes(name);
  const applyProfiles = (next: AgentProfile[], agent: string) => {
    const changed = next.find((profile) => profile.id === agent);
    if (changed) set.mutate({ profiles: [{ id: agent, skills: changed.skills }] });
  };
  const onCell = (column: string, name: string, on: boolean) => {
    if (legacy || !own.data) return;
    if (column === SHARED) set.mutate({ skills: toggled(shared ?? [], name, on, names) });
    else applyProfiles(cellToggled(profiles, column, "skills", name, on, names), column);
  };
  const onColumn = (column: string, on: boolean) => {
    if (legacy || !own.data) return;
    if (column === SHARED) set.mutate({ skills: on ? [...names] : [] });
    else applyProfiles(columnSet(profiles, column, "skills", names, on), column);
  };
  const busyCell = (() => {
    if (!pending) return null;
    if (pending.skills) {
      const before = own.data?.skills ?? [];
      const name = [...pending.skills.filter((entry) => !before.includes(entry)), ...before.filter((entry) => !pending.skills!.includes(entry))];
      return name.length === 1 ? `${SHARED}:${name[0]}` : null;
    }
    return changingCell(own.data?.profiles ?? [], pending.profiles, "skills");
  })();

  return (
    <View style={{ gap: 16 }}>
      {legacy ? (
        <Alert
          tone="primary"
          title="Recreate to choose skills"
          description="This sandbox was made before per-sandbox skills: its VM sees the whole library, live. Recreate it (Agents tab) to give each agent its own skills; each starts with every skill the library has."
          action={onRecreate ? <Button label="Open Agents" size="sm" variant="secondary" onPress={onRecreate} /> : undefined}
        />
      ) : own.data && !perAgent ? (
        <Alert
          tone="primary"
          title="One set of skills for every agent"
          description="This sandbox's VM was made before per-agent profiles: its agents share one skills folder. A Recreate (Agents tab) gives each agent its own, starting from these."
          action={onRecreate ? <Button label="Open Agents" size="sm" variant="secondary" onPress={onRecreate} /> : undefined}
        />
      ) : null}
      {syncError ? (
        <Alert tone="destructive" title="This sandbox's skills could not be refreshed" description={`${syncError}. They are refreshed again with the next change and at Start.`} />
      ) : null}
      {set.error ? <Alert tone="destructive" title="Could not change this sandbox's skills" description={errorMessage(set.error)} /> : null}
      {own.error ? <Alert tone="destructive" title="Could not load this sandbox's skills" description={errorMessage(own.error)} /> : null}
      {library.error || library.data?.error ? (
        <Alert
          tone="destructive"
          title="Could not read the skills library"
          description={library.error ? errorMessage(library.error) : (library.data?.error ?? undefined)}
        />
      ) : null}

      <Section
        title={`Skills${own.data && !legacy ? (unreadable ? ` (${chosen.length} chosen)` : ` (${chosen.length} of ${names.length})`) : ""}`}
        action={onManage ? <Button label="Manage library" size="sm" variant="secondary" onPress={onManage} /> : undefined}
      >
        <Card>
          <HelperText>
            {perAgent
              ? `Each agent gets copies of its own skills, read-only where it alone reads skills. ${NEXT_SESSION_NOTE}`
              : `Skills are copied from the library into this sandbox's folder, read-only where its agents read skills. ${NEXT_SESSION_NOTE}`}
          </HelperText>
          {library.isLoading || own.isLoading ? <Skeleton lines={3} height={16} /> : null}
          {unreadable && own.data && !legacy ? (
            <View style={{ gap: 4 }}>
              <HelperText>The library could not be read, so the skills cannot be changed here until it can. Chosen now:</HelperText>
              {perAgent
                ? profiles.map((profile) => <HelperText key={profile.id}>{`${agentLabel(profile.id)}: ${profile.skills.join(", ") || "none"}`}</HelperText>)
                : <HelperText>{(shared ?? []).join(", ") || "No skill is chosen for this sandbox."}</HelperText>}
            </View>
          ) : library.data && !unreadable && names.length === 0 && gone.length === 0 ? (
            <Empty
              title="The skills library is empty"
              description="Add skills from a repository, or import this host's own, in the Skills tab."
              action={onManage ? <Button label="Manage library" size="sm" variant="primary" onPress={onManage} /> : undefined}
            />
          ) : own.data && library.data && !unreadable ? (
            <ProfileMatrix
              label="Skills of this sandbox"
              names={names}
              columns={columns}
              isOn={isOn}
              onCell={onCell}
              onColumn={legacy ? undefined : onColumn}
              disabled={legacy || set.isPending}
              busy={busyCell}
              gone={gone}
              goneDetail="Chosen for this sandbox, but no longer in the library: turn it off."
            />
          ) : null}
        </Card>
      </Section>
    </View>
  );
}
