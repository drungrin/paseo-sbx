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
  Switch,
  ToggleGroup,
  type Tone,
} from "@drungrin/paseo-ui-kit";
import { useState } from "react";
import { View } from "react-native";
import { repositoryRoot, type ListedHost } from "../shared/hosts";
import { MCP_HEADER_PATTERN, MCP_NAME_PATTERN, mcpNameFromUrl } from "../shared/mcp";
import { errorMessage } from "./format";
import { HelperText, ItemRow } from "./frame";
import { useAddHostMcp, useHostMcp, useRemoveHostMcp, useRepositoryMcp, useSetHostMcp } from "./host-queries";

/**
 * A sandbox host's MCP servers: toggle registered servers for this sandbox (its repository's next
 * sandboxes start with the same choice), copy auth commands when needed, and register new HTTP MCP
 * servers in a clean dialog.
 */
export function HostMcpSection({ record }: { record: ListedHost }) {
  const mcp = useHostMcp(record.name);
  const set = useSetHostMcp(record.name, mcp.data?.wanted);
  const repository = useRepositoryMcp(record.repository);
  const remove = useRemoveHostMcp();
  const [addOpen, setAddOpen] = useState(false);
  const [removing, setRemoving] = useState<{ name: string; apiKey: boolean } | null>(null);

  const on = mcp.data?.wanted ?? [];
  const pending = set.isPending || repository.save.isPending || !mcp.data;
  const loaded = new Set(mcp.data?.loaded ?? []);
  const applyError = mcp.data?.applyError ?? null;
  const servers = mcp.data?.servers ?? [];
  const registered = new Set(servers.map((server) => server.name));
  const missing = on.filter((name) => mcp.data?.listed && !registered.has(name));

  const turn = (name: string, wanted: boolean) => {
    remove.reset();
    const change = (current: string[]) => (wanted ? [...current, name] : current.filter((entry) => entry !== name));
    set.mutate(change, {
      // The repository's next sandboxes start with this choice too.
      onSuccess: () => {
        if (record.repository) repository.save.mutate(change);
      },
    });
  };

  function statusBadge(name: string, status: string): { label: string; tone: Tone } {
    if (status === "needs-auth") return { label: "Needs sign-in", tone: "warning" };
    if (status !== "ready") return { label: status, tone: "warning" };
    if (on.includes(name)) {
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
      {repository.save.error ? (
        <Alert tone="destructive" title="Could not save the repository's MCP pre-selection" description={errorMessage(repository.save.error)} />
      ) : null}
      {remove.error ? (
        <Alert tone="destructive" title="Could not remove server" description={errorMessage(remove.error)} />
      ) : null}
      {mcp.error ? (
        <Alert tone="destructive" title="Could not load MCP servers" description={errorMessage(mcp.error)} />
      ) : null}

      <Section
        title="MCP servers"
        action={<Button label="Register server" size="sm" variant="primary" onPress={() => setAddOpen(true)} />}
      >
        <Card>
          <HelperText>
            Agents reach MCP servers through sbx's host gateway so credentials stay out of the VM. Toggling a server applies to this sandbox
            at once; new sandboxes of {record.repository ? repositoryRoot(record.repository) : record.source} start with the same choice.
          </HelperText>

          {mcp.data?.listed && servers.length === 0 && missing.length === 0 ? (
            <Empty
              title="No MCP servers registered"
              description="Register an HTTP MCP server to make it available to sandboxes."
              action={<Button label="Register server" size="sm" variant="primary" onPress={() => setAddOpen(true)} />}
            />
          ) : (
            <View role="list" accessibilityLabel="MCP servers" style={{ gap: 12 }}>
              {servers.map((server, index) => {
                const enabled = on.includes(server.name);
                const badge = statusBadge(server.name, server.status);
                return (
                  <View key={server.name} style={{ gap: 8 }}>
                    <ItemRow
                      first={index === 0}
                      title={server.name}
                      monospace
                      detail={server.url ?? undefined}
                      badge={<Badge label={badge.label} tone={badge.tone} />}
                      aside={
                        <>
                          <Switch
                            value={enabled}
                            disabled={pending}
                            accessibilityLabel={`Enable ${server.name} for this sandbox`}
                            onValueChange={(next) => turn(server.name, next)}
                          />
                          <Button
                            label="Remove"
                            size="sm"
                            variant="quiet"
                            busy={remove.isPending && remove.variables === server.name}
                            onPress={() => setRemoving({ name: server.name, apiKey: server.auth === "api-key" })}
                          />
                        </>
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
                          value={`${mcp.data?.instanceEnv ?? ""} ${server.nextStep}`.trim()}
                          accessibilityLabel={`Command for ${server.name}`}
                        />
                      </View>
                    ) : null}
                  </View>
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
            </View>
          )}
        </Card>
      </Section>

      <RegisterServerDialog
        visible={addOpen}
        saving={pending}
        onClose={() => setAddOpen(false)}
        onAdded={(name) => {
          setAddOpen(false);
          turn(name, true);
        }}
      />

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
            ? `This removes ${removing.name} and its stored API key from the sandbox hosts' sbx instance. It is refused while a sandbox has it turned on.`
            : `This removes ${removing?.name ?? "this server"} from the sandbox hosts' sbx instance. It is refused while a sandbox has it turned on.`}
        </HelperText>
      </Dialog>
    </View>
  );
}

function RegisterServerDialog({
  visible,
  saving,
  onClose,
  onAdded,
}: {
  visible: boolean;
  saving: boolean;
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
            label="Register & turn on"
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
