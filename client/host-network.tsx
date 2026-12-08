import { Alert, Badge, Button, Card, Disclosure, Empty, Field, Input, Section } from "@drungrin/paseo-ui-kit";
import { useSettings } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import { repositoryRoot, type ListedHost } from "../shared/hosts";
import { NETWORK_RULE as RULE, sandboxSettings } from "../shared/settings";
import { errorMessage } from "./format";
import { Actions, Divider, HelperText, ItemRow } from "./frame";
import { useCheckHostAccess, useHostNetwork, useRepositoryRules } from "./host-queries";
import { projectRules } from "./work-projects";

const SOURCE_LABEL = {
  kit: "Agent kit",
  gateway: "Host gateway (old host)",
  front: "Host front",
  endpoint: "Agent endpoint",
  repository: "Repository",
} as const;

/**
 * A sandbox host's network policy: allowed destinations (kit + repository), blocked attempts with
 * one-click Allow, and a destination access tester.
 */
export function HostNetworkSection({ record }: { record: ListedHost }) {
  const network = useHostNetwork(record.name);
  const repository = useRepositoryRules(record.repository);
  const check = useCheckHostAccess();
  const [newRule, setNewRule] = useState("");
  const [target, setTarget] = useState("");

  const rules = repository.rules;
  const settings = useSettings(sandboxSettings);
  // A work-folder host also gets its project's other repositories' rules: shown with where they come from.
  const fromProject = settings.status === "ready" ? projectRules(record, settings.values.hostNetwork, rules) : [];
  const fromProjectSet = new Set(fromProject.map((rule) => rule.resource));
  const pending = repository.save.isPending;
  const applyError = network.data?.applyError ?? null;
  const applied = new Set((network.data?.rules ?? []).map((rule) => rule.resource));
  const systemRules = (network.data?.rules ?? []).filter((rule) => rule.source !== "repository");
  const leftover = (network.data?.rules ?? []).filter((rule) => rule.source === "repository" && !rules.includes(rule.resource) && !fromProjectSet.has(rule.resource));
  const blocked = network.data?.blocked ?? [];

  const add = (rule: string, fromField: boolean) => {
    const trimmed = rule.trim();
    if (!RULE.test(trimmed) || rules.includes(trimmed)) return;
    repository.save.mutate([...rules, trimmed], {
      onSuccess: fromField ? () => setNewRule("") : undefined,
      onSettled: () => check.reset(),
    });
  };
  const remove = (rule: string) =>
    repository.save.mutate(
      rules.filter((item) => item !== rule),
      { onSettled: () => check.reset() },
    );

  const newRuleError = newRule.trim() !== "" && !RULE.test(newRule.trim()) ? "No spaces, commas, or leading '-'." : null;

  return (
    <View style={{ gap: 16 }}>
      {applyError ? (
        <Alert
          tone="destructive"
          title="Repository rules could not be applied"
          description={`${applyError}. They will be retried on the next change.`}
        />
      ) : null}
      {repository.save.error ? (
        <Alert tone="destructive" title="Could not save rule" description={errorMessage(repository.save.error)} />
      ) : null}
      {network.error ? (
        <Alert tone="destructive" title="Could not load network policy" description={errorMessage(network.error)} />
      ) : null}

      <Section title="Allowed destinations">
        <Card>
          <HelperText>
            Outbound traffic is blocked by default. Repository rules apply to every sandbox of{" "}
            {record.repository ? repositoryRoot(record.repository) : record.source}
            {record.mode === "work" ? "; this work-folder sandbox also gets the rules of its project's other repositories, changed in their own sandboxes." : "."}
          </HelperText>

          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8, flexWrap: "wrap" }}>
            <View style={{ flex: 1, minWidth: 220 }}>
              <Field
                label="Allow a destination"
                hint="host, host:port, or wildcard such as *.npmjs.org"
                error={newRuleError}
              >
                <Input
                  value={newRule}
                  onChangeText={setNewRule}
                  accessibilityLabel="Allow a destination"
                  placeholder="registry.npmjs.org:443"
                  monospace
                  invalid={Boolean(newRuleError)}
                  onSubmitEditing={() => add(newRule, true)}
                />
              </Field>
            </View>
            <Button
              label="Allow"
              busyLabel="Saving…"
              variant="primary"
              busy={pending}
              disabled={!RULE.test(newRule.trim())}
              onPress={() => add(newRule, true)}
            />
          </View>

          {rules.length > 0 || fromProject.length > 0 || leftover.length > 0 || systemRules.length > 0 ? <Divider /> : null}

          <View role="list" accessibilityLabel="Allowed network rules" style={{ gap: 12 }}>
            {rules.map((rule, index) => (
              <ItemRow
                key={`repository:${rule}`}
                first={index === 0}
                title={rule}
                monospace
                badge={
                  <Badge
                    label={applied.has(rule) ? "Repository" : applyError ? "Not applied" : "Applying…"}
                    tone={applied.has(rule) ? "primary" : applyError ? "destructive" : "warning"}
                  />
                }
                aside={
                  <Button
                    label="Remove"
                    size="sm"
                    variant="secondary"
                    busy={pending}
                    onPress={() => remove(rule)}
                  />
                }
              />
            ))}
            {fromProject.map((rule, index) => (
              <ItemRow
                key={`project:${rule.resource}`}
                first={rules.length === 0 && index === 0}
                title={rule.resource}
                monospace
                badge={
                  <Badge
                    label={applied.has(rule.resource) ? `Repository ${rule.repo}` : applyError ? "Not applied" : "Applying…"}
                    tone={applied.has(rule.resource) ? "primary" : applyError ? "destructive" : "warning"}
                  />
                }
              />
            ))}
            {leftover.map((rule, index) => (
              <ItemRow
                key={`leftover:${rule.resource}`}
                first={rules.length === 0 && fromProject.length === 0 && index === 0}
                title={rule.resource}
                monospace
                badge={<Badge label={applyError ? "Still allowed" : "Removing…"} tone="warning" />}
              />
            ))}
            {systemRules.map((rule, index) => (
              <ItemRow
                key={`${rule.source}:${rule.resource}`}
                first={rules.length === 0 && fromProject.length === 0 && leftover.length === 0 && index === 0}
                title={rule.resource}
                monospace
                badge={<Badge label={SOURCE_LABEL[rule.source]} tone="neutral" />}
              />
            ))}
          </View>
        </Card>
      </Section>

      <Section title={`Blocked attempts${blocked.length > 0 ? ` (${blocked.length})` : ""}`}>
        <Card>
          {network.data && blocked.length === 0 ? (
            <Empty title="Nothing blocked" description="No outbound connections have been refused for this sandbox." />
          ) : (
            <View role="list" accessibilityLabel="Blocked destinations" style={{ gap: 12 }}>
              {blocked.map((entry, index) => {
                const alreadyAllowed = rules.includes(entry.host) || fromProjectSet.has(entry.host) || applied.has(entry.host);
                return (
                  <ItemRow
                    key={entry.host}
                    first={index === 0}
                    title={entry.host}
                    monospace
                    detail={`${entry.count} ${entry.count === 1 ? "attempt" : "attempts"}${entry.lastSeen ? ` · last ${new Date(entry.lastSeen).toLocaleString()}` : ""}`}
                    aside={
                      alreadyAllowed ? (
                        <Badge label="Allowed" tone="success" />
                      ) : (
                        <Button
                          label="Allow"
                          size="sm"
                          variant="secondary"
                          busy={pending}
                          onPress={() => add(entry.host, false)}
                        />
                      )
                    }
                  />
                );
              })}
            </View>
          )}
        </Card>
      </Section>

      <Card>
        <Disclosure title="Test destination access" summary="Check if a host or URL is allowed">
          <View style={{ gap: 10 }}>
            <Field label="Destination" hint="A host, host:port, or URL as the sandbox would reach it.">
              <Input
                value={target}
                onChangeText={(value) => {
                  setTarget(value);
                  check.reset();
                }}
                accessibilityLabel="Destination to test"
                placeholder="example.com:443"
                monospace
                onSubmitEditing={() => RULE.test(target.trim()) && check.mutate({ name: record.name, target: target.trim() })}
              />
            </Field>
            <Actions>
              <Button
                label="Check access"
                busyLabel="Checking…"
                size="sm"
                variant="secondary"
                busy={check.isPending}
                disabled={!RULE.test(target.trim())}
                onPress={() => check.mutate({ name: record.name, target: target.trim() })}
              />
            </Actions>
            {check.data ? (
              <Alert
                tone={check.data.allowed ? "success" : "destructive"}
                title={check.data.allowed ? `Allowed: ${check.data.target}` : `Blocked: ${check.data.target}`}
                description={check.data.allowed ? undefined : check.data.reason}
              />
            ) : null}
            {check.error ? (
              <Alert tone="destructive" title="Check failed" description={errorMessage(check.error)} />
            ) : null}
          </View>
        </Disclosure>
      </Card>
    </View>
  );
}
