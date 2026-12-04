import { useState } from "react";
import { Text } from "react-native";
import type { HostRecord } from "../shared/hosts";
import { badKey, claudeBlocked, ownSecretsAdvice, typedSecrets, type AgentCredentials } from "./agent-credentials";
import { AgentPicker } from "./agent-picker";
import { baseName, errorMessage, recreatable, startingMix } from "./format";
import { useAgentCredentials, useHostSecrets, useRecreateHost } from "./host-queries";
import { KubernetesPicker, useSandboxKubernetes } from "./host-kubernetes";
import { Actions, Button, ConfirmButton, Note, Section, text, type Theme } from "./kit";

/** How to keep a host's own secrets through Recreate: an agent's key on its card, the others in Secrets after. */
function ownAdvice(own: readonly string[], mix: readonly string[], known: AgentCredentials | undefined): string {
  const { onCards, others } = ownSecretsAdvice(own, mix, known);
  return [
    onCards.length > 0 ? ` Type ${onCards.join(" and ")} again on its agent's card to keep it.` : "",
    others.length > 0 ? ` Store ${others.join(", ")} again in Secrets once it is recreated.` : "",
  ].join("");
}

/**
 * A sandbox host's agents, to change with Recreate: the same cards as New sandbox workspace, keys
 * for this sandbox, and what Recreate loses. It also takes the catalog's newer versions, and moves an
 * old-base host to the `shell` workload.
 */
export function HostAgentsSection({ record, theme, onClose }: { record: HostRecord; theme: Theme; onClose(): void }) {
  const credentials = useAgentCredentials();
  const known = credentials.isError ? "failed" : credentials.data;
  const secrets = useHostSecrets(record.name);
  const recreate = useRecreateHost();
  const kubernetes = useSandboxKubernetes(record.name, record.kubeAccess);
  const [mix, setMix] = useState<string[]>(() => startingMix(record));
  const [keys, setKeys] = useState<Record<string, string>>({});
  const ready = mix.length > 0 && !claudeBlocked(mix, known) && !badKey(mix, known, keys) && recreatable(record) && kubernetes.ready;
  const own = secrets.data?.sandbox ?? [];

  function submit() {
    if (!ready || recreate.isPending) return;
    const typed = typedSecrets(mix, known, keys);
    recreate.mutate(
      { name: record.name, agents: mix, kubeAccess: kubernetes.grant, ...(typed.length > 0 ? { secrets: typed } : {}) },
      { onSuccess: () => setKeys({}) },
    );
  }

  return (
    <Section
      title={`Agents · ${baseName(record.source)}/${record.branch}`}
      aside={<Button label="Close" small kind="quiet" onPress={onClose} theme={theme} />}
      theme={theme}
    >
      <Note theme={theme}>
        A host's agents are fixed when its VM is made. Recreate makes the VM again with the agents chosen here, at this release's
        versions, keeping the host's name, port, branch and staging clone. Your repository's choice for new sandboxes does not
        change.
      </Note>
      <AgentPicker mix={mix} onMix={setMix} keys={keys} onKeys={setKeys} credentials={known} theme={theme} />
      {kubernetes.available ? (
        <Section title="Kubernetes after Recreate" theme={theme}>
          <KubernetesPicker selection={kubernetes} theme={theme} />
        </Section>
      ) : record.kubeAccess ? (
        <Note tone="warning" theme={theme}>Kubernetes is off in the plugin settings. Recreate now removes this sandbox's Kubernetes selection.</Note>
      ) : null}
      <Text style={text(theme, 13, "600")}>Recreate loses</Text>
      <Note theme={theme}>
        {[
          "• Uncommitted work in the VM. Its commits come into the staging clone first; if a branch there moved apart from the VM's, nothing changes.",
          "• B's agents and their history.",
          own.length > 0
            ? `• This host's own secrets: ${own.join(", ")}.${ownAdvice(own, mix, known)}`
            : secrets.data
              ? "• This host's own secrets: it has none."
              : "• This host's own secrets, if it has any.",
        ].join("\n")}
      </Note>
      <Note theme={theme}>
        Made again for the new VM: the Claude gateway (with Claude), the repository's MCP servers and network rules, and the ports
        published on this host.
      </Note>
      {record.state === "failed" && !record.recreating ? (
        <Note tone="warning" theme={theme}>This host failed while being created or removed: Remove it, then create it again.</Note>
      ) : null}
      {secrets.error ? <Note tone="warning" theme={theme}>{`This host's secrets could not be listed: ${errorMessage(secrets.error)}`}</Note> : null}
      <Actions>
        <ConfirmButton
          label="Recreate"
          confirmLabel="Recreate: lose the above"
          disabled={!ready}
          busy={recreate.isPending}
          onConfirm={submit}
          theme={theme}
        />
      </Actions>
      {recreate.error ? <Note tone="danger" theme={theme}>{errorMessage(recreate.error)}</Note> : null}
    </Section>
  );
}
