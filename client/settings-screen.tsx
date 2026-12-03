import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { sandboxSettings } from "../shared/settings";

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
  return <SettingsForm key={settings.revision} settings={settings} theme={theme} />;
}

type ReadySettings = Extract<ReturnType<typeof useSettings<typeof sandboxSettings.schema>>, { status: "ready" }>;

/**
 * The plugin-wide settings. A repository's network rules and MCP servers are set on the Sandbox
 * hosts screen, per host.
 */
function SettingsForm({ settings, theme }: { settings: ReadySettings; theme: PluginSurfaceProps["theme"] }) {
  const [keepAlive, setKeepAlive] = useState(String(settings.values.hostKeepAliveMinutes));
  const [error, setError] = useState<string | null>(null);

  async function save() {
    const minutes = Number(keepAlive);
    if (!(keepAlive.trim() !== "" && Number.isInteger(minutes) && minutes >= 0)) {
      setError("Minutes must be a whole number, 0 or more (0 = keep running).");
      return;
    }
    setError(null);
    if (!(await settings.save({ ...settings.values, hostKeepAliveMinutes: minutes }, settings.revision))) {
      setError("The settings were not saved: they changed elsewhere. Reload and try again.");
    }
  }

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
          <SettingsAction
            label={error ?? settings.saveError ?? "Save settings"}
            actionLabel={settings.saving ? "Saving…" : "Save"}
            disabled={settings.saving}
            onPress={() => void save()}
          />
        </SettingsCard>
        {error ? <Text style={{ color: theme.colors.statusDanger }}>{error}</Text> : null}
      </SettingsSection>
    </View>
  );
}
