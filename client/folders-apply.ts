import { mixCredentialConflict } from "../shared/catalog";
import type { HostRecord } from "../shared/hosts";
import type { AccessInput } from "../shared/access";
import type { MountInput } from "../shared/workspace";
import { accessPayload, accessProblem, preloadDrafts } from "./agent-access";
import type { AgentCredentials } from "./agent-credentials";
import { recreatable, startingMix } from "./format";
import { mountsInvalid, recreateMounts, type MountDraft } from "./mount-drafts";

type FoldersRecord = Pick<HostRecord, "state" | "recreating" | "mounts" | "access" | "mix" | "workload" | "kubeAccess">;

/** What the Folders tab's Apply needs to know besides the rows: the instance's credentials and the host's Kubernetes selection. */
export interface FoldersContext {
  credentials: AgentCredentials | undefined;
  /** `stuck`: the host's context cannot be kept as it is (gone from the kubeconfig, or the contexts cannot be read). */
  kubernetes: { available: boolean; ready: boolean; stuck?: boolean };
}

/** The blocker while the rows match the record: the tab shows no warning for it. */
export const NO_CHANGE = "No change to apply.";

/**
 * Why the Folders tab's Apply cannot run now, or null. Apply is a Recreate that keeps everything but
 * the extra folders, so anything that Recreate with the recorded agents would need to ask for again
 * sends the user to the Agents tab instead of guessing.
 */
export function foldersBlocker(record: FoldersRecord, drafts: readonly MountDraft[], context: FoldersContext): string | null {
  if (mountsInvalid(drafts)) return "Check the additional folders.";
  if (recreateMounts(drafts, record.mounts) === undefined) return NO_CHANGE;
  if (!recreatable(record)) return "This sandbox is no longer ready to recreate.";
  // Until the instance's modes are known the recorded ones cannot be sent, and the server would give
  // each agent its default instead (Claude's gateway over a recorded key).
  if (context.credentials === undefined) return "Waiting for the instance's credentials to load.";
  const mix = startingMix(record);
  const conflict = mixCredentialConflict(mix);
  if (conflict) return `${conflict} Use Recreate under the Agents tab.`;
  // A recorded endpoint's token is the server's to find, in the plugin's credentials copy of the host:
  // Recreate refuses before anything changes, naming it, when the copy lacks it (a host made before
  // the copy). The rest (a mode the instance no longer offers) is told here.
  const recorded = record.access.map((entry) => (entry.mode === "endpoint" ? { ...entry, stored: true } : entry));
  const access = accessProblem(mix, context.credentials, preloadDrafts(record.access), recorded);
  if (access) return `${access} Use Recreate under the Agents tab, where it can be given.`;
  if (record.kubeAccess && context.kubernetes.stuck) {
    return "The sandbox's Kubernetes context cannot be kept as it is (gone from the kubeconfig, or its contexts cannot be read): choose another or turn it off with Recreate under the Agents tab.";
  }
  // Not ready covers the plugin's settings still loading, when Kubernetes reads as unavailable too.
  if (!context.kubernetes.ready) return "Waiting for the plugin's settings and the sandbox's Kubernetes selection to load.";
  if (record.kubeAccess && !context.kubernetes.available) {
    return "Kubernetes is disabled in settings: recreating would remove this sandbox's Kubernetes context. Turn it on again, or use Recreate under the Agents tab.";
  }
  return null;
}

/**
 * The `hosts.recreate` input of the Folders tab's Apply: the recorded agents with their recorded
 * access, the Kubernetes selection kept, and only the extra folders changed. Null when nothing changed.
 */
export function foldersRecreateInput<K>(
  record: FoldersRecord & Pick<HostRecord, "name">,
  drafts: readonly MountDraft[],
  credentials: AgentCredentials | undefined,
  kubeAccess: K,
): { name: string; agents: string[]; kubeAccess: K; access?: Record<string, AccessInput>; mounts: MountInput[] } | null {
  const mounts = recreateMounts(drafts, record.mounts);
  if (!mounts) return null;
  const mix = startingMix(record);
  const access = accessPayload(mix, credentials, preloadDrafts(record.access), record.access);
  return { name: record.name, agents: mix, kubeAccess, ...(Object.keys(access).length > 0 ? { access } : {}), mounts };
}
