import { Alert, Button, Dialog, Field, Input, Switch } from "@drungrin/paseo-ui-kit";
import { useState } from "react";
import { View } from "react-native";
import type { ListedHost, TemplateView } from "../shared/hosts";
import { hostTitle } from "../shared/workspace";
import { errorMessage } from "./format";
import { HelperText } from "./frame";
import { useSaveTemplate, useSaveTemplateFromHost, useTemplates } from "./host-queries";
import { credentialLabel, listLine, sameName, templateCredentialsLine, templateName } from "./library";

type SaveInput = Parameters<ReturnType<typeof useSaveTemplate>["mutate"]>[0];

/** The name field of a template dialog, with the replace confirmation a taken name needs (the server ignores case). */
function NameField({
  name,
  onName,
  replace,
  onReplace,
  templates,
}: {
  name: string;
  onName(name: string): void;
  replace: boolean;
  onReplace(replace: boolean): void;
  templates: readonly TemplateView[];
}) {
  const trimmed = templateName(name);
  const taken = trimmed ? sameName(templates, trimmed) : null;
  return (
    <View style={{ gap: 10 }}>
      <Field label="Template name" error={name !== "" && trimmed === null ? "1 to 80 characters." : null}>
        <Input value={name} onChangeText={onName} accessibilityLabel="Template name" placeholder="My sandbox template" invalid={name !== "" && trimmed === null} />
      </Field>
      {taken ? (
        <View style={{ gap: 8 }}>
          <Alert tone="warning" title={`There is a template named "${taken.name}"`} description="Replace it, or choose another name. Sandboxes made from it are not touched." />
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <View style={{ flex: 1 }}>
              <HelperText>{`Replace "${taken.name}"`}</HelperText>
            </View>
            <Switch value={replace} onValueChange={onReplace} accessibilityLabel={`Replace the template ${taken.name}`} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** Whether a template dialog's name can be saved: a name, and a taken one confirmed. */
function nameReady(name: string, replace: boolean, templates: readonly TemplateView[]): boolean {
  const trimmed = templateName(name);
  return trimmed !== null && (!sameName(templates, trimmed) || replace);
}

/**
 * Turn into a template, from a sandbox's Details: its agents, access, credentials (from the copy the
 * plugin keeps), skills, MCP servers and resources. A value the copy lacks (a sandbox from before
 * the copies) is asked for once after the save, or left missing: New sandbox then asks for it.
 */
export function TurnIntoTemplateDialog({ record, visible, onClose }: { record: ListedHost; visible: boolean; onClose(): void }) {
  const templates = useTemplates();
  const save = useSaveTemplateFromHost();
  const [name, setName] = useState(hostTitle(record.source, record.branch).slice(0, 80));
  const [replace, setReplace] = useState(false);
  const [saved, setSaved] = useState<TemplateView | null>(null);
  const [asked, setAsked] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const list = templates.data?.templates ?? [];
  const missing = saved ? saved.credentials.filter((entry) => !entry.stored) : [];
  const keyOf = (entry: { kind: string; key: string }) => `${entry.kind}:${entry.key}`;
  const badValue = missing.find((entry) => /[\r\n]/.test((values[keyOf(entry)] ?? "").trim()));
  const typed = missing.filter((entry) => (values[keyOf(entry)] ?? "").trim() !== "");

  function close() {
    setSaved(null);
    setAsked(false);
    setValues({});
    setReplace(false);
    save.reset();
    onClose();
  }

  function first() {
    const trimmed = templateName(name);
    if (!trimmed || !nameReady(name, replace, list) || save.isPending) return;
    save.mutate(
      { host: record.name, name: trimmed, ...(replace ? { replace: true } : {}) },
      { onSuccess: ({ template }) => setSaved(template) },
    );
  }

  function second() {
    if (!saved || typed.length === 0 || badValue || save.isPending) return;
    const secrets = typed.filter((entry) => entry.kind === "secret").map((entry) => ({ service: entry.key, value: values[keyOf(entry)].trim() }));
    const tokens = Object.fromEntries(typed.filter((entry) => entry.kind === "token").map((entry) => [entry.key, values[keyOf(entry)].trim()]));
    save.mutate(
      {
        host: record.name,
        name: saved.name,
        replace: true,
        ...(secrets.length > 0 ? { secrets } : {}),
        ...(Object.keys(tokens).length > 0 ? { tokens } : {}),
      },
      {
        onSuccess: ({ template }) => {
          setSaved(template);
          setAsked(true);
          setValues({});
        },
      },
    );
  }

  const asking = saved !== null && missing.length > 0 && !asked;
  const done = saved !== null && !asking;
  const left = saved ? templateCredentialsLine(saved).missing : [];

  return (
    <Dialog
      visible={visible}
      title={done ? `Template ${saved!.name} saved` : asking ? "Values the sandbox's copy lacks" : "Turn into a template"}
      onClose={close}
      actions={
        done ? (
          <Button label="Close" variant="primary" onPress={close} />
        ) : asking ? (
          <>
            <Button
              label="Save without them"
              variant="secondary"
              disabled={save.isPending}
              onPress={() => {
                save.reset();
                setAsked(true);
              }}
            />
            <Button label="Save values" busyLabel="Saving…" variant="primary" busy={save.isPending} disabled={typed.length === 0 || Boolean(badValue)} onPress={second} />
          </>
        ) : (
          <>
            <Button label="Cancel" variant="secondary" onPress={close} />
            <Button label="Save template" busyLabel="Saving…" variant="primary" busy={save.isPending} disabled={!nameReady(name, replace, list)} onPress={first} />
          </>
        )
      }
    >
      <View style={{ gap: 12 }}>
        {done ? (
          <>
            <Alert
              tone={left.length > 0 ? "warning" : "success"}
              title={left.length > 0 ? "Saved with values missing" : "Saved with every credential"}
              description={
                left.length > 0
                  ? `It lacks ${listLine(left)}: New sandbox asks for ${left.length === 1 ? "it" : "them"} when you create from it.`
                  : "Create a sandbox from it by picking it at the top of New sandbox workspace."
              }
            />
            <HelperText>It is a copy: changes to this sandbox do not change it. Manage it in the Templates tab.</HelperText>
          </>
        ) : asking ? (
          <>
            <HelperText>
              This sandbox was made before the plugin kept a copy of its credentials, so the template lacks these. Enter them once, or save without them
              (New sandbox will ask for them).
            </HelperText>
            {missing.map((entry) => (
              <Field key={keyOf(entry)} label={credentialLabel(entry)} hint={entry.url ?? undefined} error={badValue === entry ? "One line." : null}>
                <Input
                  value={values[keyOf(entry)] ?? ""}
                  onChangeText={(value) => setValues({ ...values, [keyOf(entry)]: value })}
                  accessibilityLabel={credentialLabel(entry)}
                  secureTextEntry
                  revealable
                  monospace
                />
              </Field>
            ))}
          </>
        ) : (
          <>
            <HelperText>
              The template takes this sandbox's agents with their access and credentials, its sandbox-only secrets, each agent's skills, rules and MCP, its MCP servers, memory, CPUs,
              Kubernetes context (to select again at creation), workspace mode (a work folder's as clone: a template holds no project) and extra folders.
            </HelperText>
            <NameField name={name} onName={setName} replace={replace} onReplace={setReplace} templates={list} />
          </>
        )}
        {save.error ? <Alert tone="destructive" title="Could not save the template" description={errorMessage(save.error)} /> : null}
      </View>
    </Dialog>
  );
}

/**
 * Save as template, from New sandbox: what the form says is what a creation from it gets. With the
 * template the form started from, a secret or token not typed comes from it.
 */
export function SaveAsTemplateDialog({
  visible,
  onClose,
  onSaved,
  from,
  input,
  problem,
}: {
  visible: boolean;
  onClose(): void;
  onSaved(template: TemplateView): void;
  /** The template the form started from. */
  from: TemplateView | null;
  /** The form's choices, as `templates.save` takes them (no name). */
  input: () => Omit<SaveInput, "name" | "replace" | "fromTemplateId">;
  /** Why the form cannot be saved yet (no agent, an incomplete endpoint), if so. */
  problem: string | null;
}) {
  const templates = useTemplates();
  const save = useSaveTemplate();
  const [name, setName] = useState(from?.name ?? "");
  const [replace, setReplace] = useState(false);
  const list = templates.data?.templates ?? [];

  function close() {
    setReplace(false);
    save.reset();
    onClose();
  }

  function submit() {
    const trimmed = templateName(name);
    if (!trimmed || !nameReady(name, replace, list) || problem || save.isPending) return;
    save.mutate(
      { ...input(), name: trimmed, ...(from ? { fromTemplateId: from.id } : {}), ...(replace ? { replace: true } : {}) },
      {
        onSuccess: ({ template }) => {
          setReplace(false);
          onSaved(template);
        },
      },
    );
  }

  return (
    <Dialog
      visible={visible}
      title="Save as template"
      onClose={close}
      actions={
        <>
          <Button label="Cancel" variant="secondary" onPress={close} />
          <Button label="Save template" busyLabel="Saving…" variant="primary" busy={save.isPending} disabled={!nameReady(name, replace, list) || Boolean(problem)} onPress={submit} />
        </>
      }
    >
      <View style={{ gap: 12 }}>
        <HelperText>
          {from
            ? `Saves the agents, their access, the keys and tokens typed here, each agent's skills, rules and MCP, the MCP servers, resources, workspace mode and extra folders. A secret or token left empty comes from ${from.name}.`
            : "Saves the agents, their access, the keys and tokens typed here, each agent's skills, rules and MCP, the MCP servers, resources, workspace mode and extra folders. A value not typed is saved as missing: creation from the template asks for it."}
        </HelperText>
        <NameField name={name} onName={setName} replace={replace} onReplace={setReplace} templates={list} />
        {problem ? <Alert tone="warning" title="Not ready to save" description={problem} /> : null}
        {save.error ? <Alert tone="destructive" title="Could not save the template" description={errorMessage(save.error)} /> : null}
      </View>
    </Dialog>
  );
}
