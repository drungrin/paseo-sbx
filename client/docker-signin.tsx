import { Alert, Button, Card, CodeBlock, Section, useKitTokens } from "@drungrin/paseo-ui-kit";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { errorMessage } from "./format";
import { Actions, HelperText, StatusChip, Step } from "./frame";
import { useDockerSignIn, useDockerStatus } from "./host-queries";

/**
 * The sandbox instance's own Docker sign-in, shown while it is missing or under way.
 * Nothing is rendered once signed in cleanly.
 */
export function DockerSignInSection() {
  const tokens = useKitTokens();
  const status = useDockerStatus();
  const { start, cancel } = useDockerSignIn();
  const flow = status.data?.signIn ?? null;
  const waiting = flow?.state === "waiting" || start.isPending;

  if (!waiting && status.data?.signedIn !== false) {
    return status.data?.problem ? (
      <Alert
        tone="warning"
        title="Docker sign-in status unavailable"
        description={status.data.problem}
      />
    ) : null;
  }

  return (
    <Section
      title="Docker sign-in"
      action={waiting ? <StatusChip label="Waiting for confirmation" tone="primary" moving /> : undefined}
    >
      <Card>
        <View style={{ gap: 4 }}>
          <Text style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}>
            Sign the sandbox instance in to Docker
          </Text>
          <HelperText>
            Sandbox VMs run in an isolated sbx instance so your host keyring stays private. Sign in once to enable creating and starting sandboxes.
          </HelperText>
        </View>

        {flow?.state === "waiting" && flow.url && flow.code ? (
          <View style={{ gap: 14 }}>
            <Step number={1} title="Open Docker's sign-in page (here or on another device)">
              <CodeBlock value={flow.url} copyLabel="Copy link" accessibilityLabel="Docker sign-in URL" />
              <Actions>
                <Button
                  size="sm"
                  variant="primary"
                  label="Open sign-in page"
                  onPress={() => void openExternalUrl(flow.url ?? "")}
                />
              </Actions>
            </Step>
            <Step number={2} title="Confirm this one-time code on the page">
              <CodeBlock value={flow.code} copyLabel="Copy code" accessibilityLabel="Docker verification code" />
            </Step>
            <HelperText>This screen updates automatically once Docker confirms.</HelperText>
          </View>
        ) : waiting ? (
          <HelperText>Waiting for Docker's sign-in link…</HelperText>
        ) : (
          <View style={{ gap: 10 }}>
            {flow?.state === "failed" ? (
              <Alert tone="destructive" title="Sign-in failed" description={flow.error ?? "Docker sign-in did not complete."} />
            ) : null}
            {start.error ? (
              <Alert tone="destructive" title="Could not start sign-in" description={errorMessage(start.error)} />
            ) : null}
            <Actions>
              <Button
                variant="primary"
                label={flow?.state === "failed" || flow?.state === "cancelled" ? "Sign in again" : "Sign in to Docker"}
                busy={start.isPending}
                busyLabel="Starting…"
                onPress={() => start.mutate()}
              />
            </Actions>
          </View>
        )}

        {waiting ? (
          <View style={{ gap: 8 }}>
            {cancel.error ? (
              <Alert tone="destructive" title="Could not cancel" description={errorMessage(cancel.error)} />
            ) : null}
            <Actions>
              <Button
                size="sm"
                variant="quiet"
                label="Cancel sign-in"
                busy={cancel.isPending}
                busyLabel="Cancelling…"
                onPress={() => cancel.mutate()}
              />
            </Actions>
          </View>
        ) : null}
      </Card>
    </Section>
  );
}
