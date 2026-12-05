import { parseSbxVersion, sbxVersionMessage, sbxVersionState, type SbxVersionState } from "../../shared/sbx-version";
import type { SbxRunner } from "./sbx";

/**
 * The sbx on this host's PATH, read on every call (it takes milliseconds, and sbx can be upgraded
 * while the plugin runs). `sbx version` prints only the client's version and needs no sandboxd.
 */
export async function readSbxVersion(run: SbxRunner): Promise<{ version: string | null; state: SbxVersionState }> {
  const result = await run(["version"], { timeoutMs: 15_000 });
  const version = result.code === 0 ? parseSbxVersion(result.stdout) : null;
  return { version, state: sbxVersionState(version) };
}

/** Refuses work that needs sbx when it is older than the minimum; an unreadable version is let through. */
export async function requireSbxVersion(run: SbxRunner): Promise<void> {
  const { version, state } = await readSbxVersion(run);
  if (state === "unsupported") throw new Error(sbxVersionMessage(version)!);
}
