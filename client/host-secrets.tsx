import {
  Alert,
  Badge,
  Button,
  Card,
  CodeBlock,
  Dialog,
  Disclosure,
  Empty,
  Field,
  Input,
  Section,
  Select,
} from "@drungrin/paseo-ui-kit";
import { useState } from "react";
import { View } from "react-native";
import { catalogAgent, signInOf } from "../shared/catalog";
import { SECRET_SERVICES, type HostRecord } from "../shared/hosts";
import { secretServiceOrder } from "./agent-credentials";
import { ChatGptSignIn } from "./chatgpt-signin";
import { errorMessage } from "./format";
import { Actions, Divider, HelperText, ItemRow } from "./frame";
import { useHostSecrets, useRemoveHostSecret, useSetHostSecret } from "./host-queries";

type Service = (typeof SECRET_SERVICES)[number];

function globalServices(record: HostRecord): string[] {
  const services = [...new Set(record.mix.flatMap((entry) => catalogAgent(entry.id)?.credential?.service ?? []))];
  return services.length > 0 ? services : ["openai"];
}

/**
 * A sandbox host's service secrets: sandbox-scoped keys (with clean Select + remove dialog) and
 * global keys with copyable terminal commands.
 */
export function HostSecretsSection({ record }: { record: HostRecord }) {
  const secrets = useHostSecrets(record.name);
  const set = useSetHostSecret();
  const remove = useRemoveHostSecret();
  // The host's agents' own services first (the ones taking a key), the first of them chosen.
  const { order, preferred } = secretServiceOrder(SECRET_SERVICES, record.mix, record.access, (id) => catalogAgent(id)?.credential?.service);
  const serviceOptions = order.map((name) => ({ value: name, label: name }));
  const [service, setService] = useState<Service>(preferred ?? "github");
  const [value, setValue] = useState("");
  const [removing, setRemoving] = useState<Service | null>(null);

  const ready = value.trim() !== "" && !/[\r\n]/.test(value);
  const sandboxSecrets = secrets.data?.sandbox ?? [];
  const globalSecrets = secrets.data?.global ?? [];
  const signIns = secrets.data?.signIns ?? [];
  // The sign-in a chosen agent offers (ChatGPT for Codex), managed here too since it is global.
  const signIn = record.mix.map((entry) => catalogAgent(entry.id)).flatMap((agent) => (agent ? [signInOf(agent)] : [])).find(Boolean) ?? null;

  function store() {
    if (!ready || set.isPending) return;
    set.mutate({ name: record.name, service, value }, { onSuccess: () => setValue("") });
  }

  return (
    <View style={{ gap: 16 }}>
      {set.error ? <Alert tone="destructive" title="Could not store secret" description={errorMessage(set.error)} /> : null}
      {remove.error ? <Alert tone="destructive" title="Could not remove secret" description={errorMessage(remove.error)} /> : null}
      {secrets.error ? <Alert tone="destructive" title="Could not load secrets" description={errorMessage(secrets.error)} /> : null}

      <Section title="Sandbox-only secrets">
        <Card>
          <HelperText>
            Injected by sbx's proxy on this host so the VM only sees a placeholder. Removed automatically with this sandbox.
          </HelperText>

          {secrets.data && sandboxSecrets.length === 0 ? (
            <Empty title="No sandbox-only secrets" description="Store a token or API key below for this sandbox." />
          ) : (
            <View role="list" accessibilityLabel="Sandbox secrets" style={{ gap: 12 }}>
              {sandboxSecrets.map((name, index) => (
                <ItemRow
                  key={`sandbox:${name}`}
                  first={index === 0}
                  title={name}
                  monospace
                  badge={<Badge label="This sandbox" tone="primary" />}
                  aside={
                    <Button
                      label="Remove"
                      size="sm"
                      variant="quiet"
                      busy={remove.isPending && remove.variables?.service === name}
                      onPress={() => setRemoving(name as Service)}
                    />
                  }
                />
              ))}
            </View>
          )}

          <Divider />

          <View style={{ gap: 10 }}>
            <Field label="Service">
              <Select<Service>
                value={service}
                options={serviceOptions}
                onChange={setService}
                accessibilityLabel="Secret service"
              />
            </Field>
            <Field
              label="Token or API key"
              hint="Values go directly to sbx and are never displayed again."
              error={/[\r\n]/.test(value) ? "Key must be a single line." : null}
            >
              <Input
                value={value}
                onChangeText={setValue}
                accessibilityLabel="Token or API key"
                placeholder="Paste secret value"
                secureTextEntry
                invalid={/[\r\n]/.test(value)}
                onSubmitEditing={store}
              />
            </Field>
            <Actions>
              <Button
                label="Store secret"
                busyLabel="Storing…"
                size="sm"
                variant="primary"
                busy={set.isPending}
                disabled={!ready}
                onPress={store}
              />
            </Actions>
          </View>
        </Card>
      </Section>

      <Section title="Global secrets">
        <Card>
          <HelperText>Shared across every sandbox host in this sbx instance.</HelperText>
          {secrets.data && globalSecrets.length === 0 ? (
            <Empty title="No global secrets" description="Store a global key from your terminal to reuse it across sandboxes." />
          ) : (
            <View role="list" accessibilityLabel="Global secrets" style={{ gap: 12 }}>
              {globalSecrets.map((name, index) => (
                <ItemRow
                  key={`global:${name}`}
                  first={index === 0}
                  title={name}
                  monospace
                  badge={signIns.includes(name) ? <Badge label={name === signIn?.service ? `${signIn.label} sign-in` : "Sign-in"} tone="success" /> : <Badge label="Global" tone="neutral" />}
                />
              ))}
            </View>
          )}

          {secrets.data && signIn ? (
            <ChatGptSignIn signedIn={signIns.includes(signIn.service)} replacesKey={globalSecrets.includes(signIn.service)} />
          ) : null}

          {secrets.data ? (
            <Disclosure title="Add a global secret via terminal" summary="Copy sbx command">
              <View style={{ gap: 8 }}>
                <HelperText>Run in a terminal on this host (env vars target the sandbox hosts' sbx instance):</HelperText>
                {globalServices(record).map((svc) => (
                  <CodeBlock
                    key={svc}
                    value={`${secrets.data!.instanceEnv} sbx secret set ${svc}`}
                    accessibilityLabel={`Set global ${svc} secret`}
                  />
                ))}
              </View>
            </Disclosure>
          ) : null}
        </Card>
      </Section>

      <Dialog
        visible={removing !== null}
        title={removing ? `Remove ${removing} secret?` : "Remove secret?"}
        onClose={() => setRemoving(null)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setRemoving(null)} />
            <Button
              label="Remove"
              variant="danger"
              busy={remove.isPending}
              onPress={() => {
                if (!removing) return;
                const target = removing;
                setRemoving(null);
                remove.mutate({ name: record.name, service: target });
              }}
            />
          </>
        }
      >
        <HelperText>This removes the {removing} secret stored for this sandbox only.</HelperText>
      </Dialog>
    </View>
  );
}
