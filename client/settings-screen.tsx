import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useId, useState } from "react";
import { Text, View } from "react-native";
import { sandboxSettings } from "../shared/settings";
import { errorMessage } from "./format";
import { useKubeContexts } from "./host-queries";
import { adminsOf, adminWarning, contextLine, contextProblem, KUBE_CROSSES, KUBE_REQUIREMENTS, kubernetesSave } from "./kube-texts";

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(sandboxSettings);
  if (settings.status === "loading") return null;
  if (settings.status !== "ready") {
    return (
      <View style={{ gap: 12 }}>
        <Text style={{ color: theme.colors.statusDanger }}>{settings.error}</Text>
        {settings.status === "invalid" ? (
          <SettingsCard>
            <SettingsAction label="Stored settings are invalid" actionLabel="Reset" onPress={() => void settings.reset()} />
          </SettingsCard>
        ) : null}
      </View>
    );
  }
  return <SettingsForm key={JSON.stringify([settings.values.hostKeepAliveMinutes, settings.values.kubernetes])} settings={settings} theme={theme} />;
}

type ReadySettings = Extract<ReturnType<typeof useSettings<typeof sandboxSettings.schema>>, { status: "ready" }>;

/**
 * The plugin-wide settings. A repository's network rules, MCP servers and own Kubernetes choices
 * are set on the Sandbox hosts screen, per host.
 */
function SettingsForm({ settings, theme }: { settings: ReadySettings; theme: PluginSurfaceProps["theme"] }) {
  const [keepAlive, setKeepAlive] = useState(String(settings.values.hostKeepAliveMinutes));
  const [kubeEnabled, setKubeEnabled] = useState(settings.values.kubernetes.enabled);
  const [kubeconfig, setKubeconfig] = useState(settings.values.kubernetes.kubeconfig);
  const [kubeContexts, setKubeContexts] = useState<string[]>(settings.values.kubernetes.contexts);
  // The contexts listed are those of the kubeconfig last read: typing a path does not run kubectl.
  const previewId = useId();
  const [preview, setPreview] = useState({ path: settings.values.kubernetes.kubeconfig, attempt: 0 });
  const contexts = useKubeContexts(preview.path, kubeEnabled ? kubeContexts : [], `${previewId}:${preview.attempt}`);
  const [error, setError] = useState<string | null>(null);

  const readOk = !!contexts.data && !contexts.data.error && !contexts.error && !contexts.isPlaceholderData && !contexts.isFetching;
  const draft = { enabled: kubeEnabled, kubeconfig: kubeconfig.trim(), contexts: [...kubeContexts].sort() };
  const update = kubernetesSave(settings.values.kubernetes, draft, preview.path, readOk);

  async function save() {
    if (!update) return;
    const minutes = Number(keepAlive);
    if (!(keepAlive.trim() !== "" && Number.isInteger(minutes) && minutes >= 0)) {
      setError("Minutes must be a whole number, 0 or more (0 = keep running).");
      return;
    }
    setError(null);
    if (!(await settings.save({ ...settings.values, hostKeepAliveMinutes: minutes, kubernetes: update }, settings.revision))) {
      setError("The settings were not saved: they changed elsewhere. Reload and try again.");
    }
  }

  const listed = contexts.data?.contexts ?? [];
  const names = [...new Set([...listed.map((context) => context.name), ...kubeContexts])];
  const { admins, unknown } = adminsOf(kubeEnabled ? kubeContexts : [], listed);
  const toggle = (name: string, on: boolean) => setKubeContexts((current) => (on ? [...new Set([...current, name])] : current.filter((item) => item !== name)));
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12 } as const;

  return (
    <View style={{ gap: 24 }}>
      <SettingsSection title="Sandbox hosts">
        <SettingsCard>
          <SettingsInput
            label="Keep sandbox hosts running without agents (minutes, 0 = always)"
            hint="A sandbox host whose agents are all archived stops its VM after this long; Start brings it back. One whose workspaces are all archived is archived after two minutes."
            initialValue={keepAlive}
            onChangeText={setKeepAlive}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Kubernetes">
        <SettingsCard>
          <SettingsSwitch
            label="This host's Kubernetes in sandbox hosts"
            hint="Their VMs get kubectl and the chosen contexts, through a front on this host that keeps the credentials here. A change reaches running sandbox hosts at once; one made without Kubernetes needs Recreate. A repository can choose otherwise on its sandbox hosts' Kubernetes tab."
            value={kubeEnabled}
            onValueChange={setKubeEnabled}
          />
          <SettingsInput
            label="Kubeconfig"
            hint="Empty: the KUBECONFIG of Paseo's daemon, else ~/.kube/config. Use a trusted file: a selected context can run a sign-in command on this host."
            initialValue={kubeconfig}
            placeholder="~/.kube/config"
            onChangeText={setKubeconfig}
          />
          <SettingsAction
            label={contexts.isFetching ? "Reading the kubeconfig…" : (contexts.data?.file ?? "Contexts of the kubeconfig")}
            actionLabel="Read again"
            disabled={contexts.isFetching}
            onPress={() => setPreview((previous) => ({ path: kubeconfig.trim(), attempt: previous.attempt + 1 }))}
          />
          {names.map((name) => {
            const context = listed.find((item) => item.name === name);
            const problem = context ? contextProblem(context) : readOk ? "Not in this host's kubeconfig." : null;
            const on = kubeContexts.includes(name);
            return (
              <SettingsSwitch
                key={name}
                label={name}
                hint={context ? contextLine(context) : undefined}
                error={problem}
                value={on}
                // A context that cannot be used can be turned off, not on.
                disabled={!on && (!context || context.unsupported !== null)}
                onValueChange={(value) => toggle(name, value)}
              />
            );
          })}
        </SettingsCard>
        {contexts.data?.error ? <Text style={{ color: theme.colors.statusDanger }}>{contexts.data.error}</Text> : null}
        {contexts.error ? <Text style={{ color: theme.colors.statusDanger }}>{errorMessage(contexts.error)}</Text> : null}
        {adminWarning(admins, unknown) ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{adminWarning(admins, unknown)}</Text> : null}
        <Text style={muted}>{KUBE_CROSSES}</Text>
        <Text style={muted}>{KUBE_REQUIREMENTS.map((line) => `• ${line}`).join("\n")}</Text>
      </SettingsSection>
      <SettingsCard>
        <SettingsAction
          label={!update ? "Read the kubeconfig before saving" : (error ?? settings.saveError ?? (update !== draft ? "Save with Kubernetes off; pending Kubernetes edits are not saved" : "Save settings"))}
          actionLabel={settings.saving ? "Saving…" : "Save"}
          disabled={settings.saving || !update}
          onPress={() => void save()}
        />
      </SettingsCard>
      {error ? <Text style={{ color: theme.colors.statusDanger }}>{error}</Text> : null}
    </View>
  );
}
