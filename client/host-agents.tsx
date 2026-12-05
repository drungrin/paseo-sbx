import { Alert, Button, Card, Dialog, Disclosure, useKitTokens } from "@drungrin/paseo-ui-kit";
import { useState } from "react";
import { Text, View } from "react-native";
import { mixCredentialConflict } from "../shared/catalog";
import type { HostRecord } from "../shared/hosts";
import { accessPayload, accessProblem, chosenModes, preloadDrafts, withoutTokens, type AccessDrafts } from "./agent-access";
import { badKey, ownSecretsAdvice, typedSecrets, type ChosenModes } from "./agent-credentials";
import { AgentPicker } from "./agent-picker";
import { errorMessage, recreatable, startingMix } from "./format";
import { Actions, Divider, HelperText } from "./frame";
import { KubernetesPicker, useSandboxKubernetes } from "./host-kubernetes";
import { useAgentCredentials, useHostSecrets, useRecreateHost } from "./host-queries";
import { mountDrafts, mountsInvalid, recreateMounts, type MountDraft } from "./mount-drafts";
import { DIRECT_RISK, ExtraFolders, MODE_TEXT } from "./workspace-folders";

function ownAdvice(own: readonly string[], mix: readonly string[], modes: ChosenModes): string {
  const { onCards, others } = ownSecretsAdvice(own, mix, modes);
  return [
    onCards.length > 0 ? ` Enter ${onCards.join(" and ")} again on its agent card to keep it.` : "",
    others.length > 0 ? ` Store ${others.join(", ")} again in Secrets after recreating.` : "",
  ].join("");
}

/**
 * A sandbox host's agents & recreate flow: pick agents, optional per-sandbox keys and Kubernetes
 * context, then confirm Recreate in a clear dialog showing what is preserved vs. discarded.
 */
export function HostAgentsSection({ record, compact = false }: { record: HostRecord; compact?: boolean }) {
  const tokens = useKitTokens();
  const credentials = useAgentCredentials();
  const known = credentials.isError ? "failed" : credentials.data;
  const secrets = useHostSecrets(record.name);
  const recreate = useRecreateHost();
  const kubernetes = useSandboxKubernetes(record.name, record.kubeAccess);
  const [mix, setMix] = useState<string[]>(() => startingMix(record));
  const [keys, setKeys] = useState<Record<string, string>>({});
  // Starts from the recorded access: each agent's mode, an endpoint's URL and options, never a token.
  const [drafts, setDrafts] = useState<AccessDrafts>(() => preloadDrafts(record.access));
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Starts from the recorded extra folders; sent only when changed (the server checks the recorded ones again).
  const [extras, setExtras] = useState<MountDraft[]>(() => mountDrafts(record.mounts));
  const direct = record.mode === "direct";

  const modes = chosenModes(mix, known, drafts);
  const endpoints = record.access.filter((entry) => entry.mode === "endpoint");
  const blocker =
    mixCredentialConflict(mix) ??
    (mix.length === 0 ? "Select at least one agent." : null) ??
    accessProblem(mix, known, drafts, record.access) ??
    (badKey(mix, keys, modes) ? "An agent key is not a single line." : null) ??
    (mountsInvalid(extras) ? "Check the additional folders." : null) ??
    (!recreatable(record) ? "This sandbox is no longer ready to recreate." : null) ??
    (!kubernetes.ready ? "Check the sandbox's Kubernetes selection or wait for its settings to finish loading." : null);
  const ready = blocker === null;
  const own = secrets.data?.sandbox ?? [];

  function submit() {
    if (!ready || recreate.isPending) return;
    const typed = typedSecrets(mix, keys, modes);
    const access = accessPayload(mix, known, drafts, record.access);
    const mounts = recreateMounts(extras, record.mounts);
    setConfirmOpen(false);
    recreate.mutate(
      {
        name: record.name,
        agents: mix,
        kubeAccess: kubernetes.grant,
        ...(typed.length > 0 ? { secrets: typed } : {}),
        ...(Object.keys(access).length > 0 ? { access } : {}),
        ...(mounts ? { mounts } : {}),
      },
      {
        onSuccess: () => {
          setKeys({});
          setDrafts((current) => withoutTokens(current));
        },
      },
    );
  }

  return (
    <Card>
      <HelperText>
        {direct
          ? "Agents are baked into the VM at creation. Recreate rebuilds the VM with the agents and additional folders selected below at the current release versions, over the same folder, keeping this host's name and port."
          : "Agents are baked into the VM at creation. Recreate rebuilds the VM with the agents and additional folders selected below at the current release versions while keeping this host's name, port, branch and staging clone."}
      </HelperText>
      <HelperText>{`Workspace mode: ${MODE_TEXT[record.mode].short} (fixed for this sandbox; create a new one to change it).`}</HelperText>

      {endpoints.length > 0 ? (
        <HelperText>
          The agents start from their recorded access. An HTTPS endpoint's token is asked for again (sbx drops it with the VM); a token kept on this host for an endpoint is reused by the server as long as its URL stays the same.
        </HelperText>
      ) : null}

      <AgentPicker
        mix={mix}
        onMix={setMix}
        keys={keys}
        onKeys={setKeys}
        drafts={drafts}
        onDrafts={setDrafts}
        recorded={record.access}
        credentials={known}
      />

      <Divider />
      <ExtraFolders
        drafts={extras}
        onDrafts={setExtras}
        compact={compact}
        disabled={recreate.isPending}
        workspace={{ mode: record.mode, root: record.source, repository: record.repository }}
      />
      {direct ? <HelperText tone="warning">{DIRECT_RISK}</HelperText> : null}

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
      {blocker && !recreate.isPending ? <HelperText>{blocker}</HelperText> : null}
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
                direct
                  ? "• Anything inside the VM outside your folder and the additional folders (installed packages, files in the VM's home)."
                  : "• Uncommitted changes inside the VM (existing commits are captured into the staging clone first).",
                "• Agents and chat history inside this sandbox.",
                own.length > 0
                  ? `• Sandbox-only secrets: ${own.join(", ")}.${ownAdvice(own, mix, modes)}`
                  : secrets.data
                    ? "• Sandbox-only secrets (none stored)."
                    : "• Any sandbox-only secrets.",
                ...(endpoints.some((entry) => entry.token === "sbx") ? ["• HTTPS endpoint tokens kept by sbx (given again on the agent cards)."] : []),
              ].join("\n")}
            </HelperText>
          </View>
          <View style={{ gap: 4 }}>
            <Text style={{ color: tokens.tones.success.text, fontSize: 13, fontWeight: "600" }}>What is kept & restored</Text>
            <HelperText>
              {`${direct ? "Your folder and the additional folders (on this host, mounted again)" : "Committed work in the staging clone, the additional folders (on this host, mounted again)"}, published loopback ports, its own MCP servers and skills, network rules, the Host gateway (when Claude is selected), and endpoint tokens kept on this host for an unchanged URL.`}
            </HelperText>
          </View>
        </View>
      </Dialog>
    </Card>
  );
}
