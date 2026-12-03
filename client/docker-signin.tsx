import { openExternalUrl } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text } from "react-native";
import { errorMessage } from "./format";
import { StatusChip } from "./frame";
import { useDockerSignIn, useDockerStatus } from "./host-queries";
import { Actions, Button, mono, Note, Section, text, type Theme } from "./kit";
import { Step } from "./mcp";

/**
 * The sandbox instance's own Docker sign-in, shown while it is missing or under way. Docker's device
 * flow: its page opens on any device (this one, a phone), where the code is confirmed; the screen
 * follows it, and the hosts held back start once it ends. Nothing once signed in.
 */
export function DockerSignInSection({ theme }: { theme: Theme }) {
  const status = useDockerStatus();
  const { start, cancel } = useDockerSignIn();
  // What was copied, for which sign-in: a new code never shows as copied already.
  const [copiedFor, setCopied] = useState<{ id: string; what: "link" | "code" } | null>(null);
  const flow = status.data?.signIn ?? null;
  // The server waits from the click on; the status may not have said so yet.
  const waiting = flow?.state === "waiting" || start.isPending;
  const copied = copiedFor && copiedFor.id === flow?.id ? copiedFor.what : null;
  if (!waiting && status.data?.signedIn !== false) {
    return status.data?.problem ? (
      <Note theme={theme} tone="warning">{`Cannot tell whether the sandbox instance is signed in to Docker: ${status.data.problem}`}</Note>
    ) : null;
  }
  const copy = (value: string, what: "link" | "code") =>
    void copyText(value)
      .then(() => setCopied(flow ? { id: flow.id, what } : null))
      .catch(() => setCopied(null));
  return (
    <Section
      theme={theme}
      tone={!waiting && flow?.state === "failed" ? "danger" : "accent"}
      overline="Docker"
      title="Sign the sandbox instance in to Docker"
      aside={waiting ? <StatusChip theme={theme} label="Waiting for you" tone="accent" moving /> : undefined}
    >
      <Text style={text(theme, 13, "400", true)}>
        Sandbox VMs run in an sbx instance of their own, apart from your sbx and your keyring, so your global sbx secrets
        never reach them. It needs its own Docker sign-in, once; the token stays in that instance's files.
      </Text>
      {flow?.state === "waiting" && flow.url && flow.code ? (
        <>
          <Step number={1} title="Open Docker's sign-in page, here or on another device" theme={theme}>
            <Text selectable numberOfLines={2} style={mono(theme, 12, true)}>
              {flow.url}
            </Text>
            <Actions>
              <Button theme={theme} small kind="primary" label="Open link" onPress={() => void openExternalUrl(flow.url ?? "")} />
              <Button theme={theme} small label={copied === "link" ? "Copied" : "Copy link"} onPress={() => copy(flow.url ?? "", "link")} />
            </Actions>
          </Step>
          <Step number={2} title="Check that the page shows this code, and confirm" theme={theme}>
            <Text selectable style={mono(theme, 20)}>
              {flow.code}
            </Text>
            <Actions>
              <Button theme={theme} small label={copied === "code" ? "Copied" : "Copy code"} onPress={() => copy(flow.code ?? "", "code")} />
            </Actions>
          </Step>
          <Text style={text(theme, 12, "400", true)}>This screen goes on by itself once Docker confirms.</Text>
        </>
      ) : waiting ? (
        <Text style={text(theme, 13, "400", true)}>Waiting for Docker's sign-in page…</Text>
      ) : (
        <>
          {flow?.state === "failed" ? <Note theme={theme} tone="danger">{flow.error ?? "The sign-in failed."}</Note> : null}
          {start.error ? <Note theme={theme} tone="danger">{errorMessage(start.error)}</Note> : null}
          <Actions>
            <Button
              theme={theme}
              kind="primary"
              label={flow?.state === "failed" || flow?.state === "cancelled" ? "Sign in again" : "Sign in to Docker"}
              busy={start.isPending}
              onPress={() => start.mutate()}
            />
          </Actions>
        </>
      )}
      {waiting ? (
        <>
          {cancel.error ? <Note theme={theme} tone="danger">{errorMessage(cancel.error)}</Note> : null}
          <Actions>
            <Button theme={theme} small kind="quiet" label="Cancel" busy={cancel.isPending} onPress={() => cancel.mutate()} />
          </Actions>
        </>
      ) : null}
    </Section>
  );
}
