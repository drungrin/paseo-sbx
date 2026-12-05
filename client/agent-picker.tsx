import {
  Alert,
  Badge,
  Button,
  ChoiceCard,
  Drawer,
  Field,
  IconButton,
  Input,
  Tabs,
  useKitTokens,
  type DrawerMode,
  type Tone,
} from "@drungrin/paseo-ui-kit";
import { useState } from "react";
import { Image, Platform, Text, View } from "react-native";
import { CATALOG, logoUri, mixCredentialConflict, serviceDomains, signInOf, type CatalogAgent } from "../shared/catalog";
import { claudeBlocked, hasGateway, signedIn, type AgentCredentials } from "./agent-credentials";
import { ChatGptSignIn } from "./chatgpt-signin";
import { HelperText, MonoText } from "./frame";

function hostsOf(agent: CatalogAgent): string {
  return serviceDomains(agent.credential!.service).join(" and ");
}

export function agentCredentialStatus(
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

export function AgentLogo({ agent, size = 32 }: { agent: CatalogAgent; size?: number }) {
  const tokens = useKitTokens();
  const box = { width: size, height: size, borderRadius: size <= 24 ? tokens.radius.sm : tokens.radius.md };
  if (Platform.OS === "web") {
    return <Image source={{ uri: logoUri(agent) }} accessibilityIgnoresInvertColors style={box} />;
  }
  return (
    <View style={{ ...box, alignItems: "center", justifyContent: "center", backgroundColor: tokens.muted }}>
      <Text style={{ color: tokens.foreground, fontSize: Math.round(size * 0.46), fontWeight: "700" }}>
        {agent.displayName.charAt(0)}
      </Text>
    </View>
  );
}

/** Lateral configuration drawer for a single agent's credentials and allowed network hosts. */
export function AgentConfigDrawer({
  agent,
  credentials,
  keyValue,
  onKey,
  onClose,
  mode = "modal",
  compact = false,
}: {
  agent: CatalogAgent | null;
  credentials: AgentCredentials | undefined;
  keyValue: string;
  onKey(value: string): void;
  onClose(): void;
  mode?: DrawerMode;
  compact?: boolean;
}) {
  const [tab, setTab] = useState<"credentials" | "network">("credentials");
  const tokens = useKitTokens();

  if (!agent) return null;

  const status = agentCredentialStatus(agent, credentials, keyValue.trim() !== "");
  const asksKey =
    Boolean(agent.credential) &&
    Boolean(credentials) &&
    !hasGateway(agent, credentials) &&
    !signedIn(agent, credentials) &&
    !claudeBlocked([agent.id], credentials);
  const offersSignIn =
    signInOf(agent) !== null && typeof credentials === "object" && Array.isArray(credentials.signIns);
  const keyError = /[\r\n]/.test(keyValue.trim()) ? "Key must be a single line." : null;

  return (
    <Drawer
      visible={Boolean(agent)}
      mode={mode}
      compact={compact}
      width={360}
      title={`${agent.displayName} configuration`}
      subtitle={`Version ${agent.version}`}
      leading={<AgentLogo agent={agent} size={28} />}
      onClose={onClose}
      footer={
        <>
          {asksKey && keyValue.trim() !== "" ? (
            <Button label="Clear key" size="sm" variant="quiet" onPress={() => onKey("")} />
          ) : null}
          <Button label="Done" size="sm" variant="primary" onPress={onClose} />
        </>
      }
    >
      <Tabs<"credentials" | "network">
        value={tab}
        onChange={setTab}
        accessibilityLabel={`${agent.displayName} configuration tabs`}
        tabs={[
          { value: "credentials", label: "Credentials" },
          { value: "network", label: "Network access", badge: String(agent.hosts.length) },
        ]}
      />

      {tab === "credentials" ? (
        <View style={{ gap: 12 }}>
          <Alert
            tone={status.tone === "neutral" ? "neutral" : status.tone}
            title={status.badge}
            description={status.detail}
          />

          {asksKey ? (
            <Field
              label={`${agent.credential!.label} (this sandbox)`}
              hint="Stored with sbx before the VM is created and removed with the sandbox. Never shown again."
              error={keyError}
            >
              <Input
                value={keyValue}
                onChangeText={onKey}
                accessibilityLabel={`${agent.displayName} ${agent.credential!.label}`}
                placeholder={`Paste ${agent.credential!.label}`}
                secureTextEntry
                revealable
                monospace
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
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <HelperText>
            Outbound network access inside the sandbox is denied by default. When {agent.displayName} is enabled, these hosts are allowed automatically:
          </HelperText>
          <View
            style={{
              padding: 10,
              borderRadius: tokens.radius.md,
              borderWidth: 1,
              borderColor: tokens.border,
              backgroundColor: tokens.muted,
              gap: 6,
            }}
          >
            {agent.hosts.map((host) => (
              <MonoText key={host}>{host}</MonoText>
            ))}
          </View>
        </View>
      )}
    </Drawer>
  );
}

function AgentCard({
  agent,
  selected,
  configuring,
  onToggle,
  onConfigure,
  credentials,
  keyValue,
  conflict,
}: {
  agent: CatalogAgent;
  selected: boolean;
  configuring: boolean;
  onToggle(): void;
  onConfigure(): void;
  credentials: AgentCredentials | undefined;
  keyValue: string;
  conflict: string | null;
}) {
  const status = agentCredentialStatus(agent, credentials, keyValue.trim() !== "");
  const keyError = /[\r\n]/.test(keyValue.trim()) ? "Key must be a single line." : null;

  return (
    <ChoiceCard
      mode="checkbox"
      title={agent.displayName}
      subtitle={agent.version}
      description={conflict ?? keyError ?? agent.shortDescription}
      accessibilityLabel={conflict ? `${agent.displayName}. ${conflict}` : agent.displayName}
      disabled={Boolean(conflict)}
      leading={<AgentLogo agent={agent} />}
      badge={<Badge label={keyError ? "Invalid key" : status.badge} tone={keyError ? "destructive" : status.tone} />}
      selected={selected}
      active={configuring}
      onPress={onToggle}
      trailing={
        <IconButton
          icon="settings"
          accessibilityLabel={`Configure ${agent.displayName}`}
          size="sm"
          variant="quiet"
          active={configuring}
          disabled={Boolean(conflict)}
          onPress={onConfigure}
        />
      }
    />
  );
}

export type { AgentCredentials };

/**
 * The catalog's agents as compact selectable cards with credential badges and a gear action that
 * opens the agent's configuration drawer (controlled externally for inline split view, or modal by default).
 */
export function AgentPicker({
  mix,
  onMix,
  keys,
  onKeys,
  credentials,
  configuringId,
  onConfigure,
}: {
  mix: readonly string[];
  onMix(mix: string[]): void;
  keys: Record<string, string>;
  onKeys(keys: Record<string, string>): void;
  credentials: AgentCredentials | undefined;
  configuringId?: string | null;
  onConfigure?(id: string | null): void;
}) {
  const [internalConfigId, setInternalConfigId] = useState<string | null>(null);
  const controlled = onConfigure !== undefined;
  const activeId = controlled ? (configuringId ?? null) : internalConfigId;
  const setActiveId = controlled ? onConfigure : setInternalConfigId;

  const conflict = mixCredentialConflict(mix);
  const activeAgent = !controlled && activeId ? (CATALOG.find((a) => a.id === activeId) ?? null) : null;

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
            configuring={activeId === agent.id}
            onToggle={() =>
              onMix(
                CATALOG.filter((entry) => (entry === agent ? !selected : mix.includes(entry.id))).map((entry) => entry.id),
              )
            }
            onConfigure={() => setActiveId(activeId === agent.id ? null : agent.id)}
            credentials={credentials}
            keyValue={keys[agent.id] ?? ""}
            conflict={blocked}
          />
        );
      })}

      {!controlled ? (
        <AgentConfigDrawer
          agent={activeAgent}
          credentials={credentials}
          keyValue={activeAgent ? (keys[activeAgent.id] ?? "") : ""}
          onKey={(value) => {
            if (activeAgent) onKeys({ ...keys, [activeAgent.id]: value });
          }}
          onClose={() => setActiveId(null)}
          mode="modal"
        />
      ) : null}
    </View>
  );
}
