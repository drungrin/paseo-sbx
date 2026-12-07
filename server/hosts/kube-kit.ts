import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The kubectl a sandbox host with Kubernetes gets: a small mixin the plugin builds with sbx's own
 * builder from a local directory (`sbx create --kit <dir>`), credential-free and pinned. It copies
 * kubectl from the Kubernetes project's image, pinned by digest (one index for every architecture),
 * into the VM's `/usr/local/bin`. Kits are fixed when a VM is made: a host made without it gets it
 * through Recreate.
 */
export const KUBECTL = {
  version: "1.36.7",
  image: "registry.k8s.io/kubectl:v1.36.7@sha256:3f2cf571aa96e47b5df0c4770aef92322e9c6542ca8c3c412a5cb6c108a24ecc",
} as const;

/** The kit builder sbx 0.55 builds a source kit with (`sbx kit builder status`): it is pulled from Docker Hub on first use. */
export const KIT_BUILDER = "docker.io/docker/sbx-kit-builder:1";

const NAME = "paseo-sbx-kubectl";

export function kubectlKitFiles(): Record<string, string> {
  return {
    [`${NAME}.yaml`]: [
      "# syntax=docker/sandbox-kit:3",
      'schemaVersion: "3"',
      "kind: mixin",
      "displayName: kubectl (paseo-sbx)",
      "description: kubectl for the Kubernetes contexts paseo-sbx gives a sandbox host through its front.",
      `version: "${KUBECTL.version}"`,
      `provides: ["kubectl@${KUBECTL.version}"]`,
      "",
    ].join("\n"),
    [`${NAME}.dockerfile`]: [
      "# syntax=docker/dockerfile:1",
      `FROM ${KUBECTL.image} AS kubectl`,
      "FROM scratch",
      "COPY --from=kubectl /bin/kubectl /usr/local/bin/kubectl",
      "",
    ].join("\n"),
  };
}

/**
 * Writes the kit's directory under the plugin's state (one per kubectl version, so a kit already
 * built for a VM never changes under it) and returns it, as `sbx create --kit` takes it.
 */
export function ensureKubectlKit(root: string): string {
  const dir = join(root, "kits", `kubectl-${KUBECTL.version}`, NAME);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(kubectlKitFiles())) {
    const path = join(dir, file);
    let current: string | null = null;
    try {
      current = readFileSync(path, "utf8");
    } catch {
      // written below
    }
    if (current !== content) writeFileSync(path, content);
  }
  return dir;
}
