import { useState } from "react";
import { Text, View } from "react-native";
import { repositoryRoot, type KubeContextView, type ListedHost } from "../shared/hosts";
import type { RepoKubernetes } from "../shared/settings";
import { baseName, errorMessage } from "./format";
import { useKubeContexts, useRepositoryKubernetes } from "./host-queries";
import { Actions, Button, Choice, Field, ListRow, Note, Section, Toggle, text, type Theme } from "./kit";
import { adminsOf, adminWarning, contextLine, contextProblem, KUBE_CROSSES, KUBE_REQUIREMENTS, NAMESPACE } from "./kube-texts";

type Follow = "follow" | "on" | "off";

const followOf = (value: boolean | undefined): Follow => (value === undefined ? "follow" : value ? "on" : "off");
const valueOf = (follow: Follow): boolean | undefined => (follow === "follow" ? undefined : follow === "on");

/**
 * A sandbox host's repository and Kubernetes: whether its sandbox hosts get this host's contexts,
 * which ones, each one's namespace, and their default context. Each unset choice follows the plugin
 * settings. The running fronts apply a change at once; a host made without Kubernetes needs Recreate.
 */
export function HostKubernetesSection({ record, theme, onClose }: { record: ListedHost; theme: Theme; onClose(): void }) {
  const repository = useRepositoryKubernetes(record.repository);
  if (!repository.ready) {
    return (
      <Section
        title={`Kubernetes · ${baseName(record.source)}/${record.branch}`}
        aside={<Button label="Close" small kind="quiet" onPress={onClose} theme={theme} />}
        theme={theme}
      >
        <Note theme={theme}>{record.repository ? "Reading the settings…" : "This sandbox host's repository is not known yet."}</Note>
      </Section>
    );
  }
  return <KubernetesChoices record={record} repository={repository} theme={theme} onClose={onClose} />;
}

function KubernetesChoices({
  record,
  repository,
  theme,
  onClose,
}: {
  record: ListedHost;
  repository: ReturnType<typeof useRepositoryKubernetes>;
  theme: Theme;
  onClose(): void;
}) {
  const { own, choice, global, save } = repository;
  const chosen = choice?.contexts ?? [];
  const contexts = useKubeContexts(global ? global.kubeconfig : null, chosen);
  const [drafts, setDrafts] = useState(() => new Map<string, { value: string; base: string }>());
  // One save at a time: a second one would carry the revision the first replaced, and be refused.
  const update = (patch: Partial<RepoKubernetes>) => {
    if (!save.isPending) save.mutate({ ...own, ...patch });
  };

  const listed = contexts.data?.contexts ?? [];
  const known = new Map(listed.map((context) => [context.name, context]));
  // Chosen here or globally but gone from the kubeconfig: shown, so they can be turned off.
  const names = [...new Set([...listed.map((context) => context.name), ...(global?.contexts ?? []), ...Object.keys(own.contexts ?? {})])];
  const { admins, unknown } = adminsOf(chosen, listed);
  // What the VM can get (`guestKubeconfig`): the chosen contexts this host can serve.
  const usable = chosen.filter((name) => known.has(name) && !known.get(name)!.unsupported);
  const namespaceOf = (name: string) => Object.hasOwn(own.namespaces ?? {}, name) ? own.namespaces![name] : "";
  const edits = chosen.flatMap((name) => {
    const draft = drafts.get(name);
    return draft && draft.value.trim() !== namespaceOf(name) ? [{ name, draft }] : [];
  });
  const badNamespace = edits.find(({ draft }) => draft.value.trim() !== "" && !NAMESPACE.test(draft.value.trim()));
  const conflict = edits.find(({ name, draft }) => draft.base !== namespaceOf(name));
  const readOk = !!contexts.data && !contexts.data.error && !contexts.error && !contexts.isPlaceholderData;

  const setContext = (name: string, follow: Follow) => {
    const next = { ...(own.contexts ?? {}) };
    const value = valueOf(follow);
    if (value === undefined) delete next[name];
    else next[name] = value;
    update({ contexts: next });
  };
  const saveNamespaces = () => {
    if (save.isPending || badNamespace || conflict || edits.length === 0) return;
    const next = new Map(Object.entries(own.namespaces ?? {}));
    for (const { name, draft } of edits) {
      const value = draft.value.trim();
      if (value) next.set(name, value);
      else next.delete(name);
    }
    save.mutate({ ...own, namespaces: Object.fromEntries(next) }, {
      onSuccess: () => setDrafts((current) => {
        const remaining = new Map(current);
        for (const { name, draft } of edits) if (remaining.get(name) === draft) remaining.delete(name);
        return remaining;
      }),
    });
  };
  const hostCurrent = contexts.data?.current ?? null;
  // A default set here that is no longer usable: the VM gets this host's current one (`guestKubeconfig`).
  const staleCurrent = readOk && own.current && !usable.includes(own.current) ? own.current : null;
  const explicitDefault = own.noDefault || staleCurrent ? undefined : own.current;

  return (
    <Section
      title={`Kubernetes · ${baseName(record.source)}/${record.branch}`}
      aside={<Button label="Close" small kind="quiet" onPress={onClose} theme={theme} />}
      theme={theme}
    >
      <Note theme={theme}>
        For every sandbox host of {record.repository ? repositoryRoot(record.repository) : record.source}. A choice left on Follow
        takes the plugin settings (Settings › Docker Sandboxes). Running sandbox hosts get a change at once.
      </Note>
      {!record.kube && choice?.enabled ? (
        <Note tone="warning" theme={theme}>
          This sandbox host was made without Kubernetes: Recreate it (Agents) to give it kubectl and its front.
        </Note>
      ) : null}

      <Text style={text(theme, 13, "600")}>Kubernetes</Text>
      <Toggle<Follow>
        label="Kubernetes"
        options={[
          { value: "follow", label: `Follow settings (${global?.enabled ? "on" : "off"})` },
          { value: "on", label: "On" },
          { value: "off", label: "Off" },
        ]}
        value={followOf(own.enabled)}
        onChange={(follow) => update({ enabled: valueOf(follow) })}
        theme={theme}
      />

      {choice?.enabled ? (
        <>
          <Text style={text(theme, 13, "600")}>Contexts</Text>
          {contexts.isLoading ? <Note theme={theme}>Reading this host's kubeconfig…</Note> : null}
          {contexts.data?.error ? <Note tone="danger" theme={theme}>{contexts.data.error}</Note> : null}
          {contexts.error ? <Note tone="danger" theme={theme}>{errorMessage(contexts.error)}</Note> : null}
          {names.map((name, index) => (
            <ContextRow
              key={name}
              first={index === 0}
              name={name}
              context={known.get(name) ?? null}
              loaded={readOk}
              follow={followOf(own.contexts?.[name])}
              globally={global?.contexts.includes(name) ?? false}
              onFollow={(follow) => setContext(name, follow)}
              theme={theme}
            />
          ))}
          {readOk && contexts.data && names.length === 0 ? <Note theme={theme}>{`${contexts.data.file} has no context.`}</Note> : null}

          {chosen.length > 0 ? (
            <>
              <Text style={text(theme, 13, "600")}>Namespaces</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
                {chosen.map((name) => (
                  <Field
                    key={name}
                    label={name}
                    value={drafts.get(name)?.value ?? namespaceOf(name)}
                    onChangeText={(value) => setDrafts((current) => {
                      const next = new Map(current);
                      const base = current.get(name)?.base ?? namespaceOf(name);
                      if (value === namespaceOf(name)) next.delete(name);
                      else next.set(name, { value, base });
                      return next;
                    })}
                    onSubmit={saveNamespaces}
                    placeholder={known.get(name)?.namespace ?? "default"}
                    monospace
                    width={220}
                    theme={theme}
                  />
                ))}
              </View>
              {badNamespace ? <Note tone="danger" theme={theme}>{`${badNamespace.draft.value.trim()} is not a namespace name.`}</Note> : null}
              {conflict ? <Note tone="warning" theme={theme}>{`The namespace for ${conflict.name} changed elsewhere. Reopen the tab to see its saved value before editing again.`}</Note> : null}
              <Actions>
                <Button label="Save namespaces" small busy={save.isPending} disabled={edits.length === 0 || !!badNamespace || !!conflict} onPress={saveNamespaces} theme={theme} />
              </Actions>

              <Text style={text(theme, 13, "600")}>Default context</Text>
              <Choice
                title={`This host's current context${hostCurrent ? ` (${hostCurrent})` : ""}`}
                detail={[
                  staleCurrent ? `${staleCurrent}, set as the default here, is not chosen any more.` : null,
                  hostCurrent && !usable.includes(hostCurrent) && usable.length > 0 ? `${hostCurrent} is not chosen here: ${usable[0]} instead.` : null,
                ]
                  .filter(Boolean)
                  .join(" ") || null}
                selected={!own.noDefault && explicitDefault === undefined}
                onPress={() => update({ current: undefined, noDefault: undefined })}
                theme={theme}
              />
              {chosen.map((name) => (
                <Choice key={name} title={name} selected={explicitDefault === name} onPress={() => update({ current: name, noDefault: undefined })} theme={theme} />
              ))}
              <Choice
                title="None"
                detail="The plugin sets no default context. A default in the VM’s own kubeconfig is unchanged."
                selected={own.noDefault === true}
                onPress={() => update({ current: undefined, noDefault: true })}
                theme={theme}
              />
            </>
          ) : null}
          {adminWarning(admins, unknown) ? <Note tone="warning" theme={theme}>{adminWarning(admins, unknown)}</Note> : null}
        </>
      ) : null}
      {save.error ? <Note tone="danger" theme={theme}>{errorMessage(save.error)}</Note> : null}

      <Text style={text(theme, 13, "600")}>What crosses, and what works</Text>
      <Note theme={theme}>{KUBE_CROSSES}</Note>
      <Note theme={theme}>{KUBE_REQUIREMENTS.map((line) => `• ${line}`).join("\n")}</Note>
    </Section>
  );
}

function ContextRow({
  name,
  context,
  loaded,
  follow,
  globally,
  onFollow,
  first,
  theme,
}: {
  name: string;
  context: KubeContextView | null;
  loaded: boolean;
  follow: Follow;
  globally: boolean;
  onFollow(follow: Follow): void;
  first: boolean;
  theme: Theme;
}) {
  const problem = context ? contextProblem(context) : loaded ? "Not in this host's kubeconfig." : null;
  return (
    <ListRow
      first={first}
      title={name}
      monospace
      detail={
        <>
          {context ? <Text style={text(theme, 12, "400", true)}>{contextLine(context)}</Text> : null}
          {problem ? <Note tone={context?.unsupported || !context ? "danger" : "warning"} theme={theme}>{problem}</Note> : null}
        </>
      }
      aside={
        <Toggle<Follow>
          label={`${name} in this repository's sandboxes`}
          options={[
            { value: "follow", label: `Follow (${globally ? "on" : "off"})` },
            { value: "on", label: "On" },
            { value: "off", label: "Off" },
          ]}
          value={follow}
          onChange={onFollow}
          theme={theme}
        />
      }
      theme={theme}
    />
  );
}
