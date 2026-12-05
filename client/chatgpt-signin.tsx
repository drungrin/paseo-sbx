import { Alert, Button, CodeBlock, Dialog, Field, Input } from "@drungrin/paseo-ui-kit";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { errorMessage } from "./format";
import { Actions, HelperText, Step } from "./frame";
import { useChatGptSignIn, useChatGptSignInStatus } from "./host-queries";

/**
 * The sandbox instance's ChatGPT sign-in for Codex, or its sign-out once signed in. The sign-in is
 * global (sbx keeps it for every sandbox host) and takes precedence over any OpenAI API key.
 * `replacesKey`: a global OpenAI API key is stored, and the sign-in will replace it.
 */
export function ChatGptSignIn({ signedIn, replacesKey }: { signedIn: boolean; replacesKey: boolean }) {
  const status = useChatGptSignInStatus();
  const { start, finish, cancel, signOut } = useChatGptSignIn();
  const client = useQueryClient();
  const [address, setAddress] = useState("");
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const flow = status.data?.signIn ?? null;
  const waiting = flow?.state === "waiting";

  // A browser on this host hands sbx the address by itself: the cards learn it from the poll.
  useEffect(() => {
    if (flow?.state === "done") {
      void client.invalidateQueries({ queryKey: ["agent-credentials"] });
      void client.invalidateQueries({ queryKey: ["host-secrets"] });
    }
    if (flow?.state !== "waiting") setAddress("");
  }, [client, flow?.id, flow?.state]);

  if (waiting) {
    return (
      <View style={{ gap: 12 }}>
        {flow.url ? (
          <>
            <Step number={1} title="Open OpenAI's sign-in page and sign in with your ChatGPT account">
              <CodeBlock value={flow.url} copyLabel="Copy link" accessibilityLabel="ChatGPT sign-in URL" />
              <Actions>
                <Button size="sm" variant="primary" label="Open sign-in page" onPress={() => void openExternalUrl(flow.url ?? "")} />
              </Actions>
            </Step>
            <Step number={2} title="Paste the address the browser ends on">
              <HelperText>
                After you sign in, the browser goes to a page at http://localhost:1455 that does not load: it points at the
                browser's own computer, not at this host. Copy that page's whole address from the address bar and paste it
                here. If the browser runs on this host, the sign-in finishes by itself.
              </HelperText>
              <Field label="Address from the browser" error={finish.error ? errorMessage(finish.error) : null}>
                <Input
                  value={address}
                  onChangeText={setAddress}
                  accessibilityLabel="Address from the browser"
                  placeholder="http://localhost:1455/auth/callback?code=…"
                  invalid={Boolean(finish.error)}
                  onSubmitEditing={() => address.trim() && finish.mutate(address)}
                />
              </Field>
              <Actions>
                <Button
                  size="sm"
                  variant="primary"
                  label="Finish sign-in"
                  busyLabel="Finishing…"
                  busy={finish.isPending}
                  disabled={address.trim() === ""}
                  onPress={() => finish.mutate(address)}
                />
                <Button size="sm" variant="quiet" label="Cancel" busy={cancel.isPending} onPress={() => cancel.mutate()} />
              </Actions>
            </Step>
          </>
        ) : (
          <>
            <HelperText>Waiting for OpenAI's sign-in link…</HelperText>
            <Actions>
              <Button size="sm" variant="quiet" label="Cancel" busy={cancel.isPending} onPress={() => cancel.mutate()} />
            </Actions>
          </>
        )}
      </View>
    );
  }

  if (signedIn) {
    return (
      <View style={{ gap: 8 }}>
        {signOut.error ? <Alert tone="destructive" title="Could not sign out" description={errorMessage(signOut.error)} /> : null}
        <Actions>
          <Button size="sm" variant="quiet" label="Sign out of ChatGPT…" busy={signOut.isPending} onPress={() => setConfirmSignOut(true)} />
        </Actions>
        <Dialog
          visible={confirmSignOut}
          title="Sign out of ChatGPT?"
          onClose={() => setConfirmSignOut(false)}
          actions={
            <>
              <Button label="Cancel" variant="secondary" onPress={() => setConfirmSignOut(false)} />
              <Button
                label="Sign out"
                variant="danger"
                onPress={() => {
                  setConfirmSignOut(false);
                  signOut.mutate();
                }}
              />
            </>
          }
        >
          <HelperText>
            Removes the ChatGPT sign-in of every sandbox host. Sandboxes created afterwards use an OpenAI API key, global or typed on
            Codex's card. Codex in running sandboxes created with the sign-in may stop working: recreate them with an API key.
          </HelperText>
        </Dialog>
      </View>
    );
  }

  return (
    <View style={{ gap: 8 }}>
      {flow?.state === "failed" ? <Alert tone="destructive" title="ChatGPT sign-in failed" description={flow.error ?? "The sign-in did not complete."} /> : null}
      {start.error ? <Alert tone="destructive" title="Could not start the ChatGPT sign-in" description={errorMessage(start.error)} /> : null}
      <HelperText>
        {`Sign in with ChatGPT to run Codex on your ChatGPT plan instead of an API key. The sign-in is shared by every sandbox host and takes precedence over any OpenAI API key${replacesKey ? "; it replaces your global OpenAI API key" : ""}.`}
      </HelperText>
      <Actions>
        <Button
          size="sm"
          variant="secondary"
          label={flow?.state === "failed" ? "Sign in with ChatGPT again" : "Sign in with ChatGPT"}
          busyLabel="Starting…"
          busy={start.isPending}
          onPress={() => {
            finish.reset();
            start.mutate();
          }}
        />
        {/* Until sbx prints OpenAI's page, the poll may not know the sign-in yet: it can be cancelled from here. */}
        {start.isPending ? <Button size="sm" variant="quiet" label="Cancel" busy={cancel.isPending} onPress={() => cancel.mutate()} /> : null}
      </Actions>
    </View>
  );
}
