import {
  Alert,
  Badge,
  Button,
  ChoiceCard,
  Drawer,
  Field,
  IconButton,
  Input,
  Select,
  Tabs,
  ToggleGroup,
  useKitTokens,
  type DrawerMode,
  type Tone,
} from "@drungrin/paseo-ui-kit";
import { useState } from "react";
import { Image, Platform, Text, View } from "react-native";
import { AGENT_ACCESS, PI_API_TYPES, SBX_TOKEN_MIN, type AccessMode, type PiApiType } from "../shared/access";
import { CATALOG, logoUri, mixCredentialConflict, serviceDomains, signInOf, type CatalogAgent } from "../shared/catalog";
import {
  MODE_CHOICE_LABEL,
  blankDraft,
  chosenMode,
  draftPath,
  draftSummary,
  endpointProblem,
  keptToken,
  templateLacksToken,
  modeChoices,
  type AccessDraft,
  type AccessDrafts,
  type RecordedAccess,
} from "./agent-access";
import { signedIn, templateHasKey, type AgentCredentials } from "./agent-credentials";
import { ChatGptSignIn } from "./chatgpt-signin";
import { HelperText, MonoText } from "./frame";

function hostsOf(agent: CatalogAgent): string {
  return serviceDomains(agent.credential!.service).join(" and ");
}

const MODE_HINT: Record<AccessMode, string> = {
  key: "The agent's own service, with a key for this sandbox or your global one.",
  signin: "The instance's sign-in, kept by sbx.",
  gateway: "Your Host gateway, through this sandbox's host front.",
  endpoint: "An endpoint of your choice, for this sandbox only.",
};

function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/**
 * An agent card's badge and its drawer's status: how the agent reaches its model in the chosen mode
 * (`chosenMode`), and for an endpoint where its token lives, or why it cannot go yet.
 */
export function agentCredentialStatus(
  agent: CatalogAgent,
  credentials: AgentCredentials | undefined,
  typed: boolean,
  mode: AccessMode | null,
  draft?: AccessDraft,
  recorded?: RecordedAccess,
  /** New sandbox from a template that stores this agent's key (a sandbox-only secret of its service). */
  templateKey = false,
): { badge: string; tone: Tone; detail: string } {
  if (!agent.credential && modeChoices(agent, credentials).length === 0) {
    return { badge: "No key needed", tone: "success", detail: "Ready to run without a credential." };
  }
  if (!credentials) {
    return { badge: "Checking…", tone: "neutral", detail: "Checking stored credentials…" };
  }
  if (mode === null) {
    if (agent.provider === "claude" && typeof credentials === "object" && credentials.gatewayError) {
      return {
        badge: "Settings error",
        tone: "destructive",
        detail: `Your Claude settings cannot be read (${credentials.gatewayError}). Fix them to use the Host gateway, or choose an API key or an endpoint.`,
      };
    }
    return { badge: "Choose access", tone: "warning", detail: `Choose how ${agent.displayName} reaches its model.` };
  }
  if (mode === "endpoint") {
    const problem = draft ? endpointProblem(agent, draft, recorded) : `Enter ${agent.displayName}'s endpoint URL.`;
    if (problem || !draft) return { badge: "Endpoint incomplete", tone: "warning", detail: problem ?? "" };
    const path = draftPath(draft);
    const detail =
      path === "sbx"
        ? "HTTPS on a DNS name: sbx hides the token. It is stored with sbx for this sandbox before the VM is created, the VM sees only a placeholder, and it goes with the sandbox."
        : draft.token.trim() || keptToken(draft, recorded)
          ? "HTTP, IP or loopback: sbx substitutes nothing there, so the plugin keeps the token on this host (mode 0600) and this sandbox's host front adds it. It goes with the sandbox."
          : "HTTP, IP or loopback, with no token: this sandbox's host front reaches it as it is.";
    return { badge: draftSummary(agent, draft, recorded), tone: "success", detail };
  }
  if (mode === "gateway") {
    return { badge: "Host gateway", tone: "success", detail: "Signs in through your Host gateway." };
  }
  const signIn = signInOf(agent);
  if (mode === "signin" && signIn) {
    return {
      badge: `${signIn.label} sign-in`,
      tone: "success",
      detail: `Uses your ${signIn.label} sign-in, shared by every sandbox host. It takes precedence over any ${agent.credential?.label ?? "key"}, so none is asked for.`,
    };
  }
  if (!agent.credential) return { badge: "No key needed", tone: "success", detail: "Ready to run without a credential." };
  const approval = `Allows the sandbox to use this key on ${hostsOf(agent)}.`;
  if (typed) {
    return { badge: "Sandbox key", tone: "success", detail: `Uses the ${agent.credential.label} below for this sandbox only. ${approval}` };
  }
  if (templateKey) {
    return {
      badge: "Template key",
      tone: "success",
      detail: `Uses the ${agent.credential.label} the template stores, for this sandbox only. Enter one below to use another. ${approval}`,
    };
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

/** The drawer's endpoint fields: URL, token, Claude's header, Pi's API type, the model id, and where the token will live. */
function EndpointFields({ agent, draft, onDraft, recorded }: { agent: CatalogAgent; draft: AccessDraft; onDraft(draft: AccessDraft): void; recorded?: RecordedAccess }) {
  const wiring = AGENT_ACCESS[agent.id]?.endpoint;
  const path = draftPath(draft);
  const kept = keptToken(draft, recorded);
  const lacking = templateLacksToken(draft, recorded) ? " The template lacks the token for this URL: enter it." : "";
  const tokenHint =
    path === "sbx"
      ? `HTTPS on a DNS name: sbx hides the token (a custom secret of this sandbox; at least ${SBX_TOKEN_MIN} characters). The VM sees only a placeholder.${
          kept
            ? " Leave it empty to use the token the template stores for this URL."
            : recorded?.token === "sbx" && recorded.stored === undefined
              ? " sbx dropped it with the old VM: enter it again."
              : lacking
        }`
      : path === "host"
        ? `HTTP, IP or loopback: sbx substitutes nothing there, so the plugin keeps the token on this host (mode 0600) and the host front adds it.${lacking || ` Optional.${kept ? " Leave it empty to keep the token stored for this URL: the server reuses it." : ""}`}`
        : "Where it lives depends on the URL: sbx hides it for HTTPS on a DNS name; for HTTP, IP or loopback the plugin keeps it on this host.";
  const set = (patch: Partial<AccessDraft>) => onDraft({ ...draft, ...patch });
  return (
    <View style={{ gap: 12 }}>
      <Field label="Endpoint URL" hint={wiring ? `It must speak the ${wiring.speaks}.` : undefined}>
        <Input
          value={draft.url}
          onChangeText={(url) => set({ url })}
          accessibilityLabel={`${agent.displayName} endpoint URL`}
          placeholder="https://api.example.com"
          monospace
        />
      </Field>
      <Field label="Token" hint={tokenHint}>
        <Input
          value={draft.token}
          onChangeText={(token) => set({ token })}
          accessibilityLabel={`${agent.displayName} endpoint token`}
          placeholder={kept ? (recorded?.stored ? "Stored in the template" : "Kept on this host") : "Paste the endpoint's token"}
          secureTextEntry
          revealable
          monospace
        />
      </Field>
      {agent.id === "claude" ? (
        <Field label="Token header" hint="Bearer sets ANTHROPIC_AUTH_TOKEN; API key header sets ANTHROPIC_API_KEY (x-api-key).">
          <ToggleGroup<"bearer" | "api-key">
            value={draft.auth}
            onChange={(auth) => set({ auth })}
            accessibilityLabel="Claude Code token header"
            options={[
              { value: "bearer", label: "Bearer" },
              { value: "api-key", label: "API key header" },
            ]}
          />
        </Field>
      ) : null}
      {agent.id === "pi" ? (
        <Field label="API type" hint="The protocol the endpoint speaks. Required.">
          <Select<PiApiType>
            value={draft.apiType}
            onChange={(apiType) => set({ apiType })}
            accessibilityLabel="Pi API type"
            placeholder="Choose an API type"
            options={PI_API_TYPES.map((type) => ({ value: type, label: type }))}
          />
        </Field>
      ) : null}
      <Field label={wiring?.modelRequired ? "Model id" : "Model id (optional)"} hint={wiring?.modelRequired ? "Required: it becomes the agent's default model." : "Leave empty for the agent's default."}>
        <Input
          value={draft.model}
          onChangeText={(model) => set({ model })}
          accessibilityLabel={`${agent.displayName} model id`}
          placeholder="model-id"
          monospace
        />
      </Field>
    </View>
  );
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
  draft,
  onDraft,
  recorded,
  templateKeys = [],
  onClose,
  mode = "modal",
  compact = false,
}: {
  agent: CatalogAgent | null;
  credentials: AgentCredentials | undefined;
  keyValue: string;
  onKey(value: string): void;
  /** The agent's access as typed (none: the instance's default), and on Recreate its recorded one. */
  draft: AccessDraft | undefined;
  onDraft(draft: AccessDraft): void;
  recorded?: RecordedAccess;
  /** The services whose key the template stores (New sandbox from a template). */
  templateKeys?: readonly string[];
  onClose(): void;
  mode?: DrawerMode;
  compact?: boolean;
}) {
  const [tab, setTab] = useState<"credentials" | "network">("credentials");
  const tokens = useKitTokens();

  if (!agent) return null;

  const access = chosenMode(agent, credentials, draft);
  const choices = modeChoices(agent, credentials);
  const status = agentCredentialStatus(agent, credentials, keyValue.trim() !== "", access, draft, recorded, templateHasKey(agent, templateKeys));
  const asksKey = Boolean(agent.credential) && access === "key";
  const offersSignIn =
    signInOf(agent) !== null && typeof credentials === "object" && Array.isArray(credentials.signIns) && access !== "endpoint";
  const endpointDraft = access === "endpoint" ? (draft ?? blankDraft("endpoint")) : null;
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

          {choices.length > 1 ? (
            <Field label="Access" hint="Only the modes this instance offers can be chosen.">
              <Select<AccessMode>
                value={access}
                onChange={(next) => onDraft({ ...(draft ?? blankDraft(next)), mode: next })}
                accessibilityLabel={`${agent.displayName} access`}
                placeholder="Choose how it reaches its model"
                showDescriptionInTrigger
                options={choices.map((choice) => ({
                  value: choice.mode,
                  label: MODE_CHOICE_LABEL[choice.mode],
                  description: choice.reason ? `Unavailable: ${sentence(choice.reason)}` : MODE_HINT[choice.mode],
                  disabled: !choice.available,
                }))}
              />
            </Field>
          ) : null}

          {endpointDraft ? <EndpointFields agent={agent} draft={endpointDraft} onDraft={onDraft} recorded={recorded} /> : null}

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
          {endpointDraft && draftPath(endpointDraft) ? (
            <HelperText>
              {draftPath(endpointDraft) === "sbx"
                ? "Its endpoint's host and port are allowed too, for this sandbox only."
                : "Its endpoint is reached through this sandbox's host front, on this host."}
            </HelperText>
          ) : null}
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
  draft,
  recorded,
  templateKeys,
  conflict,
}: {
  agent: CatalogAgent;
  selected: boolean;
  configuring: boolean;
  onToggle(): void;
  onConfigure(): void;
  credentials: AgentCredentials | undefined;
  keyValue: string;
  draft: AccessDraft | undefined;
  recorded?: RecordedAccess;
  templateKeys: readonly string[];
  conflict: string | null;
}) {
  const access = chosenMode(agent, credentials, draft);
  const status = agentCredentialStatus(agent, credentials, keyValue.trim() !== "", access, draft, recorded, templateHasKey(agent, templateKeys));
  const keyError = access === "key" && /[\r\n]/.test(keyValue.trim()) ? "Key must be a single line." : null;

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
          icon="Settings"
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
  drafts,
  onDrafts,
  recorded = [],
  templateKeys = [],
  credentials,
  configuringId,
  onConfigure,
}: {
  mix: readonly string[];
  onMix(mix: string[]): void;
  keys: Record<string, string>;
  onKeys(keys: Record<string, string>): void;
  drafts: AccessDrafts;
  onDrafts(drafts: AccessDrafts): void;
  /** Recreate: the host's recorded access; New sandbox: the template's. For the token prompts. */
  recorded?: readonly RecordedAccess[];
  /** New sandbox from a template: the services whose key it stores. */
  templateKeys?: readonly string[];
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
            draft={drafts[agent.id]}
            recorded={recorded.find((entry) => entry.id === agent.id)}
            templateKeys={templateKeys}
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
          draft={activeAgent ? drafts[activeAgent.id] : undefined}
          onDraft={(draft) => {
            if (activeAgent) onDrafts({ ...drafts, [activeAgent.id]: draft });
          }}
          recorded={activeAgent ? recorded.find((entry) => entry.id === activeAgent.id) : undefined}
          templateKeys={templateKeys}
          onClose={() => setActiveId(null)}
          mode="modal"
        />
      ) : null}
    </View>
  );
}
