import { WORKLOAD, type CatalogAgent } from "../../shared/catalog";
import type { ImageDownload } from "../../shared/downloads";
import { KIT_BUILDER, KUBECTL } from "./kube-kit";
import { nodeDownload, type NodeRuntime } from "./node-runtime";
import { sbxOk, type SbxRunner } from "./sbx";

/**
 * What making a VM may download, and the user's say before it does. `sbx create` pulls the `shell`
 * workload and each agent's kit from Docker Hub when they are not in the instance's image store, and
 * builds the kubectl kit with sbx's kit builder. sbx's `--pull` does not govern kit downloads, so this
 * check is the gate: a creation or Recreate that would download an image nobody confirmed is refused
 * before anything is made or changed. The Node.js that runs Paseo in the VMs (`NodeRuntime`), which
 * the plugin itself downloads from nodejs.org, is listed and confirmed the same way.
 */

/** An image a VM is made from, with whether the image store can prove it is there. */
interface NeededImage extends ImageDownload {
  /** False: sbx keeps its cache to itself, so it is listed every time (`note` says why). */
  checkable: boolean;
}

/** Where a pinned reference comes from, by its registry. */
export function imageSource(ref: string): string {
  const registry = ref.split("/")[0];
  return registry === "docker.io" ? "Docker Hub" : registry;
}

/** Every image a VM with these agents (and Kubernetes, or not) is made from. */
export function neededImages(mix: readonly CatalogAgent[], kubernetes: boolean): NeededImage[] {
  return [
    { ref: WORKLOAD.ref, what: `Docker Sandboxes shell ${WORKLOAD.version}, the VM's base`, source: imageSource(WORKLOAD.ref), note: null, checkable: true },
    ...mix.map((agent) => ({
      ref: agent.ref,
      what: `${agent.displayName} ${agent.version} kit (the agent's CLI)`,
      source: imageSource(agent.ref),
      note: null,
      checkable: true,
    })),
    ...(kubernetes
      ? [
          {
            ref: KUBECTL.image,
            what: `kubectl ${KUBECTL.version}, built into a kit on this machine by sbx's kit builder (${KIT_BUILDER}, from Docker Hub)`,
            source: imageSource(KUBECTL.image),
            note: "sbx keeps its kit build cache to itself, so this is listed whenever Kubernetes is on: it may already be there.",
            checkable: false,
          },
        ]
      : []),
  ];
}

/**
 * The instance's image store as `sbx df --json` lists it: every name and id. An image pulled by
 * digest is named `<repository>@sha256:<digest>` (sbx 0.55).
 */
export async function storedImages(run: SbxRunner): Promise<Set<string>> {
  const out = await sbxOk(run, ["df", "--json"], "sbx df");
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error("sbx df --json did not print JSON");
  }
  const images = (parsed as { images?: unknown } | null)?.images;
  if (!Array.isArray(images)) throw new Error("sbx df --json listed no images field");
  const stored = new Set<string>();
  for (const image of images as { id?: unknown; names?: unknown }[]) {
    if (typeof image?.id === "string") stored.add(image.id);
    if (Array.isArray(image?.names)) for (const name of image.names) if (typeof name === "string") stored.add(name);
  }
  return stored;
}

/** Whether a pinned reference (`<repository>:<tag>@sha256:<digest>`) is in the store, by its digest. */
export function isStored(ref: string, stored: ReadonlySet<string>): boolean {
  const at = ref.indexOf("@");
  if (at < 0) return false;
  const repository = ref.slice(0, at).replace(/:[^/:]+$/, "");
  return stored.has(ref) || stored.has(`${repository}${ref.slice(at)}`);
}

/**
 * What a VM with these agents would download: the VMs' Node.js when it is not on this host, the
 * images not in the store, and those it cannot tell. A store sbx cannot list lists every image, with
 * why (`cacheError`).
 */
export async function pendingDownloads(
  run: SbxRunner,
  node: NodeRuntime,
  mix: readonly CatalogAgent[],
  kubernetes: boolean,
): Promise<{ downloads: ImageDownload[]; cacheError: string | null }> {
  const needed = neededImages(mix, kubernetes);
  let stored: Set<string> | null = null;
  let cacheError: string | null = null;
  try {
    stored = await storedImages(run);
  } catch (error) {
    cacheError = error instanceof Error ? error.message : String(error);
  }
  const downloads = needed
    .filter((image) => !image.checkable || stored === null || !isStored(image.ref, stored))
    .map(({ checkable: _checkable, ...image }) => image);
  return { downloads: [...(node.cached() ? [] : [nodeDownload(node.build())]), ...downloads], cacheError };
}

/**
 * Refuses, before anything is made or changed, a VM that would download an image the request did not
 * confirm (`confirmedDownloads`, the references the user agreed to on the confirmation).
 */
export async function requireConfirmedDownloads(
  run: SbxRunner,
  node: NodeRuntime,
  mix: readonly CatalogAgent[],
  kubernetes: boolean,
  confirmed: readonly string[] | undefined,
  nothing: string,
): Promise<void> {
  const { downloads, cacheError } = await pendingDownloads(run, node, mix, kubernetes);
  const missing = downloads.filter((image) => !confirmed?.includes(image.ref));
  if (missing.length === 0) return;
  const list = missing.map((image) => `${image.what}: ${image.ref} from ${image.source}`).join("; ");
  const why = cacheError ? ` The image store could not be read (${cacheError}), so every image counts as a download.` : "";
  throw new Error(`${nothing}: it would download what was not confirmed (${list}).${why} Confirm the download to go on.`);
}
