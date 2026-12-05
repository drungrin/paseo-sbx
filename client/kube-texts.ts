import type { KubernetesSettings } from "../shared/settings";
import type { KubeContextView } from "../shared/hosts";

/** What the Kubernetes screens say a sandbox needs, and what it cannot do. */
export const KUBE_REQUIREMENTS = [
  "kubectl in the VM signs in with the sandbox's front key in its kubeconfig's as: field; the front on this host checks it and calls the cluster with this host's credential. A client that ignores as: (some SDKs, tools that build their own credentials) cannot sign in.",
  "The kubectl kit gives the VM kubectl 1.36. Another kubectl needs 1.30 or newer for exec and attach; port-forward needs kubectl and the cluster at 1.31 or newer. These go over WebSocket: SPDY does not pass the sandbox's proxy.",
  "Agents cannot impersonate: kubectl --as replaces the front key, so the front refuses the request (401), and --as-group or other Impersonate-* headers are dropped.",
  "An exec credential plugin (EKS, GKE, kubelogin…) runs on this host with standard input closed. If it needs interaction, sign in on this host first.",
  "Legacy auth-provider entries, including oidc, are not supported. Configure a non-interactive exec credential plugin on this host.",
] as const;

/** What crosses into a sandbox given a context. */
export const KUBE_CROSSES =
  "What a sandbox gets: the power of the chosen context's identity over its cluster's API, while that sandbox has access, and its front key, which works only from this host's loopback, for this sandbox, through its own network rule. Never the cluster's key, token or certificate.";

export function adminWarning(names: readonly string[], unknown: readonly string[] = []): string | null {
  const lines: string[] = [];
  if (names.length > 0) {
    const which = names.length === 1 ? `${names[0]} is an admin` : `${names.join(", ")} are admins`;
    lines.push(`${which} (allowed to do anything in the cluster): a sandbox given ${names.length === 1 ? "it" : "them"} can do anything too. Prefer a context whose identity can do only what the agents need.`);
  }
  if (unknown.length > 0) lines.push(`Admin permissions not verified for ${unknown.join(", ")}: treat ${unknown.length === 1 ? "it" : "them"} as one.`);
  return lines.length > 0 ? lines.join(" ") : null;
}

/** The chosen contexts that are admins, and those whose answer could not be had. */
export function adminsOf(chosen: readonly string[], listed: readonly KubeContextView[]): { admins: string[]; unknown: string[] } {
  const of = (name: string) => listed.find((context) => context.name === name);
  return {
    admins: chosen.filter((name) => of(name)?.admin === true),
    unknown: chosen.filter((name) => {
      const context = of(name);
      return !context || (!context.unsupported && context.admin === null);
    }),
  };
}

const AUTH_LABEL: Record<KubeContextView["auth"], string> = {
  "client-certificate": "client certificate",
  token: "token",
  "token-file": "token file",
  basic: "password",
  exec: "a command (exec plugin)",
  "auth-provider": "a legacy auth provider",
  none: "no credential",
};

/** A context in one line: its server, how it signs in, and whether it is an admin. */
export function contextLine(context: KubeContextView): string {
  return [
    context.server ?? "no server",
    `signs in with ${AUTH_LABEL[context.auth]}`,
    context.namespace ? `namespace ${context.namespace}` : null,
    context.admin === true ? "admin" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Why the admin question has no answer, or the context cannot be used; null when neither. */
export function contextProblem(context: KubeContextView): string | null {
  if (context.unsupported) return `Cannot be used: ${context.unsupported}`;
  return context.adminError;
}

/** A path edit needs a successful preview. Turning access off must not depend on that read. */
export function kubernetesSave(saved: KubernetesSettings, draft: KubernetesSettings, previewPath: string, readOk: boolean): KubernetesSettings | null {
  const needsRead = draft.kubeconfig !== previewPath || (draft.kubeconfig !== saved.kubeconfig && !readOk);
  if (!needsRead) return draft;
  return draft.enabled ? null : { ...saved, enabled: false };
}
