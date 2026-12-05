import { Alert, Badge, Button, Card, Empty, Section, Skeleton, Switch } from "@drungrin/paseo-ui-kit";
import { View } from "react-native";
import type { ListedHost } from "../shared/hosts";
import { errorMessage } from "./format";
import { HelperText, ItemRow } from "./frame";
import { useHostSkills, useSetHostSkills, useSkillsLibrary } from "./host-queries";
import { toggled } from "./library";

/**
 * A sandbox host's skills: a switch per skill of the library, applied at once (its own skills folder,
 * which a running VM sees live). A host made before per-sandbox skills sees the whole library until
 * Recreated. The library itself is the Skills tab of Sandbox hosts.
 */
export function HostSkillsSection({ record, onManage, onRecreate }: { record: ListedHost; onManage?(): void; onRecreate?(): void }) {
  const library = useSkillsLibrary();
  const own = useHostSkills(record.name);
  const set = useSetHostSkills(record.name);

  // Unreadable library (an error from the server, or a failed read over an earlier list kept in the
  // cache): the sandbox's own choice is still known, so it is listed as it is, without switches.
  const unreadable = Boolean(library.error || library.data?.error);
  const names = unreadable ? [] : (library.data?.skills ?? []).map((skill) => skill.name);
  const chosen = set.isPending && set.variables ? set.variables : (own.data?.skills ?? null);
  const legacy = own.data !== undefined && own.data.skills === null;
  const gone = unreadable ? [] : (chosen ?? []).filter((name) => library.data && !names.includes(name));
  const unlisted = unreadable && !legacy ? (chosen ?? []) : [];
  const syncError = set.data?.syncError ?? own.data?.syncError ?? null;

  const turn = (name: string, on: boolean) => {
    if (!chosen) return;
    set.mutate(toggled(chosen, name, on, names));
  };

  return (
    <View style={{ gap: 16 }}>
      {legacy ? (
        <Alert
          tone="primary"
          title="Recreate to choose skills"
          description="This sandbox was made before per-sandbox skills: its VM sees the whole library, live. Recreate it (Agents tab) to give it its own skills folder; it then starts with every skill the library has."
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
        title={`Skills${chosen ? (unreadable ? ` (${chosen.length} chosen)` : ` (${chosen.length} of ${names.length})`) : ""}`}
        action={onManage ? <Button label="Manage library" size="sm" variant="secondary" onPress={onManage} /> : undefined}
      >
        <Card>
          <HelperText>
            Skills are copied from the library into this sandbox's own folder, read-only where its agents read skills. A switch applies at once,
            even while the VM runs.
          </HelperText>
          {library.isLoading || own.isLoading ? <Skeleton lines={3} height={16} /> : null}
          {library.data && !unreadable && names.length === 0 && gone.length === 0 ? (
            <Empty
              title="The skills library is empty"
              description="Add skills from a repository, or import this host's own, in the Skills tab."
              action={onManage ? <Button label="Manage library" size="sm" variant="primary" onPress={onManage} /> : undefined}
            />
          ) : (
            <View role="list" accessibilityLabel="Skills of this sandbox" style={{ gap: 12 }}>
              {names.map((name, index) => {
                const on = legacy || (chosen ?? []).includes(name);
                const applying = set.isPending && (set.variables ?? []).includes(name) !== (own.data?.skills ?? []).includes(name);
                return (
                  <ItemRow
                    key={name}
                    first={index === 0}
                    title={name}
                    monospace
                    badge={applying ? <Badge label="Applying…" tone="primary" /> : on ? <Badge label="On" tone="success" /> : <Badge label="Off" tone="neutral" />}
                    aside={
                      <Switch
                        value={on}
                        disabled={legacy || !chosen || set.isPending}
                        accessibilityLabel={`Use ${name} in this sandbox`}
                        onValueChange={(next) => turn(name, next)}
                      />
                    }
                  />
                );
              })}
              {unlisted.map((name, index) => (
                <ItemRow
                  key={`chosen:${name}`}
                  first={index === 0}
                  title={name}
                  monospace
                  detail="Chosen for this sandbox. The library could not be read, so it cannot be changed here until it can."
                  badge={<Badge label="On" tone="success" />}
                />
              ))}
              {unreadable && !legacy && chosen && chosen.length === 0 ? (
                <HelperText>No skill is chosen for this sandbox.</HelperText>
              ) : null}
              {gone.map((name, index) => (
                <ItemRow
                  key={`gone:${name}`}
                  first={names.length === 0 && index === 0}
                  title={name}
                  monospace
                  detail="Chosen for this sandbox, but no longer in the library."
                  badge={<Badge label="Missing" tone="warning" />}
                  aside={<Button label="Turn off" size="sm" variant="secondary" busy={set.isPending} onPress={() => turn(name, false)} />}
                />
              ))}
            </View>
          )}
        </Card>
      </Section>
    </View>
  );
}
