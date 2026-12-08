import {
  Alert,
  Badge,
  Button,
  Card,
  CodeBlock,
  Dialog,
  Empty,
  Field,
  Input,
  Section,
  Skeleton,
  Switch,
  ToggleGroup,
  type Tone,
} from "@drungrin/paseo-ui-kit";
import { useState } from "react";
import { View } from "react-native";
import { repositoryRoot, type ListedHost, type TemplateView } from "../shared/hosts";
import { MCP_HEADER_PATTERN, MCP_NAME_PATTERN, mcpNameFromUrl } from "../shared/mcp";
import { errorMessage } from "./format";
import { hostTitle } from "../shared/workspace";
import { HelperText, ItemRow } from "./frame";
import { useAddHostMcp, useHostMcp, useHostProfiles, useMcpRegistry, useRemoveHostMcp, useSetAgentMcp, useSetHostMcp } from "./host-queries";
import { AgentMcpList } from "./profile-matrix";
import { NEXT_SESSION_NOTE } from "./profiles";
import { mcpUsers, usersLine } from "./library";

/**
 * A sandbox host's MCP servers: what it is to have against what its gateway has loaded, changed live
 * with a switch per registered server (its repository's next sandboxes start with the same choice; not a work-folder sandbox's);
 * and, per agent, whether it gets them at all (`AgentMcpSection`).
 * The registry itself (register, sign-in commands, remove) is the MCP servers tab of Sandbox hosts.
 */
export function HostMcpSection({ record, onManage }: { record: ListedHost; onManage?(): void }) {
  const mcp = useHostMcp(record.name);
  // A work-folder sandbox is no one repository's: its choice is not kept as a repository's next one.
  const set = useSetHostMcp(record.name, mcp.data?.wanted, record.mode === "work" ? null : record.repository);

  const on = mcp.data?.wanted ?? [];
  const pending = set.isPending || !mcp.data;
  // The server whose change sbx is applying now.
  const applying = set.isPending ? (set.variables?.server ?? null) : null;
  const loaded = new Set(mcp.data?.loaded ?? []);
  const applyError = mcp.data?.applyError ?? null;
  const servers = mcp.data?.servers ?? [];
  const registered = new Set(servers.map((server) => server.name));
  const missing = on.filter((name) => mcp.data?.listed && !registered.has(name));
  // Loaded but no longer wanted nor registered: the gateway still has it until the retry unloads it.
  const stale = [...loaded].filter((name) => !on.includes(name) && mcp.data?.listed && !registered.has(name));

  const turn = (name: string, wanted: boolean) => set.mutate({ server: name, on: wanted });

  function statusBadge(name: string, status: string): { label: string; tone: Tone } {
    if (applying === name) return { label: "Applying…", tone: "primary" };
    if (on.includes(name)) {
      if (status === "needs-auth") return { label: "Needs sign-in", tone: "warning" };
      if (status !== "ready") return { label: status, tone: "warning" };
      if (loaded.has(name)) return { label: "Active", tone: "success" };
      return applyError ? { label: "Not applied", tone: "destructive" } : { label: "Loading…", tone: "primary" };
    }
    if (loaded.has(name)) return { label: applyError ? "Still loaded" : "Unloading…", tone: "warning" };
    return { label: "Off", tone: "neutral" };
  }

  return (
    <View style={{ gap: 16 }}>
      {applyError ? (
        <Alert
          tone="destructive"
          title="This sandbox's MCP servers could not be applied"
          description={`${applyError}. They are tried again with the next change and when the plugin starts.`}
        />
      ) : null}
      {mcp.data?.unrecognized ? <Alert tone="destructive" title="MCP gateway warning" description={mcp.data.unrecognized} /> : null}
      {set.error ? <Alert tone="destructive" title="Could not update MCP selection" description={errorMessage(set.error)} /> : null}
      {set.data?.preselectionError ? (
        <Alert tone="warning" title="This sandbox changed, but not its repository's pre-selection" description={set.data.preselectionError} />
      ) : null}
      {mcp.error ? (
        <Alert tone="destructive" title="Could not load MCP servers" description={errorMessage(mcp.error)} />
      ) : null}

      <Section
        title={`MCP servers${mcp.data ? ` (${on.length} of ${servers.length} on)` : ""}`}
        action={onManage ? <Button label="Manage MCP servers" size="sm" variant="secondary" onPress={onManage} /> : undefined}
      >
        <Card>
          <HelperText>
            Agents reach MCP servers through sbx's host gateway so credentials stay out of the VM. A switch applies to this sandbox at once,
            running or stopped
            {record.mode === "work" ? "" : `; new sandboxes of ${record.repository ? repositoryRoot(record.repository) : record.source} start with the same choice`}. Wanted
            is the switch; loaded is what its gateway has now.
          </HelperText>

          {mcp.data?.listed && servers.length === 0 && missing.length === 0 ? (
            <Empty
              title="No MCP servers registered"
              description="Register an HTTP MCP server in the MCP servers tab to make it available to sandboxes."
              action={onManage ? <Button label="Manage MCP servers" size="sm" variant="primary" onPress={onManage} /> : undefined}
            />
          ) : (
            <View role="list" accessibilityLabel="MCP servers of this sandbox" style={{ gap: 12 }}>
              {servers.map((server, index) => {
                const enabled = on.includes(server.name);
                const badge = statusBadge(server.name, server.status);
                return (
                  <ItemRow
                    key={server.name}
                    first={index === 0}
                    title={server.name}
                    monospace
                    detail={`${server.url ?? "no URL"} · wanted: ${enabled ? "yes" : "no"} · loaded: ${loaded.has(server.name) ? "yes" : "no"}`}
                    badge={<Badge label={badge.label} tone={badge.tone} />}
                    aside={
                      <Switch
                        value={enabled}
                        disabled={pending}
                        accessibilityLabel={`Enable ${server.name} for this sandbox`}
                        onValueChange={(next) => turn(server.name, next)}
                      />
                    }
                  />
                );
              })}

              {missing.map((name, index) => (
                <ItemRow
                  key={`missing:${name}`}
                  first={servers.length === 0 && index === 0}
                  title={name}
                  monospace
                  detail="Enabled for this sandbox, but no longer registered for sandbox hosts."
                  badge={<Badge label="Missing" tone="warning" />}
                  aside={<Button label="Turn off" size="sm" variant="secondary" busy={pending} onPress={() => turn(name, false)} />}
                />
              ))}
              {stale.map((name, index) => (
                <ItemRow
                  key={`stale:${name}`}
                  first={servers.length + missing.length === 0 && index === 0}
                  title={name}
                  monospace
                  detail="Still loaded in this sandbox's gateway, though no longer registered: it is unloaded on the next retry."
                  badge={<Badge label="Still loaded" tone="warning" />}
                />
              ))}
            </View>
          )}
        </Card>
      </Section>

      <AgentMcpSection record={record} />
    </View>
  );
}

/**
 * Whether each agent of a sandbox gets its MCP servers: sbx gives every agent one gateway with all of
 * them, so it is all or none per agent (a per-server choice per agent cannot be kept: the gateway can
 * call any server it serves). A running VM changes at once, a stopped one at its next start.
 */
function AgentMcpSection({ record }: { record: ListedHost }) {
  const own = useHostProfiles(record.name);
  const set = useSetAgentMcp(record.name);
  const pending = set.isPending ? set.variables : undefined;
  const profiles = (own.data?.profiles ?? []).map((profile) => {
    const changed = pending?.find((entry) => entry.id === profile.id);
    return changed ? { ...profile, mcp: changed.mcp } : profile;
  });
  // The record's, refetched after each change and after a Start that applies it again.
  const mcpError = own.data?.mcpError ?? null;
  return (
    <Section title="MCP per agent">
      <Card>
        <HelperText>{`An agent either gets every MCP server of this sandbox or none: they all come through one gateway. ${NEXT_SESSION_NOTE}`}</HelperText>
        {own.isLoading ? <Skeleton lines={2} height={14} /> : null}
        {own.error ? <Alert tone="destructive" title="Could not load this sandbox's agents" description={errorMessage(own.error)} /> : null}
        {mcpError ? <Alert tone="destructive" title="An agent's MCP could not be changed in the VM" description={mcpError} /> : null}
        {set.error ? <Alert tone="destructive" title="Could not change an agent's MCP" description={errorMessage(set.error)} /> : null}
        {own.data && own.data.profiles === null ? (
          <HelperText tone="warning">{`${record.name} was made before per-sandbox skills, so it has no profiles: Recreate it (Agents tab) to choose MCP per agent.`}</HelperText>
        ) : own.data ? (
          <AgentMcpList
            profiles={profiles}
            disabled={set.isPending}
            busy={pending?.[0]?.id ?? null}
            onChange={(agent, on) => set.mutate([{ id: agent, mcp: on }])}
          />
        ) : null}
      </Card>
    </Section>
  );
}

/**
 * The MCP servers tab of Sandbox hosts: the sandbox-host instance's registry, with each server's
 * status, the command that fixes it (sign-in), who uses it, Register and Remove. Each sandbox picks
 * its own servers in its MCP tab; New sandbox picks them for a new one. `hosts` or `templates` null:
 * not listed yet (loading, or the listing failed), so usage says it is not known.
 */
export function McpServersSection({ hosts, templates }: { hosts: readonly ListedHost[] | null; templates: readonly TemplateView[] | null }) {
  // Polled here only: the status changes when a sign-in is finished in a terminal.
  const registry = useMcpRegistry(true);
  const remove = useRemoveHostMcp();
  const [addOpen, setAddOpen] = useState(false);
  const [removing, setRemoving] = useState<{ name: string; apiKey: boolean } | null>(null);
  const servers = registry.data?.servers ?? [];

  return (
    <View style={{ gap: 16 }}>
      {registry.data?.unrecognized ? <Alert tone="destructive" title="MCP gateway warning" description={registry.data.unrecognized} /> : null}
      {registry.data && !registry.data.listed ? (
        <Alert tone="destructive" title="sbx's MCP servers could not be listed" description="The list below says nothing about what is registered." />
      ) : null}
      {registry.error ? <Alert tone="destructive" title="Could not load MCP servers" description={errorMessage(registry.error)} /> : null}
      {remove.error ? <Alert tone="destructive" title="Could not remove server" description={errorMessage(remove.error)} /> : null}

      <Section
        title={`MCP servers${registry.data ? ` (${servers.length})` : ""}`}
        action={<Button label="Register server" size="sm" variant="primary" onPress={() => setAddOpen(true)} />}
      >
        <Card>
          <HelperText>
            Remote MCP servers registered with the sandbox hosts' sbx instance. Each sandbox chooses its own in its MCP tab, live; a new sandbox
            chooses them in New sandbox workspace. Credentials stay with sbx, outside the VMs.
          </HelperText>
          {registry.isLoading ? <Skeleton lines={2} height={16} /> : null}
          {registry.data?.listed && servers.length === 0 ? (
            <Empty
              title="No MCP servers registered"
              description="Register an HTTP MCP server to make it available to sandboxes."
              action={<Button label="Register server" size="sm" variant="primary" onPress={() => setAddOpen(true)} />}
            />
          ) : (
            <View role="list" accessibilityLabel="Registered MCP servers" style={{ gap: 12 }}>
              {servers.map((server, index) => {
                const users = mcpUsers(server.name, hosts ?? [], templates ?? []);
                const badge: { label: string; tone: Tone } =
                  server.status === "ready"
                    ? { label: "Ready", tone: "success" }
                    : server.status === "needs-auth"
                      ? { label: "Needs sign-in", tone: "warning" }
                      : { label: server.status, tone: "warning" };
                return (
                  <View key={server.name} style={{ gap: 8 }}>
                    <ItemRow
                      first={index === 0}
                      title={server.name}
                      monospace
                      detail={
                        <View style={{ gap: 2 }}>
                          <HelperText>{`${server.url ?? "no URL"} · ${server.auth === "api-key" ? "API key" : server.auth === "oauth" ? "sign-in" : "no auth"}`}</HelperText>
                          <HelperText>
                            {usersLine(
                              hosts ? users.hosts.map((host) => ({ title: hostTitle(host.source, host.branch) })) : null,
                              templates ? users.templates : null,
                            )}
                          </HelperText>
                        </View>
                      }
                      badge={<Badge label={badge.label} tone={badge.tone} />}
                      aside={
                        <Button
                          label="Remove"
                          size="sm"
                          variant="quiet"
                          busy={remove.isPending && remove.variables === server.name}
                          onPress={() => {
                            remove.reset();
                            setRemoving({ name: server.name, apiKey: server.auth === "api-key" });
                          }}
                        />
                      }
                    />
                    {server.nextStep ? (
                      <View style={{ gap: 6 }}>
                        <HelperText tone="warning">
                          {server.status === "needs-auth"
                            ? "Run this on your host terminal to complete browser sign-in:"
                            : "Run this on your host terminal to fix this server:"}
                        </HelperText>
                        <CodeBlock
                          value={`${registry.data?.instanceEnv ?? ""} ${server.nextStep}`.trim()}
                          accessibilityLabel={`Command for ${server.name}`}
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
        </Card>
      </Section>

      <RegisterServerDialog visible={addOpen} actionLabel="Register" onClose={() => setAddOpen(false)} onAdded={() => setAddOpen(false)} />

      <Dialog
        visible={removing !== null}
        title={removing ? `Remove ${removing.name}?` : "Remove MCP server?"}
        onClose={() => setRemoving(null)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setRemoving(null)} />
            <Button
              label="Remove from sandbox hosts"
              variant="danger"
              busy={remove.isPending}
              onPress={() => {
                if (!removing) return;
                const target = removing.name;
                setRemoving(null);
                remove.mutate(target);
              }}
            />
          </>
        }
      >
        <HelperText>
          {removing?.apiKey
            ? `This removes ${removing.name} and its stored API key from the sandbox hosts' sbx instance. It is refused while a sandbox is to have it or still has it loaded, or a template has it (drop it there first).`
            : `This removes ${removing?.name ?? "this server"} from the sandbox hosts' sbx instance. It is refused while a sandbox is to have it or still has it loaded, or a template has it (drop it there first).`}
        </HelperText>
      </Dialog>
    </View>
  );
}

function RegisterServerDialog({
  visible,
  saving = false,
  actionLabel,
  onClose,
  onAdded,
}: {
  visible: boolean;
  saving?: boolean;
  actionLabel: string;
  onClose(): void;
  onAdded(name: string): void;
}) {
  const add = useAddHostMcp();
  const [url, setUrl] = useState("");
  const [name, setName] = useState<string | null>(null);
  const [auth, setAuth] = useState<"oauth" | "api-key">("oauth");
  const [header, setHeader] = useState("Authorization");
  const [key, setKey] = useState("");

  const shownName = name ?? mcpNameFromUrl(url);
  const nameError = shownName && !MCP_NAME_PATTERN.test(shownName) ? "Use letters, digits, dots, dashes, or underscores." : null;
  const headerError = header && !MCP_HEADER_PATTERN.test(header) ? "Use letters, digits, and dashes." : null;
  const complete =
    url.trim() !== "" &&
    shownName !== "" &&
    !nameError &&
    (auth === "oauth" || (key.trim() !== "" && header !== "" && !headerError));

  function submit() {
    if (!complete || add.isPending || saving) return;
    add.mutate(
      { name: shownName, url: url.trim(), apiKey: auth === "api-key" ? { header: header.trim(), value: key } : null },
      {
        onSuccess: (server) => {
          setUrl("");
          setName(null);
          setKey("");
          onAdded(server.name);
        },
      },
    );
  }

  return (
    <Dialog
      visible={visible}
      title="Register MCP server"
      onClose={onClose}
      actions={
        <>
          <Button label="Cancel" variant="secondary" onPress={onClose} />
          <Button
            label={actionLabel}
            busyLabel="Registering…"
            variant="primary"
            busy={add.isPending}
            disabled={!complete || saving}
            onPress={submit}
          />
        </>
      }
    >
      <View style={{ gap: 12 }}>
        <Field label="Server URL" hint="HTTPS endpoint for the MCP server.">
          <Input
            value={url}
            onChangeText={setUrl}
            accessibilityLabel="MCP server URL"
            placeholder="https://mcp.example.com/mcp"
            monospace
          />
        </Field>
        <Field label="Name" hint="Identifier used by sbx and agents." error={nameError}>
          <Input
            value={shownName}
            onChangeText={setName}
            accessibilityLabel="MCP server name"
            placeholder="example"
            monospace
            invalid={Boolean(nameError)}
          />
        </Field>
        <Field label="Authentication">
          <ToggleGroup<"oauth" | "api-key">
            value={auth}
            options={[
              { value: "oauth", label: "OAuth / Sign-in" },
              { value: "api-key", label: "API key" },
            ]}
            onChange={setAuth}
            accessibilityLabel="Authentication method"
          />
        </Field>
        {auth === "api-key" ? (
          <View style={{ gap: 10 }}>
            <Field label="Header" error={headerError}>
              <Input
                value={header}
                onChangeText={setHeader}
                accessibilityLabel="API key header"
                monospace
                invalid={Boolean(headerError)}
              />
            </Field>
            <Field label="API key" hint="Stored on this host by sbx and injected on requests; never enters the VM.">
              <Input
                value={key}
                onChangeText={setKey}
                accessibilityLabel="API key"
                secureTextEntry
                onSubmitEditing={submit}
              />
            </Field>
          </View>
        ) : (
          <HelperText>If this server requires browser sign-in, the sign-in command will appear once registered.</HelperText>
        )}
        {add.error ? <Alert tone="destructive" title="Registration failed" description={errorMessage(add.error)} /> : null}
      </View>
    </Dialog>
  );
}
