import { Image, Platform, Pressable, Text, View } from "react-native";
import { CATALOG, logoUri, serviceDomains, type CatalogAgent } from "../shared/catalog";
import { claudeBlocked, hasGateway, type AgentCredentials } from "./agent-credentials";
import { Disclosure, Field, surface, text, tint, toneColor, type Theme, type Tone } from "./kit";

/** The domains choosing the agent approves its key for: its service's, as the plugin binds them. */
function hostsOf(agent: CatalogAgent): string {
  return serviceDomains(agent.credential!.service).join(" and ");
}

/** How an agent will get its credential, in words and a tone: what the card says under its name. */
function credentialLine(agent: CatalogAgent, credentials: AgentCredentials | undefined, typed: boolean): { text: string; tone: Tone } {
  if (!agent.credential) return { text: "Needs no credential.", tone: "success" };
  if (!credentials) return { text: "Checking its credential…", tone: "neutral" };
  if (agent.provider === "claude" && typeof credentials === "object" && credentials.gatewayError) {
    return { text: `Your Claude settings cannot be read (${credentials.gatewayError}): fix them to create a sandbox with Claude.`, tone: "danger" };
  }
  if (hasGateway(agent, credentials)) return { text: "Signs in through your Claude gateway.", tone: "success" };
  const approval = `Choosing it lets the sandbox use that key on ${hostsOf(agent)}.`;
  if (typed) return { text: `Uses the ${agent.credential.label} below, for this sandbox only. ${approval}`, tone: "success" };
  if (credentials === "failed" || credentials.global === null) {
    return { text: `Stored keys could not be checked: type its ${agent.credential.label} below, or ${agent.displayName} may start turned off.`, tone: "warning" };
  }
  if (credentials.global.includes(agent.credential.service)) {
    // sbx lists a secret's name, not whether it is a key or a sign-in, which leaves the agent off.
    return {
      text: `Uses your stored ${agent.credential.service} credential (global) if it is the ${agent.credential.label}; a sign-in leaves ${agent.displayName} off for now, so type a key below to be sure. ${approval}`,
      tone: "success",
    };
  }
  return { text: `No ${agent.credential.label} stored: ${agent.displayName} will be installed and turned off.`, tone: "warning" };
}

/**
 * The agent's logo as an image, never inline SVG, so it cannot run anything. The native app's Image
 * does not draw SVG: there, the name's initial stands in.
 */
function Logo({ agent, theme }: { agent: CatalogAgent; theme: Theme }) {
  const box = { width: 36, height: 36, borderRadius: 8 };
  if (Platform.OS === "web") return <Image source={{ uri: logoUri(agent) }} accessibilityIgnoresInvertColors style={box} />;
  return (
    <View style={{ ...box, alignItems: "center", justifyContent: "center", backgroundColor: surface(theme, 1) }}>
      <Text style={text(theme, 16, "700")}>{agent.displayName.charAt(0)}</Text>
    </View>
  );
}

function AgentCard({
  agent,
  selected,
  onToggle,
  credentials,
  keyValue,
  onKey,
  sharedWith,
  theme,
}: {
  agent: CatalogAgent;
  selected: boolean;
  onToggle(): void;
  credentials: AgentCredentials | undefined;
  keyValue: string;
  onKey(value: string): void;
  /** The other chosen agents whose card asks for the same key: one value serves them all. */
  sharedWith: string[];
  theme: Theme;
}) {
  const accent = toneColor(theme, "accent");
  const line = credentialLine(agent, credentials, keyValue.trim() !== "");
  // No key helps Claude while its settings cannot be read.
  const asksKey = selected && agent.credential && credentials && !hasGateway(agent, credentials) && !claudeBlocked([agent.id], credentials);
  return (
    <View
      style={{
        gap: 10,
        padding: 14,
        borderRadius: 12,
        borderWidth: 1.5,
        borderColor: selected ? accent : "transparent",
        backgroundColor: selected ? tint(theme, accent, 0.1) : surface(theme, 2),
      }}
    >
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={agent.displayName}
        accessibilityState={{ checked: selected }}
        onPress={onToggle}
        style={{ flexDirection: "row", alignItems: "center", gap: 12 }}
      >
        <View
          style={{
            width: 18,
            height: 18,
            borderRadius: 5,
            borderWidth: 2,
            borderColor: selected ? accent : tint(theme, theme.colors.foregroundMuted, 0.6),
            backgroundColor: selected ? accent : "transparent",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {selected ? <Text style={{ color: "#ffffff", fontSize: 12, fontWeight: "700", lineHeight: 14 }}>✓</Text> : null}
        </View>
        <Logo agent={agent} theme={theme} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={text(theme, 14, selected ? "600" : "500")}>
            {agent.displayName} <Text style={text(theme, 12, "400", true)}>{agent.version}</Text>
          </Text>
          <Text style={text(theme, 12, "400", true)}>{agent.shortDescription}</Text>
        </View>
      </Pressable>
      <Text style={{ ...text(theme, 12), color: line.tone === "neutral" ? theme.colors.foregroundMuted : toneColor(theme, line.tone) }}>
        {line.text}
      </Text>
      {asksKey ? (
        // In a row: a Field grows along its parent's main axis.
        <View style={{ flexDirection: "row" }}>
          <Field
            label={`${agent.credential!.label} for this sandbox only${sharedWith.length > 0 ? `, shared with ${sharedWith.join(" and ")}` : ""} (optional)`}
            hint="Stored with sbx before the VM is created, removed with the sandbox; never shown again."
            secure
            value={keyValue}
            onChangeText={onKey}
            error={/[\r\n]/.test(keyValue.trim()) ? "A key is one line." : null}
            theme={theme}
          />
        </View>
      ) : null}
      <Disclosure title="Reaches" label={`What ${agent.displayName} reaches`} notes={[agent.hosts.join(", ")]} theme={theme} />
    </View>
  );
}

export type { AgentCredentials };

/**
 * The catalog's agents as cards to pick from, with each one's credential (and a field for a key for
 * this sandbox only) and the hosts its kit lets the sandbox reach.
 */
export function AgentPicker({
  mix,
  onMix,
  keys,
  onKeys,
  credentials,
  theme,
}: {
  mix: readonly string[];
  onMix(mix: string[]): void;
  keys: Record<string, string>;
  onKeys(keys: Record<string, string>): void;
  credentials: AgentCredentials | undefined;
  theme: Theme;
}) {
  return (
    <View role="group" accessibilityLabel="Agents" style={{ gap: 8 }}>
      {CATALOG.map((agent) => {
        const selected = mix.includes(agent.id);
        const service = agent.credential?.service;
        // Agents whose card shows the same key field (same service, chosen, no gateway in the way).
        const sharedWith = CATALOG.filter(
          (other) => other !== agent && service && other.credential?.service === service && mix.includes(other.id) && !hasGateway(other, credentials) && !claudeBlocked([other.id], credentials),
        ).map((other) => other.displayName);
        return (
          <AgentCard
            key={agent.id}
            agent={agent}
            selected={selected}
            onToggle={() => onMix(CATALOG.filter((entry) => (entry === agent ? !selected : mix.includes(entry.id))).map((entry) => entry.id))}
            credentials={credentials}
            keyValue={service ? (keys[service] ?? "") : ""}
            onKey={(value) => service && onKeys({ ...keys, [service]: value })}
            sharedWith={sharedWith}
            theme={theme}
          />
        );
      })}
    </View>
  );
}
