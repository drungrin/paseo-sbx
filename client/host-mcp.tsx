import { useState } from "react";
import { Text, View } from "react-native";
import { repositoryRoot, type ListedHost } from "../shared/hosts";
import { MCP_HEADER_PATTERN, MCP_NAME_PATTERN, mcpNameFromUrl } from "../shared/mcp";
import { baseName, errorMessage } from "./format";
import { Actions, Button, Code, ConfirmButton, Field, ListRow, Note, Section, Toggle, text, type Theme } from "./kit";
import { useAddHostMcp, useHostMcp, useRemoveHostMcp, useRepositoryMcp } from "./host-queries";

/**
 * A sandbox host's MCP servers: the ones registered for sandbox hosts, each turned on or off for
 * the repository it was created from (which reaches every sandbox host of that repository), a
 * server to register, and the sign-in a server still needs.
 */
export function HostMcpSection({ record, theme, onClose }: { record: ListedHost; theme: Theme; onClose(): void }) {
  const mcp = useHostMcp(record.name);
  const repository = useRepositoryMcp(record.repository);
  const remove = useRemoveHostMcp();
  const on = repository.servers;
  const pending = repository.save.isPending;
  const loaded = new Set(mcp.data?.loaded ?? []);
  const applyError = mcp.data?.applyError ?? null;
  const registered = new Set((mcp.data?.servers ?? []).map((server) => server.name));
  const turn = (name: string, wanted: boolean) => {
    // A refused Remove's reason is about the choice being changed now.
    remove.reset();
    repository.save.mutate((current) => (wanted ? [...current, name] : current.filter((entry) => entry !== name)));
  };

  function state(name: string): string {
    if (on.includes(name)) return loaded.has(name) ? "On" : applyError ? `On · not applied: ${applyError}` : "On · loading…";
    return loaded.has(name) ? (applyError ? "Off · still loaded" : "Off · unloading…") : "Off";
  }

  return (
    <Section
      title={`MCP · ${baseName(record.source)}/${record.branch}`}
      aside={<Button label="Close" small kind="quiet" onPress={onClose} theme={theme} />}
      theme={theme}
    >
      <Note theme={theme}>
        Agents in the sandbox reach these servers through sbx's MCP gateway, which runs on this host: sign-ins and API keys
        never enter the VM, and the agents cannot add servers of their own. A server turned on here applies to every sandbox
        host of {record.repository ? repositoryRoot(record.repository) : record.source}, from any of its worktrees.
      </Note>
      {applyError ? (
        <Note tone="danger" theme={theme}>
          The repository's servers could not be applied to this sandbox: {applyError}. They are tried again with the next change.
        </Note>
      ) : null}
      {mcp.data?.unrecognized ? <Note tone="danger" theme={theme}>{mcp.data.unrecognized}</Note> : null}

      {mcp.data?.listed && mcp.data.servers.length === 0 ? <Note theme={theme}>No server is registered for sandbox hosts yet.</Note> : null}
      {(mcp.data?.servers ?? []).map((server, index) => (
        <View key={server.name} style={{ gap: 6 }}>
          <ListRow
            first={index === 0}
            title={server.name}
            detail={`${state(server.name)} · ${server.url ?? "?"}${server.status === "ready" ? "" : ` · ${server.status}`}`}
            monospace
            aside={
              <>
                <Button
                  label={on.includes(server.name) ? "Turn off" : "Turn on"}
                  small
                  kind={on.includes(server.name) ? "secondary" : "primary"}
                  busy={pending}
                  onPress={() => turn(server.name, !on.includes(server.name))}
                  theme={theme}
                />
                <ConfirmButton
                  label="Remove"
                  confirmLabel={`Remove ${server.name}${server.auth === "api-key" ? " and its key" : ""} for every repository`}
                  small
                  busy={remove.isPending && remove.variables === server.name}
                  onConfirm={() => remove.mutate(server.name)}
                  theme={theme}
                />
              </>
            }
            theme={theme}
          />
          {server.nextStep ? (
            <>
              <Note theme={theme}>
                {server.status === "needs-auth"
                  ? "It needs a sign-in, in a browser: run this in a terminal on this host (the variables point sbx at the sandbox hosts' instance)."
                  : "To fix it, run this in a terminal on this host:"}
              </Note>
              <Code value={`${mcp.data?.instanceEnv ?? ""} ${server.nextStep}`} theme={theme} />
            </>
          ) : null}
        </View>
      ))}
      {on
        .filter((name) => mcp.data?.listed && !registered.has(name))
        .map((name) => (
          <ListRow
            key={`missing:${name}`}
            title={name}
            detail="On, but not registered for sandbox hosts"
            monospace
            aside={<Button label="Turn off" small busy={pending} onPress={() => turn(name, false)} theme={theme} />}
            theme={theme}
          />
        ))}
      {repository.save.error ? <Note tone="danger" theme={theme}>{errorMessage(repository.save.error)}</Note> : null}
      {remove.error ? <Note tone="danger" theme={theme}>{errorMessage(remove.error)}</Note> : null}
      {mcp.error ? <Note tone="danger" theme={theme}>{errorMessage(mcp.error)}</Note> : null}

      <AddServer theme={theme} saving={pending} onAdded={(name) => turn(name, true)} />
    </Section>
  );
}

function AddServer({ theme, saving, onAdded }: { theme: Theme; saving: boolean; onAdded(name: string): void }) {
  const add = useAddHostMcp();
  const [url, setUrl] = useState("");
  const [name, setName] = useState<string | null>(null);
  const [auth, setAuth] = useState<"oauth" | "api-key">("oauth");
  const [header, setHeader] = useState("Authorization");
  const [key, setKey] = useState("");
  // Named after the address until a name of its own is typed.
  const shownName = name ?? mcpNameFromUrl(url);
  const nameError = shownName && !MCP_NAME_PATTERN.test(shownName) ? "Letters, digits, dots, dashes and underscores" : null;
  const headerError = header && !MCP_HEADER_PATTERN.test(header) ? "Letters, digits and dashes" : null;
  const complete = url.trim() !== "" && shownName !== "" && !nameError && (auth === "oauth" || (key.trim() !== "" && header !== "" && !headerError));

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
    <View style={{ gap: 10 }}>
      <Text style={text(theme, 13, "600")}>Register a server</Text>
      <Field label="Address" monospace value={url} onChangeText={setUrl} placeholder="https://mcp.example.com/mcp" hint="Its HTTP endpoint, https only" theme={theme} />
      <Field label="Name" monospace value={shownName} onChangeText={setName} placeholder="example" error={nameError} hint="How sbx and the agents call it" theme={theme} />
      <Toggle<"oauth" | "api-key">
        label="Signs in with"
        options={[
          { value: "oauth", label: "Sign-in, if it asks" },
          { value: "api-key", label: "API key" },
        ]}
        value={auth}
        onChange={setAuth}
        theme={theme}
      />
      {auth === "api-key" ? (
        <>
          <Field label="Header" monospace value={header} onChangeText={setHeader} error={headerError} theme={theme} />
          <Field label="API key" secure value={key} onChangeText={setKey} theme={theme} />
          <Note theme={theme}>
            sbx keeps the key in the sandbox hosts' secrets on this host and adds it to every request: it never enters a
            sandbox.
          </Note>
        </>
      ) : (
        <Note theme={theme}>A server that asks for a sign-in shows the command for it once it is registered.</Note>
      )}
      <Actions>
        <Button label="Register and turn on" small kind="primary" busy={add.isPending} disabled={!complete || saving} onPress={submit} theme={theme} />
      </Actions>
      {add.error ? <Note tone="danger" theme={theme}>{errorMessage(add.error)}</Note> : null}
    </View>
  );
}
