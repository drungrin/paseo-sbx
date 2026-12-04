import { useState } from "react";
import { Text } from "react-native";
import { catalogAgent } from "../shared/catalog";
import { SECRET_SERVICES, type HostRecord } from "../shared/hosts";
import { baseName, errorMessage } from "./format";
import { Actions, Button, Code, ConfirmButton, Field, ListRow, Note, Section, Toggle, text, type Theme } from "./kit";
import { useHostSecrets, useRemoveHostSecret, useSetHostSecret } from "./host-queries";

type Service = (typeof SECRET_SERVICES)[number];
const COMMON = ["github", "openai", "anthropic", "google"] as const;

/** The services whose global key this host's agents use (`openai` for a host from before the catalog). */
function globalServices(record: HostRecord): string[] {
  const services = [...new Set(record.mix.flatMap((entry) => catalogAgent(entry.id)?.credential?.service ?? []))];
  return services.length > 0 ? services : ["openai"];
}

/**
 * A sandbox host's service secrets: the ones stored for it (with Remove), the global ones that apply
 * too, and a form to store one for this sandbox only. Values go to sbx and are never shown again.
 */
export function HostSecretsSection({ record, theme, onClose }: { record: HostRecord; theme: Theme; onClose(): void }) {
  const secrets = useHostSecrets(record.name);
  const set = useSetHostSecret();
  const remove = useRemoveHostSecret();
  const [choice, setChoice] = useState<(typeof COMMON)[number] | "other">("github");
  const [other, setOther] = useState("");
  const [value, setValue] = useState("");
  const service = (choice === "other" ? other.trim() : choice) as Service;
  const known = (SECRET_SERVICES as readonly string[]).includes(service);
  const ready = known && value.trim() !== "" && !/[\r\n]/.test(value);

  function store() {
    if (!ready || set.isPending) return;
    set.mutate({ name: record.name, service, value }, { onSuccess: () => setValue("") });
  }

  return (
    <Section
      title={`Secrets · ${baseName(record.source)}/${record.branch}`}
      aside={<Button label="Close" small kind="quiet" onPress={onClose} theme={theme} />}
      theme={theme}
    >
      <Note theme={theme}>
        Agents sign in through sbx's secrets: its proxy adds them to their requests, and the VM sees only a placeholder. A
        secret works only for a service this sandbox's network rules let it reach (each agent's kit brings its own). An agent
        gets its key when the VM is created: one created without it stays off, and a key stored here later does not turn it
        on.
      </Note>

      <Text style={text(theme, 13, "600")}>For this sandbox</Text>
      {secrets.data && secrets.data.sandbox.length === 0 ? <Note theme={theme}>None.</Note> : null}
      {(secrets.data?.sandbox ?? []).map((name, index) => (
        <ListRow
          key={`sandbox:${name}`}
          first={index === 0}
          title={name}
          detail="Only this sandbox; removed with it"
          monospace
          aside={
            <ConfirmButton
              label="Remove"
              confirmLabel={`Remove ${name}`}
              small
              busy={remove.isPending && remove.variables?.service === name}
              onConfirm={() => remove.mutate({ name: record.name, service: name as Service })}
              theme={theme}
            />
          }
          theme={theme}
        />
      ))}

      <Text style={text(theme, 13, "600")}>Global</Text>
      {secrets.data && secrets.data.global.length === 0 ? <Note theme={theme}>None.</Note> : null}
      {(secrets.data?.global ?? []).map((name, index) => (
        <ListRow
          key={`global:${name}`}
          first={index === 0}
          title={name}
          detail="Every sandbox host"
          monospace
          theme={theme}
        />
      ))}
      <Note theme={theme}>Global secrets of the sandbox hosts' sbx apply to every sandbox host.</Note>
      {secrets.data
        ? globalServices(record).map((service) => (
            <Code key={service} value={`${secrets.data!.instanceEnv} sbx secret set ${service}`} theme={theme} />
          ))
        : null}
      <Note theme={theme}>
        Run it in a terminal on this host to store a global key (the variables point sbx at the sandbox hosts' instance).
      </Note>

      <Text style={text(theme, 13, "600")}>Store a secret for this sandbox</Text>
      <Toggle<(typeof COMMON)[number] | "other">
        label="Service"
        options={[...COMMON.map((entry) => ({ value: entry, label: entry })), { value: "other" as const, label: "other" }]}
        value={choice}
        onChange={setChoice}
        theme={theme}
      />
      {choice === "other" ? (
        <Field
          label="Service"
          monospace
          value={other}
          onChangeText={setOther}
          placeholder="openrouter"
          error={other.trim() !== "" && !known ? `One of: ${SECRET_SERVICES.join(", ")}` : null}
          theme={theme}
        />
      ) : null}
      <Field label="Token or API key" secure value={value} onChangeText={setValue} onSubmit={store} theme={theme} />
      <Actions>
        <Button label="Store" small kind="primary" busy={set.isPending} disabled={!ready} onPress={store} theme={theme} />
      </Actions>
      {set.error ? <Note tone="danger" theme={theme}>{errorMessage(set.error)}</Note> : null}
      {remove.error ? <Note tone="danger" theme={theme}>{errorMessage(remove.error)}</Note> : null}
      {secrets.error ? <Note tone="danger" theme={theme}>{errorMessage(secrets.error)}</Note> : null}
    </Section>
  );
}
