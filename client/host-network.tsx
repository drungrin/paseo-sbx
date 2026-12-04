import { useState } from "react";
import { Text } from "react-native";
import { repositoryRoot, type ListedHost } from "../shared/hosts";
import { NETWORK_RULE as RULE } from "../shared/settings";
import { baseName, errorMessage } from "./format";
import { Actions, Button, Field, ListRow, Note, Section, text, type Theme } from "./kit";
import { useCheckHostAccess, useHostNetwork, useRepositoryRules } from "./host-queries";

const SOURCE_LABEL = { kit: "Agent kit", gateway: "Claude gateway", kubernetes: "Kubernetes front", repository: "Repository" } as const;

/**
 * A sandbox host's network: what it may reach (the kit's rules, the Claude gateway, the rules of
 * its repository, which are edited here and reach every sandbox host of that repository), a check
 * of one destination, and what it tried to reach and was refused, each with Allow.
 */
export function HostNetworkSection({ record, theme, onClose }: { record: ListedHost; theme: Theme; onClose(): void }) {
  const network = useHostNetwork(record.name);
  const repository = useRepositoryRules(record.repository);
  const check = useCheckHostAccess();
  const [newRule, setNewRule] = useState("");
  const [target, setTarget] = useState("");
  const rules = repository.rules;
  const pending = repository.save.isPending;

  // Only an add from the field clears it: Allow on a blocked destination leaves what is typed.
  const add = (rule: string, fromField: boolean) => {
    const trimmed = rule.trim();
    if (!RULE.test(trimmed) || rules.includes(trimmed)) return;
    repository.save.mutate([...rules, trimmed], { onSuccess: fromField ? () => setNewRule("") : undefined, onSettled: () => check.reset() });
  };
  const applyError = network.data?.applyError ?? null;
  const remove = (rule: string) => repository.save.mutate(rules.filter((item) => item !== rule), { onSettled: () => check.reset() });
  const applied = new Set((network.data?.rules ?? []).map((rule) => rule.resource));
  // Removed from the repository but still in the sandbox: until it is gone there, it still lets traffic out.
  const leftover = (network.data?.rules ?? []).filter((rule) => rule.source === "repository" && !rules.includes(rule.resource));

  return (
    <Section
      title={`Network · ${baseName(record.source)}/${record.branch}`}
      aside={<Button label="Close" small kind="quiet" onPress={onClose} theme={theme} />}
      theme={theme}
    >
      <Note theme={theme}>
        Everything is blocked except the rules below. Repository rules apply to every sandbox host of{" "}
        {record.repository ? repositoryRoot(record.repository) : record.source}, from any of its worktrees.
      </Note>

      {applyError ? (
        <Note tone="danger" theme={theme}>
          The repository's rules could not be applied to this sandbox: {applyError}. They are tried again with the next change.
        </Note>
      ) : null}

      {(network.data?.rules ?? [])
        .filter((rule) => rule.source !== "repository")
        .map((rule, index) => (
          <ListRow key={`${rule.source}:${rule.resource}`} first={index === 0} title={rule.resource} detail={SOURCE_LABEL[rule.source]} monospace theme={theme} />
        ))}
      {rules.map((rule) => (
        <ListRow
          key={`repository:${rule}`}
          title={rule}
          detail={applied.has(rule) ? "Repository" : applyError ? `Repository · not applied: ${applyError}` : "Repository · applying…"}
          monospace
          aside={<Button label="Remove" small busy={pending} onPress={() => remove(rule)} theme={theme} />}
          theme={theme}
        />
      ))}
      {leftover.map((rule) => (
        <ListRow
          key={`leftover:${rule.resource}`}
          title={rule.resource}
          detail={applyError ? "Repository · removed, still allowed" : "Repository · removing…"}
          monospace
          theme={theme}
        />
      ))}
      <Field
        label="Allow a destination"
        hint="host, host:port or a pattern such as *.npmjs.org"
        error={newRule.trim() !== "" && !RULE.test(newRule.trim()) ? "No spaces or commas, and no leading -." : null}
        value={newRule}
        onChangeText={setNewRule}
        onSubmit={() => add(newRule, true)}
        placeholder="registry.npmjs.org:443"
        monospace
        theme={theme}
      />
      <Actions>
        <Button label="Allow" small busy={pending} disabled={!RULE.test(newRule.trim())} onPress={() => add(newRule, true)} theme={theme} />
      </Actions>
      {repository.save.error ? <Note tone="danger" theme={theme}>{errorMessage(repository.save.error)}</Note> : null}

      <Field
        label="Test access"
        hint="A host, host:port or URL, as the sandbox would reach it."
        value={target}
        onChangeText={(value) => {
          setTarget(value);
          check.reset();
        }}
        onSubmit={() => RULE.test(target.trim()) && check.mutate({ name: record.name, target: target.trim() })}
        placeholder="example.com:443"
        monospace
        theme={theme}
      />
      <Actions>
        <Button
          label="Check"
          small
          busy={check.isPending}
          disabled={!RULE.test(target.trim())}
          onPress={() => check.mutate({ name: record.name, target: target.trim() })}
          theme={theme}
        />
      </Actions>
      {check.data ? (
        <Note tone={check.data.allowed ? "success" : "danger"} theme={theme}>
          {check.data.target}: {check.data.allowed ? "allowed" : `blocked (${check.data.reason})`}
        </Note>
      ) : null}
      {check.error ? <Note tone="danger" theme={theme}>{errorMessage(check.error)}</Note> : null}

      <Text style={text(theme, 13, "600")}>Blocked</Text>
      {network.data && network.data.blocked.length === 0 ? <Note theme={theme}>Nothing blocked so far.</Note> : null}
      {(network.data?.blocked ?? []).map((entry, index) => (
        <ListRow
          key={entry.host}
          first={index === 0}
          title={entry.host}
          detail={`${entry.count} ${entry.count === 1 ? "attempt" : "attempts"}${entry.lastSeen ? ` · last ${new Date(entry.lastSeen).toLocaleString()}` : ""}`}
          monospace
          aside={
            rules.includes(entry.host) || applied.has(entry.host) ? (
              <Note theme={theme}>Allowed now</Note>
            ) : (
              <Button label="Allow" small busy={pending} onPress={() => add(entry.host, false)} theme={theme} />
            )
          }
          theme={theme}
        />
      ))}
      {network.error ? <Note tone="danger" theme={theme}>{errorMessage(network.error)}</Note> : null}
    </Section>
  );
}
