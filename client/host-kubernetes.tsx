import { useSettings } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import type { KubeAccess, ListedHost } from "../shared/hosts";
import { sandboxSettings } from "../shared/settings";
import { errorMessage } from "./format";
import { useKubeContexts } from "./host-queries";
import { Actions, Button, Choice, Note, Section, Toggle, type Theme } from "./kit";
import { adminsOf, adminWarning, contextLine, contextProblem, KUBE_CROSSES } from "./kube-texts";

/** Local form state, never used as a repository default. */
export function useSandboxKubernetes(initial: KubeAccess | null = null) {
  const settings = useSettings(sandboxSettings);
  const available = settings.status === "ready" && settings.values.kubernetes.enabled;
  const [enabled, setEnabled] = useState(initial !== null);
  const [access, setAccess] = useState(initial);
  const kubeconfig = available && enabled ? settings.values.kubernetes.kubeconfig : null;
  const listing = useKubeContexts(kubeconfig, []);
  const file = listing.data?.file;
  const selected = access && access.file === file ? access.context : null;
  // Don't ask a new kubeconfig to sign in to a same-named, previously selected context.
  const permission = useKubeContexts(selected ? kubeconfig : null, selected ? [selected] : []);
  const contexts = selected ? { ...permission, data: permission.data ?? listing.data } : listing;
  const usable = contexts.data?.contexts.some(({ name, unsupported }) => name === selected && unsupported === null);
  const grant = available && enabled && access && usable && !contexts.data?.error && !contexts.error && !contexts.isFetching && !contexts.isPlaceholderData ? access : null;
  return {
    available,
    enabled,
    grant,
    ready: settings.status === "ready" && (!available || !enabled || grant !== null),
    selected,
    access,
    contexts,
    setEnabled: (on: boolean) => {
      setEnabled(on);
      if (!on) setAccess(null);
    },
    pick: (context: string) => { if (file) setAccess({ context, file }); },
    reset: () => { setEnabled(false); setAccess(null); },
  };
}

export function KubernetesPicker({ selection, theme }: { selection: ReturnType<typeof useSandboxKubernetes>; theme: Theme }) {
  const { contexts, selected, enabled, access } = selection;
  const listed = contexts.data?.contexts ?? [];
  const { admins, unknown } = adminsOf(selected ? [selected] : [], listed);
  const warning = adminWarning(admins, unknown);
  return (
    <>
      <Toggle
        label="Kubernetes for this sandbox"
        options={[{ value: "off", label: "No Kubernetes access" }, { value: "on", label: "Enable Kubernetes access" }]}
        value={enabled ? "on" : "off"}
        onChange={(value) => selection.setEnabled(value === "on")}
        theme={theme}
      />
      {enabled ? (
        <>
          <Note theme={theme}>{KUBE_CROSSES}</Note>
          {contexts.isFetching ? <Note theme={theme}>Reading the kubeconfig or checking permissions…</Note> : null}
          {contexts.error || contexts.data?.error ? (
            <Note tone="danger" theme={theme}>{contexts.error ? errorMessage(contexts.error) : contexts.data?.error}</Note>
          ) : null}
          {access && contexts.data && !listed.some(({ name, unsupported }) => name === selected && unsupported === null) ? (
            <Note tone="warning" theme={theme}>The previous selection is no longer available. Choose a context again or turn access off.</Note>
          ) : null}
          {contexts.data && !contexts.data.error && listed.length === 0 ? <Note theme={theme}>No contexts in the host kubeconfig.</Note> : null}
          <View role="radiogroup" accessibilityLabel="Kubernetes context" style={{ gap: 6 }}>
            {listed.map((context) => context.unsupported ? (
              <Note key={context.name} theme={theme}>{`${context.name}: ${contextProblem(context)}`}</Note>
            ) : (
              <Choice key={context.name} title={context.name} detail={contextLine(context)} selected={selected === context.name} onPress={() => selection.pick(context.name)} theme={theme} />
            ))}
          </View>
          {warning ? <Note tone="warning" theme={theme}>{warning}</Note> : null}
        </>
      ) : <Note theme={theme}>This sandbox gets no Kubernetes context. The choice does not affect any other sandbox.</Note>}
    </>
  );
}

export function HostKubernetesSection({ record, theme, onClose, onRecreate }: { record: ListedHost; theme: Theme; onClose(): void; onRecreate(): void }) {
  const settings = useSettings(sandboxSettings);
  return (
    <Section title="Kubernetes · This sandbox" aside={<Button label="Close" small kind="quiet" onPress={onClose} theme={theme} />} theme={theme}>
      <Note theme={theme}>{record.kubeAccess ? `Selected context: ${record.kubeAccess.context}.` : "No Kubernetes context is selected for this sandbox."}</Note>
      {settings.status === "ready" && !settings.values.kubernetes.enabled ? <Note tone="warning" theme={theme}>Kubernetes access is off in the plugin settings.</Note> : null}
      {record.kube && !record.kubeAccess ? <Note theme={theme}>This sandbox no longer inherits any contexts from older settings.</Note> : null}
      <Note theme={theme}>Use Recreate to change this sandbox's Kubernetes access. Opting in adds kubectl and a context for this sandbox only.</Note>
      <Actions><Button label="Configure Recreate" small onPress={onRecreate} theme={theme} /></Actions>
    </Section>
  );
}
