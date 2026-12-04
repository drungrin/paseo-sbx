import { useSettings } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import type { KubeAccess, KubeSelection, ListedHost } from "../shared/hosts";
import { sandboxSettings } from "../shared/settings";
import { errorMessage } from "./format";
import { useKubeContexts } from "./host-queries";
import { Actions, Button, Choice, Note, Section, Toggle, type Theme } from "./kit";
import { adminsOf, adminWarning, contextLine, contextProblem, KUBE_CROSSES } from "./kube-texts";

/** Local form state, never used as a repository default. */
export function useSandboxKubernetes(sandbox = "", initial: KubeAccess | null = null) {
  const settings = useSettings(sandboxSettings);
  const available = settings.status === "ready" && settings.values.kubernetes.enabled;
  const [enabled, setEnabled] = useState(initial !== null);
  const [access, setAccess] = useState<KubeAccess | KubeSelection | null>(initial);
  const picked = access && "ticket" in access ? access : undefined;
  const kubeconfig = available && enabled ? settings.values.kubernetes.kubeconfig : null;
  const listing = useKubeContexts(kubeconfig, [], { sandbox });
  function matches(data: typeof listing.data): boolean {
    return !!access && !!data && access.file === data.file && (picked
      ? data.contexts.some(({ name, ticket }) => name === access.context && ticket === picked.ticket)
      : data.retained === access.context);
  }
  const asked = available && enabled && matches(listing.data) ? access?.context : undefined;
  const permission = useKubeContexts(asked ? kubeconfig : null, asked ? [asked] : [], { sandbox, ticket: picked?.ticket });
  const contexts = asked ? { ...permission, data: permission.data ?? listing.data } : listing;
  const selected = matches(contexts.data) ? access?.context : undefined;
  const ticket = permission.data?.contexts.find(({ name }) => name === selected)?.ticket;
  const grant = available && enabled && access && ticket && matches(permission.data) && !listing.isFetching &&
    !listing.isPlaceholderData && !contexts.data?.error && !contexts.error && !contexts.isFetching && !contexts.isPlaceholderData
    ? (picked ?? { ...access, ticket, keep: true }) : null;
  return {
    available,
    enabled,
    // Even retaining a saved grant is conditional on the definition the form showed.
    grant,
    ready: settings.status === "ready" && (!available || !enabled || grant !== null),
    selected,
    access,
    contexts,
    setEnabled: (on: boolean) => {
      setEnabled(on);
      if (!on) setAccess(null);
    },
    pick: (context: string, ticket: string) => {
      if (contexts.data) setAccess({ context, file: contexts.data.file, ticket });
      // The permission response can have a newer definition than the initial listing.
      if (picked?.ticket === ticket || !listing.data?.contexts.some((entry) => entry.name === context && entry.ticket === ticket)) void listing.refetch();
    },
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
          {access && contexts.data && !contexts.data.error && !contexts.isFetching && !selected ? (
            <Note tone="warning" theme={theme}>{contexts.data.retentionError
              ? `Access is suspended: ${contexts.data.retentionError}. Restore the original context and credentials, then stop and start the sandbox, or choose another context in Recreate.`
              : "The previous selection no longer matches this kubeconfig. Choose a context again or turn access off."}</Note>
          ) : null}
          {contexts.data && !contexts.data.error && listed.length === 0 ? <Note theme={theme}>No contexts in the host kubeconfig.</Note> : null}
          <View role="radiogroup" accessibilityLabel="Kubernetes context" style={{ gap: 6 }}>
            {listed.map((context) => context.ticket ? (
              <Choice key={context.name} title={context.name} detail={contextLine(context)} selected={selected === context.name} onPress={() => selection.pick(context.name, context.ticket!)} theme={theme} />
            ) : context.unsupported ? (
              <Note key={context.name} theme={theme}>{`${context.name}: ${contextProblem(context)}`}</Note>
            ) : null)}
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
      {record.kubeAccess && record.kubeReselectionRequired ? (
        <Note tone="warning" theme={theme}>{`Access to ${record.kubeAccess.context} needs a new selection in Recreate.`}</Note>
      ) : <Note theme={theme}>{record.kubeAccess ? `Selected context: ${record.kubeAccess.context}.` : "No Kubernetes context is selected for this sandbox."}</Note>}
      {settings.status === "ready" && !settings.values.kubernetes.enabled ? <Note tone="warning" theme={theme}>Kubernetes access is off in the plugin settings.</Note> : null}
      {record.kube && !record.kubeAccess ? <Note theme={theme}>This sandbox no longer inherits any contexts from older settings.</Note> : null}
      <Note theme={theme}>Use Recreate to change this sandbox's Kubernetes access. Opting in adds kubectl and a context for this sandbox only.</Note>
      <Actions><Button label="Configure Recreate" small onPress={onRecreate} theme={theme} /></Actions>
    </Section>
  );
}
