import { Image, Pressable, Text, View } from "react-native";
import { CATALOG, logoUri, type CatalogAgent } from "../shared/catalog";
import { Disclosure, Field, surface, text, tint, toneColor, type Theme, type Tone } from "./kit";

/**
 * What New sandbox workspace knows about the credentials: Claude's gateway (or why the Claude
 * settings cannot be read), and the global secrets by service (null: not listed). `failed`: none
 * of it could be checked.
 */
export type AgentCredentials = { gateway: boolean; gatewayError: string | null; global: readonly string[] | null } | "failed";

/** Claude is chosen but its settings cannot be read: the creation would be refused. */
export function claudeBlocked(mix: readonly string[], credentials: AgentCredentials | undefined): boolean {
  return typeof credentials === "object" && credentials.gatewayError !== null && CATALOG.some((agent) => agent.provider === "claude" && mix.includes(agent.id));
}

/** The services whose key a sandbox with these agents may be given, Claude's only without a gateway. */
export function keyServices(mix: readonly string[], credentials: AgentCredentials | undefined): string[] {
  return CATALOG.filter((agent) => mix.includes(agent.id) && agent.credential && !hasGateway(agent, credentials)).map(
    (agent) => agent.credential!.service,
  );
}

function hasGateway(agent: CatalogAgent, credentials: AgentCredentials | undefined): boolean {
  return agent.provider === "claude" && typeof credentials === "object" && credentials.gateway;
}

function hostsOf(agent: CatalogAgent): string {
  return agent.credential!.apiKeyDomains.join(" and ");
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
    return { text: `Stored keys could not be checked: type a ${agent.credential.label} below, or ${agent.displayName} may start turned off.`, tone: "warning" };
  }
  if (credentials.global.includes(agent.credential.service)) {
    // sbx lists a secret's name, not whether it is a key or a sign-in, which leaves the agent off.
    return {
      text: `Uses your stored ${agent.credential.service} credential (global) if it is an ${agent.credential.label}; a sign-in leaves ${agent.displayName} off for now, so type a key below to be sure. ${approval}`,
      tone: "success",
    };
  }
  return { text: `No ${agent.credential.label} stored: ${agent.displayName} will be installed and turned off.`, tone: "warning" };
}

function AgentCard({
  agent,
  selected,
  onToggle,
  credentials,
  keyValue,
  onKey,
  theme,
}: {
  agent: CatalogAgent;
  selected: boolean;
  onToggle(): void;
  credentials: AgentCredentials | undefined;
  keyValue: string;
  onKey(value: string): void;
  theme: Theme;
}) {
  const accent = toneColor(theme, "accent");
  const line = credentialLine(agent, credentials, keyValue.trim() !== "");
  // No key helps Claude while its settings cannot be read.
  const blocked = agent.provider === "claude" && typeof credentials === "object" && credentials.gatewayError !== null;
  const asksKey = selected && agent.credential && credentials && !hasGateway(agent, credentials) && !blocked;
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
        {/* An image, never inline SVG: the logo cannot run anything. */}
        <Image source={{ uri: logoUri(agent) }} accessibilityIgnoresInvertColors style={{ width: 36, height: 36, borderRadius: 8 }} />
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
            label={`${agent.credential!.label} for this sandbox only (optional)`}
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
        return (
          <AgentCard
            key={agent.id}
            agent={agent}
            selected={selected}
            onToggle={() => onMix(CATALOG.filter((entry) => (entry === agent ? !selected : mix.includes(entry.id))).map((entry) => entry.id))}
            credentials={credentials}
            keyValue={service ? (keys[service] ?? "") : ""}
            onKey={(value) => service && onKeys({ ...keys, [service]: value })}
            theme={theme}
          />
        );
      })}
    </View>
  );
}
