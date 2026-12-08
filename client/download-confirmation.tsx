import { Alert, Button, Dialog, useKitTokens } from "@drungrin/paseo-ui-kit";
import { useRpc } from "@getpaseo/plugin/client";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { hostDownloadsRpc, type ImageDownload } from "../shared/downloads";
import { errorMessage } from "./format";
import { HelperText, MonoText } from "./frame";

/** Where the images come from, as the dialog's title names them. */
export function downloadSources(downloads: readonly Pick<ImageDownload, "source">[]): string {
  const sources = [...new Set(downloads.map((image) => image.source))];
  return sources.length > 1 ? `${sources.slice(0, -1).join(", ")} and ${sources.at(-1)}` : (sources[0] ?? "");
}

interface Pending {
  downloads: ImageDownload[];
  cacheError: string | null;
  verb: string;
  resolve(refs: string[] | null): void;
}

/**
 * Asks before a creation or Recreate downloads images or the VMs' Node.js (`hosts.downloads`): `confirm`
 * resolves to the references the user agreed to (empty when nothing would download, with no
 * question), or null when they declined or the check failed (`error`): then nothing is to run.
 * Render `dialog` once in the screen.
 */
export function useDownloadConfirmation() {
  const check = useRpc(hostDownloadsRpc);
  const [pending, setPending] = useState<Pending | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settled = useRef(false);

  async function confirm(input: { agents: string[]; kubernetes: boolean }, verb: string): Promise<string[] | null> {
    setError(null);
    setChecking(true);
    let result: Awaited<ReturnType<typeof check>>;
    try {
      result = await check(input);
    } catch (caught) {
      setError(`Could not check what it would download: ${errorMessage(caught)}`);
      return null;
    } finally {
      setChecking(false);
    }
    if (result.downloads.length === 0) return [];
    settled.current = false;
    return new Promise((resolve) => setPending({ ...result, verb, resolve }));
  }

  function answer(refs: string[] | null) {
    if (!pending || settled.current) return;
    settled.current = true;
    pending.resolve(refs);
    setPending(null);
  }

  const dialog = pending ? (
    <DownloadDialog pending={pending} onDecline={() => answer(null)} onConfirm={() => answer(pending.downloads.map((image) => image.ref))} />
  ) : null;
  /** Checking, or the question is open: a second submit waits. */
  const busy = checking || pending !== null;
  return { confirm, checking, busy, error, dialog };
}

function DownloadDialog({ pending, onDecline, onConfirm }: { pending: Pending; onDecline(): void; onConfirm(): void }) {
  const tokens = useKitTokens();
  const { downloads, cacheError, verb } = pending;
  return (
    <Dialog
      visible
      title={`Download from ${downloadSources(downloads)}?`}
      onClose={onDecline}
      actions={
        <>
          <Button label="Not now" variant="secondary" onPress={onDecline} />
          <Button label={`Download and ${verb}`} variant="primary" onPress={onConfirm} />
        </>
      }
    >
      <View accessibilityLabel="Images to download" style={{ gap: 12 }}>
        <HelperText>
          {`To ${verb} the VM, these downloads are needed, which may not be on this machine yet. The shell workload and the kits are pinned by digest, Node.js by its SHA-256; with Kubernetes, sbx's kit builder comes by its tag. Not now ${verb === "recreate" ? "changes" : "creates"} and downloads nothing.`}
        </HelperText>
        {cacheError ? (
          <Alert tone="warning" title="Could not check which images this machine has" description={`${cacheError}. Every image is listed.`} />
        ) : null}
        {downloads.map((image) => (
          <View key={image.ref} style={{ gap: 2 }}>
            <Text style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>{image.what}</Text>
            <MonoText muted>{image.ref}</MonoText>
            <HelperText>{`From ${image.source}.${image.note ? ` ${image.note}` : ""}`}</HelperText>
          </View>
        ))}
      </View>
    </Dialog>
  );
}
