import { Alert, Badge, Button, Card, ChoiceCard, Empty, Skeleton, Switch, useKitTokens } from "@drungrin/paseo-ui-kit";
import { useSettings } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, View } from "react-native";
import type { KubeAccess, KubeSelection, ListedHost } from "../shared/hosts";
import { sandboxSettings } from "../shared/settings";
import { errorMessage } from "./format";
import { Actions, HelperText } from "./frame";
import { useKubeContexts } from "./host-queries";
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
    return (
      !!access &&
      !!data &&
      access.file === data.file &&
      (picked
        ? data.contexts.some(({ name, ticket }) => name === access.context && ticket === picked.ticket)
        : data.retained === access.context)
    );
  }
  const asked = available && enabled && matches(listing.data) ? access?.context : undefined;
  const permission = useKubeContexts(asked ? kubeconfig : null, asked ? [asked] : [], { sandbox, ticket: picked?.ticket });
  const contexts = asked ? { ...permission, data: permission.data ?? listing.data } : listing;
  const selected = matches(contexts.data) ? access?.context : undefined;
  const ticket = permission.data?.contexts.find(({ name }) => name === selected)?.ticket;
  const grant =
    available &&
    enabled &&
    access &&
    ticket &&
    matches(permission.data) &&
    !listing.isFetching &&
    !listing.isPlaceholderData &&
    !contexts.data?.error &&
    !contexts.error &&
    !contexts.isFetching &&
    !contexts.isPlaceholderData
      ? (picked ?? { ...access, ticket, keep: true })
      : null;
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
    pick: (context: string, ticket: string) => {
      if (contexts.data) setAccess({ context, file: contexts.data.file, ticket });
      if (picked?.ticket === ticket || !listing.data?.contexts.some((entry) => entry.name === context && entry.ticket === ticket)) {
        void listing.refetch();
      }
    },
    reset: () => {
      setEnabled(false);
      setAccess(null);
    },
  };
}

export function KubernetesPicker({ selection }: { selection: ReturnType<typeof useSandboxKubernetes> }) {
  const tokens = useKitTokens();
  const { contexts, selected, enabled, access } = selection;
  const listed = contexts.data?.contexts ?? [];
  const { admins, unknown } = adminsOf(selected ? [selected] : [], listed);
  const warning = adminWarning(admins, unknown);

  return (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>Enable Kubernetes for this sandbox</Text>
          <HelperText>Opt in to expose one host kubeconfig context inside this VM only.</HelperText>
        </View>
        <Switch
          value={enabled}
          onValueChange={(value) => selection.setEnabled(value)}
          accessibilityLabel="Enable Kubernetes for this sandbox"
        />
      </View>

      {enabled ? (
        <View style={{ gap: 10 }}>
          <HelperText>{KUBE_CROSSES}</HelperText>
          {contexts.isFetching ? <Skeleton lines={2} height={16} /> : null}
          {contexts.error || contexts.data?.error ? (
            <Alert
              tone="destructive"
              title="Could not read kubeconfig"
              description={contexts.error ? errorMessage(contexts.error) : (contexts.data?.error ?? undefined)}
            />
          ) : null}
          {access && contexts.data && !contexts.data.error && !contexts.isFetching && !selected ? (
            <Alert
              tone="warning"
              title="Previous Kubernetes selection needs attention"
              description={
                contexts.data.retentionError
                  ? `Access is suspended: ${contexts.data.retentionError}. Restore the original context and credentials, then restart the sandbox, or pick another context in Recreate.`
                  : "The previous selection no longer matches this kubeconfig. Choose a context again or turn access off."
              }
            />
          ) : null}
          {contexts.data && !contexts.data.error && listed.length === 0 ? (
            <Empty title="No contexts found" description="The configured host kubeconfig contains no contexts." />
          ) : null}
          {listed.length > 0 ? (
            <View role="radiogroup" accessibilityLabel="Kubernetes context" style={{ gap: 8 }}>
              {listed.map((context) =>
                context.ticket ? (
                  <ChoiceCard
                    key={context.name}
                    mode="radio"
                    title={context.name}
                    description={contextLine(context) ?? undefined}
                    selected={selected === context.name}
                    onPress={() => selection.pick(context.name, context.ticket!)}
                  />
                ) : context.unsupported ? (
                  <Alert
                    key={context.name}
                    tone="neutral"
                    title={`${context.name} (unsupported)`}
                    description={contextProblem(context) ?? undefined}
                  />
                ) : null,
              )}
            </View>
          ) : null}
          {warning ? <Alert tone="warning" title="Elevated cluster permissions" description={warning} /> : null}
        </View>
      ) : null}
    </View>
  );
}

export function HostKubernetesSection({
  record,
  onRecreate,
}: {
  record: ListedHost;
  onRecreate(): void;
}) {
  const settings = useSettings(sandboxSettings);
  return (
    <Card>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <Badge
          label={record.kubeAccess ? `Context: ${record.kubeAccess.context}` : "No Kubernetes access"}
          tone={record.kubeAccess ? (record.kubeReselectionRequired ? "warning" : "success") : "neutral"}
        />
        <Button label="Change in Recreate" size="sm" variant="secondary" onPress={onRecreate} />
      </View>

      {record.kubeAccess && record.kubeReselectionRequired ? (
        <Alert
          tone="warning"
          title="Reselection required"
          description={`Access to ${record.kubeAccess.context} needs to be re-selected in Recreate.`}
        />
      ) : null}

      {settings.status === "ready" && !settings.values.kubernetes.enabled ? (
        <Alert
          tone="warning"
          title="Kubernetes is disabled globally"
          description="Turn on Kubernetes in Docker Sandboxes settings to grant cluster contexts to sandboxes."
        />
      ) : null}

      {record.kube && !record.kubeAccess ? (
        <HelperText>This sandbox no longer inherits any contexts from older settings.</HelperText>
      ) : null}

      <HelperText>
        Kubernetes access is configured when a sandbox VM is created. Use Recreate under the Agents tab to opt in, switch context, or revoke access.
      </HelperText>
      <Actions>
        <Button label="Open Agents & Recreate" size="sm" variant="primary" onPress={onRecreate} />
      </Actions>
    </Card>
  );
}
