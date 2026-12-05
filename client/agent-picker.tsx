import { Alert, Badge, ChoiceCard, Disclosure, Field, Input, useKitTokens, type Tone } from "@drungrin/paseo-ui-kit";
import { Image, Platform, Text, View } from "react-native";
import { CATALOG, logoUri, mixCredentialConflict, serviceDomains, signInOf, type CatalogAgent } from "../shared/catalog";
import { claudeBlocked, hasGateway, signedIn, type AgentCredentials } from "./agent-credentials";
import { ChatGptSignIn } from "./chatgpt-signin";
import { HelperText, MonoText } from "./frame";

function hostsOf(agent: CatalogAgent): string {
  return serviceDomains(agent.credential!.service).join(" and ");
}

function credentialStatus(
  agent: CatalogAgent,
  credentials: AgentCredentials | undefined,
  typed: boolean,
): { badge: string; tone: Tone; detail: string } {
  if (!agent.credential) {
    return { badge: "No key needed", tone: "success", detail: "Ready to run without a credential." };
  }
  if (!credentials) {
    return { badge: "Checking…", tone: "neutral", detail: "Checking stored credentials…" };
  }
  if (agent.provider === "claude" && typeof credentials === "object" && credentials.gatewayError) {
    return {
      badge: "Settings error",
      tone: "destructive",
      detail: `Your Claude settings cannot be read (${credentials.gatewayError}). Fix them to create a sandbox with Claude.`,
    };
  }
  if (hasGateway(agent, credentials)) {
    return { badge: "Claude gateway", tone: "success", detail: "Signs in through your host Claude gateway." };
  }
  const signIn = signInOf(agent);
  if (signIn && signedIn(agent, credentials)) {
    return {
      badge: `${signIn.label} sign-in`,
      tone: "success",
      detail: `Uses your ${signIn.label} sign-in, shared by every sandbox host. It takes precedence over any ${agent.credential.label}, so none is asked for.`,
    };
  }
  const approval = `Allows the sandbox to use this key on ${hostsOf(agent)}.`;
  if (typed) {
    return { badge: "Sandbox key", tone: "success", detail: `Uses the ${agent.credential.label} below for this sandbox only. ${approval}` };
  }
  if (credentials === "failed" || credentials.global === null) {
    return {
      badge: "Unverified",
      tone: "warning",
      detail: `Could not check stored keys. Enter a ${agent.credential.label} below or ${agent.displayName} may start off.`,
    };
  }
  if (credentials.global.includes(agent.credential.service)) {
    return {
      badge: "Global key",
      tone: "success",
      detail: `Uses your global ${agent.credential.service} credential if it is an API key (otherwise enter one below). ${approval}`,
    };
  }
  return {
    badge: "Key missing",
    tone: "warning",
    detail: `No ${agent.credential.label} stored: ${agent.displayName} will be installed but turned off unless you add one below.`,
  };
}

function Logo({ agent }: { agent: CatalogAgent }) {
  const tokens = useKitTokens();
  const box = { width: 32, height: 32, borderRadius: tokens.radius.md };
  if (Platform.OS === "web") {
    return <Image source={{ uri: logoUri(agent) }} accessibilityIgnoresInvertColors style={box} />;
  }
  return (
    <View style={{ ...box, alignItems: "center", justifyContent: "center", backgroundColor: tokens.muted }}>
      <Text style={{ color: tokens.foreground, fontSize: 15, fontWeight: "700" }}>{agent.displayName.charAt(0)}</Text>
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
  conflict,
}: {
  agent: CatalogAgent;
  selected: boolean;
  onToggle(): void;
  credentials: AgentCredentials | undefined;
  keyValue: string;
  onKey(value: string): void;
  conflict: string | null;
}) {
  const status = credentialStatus(agent, credentials, keyValue.trim() !== "");
  const asksKey =
    selected &&
    agent.credential &&
    credentials &&
    !hasGateway(agent, credentials) &&
    !signedIn(agent, credentials) &&
    !claudeBlocked([agent.id], credentials);
  // The sign-in needs to know whether one is stored already: not offered while that is unknown.
  const offersSignIn = selected && signInOf(agent) !== null && typeof credentials === "object" && Array.isArray(credentials.signIns);
  const keyError = /[\r\n]/.test(keyValue.trim()) ? "Key must be a single line." : null;

  return (
    <ChoiceCard
      mode="checkbox"
      title={agent.displayName}
      subtitle={agent.version}
      description={conflict ?? agent.shortDescription}
      accessibilityLabel={conflict ? `${agent.displayName}. ${conflict}` : agent.displayName}
      disabled={Boolean(conflict)}
      leading={<Logo agent={agent} />}
      badge={<Badge label={status.badge} tone={status.tone} />}
      selected={selected}
      onPress={onToggle}
    >
      {selected ? (
        <View style={{ gap: 10 }}>
          <HelperText tone={status.tone === "neutral" ? undefined : status.tone}>{status.detail}</HelperText>
          {asksKey ? (
            <Field
              label={`${agent.credential!.label} for this sandbox — optional`}
              hint="Stored with sbx before the VM is created and removed with the sandbox. Never shown again."
              error={keyError}
            >
              <Input
                value={keyValue}
                onChangeText={onKey}
                accessibilityLabel={`${agent.displayName} ${agent.credential!.label}`}
                placeholder={`Paste ${agent.credential!.label}`}
                secureTextEntry
                invalid={Boolean(keyError)}
              />
            </Field>
          ) : null}
          {offersSignIn && typeof credentials === "object" ? (
            <ChatGptSignIn
              signedIn={signedIn(agent, credentials)}
              replacesKey={!signedIn(agent, credentials) && (credentials.global ?? []).includes(agent.credential!.service)}
            />
          ) : null}
          <Disclosure title="Allowed network hosts" summary={`${agent.hosts.length} hosts`}>
            <MonoText muted>{agent.hosts.join(", ")}</MonoText>
          </Disclosure>
        </View>
      ) : null}
    </ChoiceCard>
  );
}

export type { AgentCredentials };

/**
 * The catalog's agents as selectable cards, showing credential badges at a glance and revealing
 * per-sandbox key inputs and network domains when selected.
 */
export function AgentPicker({
  mix,
  onMix,
  keys,
  onKeys,
  credentials,
}: {
  mix: readonly string[];
  onMix(mix: string[]): void;
  keys: Record<string, string>;
  onKeys(keys: Record<string, string>): void;
  credentials: AgentCredentials | undefined;
}) {
  const conflict = mixCredentialConflict(mix);
  return (
    <View role="group" accessibilityLabel="Agents" style={{ gap: 8 }}>
      {conflict ? <Alert tone="warning" title="Incompatible agents" description={conflict} /> : null}
      {CATALOG.map((agent) => {
        const selected = mix.includes(agent.id);
        // Selected cards stay editable so an incompatible saved mix can be repaired.
        const blocked = selected
          ? null
          : conflict
            ? "Remove one of the selected conflicting agents before adding another."
            : mixCredentialConflict([...mix, agent.id]);

        return (
          <AgentCard
            key={agent.id}
            agent={agent}
            selected={selected}
            onToggle={() =>
              onMix(
                CATALOG.filter((entry) => (entry === agent ? !selected : mix.includes(entry.id))).map((entry) => entry.id),
              )
            }
            credentials={credentials}
            keyValue={keys[agent.id] ?? ""}
            onKey={(value) => onKeys({ ...keys, [agent.id]: value })}
            conflict={blocked}
          />
        );
      })}
    </View>
  );
}
