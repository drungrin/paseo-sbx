import type { SandboxSettings } from "./settings";

type KubernetesChoices = Pick<SandboxSettings, "kubernetes" | "hostKubernetes">;

/** What a repository's sandbox hosts get of this host's Kubernetes contexts. */
export interface KubernetesChoice {
  enabled: boolean;
  /** The contexts chosen, sorted; none when it is off. */
  contexts: string[];
  namespaces: Record<string, string>;
  /** The default context asked for; null follows the host kubeconfig's. */
  current: string | null;
  noDefault: boolean;
  /** The kubeconfig they come from, as set (empty: the daemon's `KUBECONFIG`, else `~/.kube/config`). */
  kubeconfig: string;
}

/** A repository's Kubernetes choices: its own, each unset one following the global settings. */
export function kubernetesChoice(settings: KubernetesChoices, repository: string): KubernetesChoice {
  const own = settings.hostKubernetes[repository] ?? {};
  const enabled = own.enabled ?? settings.kubernetes.enabled;
  const names = new Set([...settings.kubernetes.contexts, ...Object.keys(own.contexts ?? {})]);
  const contexts = enabled
    ? [...names].filter((name) => own.contexts?.[name] ?? settings.kubernetes.contexts.includes(name)).sort()
    : [];
  return {
    enabled,
    contexts,
    namespaces: own.namespaces ?? {},
    current: own.current ?? null,
    noDefault: own.noDefault ?? false,
    kubeconfig: settings.kubernetes.kubeconfig,
  };
}

/** Where the plugin writes a host's kubeconfig in its VM; B's `KUBECONFIG` lists it after the VM's own. */
export const GUEST_KUBECONFIG = "/home/agent/.kube/paseo-sbx.json";

/**
 * The VM's own kubeconfig, first in B's `KUBECONFIG`: what the VM writes (k3d, `kubectl config
 * use-context`) goes there, and its current context wins.
 */
export const GUEST_OWN_KUBECONFIG = "/home/agent/.kube/config";
