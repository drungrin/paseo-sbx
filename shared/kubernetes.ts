/** Where the plugin writes a host's kubeconfig in its VM; B's `KUBECONFIG` lists it after the VM's own. */
export const GUEST_KUBECONFIG = "/home/agent/.kube/paseo-sbx.json";

/**
 * The VM's own kubeconfig, first in B's `KUBECONFIG`: what the VM writes (k3d, `kubectl config
 * use-context`) goes there, and its current context wins.
 */
export const GUEST_OWN_KUBECONFIG = "/home/agent/.kube/config";
