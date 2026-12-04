import { Alert, Button, Card, Dialog, Disclosure, useKitTokens } from "@drungrin/paseo-ui-kit";
import { useState } from "react";
import { Text, View } from "react-native";
import { mixCredentialConflict } from "../shared/catalog";
import type { HostRecord } from "../shared/hosts";
import { badKey, claudeBlocked, ownSecretsAdvice, typedSecrets, type AgentCredentials } from "./agent-credentials";
import { AgentPicker } from "./agent-picker";
import { errorMessage, recreatable, startingMix } from "./format";
import { Actions, Divider, HelperText } from "./frame";
import { KubernetesPicker, useSandboxKubernetes } from "./host-kubernetes";
import { useAgentCredentials, useHostSecrets, useRecreateHost } from "./host-queries";

function ownAdvice(own: readonly string[], mix: readonly string[], known: AgentCredentials | undefined): string {
  const { onCards, others } = ownSecretsAdvice(own, mix, known);
  return [
    onCards.length > 0 ? ` Enter ${onCards.join(" and ")} again on its agent card to keep it.` : "",
    others.length > 0 ? ` Store ${others.join(", ")} again in Secrets after recreating.` : "",
  ].join("");
}

/**
 * A sandbox host's agents & recreate flow: pick agents, optional per-sandbox keys and Kubernetes
 * context, then confirm Recreate in a clear dialog showing what is preserved vs. discarded.
 */
export function HostAgentsSection({ record }: { record: HostRecord }) {
  const tokens = useKitTokens();
  const credentials = useAgentCredentials();
  const known = credentials.isError ? "failed" : credentials.data;
  const secrets = useHostSecrets(record.name);
  const recreate = useRecreateHost();
  const kubernetes = useSandboxKubernetes(record.name, record.kubeAccess);
  const [mix, setMix] = useState<string[]>(() => startingMix(record));
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [confirmOpen, setConfirmOpen] = useState(false);

  const blocker =
    mixCredentialConflict(mix) ??
    (mix.length === 0 ? "Select at least one agent." : null) ??
    (claudeBlocked(mix, known) ? "Claude's gateway settings could not be read. Check the Claude Code card for details." : null) ??
    (badKey(mix, known, keys) ? "An agent key is not a single line." : null) ??
    (!recreatable(record) ? "This sandbox is no longer ready to recreate." : null) ??
    (!kubernetes.ready ? "Check the sandbox's Kubernetes selection or wait for its settings to finish loading." : null);
  const ready = blocker === null;
  const own = secrets.data?.sandbox ?? [];

  function submit() {
    if (!ready || recreate.isPending) return;
    const typed = typedSecrets(mix, known, keys);
    setConfirmOpen(false);
    recreate.mutate(
      { name: record.name, agents: mix, kubeAccess: kubernetes.grant, ...(typed.length > 0 ? { secrets: typed } : {}) },
      { onSuccess: () => setKeys({}) },
    );
  }

  return (
    <Card>
      <HelperText>
        Agents are baked into the VM at creation. Recreate rebuilds the VM with the agents selected below at the current release versions while keeping this host's name, port, branch and staging clone.
      </HelperText>

      <AgentPicker mix={mix} onMix={setMix} keys={keys} onKeys={setKeys} credentials={known} />

      {kubernetes.available ? (
        <Disclosure
          title="Kubernetes after Recreate"
          summary={kubernetes.selected ? `Context: ${kubernetes.selected}` : "Off"}
          defaultOpen={Boolean(record.kubeAccess)}
        >
          <KubernetesPicker selection={kubernetes} />
        </Disclosure>
      ) : record.kubeAccess ? (
        <Alert
          tone="warning"
          title="Kubernetes is disabled in settings"
          description="Recreating now will remove this sandbox's Kubernetes selection."
        />
      ) : null}

      {record.state === "failed" && !record.recreating ? (
        <Alert
          tone="warning"
          title="Cannot recreate this host"
          description="This host failed while being created or removed. Remove it first, then create a new one."
        />
      ) : null}

      {secrets.error ? (
        <Alert tone="warning" title="Could not list sandbox secrets" description={errorMessage(secrets.error)} />
      ) : null}

      {recreate.error ? (
        <Alert tone="destructive" title="Recreate failed" description={errorMessage(recreate.error)} />
      ) : null}

      <Divider />
      <Actions>
        <Button
          label="Recreate VM…"
          busyLabel="Recreating…"
          variant="primary"
          disabled={!ready}
          busy={recreate.isPending}
          onPress={() => setConfirmOpen(true)}
        />
      </Actions>

      <Dialog
        visible={confirmOpen}
        title="Recreate sandbox VM?"
        onClose={() => setConfirmOpen(false)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setConfirmOpen(false)} />
            <Button label="Recreate VM" variant="danger" disabled={!ready} onPress={submit} />
          </>
        }
      >
        <View style={{ gap: 10 }}>
          {blocker ? <Alert tone="warning" title="Cannot recreate yet" description={blocker} /> : null}
          <View style={{ gap: 4 }}>
            <Text style={{ color: tokens.tones.destructive.text, fontSize: 13, fontWeight: "600" }}>What will be lost</Text>
            <HelperText>
              {[
                "• Uncommitted changes inside the VM (existing commits are captured into the staging clone first).",
                "• Agents and chat history inside this sandbox.",
                own.length > 0
                  ? `• Sandbox-only secrets: ${own.join(", ")}.${ownAdvice(own, mix, known)}`
                  : secrets.data
                    ? "• Sandbox-only secrets (none stored)."
                    : "• Any sandbox-only secrets.",
              ].join("\n")}
            </HelperText>
          </View>
          <View style={{ gap: 4 }}>
            <Text style={{ color: tokens.tones.success.text, fontSize: 13, fontWeight: "600" }}>What is kept & restored</Text>
            <HelperText>
              Committed work in the staging clone, published loopback ports, repository MCP servers, network rules, and the Claude gateway (when Claude is selected).
            </HelperText>
          </View>
        </View>
      </Dialog>
    </Card>
  );
}
